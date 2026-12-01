import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { currentTraceIds, withSpan } from '../../shared/telemetry.js';
import { createLlmClient } from '../research/llmClient.js';
import { assertWithinBudget } from './modelGateway.js';
import { costOf, priceFor, priceVersionOf } from './modelPrices.js';
import { currentRun } from './runContext.js';

/**
 * Embeddings for hybrid retrieval (Phase 1), through the same budget,
 * cost ledger and tracing as every other model call.
 */

export const EMBEDDING_MODEL = process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2';
export const EMBEDDING_DIMENSIONS = 768;
const BATCH = 100;

const unit = (v: number[]) => {
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
};

/** One batch request; records one `model_calls` row. */
const embedBatch = (purpose: string, texts: string[], kind: 'document' | 'query'): Promise<number[][]> =>
  withSpan('embeddings', EMBEDDING_MODEL, {
    'gen_ai.provider.name': 'gcp.gemini', 'gen_ai.request.model': EMBEDDING_MODEL, 'leadflow.purpose': purpose, 'leadflow.inputs': texts.length,
  }, async (span) => {
    const run = currentRun();
    const promptVersion = `embed-${kind}-v1`;
    const started = Date.now();
    const { traceId, spanId } = currentTraceIds();
    let tokens = 0;
    let error: unknown = null;
    try {
      createLlmClient(); // the usual error when no key is configured
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents`, {
        method: 'POST',
        headers: { 'x-goog-api-key': env.GEMINI_API_KEY as string, 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${EMBEDDING_MODEL}`,
            content: { parts: [{ text }] },
            taskType: kind === 'document' ? 'RETRIEVAL_DOCUMENT' : 'RETRIEVAL_QUERY',
            outputDimensionality: EMBEDDING_DIMENSIONS,
          })),
        }),
        signal: AbortSignal.timeout(30000),
      });
      const body: any = await response.json().catch(() => ({}));
      // Same shape as the SDK's errors, so outage detection recognises the status.
      if (!response.ok) throw new Error(`[${response.status} ${response.statusText}] ${body?.error?.message ?? 'embedding request failed'}`);
      tokens = body?.usageMetadata?.promptTokenCount ?? 0;
      const values: number[][] = (body.embeddings ?? []).map((e: any) => e.values as number[]);
      if (values.length !== texts.length) throw new Error(`expected ${texts.length} embeddings, got ${values.length}`);
      return values.map(unit);
    } catch (err) {
      error = err;
      throw err;
    } finally {
      const price = priceFor(EMBEDDING_MODEL);
      const costUsd = error ? null : costOf({ inputTokens: tokens, outputTokens: 0, thoughtsTokens: 0, cachedTokens: 0, searchQueries: 0 }, price);
      span.setAttributes({ 'gen_ai.usage.input_tokens': tokens, ...(costUsd !== null ? { 'leadflow.cost_usd': costUsd } : {}) });
      run.calls?.push({ purpose, promptVersion, model: EMBEDDING_MODEL, ok: !error, inputTokens: tokens, outputTokens: 0, costUsd });
      await prisma.modelCall.create({
        data: {
          purpose, promptVersion, requestedModel: EMBEDDING_MODEL, model: error ? null : EMBEDDING_MODEL, ok: !error,
          error: error ? String((error as any)?.message || error).slice(0, 300) : null,
          inputTokens: tokens, outputTokens: 0, thoughtsTokens: 0, cachedTokens: 0, searchQueries: 0,
          costUsd, priceVersion: priceVersionOf(price), durationMs: Date.now() - started, traceId, spanId,
          jobId: run.jobId ?? null, runId: run.runId ?? null, stage: run.stage ?? null,
          leadId: run.leadId ?? null, companyId: run.companyId ?? null,
        },
      }).catch((err) => logger.warn(`Could not record embedding call: ${err?.message || err}`));
    }
  });

/** Unit-length vectors, one per text, in order. `document` for passages, `query` for searches. */
export const embed = async (purpose: string, texts: string[], kind: 'document' | 'query'): Promise<number[][]> => {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    await assertWithinBudget();
    out.push(...(await embedBatch(purpose, texts.slice(i, i + BATCH), kind)));
  }
  return out;
};
