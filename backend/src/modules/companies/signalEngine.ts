import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import { SignalType } from '@prisma/client';
import logger from '../../shared/logger.js';

export interface DetectedSignal {
  type: SignalType;
  headline: string;
  detail: string;
  source: string;
  sourceUrl?: string;
  confidence: number;
}

const SIGNAL_TYPE_MAP: Record<string, SignalType> = {
  HIRING_GROWTH: SignalType.HIRING_GROWTH,
  FUNDING_ROUND: SignalType.FUNDING_ROUND,
  GEO_EXPANSION: SignalType.GEO_EXPANSION,
  LEADERSHIP_CHANGE: SignalType.LEADERSHIP_CHANGE,
  TECH_ADOPTION: SignalType.TECH_ADOPTION,
  MARKET_MOVE: SignalType.MARKET_MOVE,
  PRODUCT_LAUNCH: SignalType.PRODUCT_LAUNCH,
  PARTNERSHIP: SignalType.PARTNERSHIP,
  AWARD: SignalType.AWARD,
};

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
    generatedBy: 'llm' | 'fallback';
    fallbackReason?: string;
  }> {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
    });

    if (!company) {
      throw new Error(`Company not found with id: ${companyId}`);
    }

    const detection = await this.fetchRealSignals(company.name, company.domain);
    const detected = detection.signals;

    // Persist new signals into company_signals (avoid duplicates by checking headline)
    for (const sig of detected) {
      const existing = await prisma.companySignal.findFirst({
        where: {
          companyId: company.id,
          headline: sig.headline,
        },
      });

      if (!existing) {
        await prisma.companySignal.create({
          data: {
            companyId: company.id,
            type: sig.type,
            headline: sig.headline,
            detail: sig.detail,
            source: sig.source,
            sourceUrl: sig.sourceUrl,
            confidence: sig.confidence,
          },
        });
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
          deltaDescription: `Model suggested ${detected.length} business signals (unverified; check sources before use).`,
          metadata: {
            signalCount: detected.length,
            signals: detected.map((s) => s.headline),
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
   * Retrieves all stored signals for a given company
   */
  static async getSignalsForCompany(companyId: string) {
    return prisma.companySignal.findMany({
      where: { companyId },
      orderBy: { detectedAt: 'desc' },
    });
  }

  /**
   * Calls Gemini for candidate business signals (model knowledge, not live search).
   */
  private static async fetchRealSignals(companyName: string, domain: string): Promise<{
    signals: DetectedSignal[];
    generatedBy: 'llm' | 'fallback';
    fallbackReason?: string;
  }> {
    try {
      const model = createLlmClient().getGenerativeModel({
        model: MODELS.fast,
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
      });

      const prompt = `You are a B2B sales intelligence analyst. Research the company below and identify real, publicly verifiable business signals that indicate buying intent or company growth.

Company: ${companyName}
Domain: ${domain}

Search for recent news, job postings, press releases, funding announcements, executive changes, product launches, and expansion announcements.

Return ONLY a JSON array of up to 5 signals. Only include signals you have specific knowledge of; do not guess. Return an empty array [] if you know of none.

[
  {
    "type": "one of: HIRING_GROWTH | FUNDING_ROUND | GEO_EXPANSION | LEADERSHIP_CHANGE | TECH_ADOPTION | MARKET_MOVE | PRODUCT_LAUNCH | PARTNERSHIP | AWARD",
    "headline": "Concise factual headline (max 100 chars)",
    "detail": "2-3 sentences with specific details grounded in evidence",
    "source": "Publication or source name (e.g. TechCrunch, LinkedIn, Company Blog)",
    "sourceUrl": "URL to source if known, otherwise omit",
    "confidence": 0.0 to 1.0
  }
]`;

      const response = await model.generateContent(prompt);
      const text = response.response.text().trim();

      let parsed: any[];
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        parsed = JSON.parse(jsonMatch[0]);
      } else {
        parsed = JSON.parse(text);
      }

      if (!Array.isArray(parsed)) return { signals: [], generatedBy: 'fallback', fallbackReason: 'Model response was not a signal array.' };

      // Drop signals with a type we don't recognise. Defaulting them to
      // HIRING_GROWTH used to award growth points with no matching evidence.
      const known = parsed.filter((s) => s.headline && s.detail && s.type && SIGNAL_TYPE_MAP[String(s.type).toUpperCase()]);
      if (known.length < parsed.length) {
        logger.warn(`Dropped ${parsed.length - known.length} signal(s) with missing fields or unknown type for ${domain}.`);
      }

      return { signals: known
        .map((s) => ({
          type: SIGNAL_TYPE_MAP[String(s.type).toUpperCase()],
          headline: String(s.headline).slice(0, 200),
          detail: String(s.detail).slice(0, 500),
          source: `${String(s.source || 'Unspecified')} (via ${MODELS.fast}, unverified)`,
          sourceUrl: s.sourceUrl ? String(s.sourceUrl) : undefined,
          confidence: typeof s.confidence === 'number' ? Math.min(1, Math.max(0, s.confidence)) : 0.75,
        })), generatedBy: 'llm' };
    } catch (err: any) {
      logger.warn(`Signal detection failed for ${domain}: ${err.message}. Returning no signals.`);
      return { signals: [], generatedBy: 'fallback', fallbackReason: err.message || String(err) };
    }
  }
}
