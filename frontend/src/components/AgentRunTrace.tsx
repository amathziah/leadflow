import { AlertCircle, Ban, CheckCircle2, Circle, Clock3, History, Loader2, MinusCircle } from 'lucide-react';
import {
  PIPELINE_STAGES,
  dateTime,
  isActive,
  provenance,
  runOutcome,
  seconds,
  stageOf,
  stepState,
  stoppedAtQualification,
  totalMs,
  type RunView,
  type StepState,
} from './runTrace';

/**
 * The lead dossier's run views: a one-line summary of the latest run and a
 * compact history of all runs. Stage results (checks, score, research, draft)
 * are shown once, in the dossier's stage sections; these only show what ran,
 * when and how.
 */

const STEP_ICON: Record<StepState, typeof Circle> = {
  done: CheckCircle2, failed: AlertCircle, rejected: Ban, running: Loader2, skipped: MinusCircle, pending: Circle,
};
const STEP_TEXT: Record<StepState, string> = {
  done: 'Done', failed: 'Failed', rejected: 'Not a fit', running: 'Running', skipped: 'Not run', pending: 'Waiting',
};


/** The latest run: its outcome and a step per pipeline stage. */
export function LatestRunSummary({ run }: { run?: RunView }) {
  if (!run) {
    return (
      <section className="lr-summary is-empty">
        <Clock3 size={16} />
        <span>No pipeline run yet. Run the pipeline to qualify, research and draft for this lead.</span>
      </section>
    );
  }
  const outcome = runOutcome(run);
  const tone = run.stages.some((s) => s.status === 'FAILED') ? 'is-failed' : stoppedAtQualification(run) ? 'is-rejected' : isActive(run) ? 'is-running' : 'is-done';
  return (
    <section className={`lr-summary ${tone}`} aria-label="Latest pipeline run">
      <header className="lr-summary-head">
        <span className="li-kicker">Latest run · {dateTime(run.startedAt)}</span>
        <strong>{outcome}</strong>
      </header>
      <ol className="lr-steps">
        {PIPELINE_STAGES.map(({ key, label }, index) => {
          const state = stepState(run, key);
          const stage = stageOf(run, key);
          const Icon = STEP_ICON[state];
          return (
            <li key={key} className={`lr-step is-${state}`} title={stage?.details.fallbackReason ? `Fallback: ${stage.details.fallbackReason}` : undefined}>
              <span className="lr-step-icon"><Icon size={14} className={state === 'running' ? 'animate-spin' : undefined} /></span>
              <span className="lr-step-label">{index + 1}. {label}</span>
              <small>{stage && stage.status !== 'RUNNING' ? `${seconds(stage.durationMs)} · ${provenance(stage.details)}` : STEP_TEXT[state]}</small>
            </li>
          );
        })}
      </ol>
      {run.stages.filter((s) => s.details.fallbackReason).map((s) => (
        <p className="agent-trace-fallback" key={s.stage}>{s.stage} used its fallback: {s.details.fallbackReason}</p>
      ))}
    </section>
  );
}

/** Every run, newest first: when, outcome and duration. Expand for stage timings. */
export function RunHistory({ runs }: { runs: RunView[] }) {
  if (!runs.length) return null;
  return (
    <details className="li-dossier-card lr-history">
      <summary>
        <span className="li-section-icon"><History size={16} /></span>
        <span className="li-section-copy"><h3>Run history</h3><p>Every pipeline run for this lead, newest first.</p></span>
        <span className="li-section-meta li-status-pill">{runs.length} run{runs.length === 1 ? '' : 's'}</span>
      </summary>
      <ol className="lr-history-list">
        {runs.map((run, index) => (
          <li key={run.id}>
            <details>
              <summary>
                <time>{dateTime(run.startedAt)}</time>
                <span>{runOutcome(run)}</span>
                <small>{index === 0 ? 'Latest · ' : ''}{totalMs(run) ? seconds(totalMs(run)) : run.job?.status || ''}</small>
              </summary>
              <ul className="lr-history-stages">
                {run.stages.map((stage) => (
                  <li key={stage.stage}>
                    <span>{stage.stage}</span>
                    <small>{stage.status === 'COMPLETED' ? 'Completed' : stage.status === 'FAILED' ? 'Failed' : 'Running'} · {seconds(stage.durationMs)} · {provenance(stage.details)}</small>
                  </li>
                ))}
                {!run.stages.length && <li><span>No stage events recorded</span><small>{run.job?.status}</small></li>}
              </ul>
            </details>
          </li>
        ))}
      </ol>
    </details>
  );
}
