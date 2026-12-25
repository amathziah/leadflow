import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { withSpan } from '../../shared/telemetry.js';
import { EvidenceService } from '../evidence/evidenceService.js';
import { groundedSearch, NewsSearchUnavailableError } from '../evidence/newsSearch.js';
import { bareDomain } from '../evidence/newsRelevance.js';
import { generate } from '../runtime/modelGateway.js';
import { MODELS } from './llmClient.js';
import {
  buildChecklist,
  buildReadPrompt,
  stepBudgetForScore,
  validateReading,
  type ChecklistItem,
  type ReadPassage,
  type ResearchFact,
  type ResearchField,
} from './researchChecklist.js';

/**
 * The research worker (Phase 1, G4): a bounded loop that tries to cover a
 * fact checklist from sources, and reports what it could not confirm.
 *
 *   1. evidence.search  hybrid search over the company's stored passages
 *   2. read             one quarantined model call per field: passages in,
 *                       typed JSON out, no tools; code checks the quote
 *   3. assess           code computes which fields are covered
 *   4. web.search       for the gaps, one Google-grounded search; the pages it
 *                       finds are fetched, checked for relevance and stored
 *   5. read again       steps 1–3 for the gaps, on the new pages
 *
 * Code chooses the steps; the model only reads. Page text never decides what
 * happens next, and no page text reaches the research brief except quotes
 * that code has verified. The step budget is scaled by the lead's score.
 */

export const READ_PROMPT_VERSION = 'research-read-v1';
export const WEB_SEARCH_PROMPT_VERSION = 'research-web-search-v1';
const PASSAGES_PER_FIELD = 3;
const WEB_PAGES_PER_SEARCH = 3;

export interface ResearchStepLog {
  /** The round (budgeted step) this entry belongs to: one search, one batch of parallel reads, or one web search. */
  step: number;
  tool: 'evidence.search' | 'read' | 'web.search';
  field?: ResearchField;
  outcome: string;
}

export interface ResearchWorkerResult {
  status: 'ok' | 'partial';
  facts: ResearchFact[];
  gaps: Array<{ field: ResearchField; label: string; reason: string }>;
  steps: ResearchStepLog[];
  stepBudget: number;
  roundsUsed: number;
  retrieval: 'hybrid' | 'keyword' | null;
  webSearch?: { proposed: number; stored: number; note?: string };
  /** The run's model budget ran out part-way: what was confirmed is kept, nothing more is asked. */
  budgetSpent?: boolean;
}

export const runResearchWorker = async (input: {
  companyId: string;
  leadScore: number | null;
  contactName: string | null;
  contactRole: string | null;
}): Promise<ResearchWorkerResult> => {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: input.companyId } });
  const checklist = buildChecklist(company, { name: input.contactName, role: input.contactRole });
  const stepBudget = stepBudgetForScore(input.leadScore);
  const facts = new Map<ResearchField, ResearchFact>();
  const reasons = new Map<ResearchField, string>();
  const steps: ResearchStepLog[] = [];
  let retrieval: ResearchWorkerResult['retrieval'] = null;
  // The budget counts rounds: a search, a batch of parallel reads, or a web
  // search is one round each, however many fields it covers.
  let rounds = 0;
  const log = (entry: Omit<ResearchStepLog, 'step'>) => steps.push({ step: rounds, ...entry });
  const left = () => stepBudget - rounds;
  let webSearches = 0;
  let budgetSpent = false;
  const isBudget = (err: any) => err?.name === 'BudgetExceededError';

  /** Search stored passages for these fields, then read each in quarantine, in parallel. */
  const searchAndRead = async (items: ChecklistItem[]) => {
    if (left() < 2 || items.length === 0) return;
    rounds++;
    const found = await withSpan('execute_tool', 'evidence.search', { 'gen_ai.tool.name': 'evidence.search' }, () =>
      EvidenceService.hybridSearch(input.companyId, items.map((i) => ({ keywords: i.keywords, meaning: i.meaning })), PASSAGES_PER_FIELD));
    retrieval = found.mode;
    log({ tool: 'evidence.search', outcome: `${found.hits.length} passages for ${items.length} field(s), ${found.mode}` });

    rounds++;
    await Promise.all(items.map(async (item) => {
      const topic = items.indexOf(item);
      const passages: ReadPassage[] = found.hits
        .filter((h) => h.topic === topic)
        .map((h, i) => ({ ref: `P${i + 1}`, chunkId: h.chunkId, url: h.url, publisher: h.publisher, publishedAt: h.publishedAt, text: h.text }));
      if (passages.length === 0) {
        reasons.set(item.field, 'no stored passage matched');
        log({ tool: 'read', field: item.field, outcome: 'skipped: no passage to read' });
        return;
      }
      try {
        const response = await generate({
          purpose: 'research.read', promptVersion: READ_PROMPT_VERSION, model: MODELS.fast, thinkingLevel: 'low',
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }, buildReadPrompt(item, passages));
        const text = response.text().trim();
        const { fact, reason } = validateReading(JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? text), item, passages);
        if (fact) facts.set(item.field, fact);
        else reasons.set(item.field, reason);
        log({ tool: 'read', field: item.field, outcome: fact ? `found: ${fact.value.slice(0, 80)}` : `not accepted: ${reason}` });
      } catch (err: any) {
        if (isBudget(err)) {
          budgetSpent = true;
          reasons.set(item.field, 'the run spent its model budget');
          log({ tool: 'read', field: item.field, outcome: 'skipped: budget spent' });
          return;
        }
        throwIfDependencyDown(err, 'Research reader');
        reasons.set(item.field, `reading failed: ${String(err?.message || err).slice(0, 120)}`);
        log({ tool: 'read', field: item.field, outcome: 'failed' });
      }
    }));
  };

  // Embedding the search topics can also meet the cap, before any read.
  const read = async (items: ChecklistItem[]) => {
    try {
      await searchAndRead(items);
    } catch (err: any) {
      if (!isBudget(err)) throw err;
      budgetSpent = true;
    }
  };
  await read(checklist);

  let webSearch: ResearchWorkerResult['webSearch'];
  let gaps = checklist.filter((i) => !facts.has(i.field));
  // Web search for the gaps while the budget allows a search plus a re-read
  // (one pass at a 5-round budget, two at 8).
  while (!budgetSpent && gaps.length > 0 && left() >= 3 && webSearches < 2) {
    webSearches++;
    rounds++;
    const domain = bareDomain(company.domain ?? company.website);
    const prompt =
      `Find web pages that state the following about the company ${company.name}${domain ? ` (website ${domain})` : ''}: ` +
      `${gaps.map((g) => g.label.toLowerCase()).join('; ')}. Prefer news articles, company profiles and press coverage` +
      `${domain ? `, not pages on ${domain} itself` : ''}. Make sure each source is about this company, not another with a similar name.`;
    try {
      const hits = await withSpan('execute_tool', 'web.search', { 'gen_ai.tool.name': 'web.search' }, () =>
        groundedSearch('research.web_search', WEB_SEARCH_PROMPT_VERSION, prompt, 8));
      const known = new Set((await prisma.crawlTarget.findMany({ where: { companyId: company.id, url: { in: hits.map((h) => h.url) } }, select: { url: true } })).map((t) => t.url));
      const fresh = hits.filter((h) => !known.has(h.url) && !(domain && bareDomain(h.url)?.endsWith(domain))).slice(0, WEB_PAGES_PER_SEARCH);
      const tally = { fetched: 0, stored: 0, unchanged: 0, offTopic: 0, chunks: 0, skipped: [] as Array<{ url: string; reason: string }> };
      const stored = await EvidenceService.storeExternalArticles(company, domain, fresh, tally);
      webSearch = { proposed: (webSearch?.proposed ?? 0) + hits.length, stored: (webSearch?.stored ?? 0) + stored.length };
      log({ tool: 'web.search', outcome: `${hits.length} sources proposed, ${stored.length} new pages stored (${tally.offTopic} off topic)` });
      if (stored.length === 0) break;
      await read(gaps);
    } catch (err: any) {
      if (isBudget(err)) {
        budgetSpent = true;
        break;
      }
      if (!(err instanceof NewsSearchUnavailableError)) throw err;
      webSearch = { proposed: webSearch?.proposed ?? 0, stored: webSearch?.stored ?? 0, note: err.message };
      log({ tool: 'web.search', outcome: `unavailable: ${err.message.slice(0, 100)}` });
      break;
    }
    gaps = checklist.filter((i) => !facts.has(i.field));
  }

  gaps = checklist.filter((i) => !facts.has(i.field));
  const result: ResearchWorkerResult = {
    status: gaps.length === 0 ? 'ok' : 'partial',
    facts: [...facts.values()],
    gaps: gaps.map((g) => ({ field: g.field, label: g.label, reason: reasons.get(g.field) ?? (left() <= 0 ? 'step budget spent' : 'not found') })),
    steps,
    stepBudget,
    roundsUsed: rounds,
    retrieval,
    ...(webSearch ? { webSearch } : {}),
    ...(budgetSpent ? { budgetSpent } : {}),
  };
  logger.info(`🔎 Research worker for ${company.name}: ${result.facts.length}/${checklist.length} fields confirmed in ${rounds}/${stepBudget} rounds${result.gaps.length ? `; gaps: ${result.gaps.map((g) => g.field).join(', ')}` : ''}.`);
  return result;
};
