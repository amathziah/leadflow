import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import { SignalType, SignalVerification } from '@prisma/client';
import logger from '../../shared/logger.js';
import { EvidenceService } from '../evidence/evidenceService.js';
import {
  buildEvidencePrompt,
  validateEvidencedSignals,
  type EvidenceExcerpt,
  type RejectedSignal,
} from './signalEvidence.js';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { generate, type ModelCallSpec } from '../runtime/modelGateway.js';

/** Bump when the signal prompt changes. */
export const SIGNALS_EVIDENCE_PROMPT_VERSION = 'signals-evidence-v1';

export interface DetectedSignal {
  type: SignalType;
  headline: string;
  detail: string;
  source: string;
  sourceUrl?: string;
  confidence: number;
  verification: SignalVerification;
  evidenceChunkId?: string;
  evidenceQuote?: string;
  evidenceDate?: Date | null;
}

/** How a detection run was grounded, recorded in the agent trace. */
export interface SignalEvidenceSummary {
  /** 'evidence': excerpts of stored pages; 'none': nothing stored to quote, so no signals. */
  mode: 'evidence' | 'none';
  excerptsShown: number;
  accepted: number;
  rejected: RejectedSignal[];
  /** Why there was nothing to quote. */
  noEvidenceReason?: string;
  /** Excerpts shown, by origin: the company's own pages, or news coverage. */
  excerptsFrom?: { website: number; news: number };
  /** What refreshing the evidence did this run (absent when it was fresh enough). */
  collection?: EvidenceCollection;
  /** How excerpts were found: hybrid (keyword + embeddings) or keyword only, and why. */
  retrieval?: { mode: "hybrid" | "keyword"; embeddedPassages: number; note?: string };
}

/** The website crawl and news search run before detection, for the trace. */
export interface EvidenceCollection {
  website?: { fetched: number; stored: number; unchanged: number; notModified: number; rendered: number; retired: number; skipped: number; error?: string };
  news?: { provider: string; hits: number; stored: number; offTopic: number; skipped: number; unavailable?: string; error?: string };
}

/** Topics searched in a company's evidence, one query per signal family. */
/**
 * Signal topics, each searched two ways (hybrid retrieval): `keywords` for
 * full-text ranking, `meaning` as a sentence for semantic ranking.
 */
const SIGNAL_TOPICS = [
  { keywords: 'funding round raised investment series investors valuation', meaning: 'The company raised a funding round from investors at a new valuation.' },
  { keywords: 'hiring careers jobs open roles join team growing', meaning: 'The company is hiring and growing its team, with open roles.' },
  { keywords: 'expansion new market office launch country region', meaning: 'The company expanded into a new country, market or region, or opened a new office.' },
  { keywords: 'appointed chief officer joins leadership executive president', meaning: 'A new executive or leader joined or was appointed at the company.' },
  { keywords: 'launch introduces announces new product feature', meaning: 'The company launched or announced a new product or feature.' },
  { keywords: 'partnership partner collaboration agreement together', meaning: 'The company announced a partnership or agreement with another organisation.' },
  { keywords: 'acquisition acquires acquired merger', meaning: 'The company acquired another company, or was acquired or merged.' },
  { keywords: 'award recognized named leader', meaning: 'The company won an award or was recognised in a ranking.' },
];
/** Re-fetch a company's pages when the newest stored page is older than this. */
const EVIDENCE_MAX_AGE_DAYS = 7;
const MAX_EXCERPTS = 12;

export class SignalEngine {

  /**
   * Asks Gemini for business signals about the company.
   *
   * The model is called without a search tool, so these come from the model's
   * training data, not a live web lookup. They are leads for a human to check,
   * not verified facts, and are labelled that way.
   */
  static async detectSignals(companyId: string): Promise<DetectedSignal[]> {
    const result = await this.detectSignalsWithProvenance(companyId);
    return result.signals;
  }

  static async detectSignalsWithProvenance(companyId: string): Promise<{
    signals: DetectedSignal[];
    generatedBy: 'llm' | 'fallback' | 'not_needed';
    fallbackReason?: string;
    evidence: SignalEvidenceSummary;
  }> {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
    });

    if (!company) {
      throw new Error(`Company not found with id: ${companyId}`);
    }

    const gathered = await this.gatherEvidence(company.id);
    const detection =
      gathered.excerpts.length > 0
        ? await this.detectFromEvidence(company.name, company.domain, gathered.excerpts)
        : {
            // Nothing stored to quote, so no signals: asking the model what it
            // remembers would give claims nobody can check.
            signals: [] as DetectedSignal[],
            generatedBy: 'not_needed' as const,
            fallbackReason: undefined,
            evidence: { mode: 'none', excerptsShown: 0, accepted: 0, rejected: [], noEvidenceReason: gathered.reason } as SignalEvidenceSummary,
          };
    const detected = detection.signals;
    // For the trace: what the crawl and news search did, and where the
    // excerpts the model saw came from.
    detection.evidence.collection = gathered.collection;
    detection.evidence.retrieval = gathered.retrieval;
    detection.evidence.excerptsFrom = {
      website: gathered.excerpts.filter((e) => !e.publisher).length,
      news: gathered.excerpts.filter((e) => e.publisher).length,
    };

    // Persist, de-duplicating by headline. An evidenced signal upgrades an
    // earlier unverified one with the same headline.
    for (const sig of detected) {
      const existing = await prisma.companySignal.findFirst({
        where: { companyId: company.id, headline: sig.headline },
      });
      const data = {
        type: sig.type,
        detail: sig.detail,
        source: sig.source,
        sourceUrl: sig.sourceUrl,
        confidence: sig.confidence,
        verification: sig.verification,
        evidenceChunkId: sig.evidenceChunkId ?? null,
        evidenceQuote: sig.evidenceQuote ?? null,
        evidenceDate: sig.evidenceDate ?? null,
      };
      if (!existing) {
        await prisma.companySignal.create({ data: { companyId: company.id, headline: sig.headline, ...data } });
      } else if (existing.verification === SignalVerification.UNVERIFIED && sig.verification === SignalVerification.EVIDENCED) {
        await prisma.companySignal.update({ where: { id: existing.id }, data });
      }
    }

    // Record in Lead Memory
    const lead = await prisma.lead.findFirst({ where: { companyId: company.id } });
    if (lead && detected.length > 0) {
      await prisma.leadMemoryItem.create({
        data: {
          leadId: lead.id,
          companyId: company.id,
          eventType: 'NEW_SIGNAL',
          deltaDescription:
            `Found ${detected.length} business signal(s), each quoting a stored page.`,
          metadata: {
            signalCount: detected.length,
            signals: detected.map((s) => s.headline),
            evidence: JSON.parse(JSON.stringify(detection.evidence)),
            generatedBy: detection.generatedBy,
            ...(detection.fallbackReason ? { fallbackReason: detection.fallbackReason } : {}),
          },
        },
      });
    }

    logger.info(`📡 Signal Engine detected ${detected.length} signals for ${company.name}`);
    return detection;
  }

  /**
   * Make sure the company's pages are stored and fresh, then pick the excerpts
   * most likely to contain signals: the best chunks for each signal topic,
   * most relevant first, most recent breaking ties.
   */
  static async gatherEvidence(companyId: string): Promise<{ excerpts: EvidenceExcerpt[]; reason?: string; collection?: EvidenceCollection; retrieval?: SignalEvidenceSummary["retrieval"] }> {
    const newest = await prisma.evidenceDocument.findFirst({ where: { companyId, retiredAt: null }, orderBy: { fetchedAt: 'desc' } });
    const stale = !newest || Date.now() - newest.fetchedAt.getTime() > EVIDENCE_MAX_AGE_DAYS * 86400000;
    let collectError: string | undefined;
    let collection: EvidenceCollection | undefined;
    if (stale) {
      collection = {};
      try {
        const result = await EvidenceService.collectCompanyWebsite(companyId);
        collection.website = {
          fetched: result.fetched, stored: result.stored, unchanged: result.unchanged, notModified: result.notModified,
          rendered: result.rendered.helped, retired: result.retired, skipped: result.skipped.length,
        };
        if (result.stored + result.unchanged === 0) {
          collectError = `no usable pages at ${result.startUrl}` +
            (result.skipped[0] ? ` (${result.skipped[0].reason})` : '');
        }
      } catch (err: any) {
        collectError = err?.message || String(err);
        collection.website = { fetched: 0, stored: 0, unchanged: 0, notModified: 0, rendered: 0, retired: 0, skipped: 0, error: collectError };
      }
      // News beyond the company's own site. Optional: when the provider is
      // off or unavailable, signals come from the company's pages alone.
      try {
        const news = await EvidenceService.collectCompanyNews(companyId);
        collection.news = { provider: news.provider, hits: news.hits, stored: news.stored, offTopic: news.offTopic, skipped: news.skipped.length, unavailable: news.unavailable };
      } catch (err: any) {
        logger.warn(`News search failed for ${companyId}: ${err?.message || err}`);
        collection.news = { provider: 'unknown', hits: 0, stored: 0, offTopic: 0, skipped: 0, error: String(err?.message || err).slice(0, 200) };
      }
    }

    // Hybrid retrieval: the best passages per signal topic, by keyword and by
    // meaning, fused; then the best overall, most recent breaking ties.
    const found = await EvidenceService.hybridSearch(companyId, SIGNAL_TOPICS, 3);
    const retrieval = { mode: found.mode, embeddedPassages: found.embeddedPassages, ...(found.note ? { note: found.note } : {}) };
    const picked = found.hits
      .sort((a, b) => b.rank - a.rank || (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0))
      .slice(0, MAX_EXCERPTS);

    if (picked.length === 0) {
      return { excerpts: [], reason: collectError ?? 'stored pages contain nothing matching signal topics', collection, retrieval };
    }
    return {
      collection,
      retrieval,
      excerpts: picked.map((hit, i) => ({
        ref: `E${i + 1}`,
        chunkId: hit.chunkId,
        url: hit.url,
        publisher: hit.publisher,
        title: hit.title,
        publishedAt: hit.publishedAt,
        text: hit.text,
      })),
    };
  }

  /** Signals from stored excerpts; every accepted one quotes its excerpt verbatim (checked in code). */
  private static async detectFromEvidence(
    companyName: string,
    domain: string,
    excerpts: EvidenceExcerpt[]
  ): Promise<{ signals: DetectedSignal[]; generatedBy: 'llm' | 'fallback'; fallbackReason?: string; evidence: SignalEvidenceSummary }> {
    const summary: SignalEvidenceSummary = { mode: 'evidence', excerptsShown: excerpts.length, accepted: 0, rejected: [] };
    try {
      const callSpec: ModelCallSpec = {
        purpose: 'signals',
        promptVersion: SIGNALS_EVIDENCE_PROMPT_VERSION,
        model: MODELS.fast,
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
      };
      const response = await generate(callSpec, buildEvidencePrompt({ name: companyName, domain }, excerpts, new Date()));
      const text = response.text().trim();
      const parsed = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] ?? text);
      const { accepted, rejected } = validateEvidencedSignals(parsed, excerpts);
      summary.accepted = accepted.length;
      summary.rejected = rejected;
      if (rejected.length > 0) {
        logger.warn(`Refused ${rejected.length} signal(s) for ${domain}: ${rejected.map((r) => r.reason).join('; ')}`);
      }
      return {
        generatedBy: 'llm',
        evidence: summary,
        signals: accepted.map((sig) => ({
          type: sig.type,
          headline: sig.headline,
          detail: sig.detail,
          source: `${sig.excerpt.title?.replace(/\s+/g, ' ').slice(0, 80) || new URL(sig.excerpt.url).hostname} (${sig.excerpt.publisher ? sig.excerpt.publisher : 'company website'})`,
          sourceUrl: sig.excerpt.url,
          confidence: sig.confidence,
          verification: SignalVerification.EVIDENCED,
          evidenceChunkId: sig.excerpt.chunkId,
          evidenceQuote: sig.quote,
          evidenceDate: sig.excerpt.publishedAt,
        })),
      };
    } catch (err: any) {
      throwIfDependencyDown(err, 'Signal model');
      logger.warn(`Evidence-based signal detection failed for ${domain}: ${err.message}. Returning no signals.`);
      return { signals: [], generatedBy: 'fallback', fallbackReason: err.message || String(err), evidence: summary };
    }
  }

  /**
   * Retrieves all stored signals for a given company
   */
  static async getSignalsForCompany(companyId: string) {
    return prisma.companySignal.findMany({
      where: { companyId },
      orderBy: { detectedAt: 'desc' },
    });
  }
}
