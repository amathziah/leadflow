import type { AgentPipelineRunItem, AgentStageTraceItem } from '@/shared/api';

/** Pipeline run helpers shared by the lead dossier's run views. */

export interface StageDetails {
  generatedBy?: 'llm' | 'fallback' | 'not_needed';
  model?: string;
  fallbackReason?: string;
  error?: string;
  durationMs?: number;
  qualified?: boolean;
  disqualificationReasons?: string[];
  checks?: Record<string, { passed: boolean; reason: string; label?: string; kind?: string; state?: string; points?: number; field?: string; value?: string | null; estimatedBy?: string }>;
  outcome?: string;
  /** The imported data alone ruled the lead out, so nothing was enriched. */
  excludedByImport?: boolean;
  /** After scoring: go on to research, or set the lead aside. */
  route?: 'research' | 'park';
  cutoff?: number;
  /** Why no draft was written. */
  exit?: 'NOT_ENOUGH_FACTS' | 'DO_NOT_CONTACT' | 'BUDGET_SPENT';
  exitReason?: string;
  /** Why the draft cannot be approved as written. */
  holdReason?: string;
  [key: string]: unknown;
}

export const PIPELINE_STAGES = [
  { key: 'Company enrichment', label: 'Enrichment' },
  { key: 'ICP qualification', label: 'Qualification' },
  { key: 'Market signal detection', label: 'Signals' },
  { key: 'Lead scoring', label: 'Scoring' },
  { key: 'Research synthesis', label: 'Research' },
  { key: 'Outreach drafting', label: 'Draft' },
] as const;

export type StageKey = (typeof PIPELINE_STAGES)[number]['key'];

export type StageView = {
  stage: string;
  startedAt?: string;
  finishedAt: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  durationMs?: number;
  details: StageDetails;
};

export type RunView = {
  id: string;
  attempt: number;
  job?: AgentPipelineRunItem;
  stages: StageView[];
  startedAt?: string;
};

export type StepState = 'done' | 'failed' | 'rejected' | 'running' | 'skipped' | 'pending';

export const dateTime = (value?: string | null) => {
  if (!value) return 'time unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'time unavailable' : date.toLocaleString();
};

export const shortTime = (value?: string | null) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

export const seconds = (ms?: number) => (ms === undefined ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** Groups AGENT_STAGE events into runs (newest first), one entry per stage. */
export const buildRunViews = (events: AgentStageTraceItem[], jobs: AgentPipelineRunItem[]): RunView[] => {
  const runs = new Map<string, RunView>();
  const byRunAndStage = new Map<string, AgentStageTraceItem[]>();
  for (const event of events) {
    const runId = event.metadata?.runId;
    const stage = event.metadata?.stage;
    if (!runId || !stage) continue;
    const entries = byRunAndStage.get(`${runId}\u0000${stage}`) || [];
    entries.push(event);
    byRunAndStage.set(`${runId}\u0000${stage}`, entries);
  }

  for (const [key, entries] of byRunAndStage) {
    entries.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    const [runId, stage] = key.split('\u0000');
    const [jobId, attemptValue] = runId.split(':');
    const view = runs.get(runId) || { id: runId, attempt: Number(attemptValue) || 1, job: jobs.find((job) => job.id === jobId), stages: [] };
    const started = entries.find((entry) => entry.metadata.status === 'RUNNING');
    // Prefer the execution itself over a later "reused" record of it (a
    // shutdown hand-back keeps the attempt number, so both share a run).
    const terminal =
      [...entries].reverse().find((entry) => entry.metadata.status !== 'RUNNING' && !entry.metadata.resumedFromAttempt) ??
      [...entries].reverse().find((entry) => entry.metadata.status !== 'RUNNING');
    const last = terminal || entries[entries.length - 1];
    view.stages.push({
      stage,
      startedAt: started?.timestamp,
      finishedAt: last.timestamp,
      status: (last.metadata.status || 'RUNNING') as StageView['status'],
      durationMs: last.metadata.durationMs,
      details: last.metadata,
    });
    runs.set(runId, view);
  }

  for (const job of jobs) {
    if (![...runs.keys()].some((runId) => runId === job.id || runId.startsWith(`${job.id}:`))) {
      runs.set(job.id, { id: job.id, attempt: job.attempts, job, stages: [] });
    }
  }

  const order = (name: string) => PIPELINE_STAGES.findIndex((s) => s.key === name);
  return [...runs.values()]
    .map((run) => {
      run.stages.sort((a, b) => order(a.stage) - order(b.stage));
      run.startedAt = run.stages[0]?.startedAt || run.job?.createdAt;
      return run;
    })
    .sort((a, b) => new Date(b.startedAt || 0).getTime() - new Date(a.startedAt || 0).getTime());
};

export const stageOf = (run: RunView | undefined, key: string) => run?.stages.find((s) => s.stage === key);

export const isActive = (run: RunView) => ['WAITING', 'ACTIVE'].includes(run.job?.status || '') || run.stages.some((s) => s.status === 'RUNNING');

/** Whether this run's qualification stage rejected the lead. */
export const stoppedAtQualification = (run?: RunView) => stageOf(run, 'ICP qualification')?.details.qualified === false;

export const stepState = (run: RunView, key: string): StepState => {
  const stage = stageOf(run, key);
  if (stage?.status === 'FAILED') return 'failed';
  if (stage?.status === 'RUNNING') return 'running';
  if (stage?.status === 'COMPLETED') {
    if (key === 'ICP qualification' && stage.details.qualified === false) return 'rejected';
    // Enrichment that was not needed, or a draft that could not be written.
    return stage.details.excludedByImport || stage.details.exit ? 'skipped' : 'done';
  }
  if (isActive(run)) return 'pending';
  return 'skipped';
};

/** One-sentence outcome of a run. */
export const runOutcome = (run: RunView): string => {
  if (isActive(run)) {
    const current = run.stages.find((s) => s.status === 'RUNNING');
    return current ? `Running: ${current.stage}…` : 'Queued, waiting for a worker…';
  }
  const failed = run.stages.find((s) => s.status === 'FAILED');
  if (failed) return `Failed at ${failed.stage}${failed.details.error ? `: ${failed.details.error}` : ''}`;
  const qualification = stageOf(run, 'ICP qualification')?.details;
  if (qualification?.outcome === 'FIT_REVIEW' && qualification.qualified === false) {
    return `Needs your fit review: ${(qualification.reviewReasons as string[] | undefined)?.[0] ?? 'a must-have rule has no data'}`;
  }
  // Runs from before enrichment came first re-checked the rules inside it.
  const recheck = stageOf(run, 'Company enrichment')?.details.recheck as { outcome?: string; reviewReasons?: string[]; disqualificationReasons?: string[] } | undefined;
  if (recheck && recheck.outcome !== 'QUALIFIED') {
    return recheck.outcome === 'FIT_REVIEW'
      ? `Enriched, still missing data: needs your fit review${recheck.reviewReasons?.[0] ? ` (${recheck.reviewReasons[0]})` : ''}`
      : `Disqualified after enrichment${recheck.disqualificationReasons?.[0] ? `: ${recheck.disqualificationReasons[0]}` : ''}`;
  }
  if (stoppedAtQualification(run)) {
    const reason = stageOf(run, 'ICP qualification')?.details.disqualificationReasons?.[0];
    return `Disqualified at ICP qualification${reason ? `: ${reason}` : ''}`;
  }
  const scored = stageOf(run, 'Lead scoring')?.details;
  if (scored?.route === 'park') return `Parked: scored ${String(scored.totalScore ?? '')}, below your cutoff of ${scored.cutoff}`;
  const draft = stageOf(run, 'Outreach drafting')?.details;
  if (draft?.exit === 'NOT_ENOUGH_FACTS') return 'No draft: not enough confirmed facts';
  if (draft?.exit === 'BUDGET_SPENT') return 'No draft: this run spent its model budget. The facts are kept';
  if (draft?.exit === 'DO_NOT_CONTACT') return 'No draft: the contact is on the do-not-contact list';
  if (draft?.holdReason) return 'Draft written, but held by the fact check';
  if (draft) return 'Draft written and fact-checked';
  const done = run.stages.filter((s) => s.status === 'COMPLETED').length;
  if (run.job?.status === 'DLQ') return `Failed after ${run.job.attempts} attempts${run.job.lastError ? `: ${run.job.lastError}` : ''}`;
  return done ? `Completed ${done} of 6 stages` : 'No stages recorded';
};

export const totalMs = (run: RunView) => run.stages.reduce((sum, s) => sum + (s.durationMs || 0), 0);

export const provenance = (details: StageDetails) =>
  details.generatedBy === 'llm' ? 'Model' : details.generatedBy === 'fallback' ? 'Fallback' : details.generatedBy === 'not_needed' ? 'No model call' : 'Rules';

const timeOnly = (value?: string | null) => (value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

/** A note on the run's queue state (paused, retrying, out of budget, given up), if it has one. */
export const jobNote = (run: RunView): string | null => {
  const job = run.job;
  if (!job) return null;
  const when = job.scheduledAt ? `at ${timeOnly(job.scheduledAt)}` : 'soon';
  if (job.status === 'WAITING' && (job.deferrals ?? 0) > 0) {
    return `Paused: the model API or network was unavailable. Retrying ${when}, for as long as it takes; no attempt is used.`;
  }
  if (job.status === 'WAITING' && job.attempts > 0) return `Attempt ${job.attempts} failed; retrying ${when}.`;
  if (job.status === 'DLQ' && /over budget/i.test(job.lastError ?? '')) return 'Stopped: the run spent its model budget (PIPELINE_RUN_BUDGET_USD).';
  if (job.status === 'DLQ') return 'Gave up after its retries; it will not run again unless re-queued.';
  if (job.lastError && /Released by worker .* on shutdown/.test(job.lastError)) {
    return 'The server restarted during this run; the job was handed back and resumed from its step journal.';
  }
  return null;
};

const usd = (v: number) => (v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`);

type Usage = { modelCalls?: number; inputTokens?: number; outputTokens?: number; costUsd?: number | null };

/** A stage's model calls, tokens and cost, as recorded by the model gateway. */
export const usageLine = (details: StageDetails): string | null => {
  const usage = details.usage as Usage | undefined;
  if (details.resumedFromAttempt || !usage?.modelCalls) return null;
  const cost = typeof usage.costUsd === 'number' ? usd(usage.costUsd) : 'cost unknown (no price for the model)';
  return `${usage.modelCalls} model call${usage.modelCalls === 1 ? '' : 's'} · ${(usage.inputTokens ?? 0).toLocaleString()} in / ${(usage.outputTokens ?? 0).toLocaleString()} out tokens · ${cost}`;
};

/** What a run's own stages cost (resumed stages were paid for by an earlier attempt); null if any cost is unknown. */
const runCost = (run: RunView): { calls: number; cost: number } | null => {
  const usages = run.stages
    .filter((s) => !s.details.resumedFromAttempt)
    .map((s) => s.details.usage as Usage | undefined)
    .filter((u): u is Usage => Boolean(u?.modelCalls));
  if (!usages.length || usages.some((u) => typeof u.costUsd !== 'number')) return null;
  return { calls: usages.reduce((n, u) => n + (u.modelCalls ?? 0), 0), cost: usages.reduce((n, u) => n + (u.costUsd as number), 0) };
};

export const runCostText = (run: RunView) => {
  const c = runCost(run);
  return c ? `${c.calls} model call${c.calls === 1 ? '' : 's'}, ${usd(c.cost)}` : '';
};

/** Prompt and model versions a stage ran with, if recorded. */
export const versionsLine = (details: StageDetails): string | null => {
  const versions = details.versions as { prompts?: Record<string, string>; models?: string[] } | undefined;
  if (!versions?.prompts || !Object.keys(versions.prompts).length) return null;
  return `Prompts ${Object.entries(versions.prompts).map(([k, v]) => `${k} ${v}`).join(' · ')}${versions.models?.length ? ` · ${versions.models.join(', ')}` : ''}`;
};
