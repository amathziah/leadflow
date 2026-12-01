import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { currentTraceIds, withSpan } from '../../shared/telemetry.js';
import { withRunContext, type CallSummary } from './runContext.js';

/**
 * Per-stage journal for a pipeline job (Phase 0, G5).
 *
 * Before a stage runs, the journal is checked: if this job already completed
 * the stage on an earlier attempt, the stage is skipped and its recorded
 * output reused, so a retry (after a failure, an outage deferral or a lost
 * lease) resumes at the stage that did not finish instead of starting over.
 * Each completed stage records what produced it: the prompt and model
 * versions of its model calls, and their tokens and cost.
 *
 * Not yet atomic: a stage's own writes and its journal row are separate
 * transactions, so a crash between them re-runs that one stage. Stages are
 * written to be re-runnable (at-least-once delivery), so that costs a repeat,
 * not a corruption.
 */

export interface StepKey {
  jobId: string;
  attempt: number;
  runId: string;
  leadId?: string | null;
  companyId?: string | null;
}

export interface StepUsage {
  modelCalls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** null when any call had no known price. */
  costUsd: number | null;
  uncostedCalls: number;
}

export interface StepOutcome {
  /** True when the stage was skipped because an earlier attempt completed it. */
  resumed: boolean;
  /** The attempt that produced `details`. */
  attempt: number;
  details: Record<string, unknown>;
  usage: StepUsage | null;
  versions: Record<string, unknown> | null;
}

export const summarizeCalls = (calls: CallSummary[]): StepUsage => {
  const uncosted = calls.filter((c) => c.ok && c.costUsd === null).length;
  return {
    modelCalls: calls.length,
    failedCalls: calls.filter((c) => !c.ok).length,
    inputTokens: calls.reduce((n, c) => n + c.inputTokens, 0),
    outputTokens: calls.reduce((n, c) => n + c.outputTokens, 0),
    costUsd: uncosted ? null : Math.round(calls.reduce((n, c) => n + (c.costUsd ?? 0), 0) * 1e8) / 1e8,
    uncostedCalls: uncosted,
  };
};

/** Prompt and model versions behind a stage's output, e.g. { prompts: { draft: 'outreach-v3' }, models: ['gemini-3.8-flash'] }. */
export const versionsOf = (calls: CallSummary[]) => ({
  prompts: Object.fromEntries(calls.map((c) => [c.purpose, c.promptVersion])),
  models: [...new Set(calls.map((c) => c.model).filter(Boolean))],
});

const asJson = (value: unknown) => (value === null || value === undefined ? Prisma.JsonNull : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue));

/**
 * Run one stage of a job through the journal. `onStart` runs only when the
 * stage actually runs (not when it is resumed).
 */
export const runJournaledStep = async <T>(
  key: StepKey,
  stage: string,
  action: () => Promise<T>,
  describe: (result: T) => Record<string, unknown>,
  onStart: () => Promise<void> = async () => {}
): Promise<StepOutcome> => {
  const done = await prisma.stepJournal.findUnique({ where: { jobId_stage: { jobId: key.jobId, stage } } });
  if (done?.status === 'COMPLETED') {
    return {
      resumed: true,
      attempt: done.attempt,
      details: (done.output as Record<string, unknown>) ?? {},
      usage: (done.usage as unknown as StepUsage) ?? null,
      versions: (done.versions as Record<string, unknown>) ?? null,
    };
  }

  const base = { attempt: key.attempt, runId: key.runId, leadId: key.leadId ?? null, companyId: key.companyId ?? null };
  await prisma.stepJournal.upsert({
    where: { jobId_stage: { jobId: key.jobId, stage } },
    create: { jobId: key.jobId, stage, status: 'RUNNING', ...base },
    update: { status: 'RUNNING', error: null, startedAt: new Date(), finishedAt: null, ...base },
  });
  await onStart();

  const calls: CallSummary[] = [];
  try {
    const outcome = await withSpan('invoke_agent', stage, { 'gen_ai.agent.name': stage, 'leadflow.job_id': key.jobId, 'leadflow.attempt': key.attempt }, async (span) =>
      withRunContext({ stage, calls }, async () => {
        const details = describe(await action());
        const usage = summarizeCalls(calls);
        const versions = versionsOf(calls);
        if (typeof details.generatedBy === 'string') span.setAttribute('leadflow.generated_by', details.generatedBy);
        if (typeof details.fallbackReason === 'string') span.setAttribute('leadflow.fallback_reason', details.fallbackReason.slice(0, 200));
        await prisma.stepJournal.update({
          where: { jobId_stage: { jobId: key.jobId, stage } },
          data: { status: 'COMPLETED', output: asJson(details), usage: asJson(usage), versions: asJson(versions), traceId: currentTraceIds().traceId, finishedAt: new Date() },
        });
        return { resumed: false, attempt: key.attempt, details, usage, versions };
      })
    );
    return outcome;
  } catch (err: any) {
    await prisma.stepJournal.update({
      where: { jobId_stage: { jobId: key.jobId, stage } },
      data: { status: 'FAILED', error: String(err?.message || err).slice(0, 500), usage: asJson(summarizeCalls(calls)), finishedAt: new Date() },
    }).catch(() => {});
    throw err;
  }
};
