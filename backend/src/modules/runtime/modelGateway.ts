import type { EnhancedGenerateContentResponse, GenerationConfig } from '@google/generative-ai';
import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { currentTraceIds, withSpan } from '../../shared/telemetry.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { costOf, priceFor, priceVersionOf, type Usage } from './modelPrices.js';
import { currentRun } from './runContext.js';

/**
 * The one way the backend calls a model (Phase 0). Every call:
 *   - is checked against the run's budget before it is made;
 *   - runs inside an OpenTelemetry `chat` span with GenAI attributes;
 *   - writes a `model_calls` row: purpose, prompt version, the model that
 *     answered, tokens, cost, trace ids, and the job, run, stage, lead and
 *     company it belongs to (from the run context);
 *   - is recorded even when it fails.
 * A unit test fails if any other file calls `generateContent` directly.
 */

export interface ModelCallSpec {
  /** What the call is for: signals, draft, verifier, research, enrichment, news, health. */
  purpose: string;
  /** Version of the prompt (bump when the prompt changes). */
  promptVersion: string;
  model?: string;
  generationConfig?: GenerationConfig;
  /** Tools passed through to the API, e.g. Google Search grounding. */
  tools?: unknown[];
  /**
   * How much hidden reasoning the model may do. `low` suits extraction (a
   * read returns the same answer with no thinking tokens, about 10x faster);
   * omit it for judgement calls until an evaluation shows no loss.
   */
  thinkingLevel?: 'low' | 'medium' | 'high';
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** Spend so far on this job, across its attempts. */
const jobSpend = async (jobId: string) =>
  (await prisma.modelCall.aggregate({ where: { jobId }, _sum: { costUsd: true } }))._sum.costUsd ?? 0;

const usageOf = (response: EnhancedGenerateContentResponse | null): Usage => {
  const u: any = response?.usageMetadata ?? {};
  const grounding: any = (response as any)?.candidates?.[0]?.groundingMetadata;
  return {
    inputTokens: u.promptTokenCount ?? 0,
    outputTokens: u.candidatesTokenCount ?? 0,
    thoughtsTokens: u.thoughtsTokenCount ?? 0,
    cachedTokens: u.cachedContentTokenCount ?? 0,
    searchQueries: Array.isArray(grounding?.webSearchQueries) ? grounding.webSearchQueries.length : 0,
  };
};

/** Throws BudgetExceededError when the current job has spent its budget. */
export const assertWithinBudget = async () => {
  const run = currentRun();
  const budget = env.PIPELINE_RUN_BUDGET_USD;
  if (!run.jobId || budget <= 0) return;
  const spent = await jobSpend(run.jobId);
  if (spent >= budget) {
    throw new BudgetExceededError(`run budget of $${budget.toFixed(2)} spent ($${spent.toFixed(4)}); PIPELINE_RUN_BUDGET_USD`);
  }
};

export const generate = async (spec: ModelCallSpec, prompt: string): Promise<EnhancedGenerateContentResponse> => {
  const run = currentRun();
  const requestedModel = spec.model ?? MODELS.fast;
  await assertWithinBudget();

  return withSpan('chat', requestedModel, {
    'gen_ai.provider.name': 'gcp.gemini',
    'gen_ai.request.model': requestedModel,
    'leadflow.purpose': spec.purpose,
    'leadflow.prompt_version': spec.promptVersion,
    ...(spec.thinkingLevel ? { 'leadflow.thinking_level': spec.thinkingLevel } : {}),
    ...(spec.generationConfig?.temperature !== undefined ? { 'gen_ai.request.temperature': spec.generationConfig.temperature } : {}),
  }, async (span) => {
    const started = Date.now();
    const { traceId, spanId } = currentTraceIds();
    let response: EnhancedGenerateContentResponse | null = null;
    let error: unknown = null;
    try {
      const model = createLlmClient().getGenerativeModel({
        model: requestedModel,
        ...(spec.generationConfig || spec.thinkingLevel
          ? { generationConfig: { ...spec.generationConfig, ...(spec.thinkingLevel ? { thinkingConfig: { thinkingLevel: spec.thinkingLevel } } : {}) } as GenerationConfig }
          : {}),
        ...(spec.tools ? { tools: spec.tools as any } : {}),
      });
      response = (await model.generateContent(prompt)).response;
      return response;
    } catch (err) {
      error = err;
      throw err;
    } finally {
      const usage = usageOf(response);
      const answeredBy = ((response as any)?.modelVersion as string | undefined) ?? null;
      const price = priceFor(answeredBy ?? requestedModel);
      const costUsd = response ? costOf(usage, price) : null;
      span.setAttributes({
        ...(answeredBy ? { 'gen_ai.response.model': answeredBy } : {}),
        'gen_ai.usage.input_tokens': usage.inputTokens,
        'gen_ai.usage.output_tokens': usage.outputTokens + usage.thoughtsTokens,
        ...(costUsd !== null ? { 'leadflow.cost_usd': costUsd } : {}),
      });
      const summary = {
        purpose: spec.purpose, promptVersion: spec.promptVersion, model: answeredBy, ok: !error,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens + usage.thoughtsTokens, costUsd,
      };
      run.calls?.push(summary);
      await prisma.modelCall.create({
        data: {
          purpose: spec.purpose,
          promptVersion: spec.promptVersion,
          requestedModel,
          model: answeredBy,
          ok: !error,
          error: error ? String((error as any)?.message || error).slice(0, 300) : null,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          thoughtsTokens: usage.thoughtsTokens,
          cachedTokens: usage.cachedTokens,
          searchQueries: usage.searchQueries,
          costUsd,
          priceVersion: priceVersionOf(price),
          durationMs: Date.now() - started,
          traceId, spanId,
          jobId: run.jobId ?? null, runId: run.runId ?? null, stage: run.stage ?? null,
          leadId: run.leadId ?? null, companyId: run.companyId ?? null,
        },
      }).catch((err) => logger.warn(`Could not record model call (${spec.purpose}): ${err?.message || err}`));
    }
  });
};
