import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import { currentRun } from '../runtime/runContext.js';
import { createLlmClient, hasUsableGeminiKey, MODELS } from '../research/llmClient.js';
import { USER_AGENT } from './fetcher.js';
import { assertPublicUrl } from './urlSafety.js';
import { generate, type ModelCallSpec } from '../runtime/modelGateway.js';

/** Bump when the news-search prompt changes. */
export const NEWS_PROMPT_VERSION = 'news-grounding-v1';

/**
 * Finding news about a company beyond its own site (crawl step 5). A
 * provider only proposes article URLs; every article is then fetched,
 * checked and stored by the evidence pipeline like any page, so a signal
 * still quotes stored text, never a search snippet.
 *
 * Providers:
 *   - gemini: Google Search grounding through the Gemini key already in use.
 *     Only the sources Google returns are used (the redirect links, resolved),
 *     never the model's summary of them. Paid tiers include a daily allowance
 *     of grounded requests; NEWS_SEARCH_DAILY_LIMIT caps use below it.
 *   - gdelt:  GDELT DOC 2.0, a free full-text index of world news. No key.
 *     Asks for at most one request every 5 seconds; in testing it answered
 *     429 to every request from one connection, even a minute apart.
 *   - none:   turn news search off.
 * Brave or Exa can be added behind the same interface once there is a key.
 */

export interface NewsHit {
  url: string;
  title: string;
  /** When the provider first saw the article. */
  seenAt: Date | null;
  publisher: string;
}

export interface NewsProvider {
  name: string;
  search(query: { companyName: string; domain: string | null; days: number; limit: number }): Promise<NewsHit[]>;
}

export class NewsSearchUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NewsSearchUnavailableError';
  }
}

const GDELT_URL = 'https://api.gdeltproject.org/api/v2/doc/doc';
const GDELT_MIN_INTERVAL_MS = 6000;
let gdeltNextAt = 0;
/** Tests only: forget the pacing state. */
export const resetGdeltPacing = () => {
  gdeltNextAt = 0;
};

/** GDELT's seendate, e.g. 20261130T120000Z. */
export const parseGdeltDate = (value: unknown): Date | null => {
  const m = typeof value === 'string' ? value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/) : null;
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
};

/** The GDELT query for a company: its exact name, English, not its own site. */
export const gdeltQuery = (companyName: string, domain: string | null) => {
  const name = companyName.replace(/"/g, '').trim();
  return `"${name}" sourcelang:english${domain ? ` -domainis:${domain}` : ''}`;
};

export const gdeltProvider: NewsProvider = {
  name: 'gdelt',
  async search({ companyName, domain, days, limit }) {
    // One request at a time, at least 6 s apart, as GDELT asks.
    const wait = Math.max(0, gdeltNextAt - Date.now());
    gdeltNextAt = Math.max(Date.now(), gdeltNextAt) + GDELT_MIN_INTERVAL_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));

    const url = new URL(GDELT_URL);
    url.search = new URLSearchParams({
      query: gdeltQuery(companyName, domain),
      mode: 'artlist',
      format: 'json',
      maxrecords: String(Math.min(75, Math.max(1, limit))),
      timespan: `${Math.max(1, Math.min(90, days))}days`,
      sort: 'datedesc',
    }).toString();
    let response: Response;
    try {
      response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30000) });
    } catch (err: any) {
      throw new NewsSearchUnavailableError(`GDELT unreachable: ${err?.message || err}`);
    }
    const body = await response.text();
    if (response.status === 429 || /limit requests to one every/i.test(body)) {
      gdeltNextAt = Date.now() + 60000;
      throw new NewsSearchUnavailableError('GDELT is rate-limiting us (429); try again later');
    }
    if (!response.ok) throw new NewsSearchUnavailableError(`GDELT answered HTTP ${response.status}`);
    if (!body.trim()) return []; // GDELT answers an empty body when nothing matches
    let parsed: any;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new NewsSearchUnavailableError(`GDELT returned something other than JSON: ${body.slice(0, 120)}`);
    }
    const hits: NewsHit[] = [];
    for (const a of Array.isArray(parsed?.articles) ? parsed.articles : []) {
      if (typeof a?.url !== 'string') continue;
      try {
        await assertPublicUrl(a.url);
      } catch {
        continue;
      }
      hits.push({ url: a.url, title: String(a.title ?? '').slice(0, 300), seenAt: parseGdeltDate(a.seendate), publisher: String(a.domain ?? new URL(a.url).hostname) });
    }
    return hits;
  },
};


/** Below this share of the daily quota left, only the best-scoring leads may search. */
const LOW_QUOTA_SHARE = 0.2;
const PRIORITY_SCORE = 60;
/** The same question about the same company is not asked again within this time. */
const CACHE_DAYS = 7;

/** Whether a search may use the quota. Pure. */
export const quotaVerdict = (used: number, limit: number, leadScore: number | null): 'ok' | 'spent' | 'kept-for-best' =>
  used >= limit ? 'spent' : limit - used <= limit * LOW_QUOTA_SHARE && (leadScore ?? 0) < PRIORITY_SCORE ? 'kept-for-best' : 'ok';

/** Takes one search from today's quota, which every process and both search stages share. */
const takeFromQuota = async () => {
  const limit = env.NEWS_SEARCH_DAILY_LIMIT;
  const day = new Date().toISOString().slice(0, 10);
  const used = (await prisma.searchUsage.findUnique({ where: { day } }))?.count ?? 0;
  const { leadId } = currentRun();
  const score = leadId ? (await prisma.lead.findUnique({ where: { id: leadId }, select: { leadScore: true } }))?.leadScore ?? null : null;
  const verdict = quotaVerdict(used, limit, score);
  if (verdict === 'kept-for-best') {
    throw new NewsSearchUnavailableError(`only ${limit - used} of ${limit} searches are left today; they are kept for leads scoring ${PRIORITY_SCORE} or more`);
  }
  // Conditional, so concurrent searches cannot pass the limit together.
  const taken = verdict === 'spent' ? [] : await prisma.$queryRaw<Array<{ count: number }>>`
    INSERT INTO search_usage (day, count) VALUES (${day}, 1)
    ON CONFLICT (day) DO UPDATE SET count = search_usage.count + 1 WHERE search_usage.count < ${limit}
    RETURNING count`;
  if (taken.length === 0) throw new NewsSearchUnavailableError(`daily limit of ${limit} grounded searches reached (NEWS_SEARCH_DAILY_LIMIT)`);
};

const GROUNDING_REDIRECT_HOST = 'vertexaisearch.cloud.google.com';

/**
 * A grounding source link is a Google redirect. Read where it points without
 * downloading anything, and check that target like any URL we would fetch.
 */
export const resolveGroundingLink = async (uri: string): Promise<string | null> => {
  let link: URL;
  try {
    link = new URL(uri);
  } catch {
    return null;
  }
  if (link.hostname !== GROUNDING_REDIRECT_HOST) {
    // Not a redirect: a direct source URL.
    try {
      return (await assertPublicUrl(uri)).toString();
    } catch {
      return null;
    }
  }
  try {
    const res = await fetch(link, { redirect: 'manual', headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
    await res.body?.cancel();
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return null;
    return (await assertPublicUrl(new URL(location, link).toString())).toString();
  } catch {
    return null;
  }
};

export const buildNewsPrompt = (companyName: string, domain: string | null, days: number) =>
  `Search the web for news articles published in the last ${days} days about the company ${companyName}` +
  `${domain ? ` (website ${domain})` : ''}: funding, launches, partnerships, hiring, leadership changes, acquisitions, results. ` +
  `Only articles from news outlets, trade press or analysts${domain ? `, not pages on ${domain} itself` : ''}. ` +
  `Make sure each article is about this company, not another organisation with a similar name. List each article's title and publisher.`;

/**
 * One Google-grounded search: ask with `prompt`, keep only the source links
 * Google returns, resolved and address-checked. Used by news collection and by
 * the research worker's web search, which share one daily quota. Results are
 * kept per company, so a re-run does not search for the same thing again.
 */
export const groundedSearch = async (purpose: string, promptVersion: string, prompt: string, limit: number): Promise<NewsHit[]> => {
  const { companyId } = currentRun();
  if (!companyId) return searchNow(purpose, promptVersion, prompt, limit);
  const key = crypto.createHash('sha256').update(`${purpose}\n${promptVersion}\n${limit}\n${prompt}`).digest('hex');
  const where = { companyId_key: { companyId, key } };
  const cached = await prisma.searchCache.findUnique({ where });
  if (cached && Date.now() - cached.createdAt.getTime() < CACHE_DAYS * 86400000) {
    return (cached.hits as unknown as NewsHit[]).map((h) => ({ ...h, seenAt: h.seenAt ? new Date(h.seenAt) : null }));
  }
  const hits = await searchNow(purpose, promptVersion, prompt, limit);
  const stored = JSON.parse(JSON.stringify(hits));
  await prisma.searchCache.upsert({ where, create: { companyId, key, hits: stored }, update: { hits: stored, createdAt: new Date() } });
  return hits;
};

const searchNow = async (purpose: string, promptVersion: string, prompt: string, limit: number): Promise<NewsHit[]> => {
  if (!hasUsableGeminiKey()) throw new NewsSearchUnavailableError('no Gemini key configured');
    await takeFromQuota();
    let response: any;
    try {
      const callSpec: ModelCallSpec = {
        purpose,
        promptVersion,
        model: MODELS.fast,
        // The SDK predates this tool's typings; the API accepts it as is.
        tools: [{ googleSearch: {} } as any],
        generationConfig: { temperature: 0 },
      };
      response = await generate(callSpec, prompt);
    } catch (err: any) {
      if (err?.name === 'BudgetExceededError') throw err; // a spent budget stops the run, not just the search
      throw new NewsSearchUnavailableError(`Gemini search grounding failed: ${String(err?.message || err).slice(0, 200)}`);
    }
    const chunks: any[] = response?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const hits: NewsHit[] = [];
    const seen = new Set<string>();
    for (const chunk of chunks.slice(0, limit)) {
      const url = typeof chunk?.web?.uri === 'string' ? await resolveGroundingLink(chunk.web.uri) : null;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      hits.push({ url, title: '', seenAt: null, publisher: String(chunk.web.title ?? new URL(url).hostname) });
    }
    return hits;
};

export const geminiNewsProvider: NewsProvider = {
  name: 'gemini',
  search: ({ companyName, domain, days, limit }) =>
    groundedSearch('news', NEWS_PROMPT_VERSION, buildNewsPrompt(companyName, domain, days), limit),
};

export const newsProvider = (): NewsProvider | null =>
  env.NEWS_SEARCH_PROVIDER === 'gemini' ? geminiNewsProvider : env.NEWS_SEARCH_PROVIDER === 'gdelt' ? gdeltProvider : null;
