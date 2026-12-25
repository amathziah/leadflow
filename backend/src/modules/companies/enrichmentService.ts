import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { generate, type ModelCallSpec } from '../runtime/modelGateway.js';
import { industryFromWebsite } from './industryFromWebsite.js';
import { IMPORTED_SOURCE } from '../leads/qualificationService.js';

/** Bump when the enrichment prompt changes. */
export const ENRICHMENT_PROMPT_VERSION = 'enrichment-v1';

export interface EnrichedAttribute<T = any> {
  field: string;
  value: T;
  source: string;
  confidence: number; // 0.0 to 1.0
}

export interface EnrichmentPayload {
  companyName?: string;
  website?: string;
  industry?: string;
  employeeCount?: number;
  country?: string;
  technologies?: string[];
  fundingStage?: string;
  totalRaisedUSD?: number;
  records: EnrichedAttribute[];
  generatedBy: 'llm' | 'fallback' | 'not_needed';
  fallbackReason?: string;
}

interface GeminiEnrichmentResult {
  industry: string | null;
  employeeCount: number | null;
  country: string | null;
  technologies: string[];
  fundingStage: string | null;
  totalRaisedUSD: number | null;
  confidence: number;
  generatedBy: 'llm' | 'fallback';
  fallbackReason?: string;
}

/**
 * The model is called without a search tool, so its answers come from
 * training data, not a live lookup of LinkedIn or Crunchbase. Say so in the
 * provenance rather than naming sources that were never consulted.
 */
const MODEL_SOURCE = `Model estimate (${MODELS.fast}, no live web lookup)`;

export class EnrichmentService {

  /**
   * Fills missing company fields with Gemini estimates, keeping what was imported.
   * A missing industry comes from the industry classifier on the homepage when
   * it is confident, and from the Gemini estimate otherwise.
   * Only fills in missing fields — never overrides user-supplied data.
   */
  static async enrichCompany(companyId: string): Promise<EnrichmentPayload> {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
    });

    if (!company) {
      throw new Error(`Company not found with id: ${companyId}`);
    }

    const records: EnrichedAttribute[] = [];
    // Every value has a source: what was there before enrichment came with the
    // import. Recorded once, so a later estimate is never mistaken for it.
    const recorded = new Set((await prisma.enrichmentRecord.findMany({ where: { companyId }, select: { field: true }, distinct: ['field'] })).map((r) => r.field));
    for (const field of ['industry', 'employeeCount', 'country', 'city', 'fundingStage', 'technologies'] as const) {
      const value = company[field];
      if (value && !(Array.isArray(value) && value.length === 0) && !recorded.has(field)) records.push({ field, value, source: IMPORTED_SOURCE, confidence: 0.99 });
    }
    let generatedBy: EnrichmentPayload['generatedBy'] = 'not_needed';
    let fallbackReason: string | undefined;
    let { employeeCount, industry, country, technologies, fundingStage, totalRaisedUSD } = company;

    // Only call AI for fields that are genuinely missing
    const needsEnrichment =
      !employeeCount || !industry || !country || technologies.length === 0 || !fundingStage;

    if (needsEnrichment) {
      // A missing industry is read off the company's own homepage by the
      // trained classifier, alongside the model call; see industryFromWebsite.
      const [aiResult, fromWebsite] = await Promise.all([
        this.fetchAiEnrichment(company.name, company.domain, company.website || ''),
        industry ? Promise.resolve(null) : industryFromWebsite(company),
      ]);
      generatedBy = aiResult.generatedBy;
      fallbackReason = aiResult.fallbackReason;

      if (!employeeCount && aiResult.employeeCount) {
        employeeCount = aiResult.employeeCount;
        records.push({
          field: 'employeeCount',
          value: employeeCount,
          source: MODEL_SOURCE,
          confidence: aiResult.confidence,
        });
      }

      if (!industry && fromWebsite?.industry) {
        // Preferred to the model's estimate: it reads what the company says
        // about itself now, where the model answers from memory.
        industry = fromWebsite.industry;
        records.push({
          field: 'industry',
          value: industry,
          source: `Industry classifier (${fromWebsite.url})`,
          confidence: Math.round(fromWebsite.confidence * 100) / 100,
        });
      } else if (!industry && aiResult.industry) {
        industry = aiResult.industry;
        records.push({
          field: 'industry',
          value: industry,
          source: MODEL_SOURCE,
          confidence: aiResult.confidence,
        });
      }

      if (!country && aiResult.country) {
        country = aiResult.country;
        records.push({
          field: 'country',
          value: country,
          source: MODEL_SOURCE,
          confidence: aiResult.confidence,
        });
      }

      if (technologies.length === 0 && aiResult.technologies.length > 0) {
        technologies = aiResult.technologies;
        records.push({
          field: 'technologies',
          value: technologies,
          source: MODEL_SOURCE,
          confidence: aiResult.confidence,
        });
      }

      if (!fundingStage && aiResult.fundingStage) {
        fundingStage = aiResult.fundingStage;
        records.push({
          field: 'fundingStage',
          value: fundingStage,
          source: MODEL_SOURCE,
          confidence: aiResult.confidence,
        });
      }

      if (!totalRaisedUSD && aiResult.totalRaisedUSD) {
        totalRaisedUSD = aiResult.totalRaisedUSD;
        records.push({
          field: 'totalRaisedUSD',
          value: totalRaisedUSD,
          source: MODEL_SOURCE,
          confidence: aiResult.confidence,
        });
      }
    }

    // Persist provenance-tracked enrichment records
    for (const rec of records) {
      await prisma.enrichmentRecord.create({
        data: {
          companyId: company.id,
          field: rec.field,
          value: typeof rec.value === 'object' ? rec.value : { val: rec.value },
          source: rec.source,
          confidence: rec.confidence,
        },
      });
    }

    // Update master Company record
    await prisma.company.update({
      where: { id: company.id },
      data: {
        employeeCount: employeeCount ?? undefined,
        industry: industry ?? undefined,
        country: country ?? undefined,
        technologies: technologies.length > 0 ? technologies : undefined,
        fundingStage: fundingStage ?? undefined,
        totalRaisedUSD: totalRaisedUSD ?? undefined,
        lastEnrichedAt: new Date(),
      },
    });

    // Update associated Leads denormalized fields
    await prisma.lead.updateMany({
      where: { companyId: company.id },
      data: {
        industry: industry ?? undefined,
        fundingStage: fundingStage ?? undefined,
      },
    });

    logger.info(
      `✨ Enriched company ${company.name} (${company.domain}) with ${records.length} provenance-tracked attributes.`
    );

    return {
      companyName: company.name,
      website: company.website || `https://${company.domain}`,
      industry: industry ?? undefined,
      employeeCount: employeeCount ?? undefined,
      country: country ?? undefined,
      technologies: technologies ?? [],
      fundingStage: fundingStage ?? undefined,
      totalRaisedUSD: totalRaisedUSD ?? undefined,
      records,
      generatedBy,
      fallbackReason,
    };
  }

  /**
   * Asks Gemini for its best estimate of a company's profile (no web grounding).
   */
  private static async fetchAiEnrichment(
    companyName: string,
    domain: string,
    website: string
  ): Promise<GeminiEnrichmentResult> {
    const defaultResult: GeminiEnrichmentResult = {
      industry: null,
      employeeCount: null,
      country: null,
      technologies: [],
      fundingStage: null,
      totalRaisedUSD: null,
      confidence: 0.5,
      generatedBy: 'fallback',
      fallbackReason: 'Enrichment request did not complete.',
    };

    try {
      const callSpec: ModelCallSpec = {
        purpose: 'enrichment',
        promptVersion: ENRICHMENT_PROMPT_VERSION,
        model: MODELS.fast,
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
      };

      const prompt = `You are a B2B company intelligence analyst. Research the company below using publicly available information.

Company Name: ${companyName}
Domain: ${domain}
Website: ${website}

Return ONLY a JSON object with your best-effort findings. Use null for fields you cannot confidently determine.

{
  "industry": "string or null (e.g. 'B2B SaaS', 'FinTech', 'Cloud Infrastructure')",
  "employeeCount": "number or null (best estimate based on LinkedIn / Crunchbase)",
  "country": "string or null (headquarters country)",
  "technologies": ["list of detected technologies from job postings, BuiltWith, or tech news"],
  "fundingStage": "string or null (e.g. 'Seed', 'Series A', 'Series B', 'Bootstrapped', 'Public')",
  "totalRaisedUSD": "number or null (total funding in USD, e.g. 28000000 for $28M)",
  "confidence": "number between 0.0 and 1.0 indicating your overall confidence"
}`;

      const response = await generate(callSpec, prompt);
      const text = response.text().trim();

      let parsed: any;
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        parsed = JSON.parse(jsonMatch[0]);
      } else {
        parsed = JSON.parse(text);
      }

      return {
        industry: parsed.industry || null,
        employeeCount: typeof parsed.employeeCount === 'number' ? parsed.employeeCount : null,
        country: parsed.country || null,
        technologies: Array.isArray(parsed.technologies) ? parsed.technologies : [],
        fundingStage: parsed.fundingStage || null,
        totalRaisedUSD: typeof parsed.totalRaisedUSD === 'number' ? parsed.totalRaisedUSD : null,
        confidence: typeof parsed.confidence === 'number' ? Math.min(1, Math.max(0, parsed.confidence)) : 0.7,
        generatedBy: 'llm',
      };
    } catch (err: any) {
      throwIfDependencyDown(err, 'Enrichment model');
      logger.warn(`Gemini enrichment failed for ${domain}: ${err.message}. Proceeding with available data.`);
      return { ...defaultResult, fallbackReason: err.message || String(err) };
    }
  }
}
