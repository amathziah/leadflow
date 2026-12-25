import type { EnhancedGenerateContentResponse, GenerationConfig } from '@google/generative-ai';
import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { currentTraceIds, withSpan } from '../../shared/telemetry.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { costOf, priceFor, priceVersionOf, type PriceEntry, type Usage } from './modelPrices.js';
import { currentRun } from './runContext.js';

/**
 * The one way the backend calls a model (Phase 0). Every call:
 *   - reserves its estimated cost from the run's budget before it is made, so
 *     parallel calls cannot overspend together;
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

/**
 * Assumed for budgeting only, when a model has no known price: high enough
 * that an unpriced model cannot run past the cap. Recorded costs stay null.
 */
const ASSUMED_PRICE: PriceEntry = { model: '*', from: '2026-01-01', input: 2.5, output: 15, searchPer1000: 14, source: 'assumed for budgeting' };

/** Reply length assumed when the caller sets no limit; includes thinking. */
const ASSUMED_OUTPUT_TOKENS = 2000;

/** Part of a run's budget only the claim verifier may use, so a draft is never written that cannot be checked. */
export const VERIFICATION_SHARE = 0.3;
const isVerification = (purpose: string) => purpose.startsWith('verifier');

/** Spend so far on this job, across its attempts. Calls with no known price count at ASSUMED_PRICE. */
const jobSpend = async (jobId: string) => {
  const [priced, unpriced] = await Promise.all([
    prisma.modelCall.aggregate({ where: { jobId }, _sum: { costUsd: true } }),
    prisma.modelCall.aggregate({ where: { jobId, ok: true, costUsd: null }, _sum: { inputTokens: true, outputTokens: true, thoughtsTokens: true, searchQueries: true } }),
  ]);
  const u = unpriced._sum;
  return (priced._sum.costUsd ?? 0) + (costOf({
    inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0, thoughtsTokens: u.thoughtsTokens ?? 0, cachedTokens: 0, searchQueries: u.searchQueries ?? 0,
  }, ASSUMED_PRICE) ?? 0);
};

/** What a call is likely to cost: about four characters per token, plus a typical reply. */
export const estimateCost = (model: string, prompt: string, maxOutputTokens = ASSUMED_OUTPUT_TOKENS) =>
  costOf({ inputTokens: Math.ceil(prompt.length / 4), outputTokens: maxOutputTokens, thoughtsTokens: 0, cachedTokens: 0, searchQueries: 0 }, priceFor(model) ?? ASSUMED_PRICE) ?? 0;

/** Estimated cost of calls now in flight, per job. A job runs in one process at a time. */
const reserved = new Map<string, number>();

/** Sets `estimate` aside for one call, or throws BudgetExceededError. Returns the release function. */
export const reserveBudget = async (purpose: string, estimate: number): Promise<() => void> => {
  const { jobId } = currentRun();
  const total = env.PIPELINE_RUN_BUDGET_USD;
  if (!jobId || total <= 0) return () => {};
  const spent = await jobSpend(jobId);
  const limit = isVerification(purpose) ? total : total * (1 - VERIFICATION_SHARE);
  // No await from here to the set: two calls cannot both take the last of it.
  const held = reserved.get(jobId) ?? 0;
  if (spent + held + estimate > limit) {
    throw new BudgetExceededError(
      `run budget of $${total.toFixed(2)} would be passed ($${spent.toFixed(4)} spent, $${(held + estimate).toFixed(4)} needed` +
        `${limit < total ? `, $${(total - limit).toFixed(2)} kept for checking claims` : ''}); PIPELINE_RUN_BUDGET_USD`);
  }
  reserved.set(jobId, held + estimate);
  return () => {
    const left = (reserved.get(jobId) ?? 0) - estimate;
    if (left > 1e-9) reserved.set(jobId, left);
    else reserved.delete(jobId);
  };
};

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
  const release = await reserveBudget(spec.purpose, estimateCost(requestedModel, prompt, spec.generationConfig?.maxOutputTokens));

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
  }).finally(release);
};
