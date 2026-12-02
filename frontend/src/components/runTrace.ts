import type { AgentPipelineRunItem, AgentStageTraceItem } from '../services/api';

/** Pipeline run helpers shared by the lead dossier's run views. */

export interface StageDetails {
  generatedBy?: 'llm' | 'fallback' | 'not_needed';
  model?: string;
  fallbackReason?: string;
  error?: string;
  durationMs?: number;
  qualified?: boolean;
  disqualificationReasons?: string[];
  checks?: Record<string, { passed: boolean; reason: string }>;
  [key: string]: unknown;
}

export const PIPELINE_STAGES = [
  { key: 'ICP qualification', label: 'Qualification' },
  { key: 'Company enrichment', label: 'Enrichment' },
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
    const terminal = [...entries].reverse().find((entry) => entry.metadata.status !== 'RUNNING');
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
  if (stage?.status === 'COMPLETED') return key === 'ICP qualification' && stage.details.qualified === false ? 'rejected' : 'done';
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
  if (stoppedAtQualification(run)) {
    const reason = stageOf(run, 'ICP qualification')?.details.disqualificationReasons?.[0];
    return `Disqualified at ICP qualification${reason ? `: ${reason}` : ''}`;
  }
  const done = run.stages.filter((s) => s.status === 'COMPLETED').length;
  if (done === PIPELINE_STAGES.length) return 'Completed all 6 stages';
  if (run.job?.status === 'DLQ') return `Failed after ${run.job.attempts} attempts${run.job.lastError ? `: ${run.job.lastError}` : ''}`;
  return done ? `Completed ${done} of 6 stages` : 'No stages recorded';
};

export const totalMs = (run: RunView) => run.stages.reduce((sum, s) => sum + (s.durationMs || 0), 0);

export const provenance = (details: StageDetails) =>
  details.generatedBy === 'llm' ? 'Model' : details.generatedBy === 'fallback' ? 'Fallback' : details.generatedBy === 'not_needed' ? 'No model call' : 'Rules';
