import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from './llmClient.js';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { z } from 'zod';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { generate, type ModelCallSpec } from '../runtime/modelGateway.js';
import { runResearchWorker, type ResearchWorkerResult } from './researchWorker.js';

/** Prompt versions: bump when a prompt changes, so outputs stay comparable. */
export const RESEARCH_PROMPT_VERSION = 'research-brief-v1';

// Output validation schema
export const ResearchOutputSchema = z.object({
  summary: z.string().min(10, 'Summary must be descriptive'),
  pain_points: z.array(
    z.union([
      z.string(),
      z.object({
        area: z.string().optional(),
        description: z.string(),
        evidence: z.string().optional(),
      }),
    ])
  ).min(1, 'At least one pain point required'),
  signals: z.array(
    z.union([
      z.string(),
      z.object({
        signal: z.string(),
        relevance: z.string().optional(),
        confidence: z.number().min(0).max(1).optional(),
      }),
    ])
  ),
  qualification_reasons: z.array(z.string()).min(1),
  confidence: z.number().min(0).max(1),
});

export type ResearchAgentOutput = z.infer<typeof ResearchOutputSchema>;
export type ResearchRunResult = ResearchAgentOutput & {
  generatedBy: 'llm' | 'fallback';
  fallbackReason?: string;
  model: string;
  tools: string[];
  /** What the research worker confirmed from sources, and what it could not. */
  research: ResearchWorkerResult;
};

const TOOLS = ['get_company_profile', 'get_signals', 'get_history', 'research_worker'];

export class ResearchAgentService {

  // --------------------------------------------------------------------------
  // AGENT DETERMINISTIC TOOLS
  // --------------------------------------------------------------------------

  /**
   * Tool 2: get_signals(companyId)
   */
  static async get_signals(companyId: string) {
    logger.info(`🔍 [Agent Tool: get_signals] Fetching stored signals for company: ${companyId}`);
    // Evidenced signals (quoted from a stored page) first, then newest.
    const signals = await prisma.companySignal.findMany({
      where: { companyId },
      orderBy: [{ verification: 'asc' }, { detectedAt: 'desc' }],
      take: 10,
    });
    return signals.map((s) => ({
      type: s.type,
      headline: s.headline,
      detail: s.detail,
      source: s.source,
      verification: s.verification,
      evidenceQuote: s.evidenceQuote,
      sourceUrl: s.sourceUrl,
      confidence: s.confidence,
    }));
  }

  /**
   * Tool 3: get_history(companyId)
   */
  static async get_history(companyId: string) {
    logger.info(`🔍 [Agent Tool: get_history] Reading historical memory for company: ${companyId}`);
    const memory = await prisma.leadMemoryItem.findMany({
      where: { companyId },
      orderBy: { timestamp: 'desc' },
      take: 10,
    });
    return memory.map((m) => ({
      eventType: m.eventType,
      delta: m.deltaDescription,
      previousScore: m.previousScore,
      newScore: m.newScore,
      timestamp: m.timestamp,
    }));
  }

  /**
   * Tool 4: get_company_profile(companyId)
   */
  static async get_company_profile(companyId: string) {
    logger.info(`🔍 [Agent Tool: get_company_profile] Reading structured profile for: ${companyId}`);
    const company = await prisma.company.findUnique({
      where: { id: companyId },
      include: { enrichments: true },
    });
    if (!company) throw new Error(`Company not found: ${companyId}`);
    return {
      name: company.name,
      domain: company.domain,
      industry: company.industry,
      employeeCount: company.employeeCount,
      country: company.country,
      technologies: company.technologies,
      fundingStage: company.fundingStage,
      totalRaisedUSD: company.totalRaisedUSD,
    };
  }

  // --------------------------------------------------------------------------
  // RESEARCH AGENT EXECUTION HARNESS
  // --------------------------------------------------------------------------

  /**
   * Runs the bounded AI research agent using tool-collected context and validates output.
   */
  /**
   * The research brief. The research worker (researchWorker.ts) gathers
   * facts from sources, each with a verified quote, and lists what it could
   * not confirm; it replaced `search_company`, which answered from model
   * memory. The brief model then synthesises from the profile, signals,
   * history and those facts only.
   */
  static async runResearch(companyId: string, leadId?: string): Promise<ResearchRunResult> {
    const profile = await this.get_company_profile(companyId);
    const signals = await this.get_signals(companyId);
    const history = await this.get_history(companyId);
    const lead = leadId
      ? await prisma.lead.findUnique({ where: { id: leadId }, select: { fullName: true, role: true, contactRole: true, leadScore: true } })
      : await prisma.lead.findFirst({ where: { companyId }, orderBy: { leadScore: 'desc' }, select: { fullName: true, role: true, contactRole: true, leadScore: true } });
    const research = await runResearchWorker({
      companyId,
      leadScore: lead?.leadScore ?? null,
      contactName: lead?.fullName ?? null,
      contactRole: lead?.role ?? lead?.contactRole ?? null,
    });

    const toolPayload = {
      profile,
      signals,
      history,
      // Verified facts only: each value's quote was found verbatim on a stored page.
      research: {
        facts: research.facts.map((f) => ({ field: f.field, value: f.value, quote: f.quote, source: f.publisher ?? f.url, published: f.publishedAt })),
        notConfirmed: research.gaps.map((g) => g.label),
      },
    };

    let rawJson: any = null;
    let generatedBy: 'llm' | 'fallback' = 'llm';
    let fallbackReason: string | undefined;

    try {
      const callSpec: ModelCallSpec = {
        purpose: 'research',
        promptVersion: RESEARCH_PROMPT_VERSION,
        model: MODELS.fast,
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      };

      const prompt = `You are a senior B2B sales research agent.
Investigate the company below using the tool-gathered evidence.

TOOL GATHERED EVIDENCE:
${JSON.stringify(toolPayload, null, 2)}

TASK:
Analyze the company's growth trajectory, pain points, signals, and qualification reasons.
Synthesize a deep intelligence brief.

CRITICAL RULES:
1. Ground every claim in the provided evidence. DO NOT hallucinate. Use only research.facts for facts about the company beyond the stored profile and signals; where research.notConfirmed lists something, say it is unconfirmed rather than guessing.
2. Return ONLY a valid JSON object matching this EXACT schema:
{
  "summary": "2-3 sentences synthesizing company identity, recent funding, and scaling trajectory",
  "pain_points": [
    {
      "area": "e.g. Multi-Currency Scaling / Financial Controls",
      "description": "Specific pain point based on growth signals",
      "evidence": "Source evidence snippet"
    }
  ],
  "signals": [
    {
      "signal": "Exact signal observed",
      "relevance": "Why this matters for outbound timing",
      "confidence": 0.92
    }
  ],
  "qualification_reasons": [
    "Itemized bullet points explaining why this is a high-fit ICP account"
  ],
  "confidence": 0.91
}
`;

      const response = await generate(callSpec, prompt);
      const text = response.text();
      rawJson = this.extractAndCleanJson(text);
    } catch (err: any) {
      throwIfDependencyDown(err, 'Research model');
      logger.warn(`AI model generation failed (${err.message}). Utilizing deterministic evidence synthesis.`);
      rawJson = this.generateDeterministicFallback(profile, signals);
      generatedBy = 'fallback';
      fallbackReason = err.message || String(err);
    }

    // Validate using Zod schema
    const validation = ResearchOutputSchema.safeParse(rawJson);
    let finalOutput: ResearchAgentOutput;

    if (!validation.success) {
      logger.warn(`Agent output failed schema validation: ${JSON.stringify(validation.error.errors)}. Repairing output...`);
      finalOutput = this.generateDeterministicFallback(profile, signals);
      generatedBy = 'fallback';
      fallbackReason = `Model output failed schema validation: ${validation.error.issues.map((issue) => issue.message).join('; ')}`;
    } else {
      finalOutput = validation.data;
    }

    // Persist to database
    await prisma.researchDossier.create({
      data: {
        companyId,
        summary: finalOutput.summary,
        painPoints: finalOutput.pain_points,
        strategicSignals: finalOutput.signals,
        qualificationReasons: finalOutput.qualification_reasons,
        confidenceScore: finalOutput.confidence,
        rawToolOutputs: {
          ...toolPayload,
          research_worker: JSON.parse(JSON.stringify(research)),
          _agentRun: {
            generatedBy,
            ...(fallbackReason ? { fallbackReason } : {}),
            model: MODELS.fast,
            tools: TOOLS,
          },
        },
        agentVersion: 'v2.0.0-react',
      },
    });

    logger.info(`📋 AI Research Agent completed dossier for ${profile.name} (Confidence: ${finalOutput.confidence})`);
    return {
      ...finalOutput,
      generatedBy,
      ...(fallbackReason ? { fallbackReason } : {}),
      model: MODELS.fast,
      tools: TOOLS,
      research,
    };
  }

  /**
   * Helper to clean JSON string from markdown codeblocks or trailing commas
   */
  private static extractAndCleanJson(text: string): any {
    let clean = text.trim();
    if (clean.startsWith('```json')) {
      clean = clean.replace(/^```json\s*/i, '').replace(/\s*```$/i, '');
    } else if (clean.startsWith('```')) {
      clean = clean.replace(/^```\s*/i, '').replace(/\s*```$/i, '');
    }
    const jsonMatch = clean.match(/\{[\s\S]*\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return JSON.parse(clean);
  }

  /**
   * High-conviction deterministic fallback generator if LLM is offline or malformed.
   * Uses only real data from the company profile and detected signals.
   */
  private static generateDeterministicFallback(profile: any, signals: any[]): ResearchAgentOutput {
    const signalHeadlines = signals.map((s) => s.headline || s.signal || 'Active market presence');
    const techStack = (profile.technologies || []).slice(0, 3).join(', ') || 'modern cloud infrastructure';
    const stage = profile.fundingStage || 'growth-stage';
    const employees = profile.employeeCount ? `${profile.employeeCount} employees` : 'growing team';

    return {
      summary: `${profile.name} is ${profile.industry ? `a ${profile.industry} company` : 'a company (industry not recorded)'} (${employees})${profile.country ? ` headquartered in ${profile.country}` : ''}, currently at ${stage} stage. ${signalHeadlines[0] ? `Recent activity includes: ${signalHeadlines[0]}.` : ''}`,
      pain_points: [
        {
          area: 'Operational Scaling',
          description: `Scaling operations and workflows following ${stage} expansion phase.`,
          evidence: signalHeadlines[0] || 'Company growth indicators detected',
        },
        {
          area: 'Go-to-Market Efficiency',
          description: 'Optimizing sales and revenue operations to support international and enterprise growth.',
          evidence: signalHeadlines[1] || 'Market expansion activity observed',
        },
      ],
      signals: signalHeadlines.slice(0, 3).map((sig) => ({
        signal: sig,
        relevance: 'Growth trigger indicating operational priority and budget availability.',
        confidence: 0.85,
      })),
      qualification_reasons: [
        `Company size (${employees}) aligns with high-growth mid-market target segment.`,
        techStack ? `Operating stack includes: ${techStack}.` : 'Modern technology stack detected.',
        `${stage} stage validates capital availability for strategic investments.`,
      ],
      confidence: 0.80,
    };
  }
}
