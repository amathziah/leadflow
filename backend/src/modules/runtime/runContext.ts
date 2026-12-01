import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who a piece of work belongs to: the job, run (job + attempt), lead,
 * company and pipeline stage. Set by the runtime around each run and stage;
 * read by the model gateway so every model call is attributed and budgeted
 * without threading ids through every service.
 */
export interface RunContext {
  jobId?: string;
  runId?: string;
  leadId?: string;
  companyId?: string;
  stage?: string;
  /** Model calls made in the current stage, for its journal entry. */
  calls?: CallSummary[];
}

export interface CallSummary {
  purpose: string;
  promptVersion: string;
  model: string | null;
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

const storage = new AsyncLocalStorage<RunContext>();

export const currentRun = (): RunContext => storage.getStore() ?? {};

/** Run `fn` with `patch` added to the current context. */
export const withRunContext = <T>(patch: RunContext, fn: () => Promise<T>): Promise<T> =>
  storage.run({ ...currentRun(), ...patch }, fn);
