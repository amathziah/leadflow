import { AlertCircle, Ban, CheckCircle2, Circle, Clock3, History, Loader2, MinusCircle } from 'lucide-react';
import {
  PIPELINE_STAGES,
  dateTime,
  isActive,
  jobNote,
  provenance,
  runCostText,
  runOutcome,
  seconds,
  stageOf,
  stepState,
  stoppedAtQualification,
  totalMs,
  usageLine,
  type RunView,
  type StageDetails,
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
        <span className="li-kicker">Latest run · {dateTime(run.startedAt)}{runCostText(run) ? ` · ${runCostText(run)}` : ''}</span>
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
      {jobNote(run) && <p className="agent-trace-job-note">{jobNote(run)}</p>}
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
                <small>{index === 0 ? 'Latest · ' : ''}{totalMs(run) ? seconds(totalMs(run)) : run.job?.status || ''}{runCostText(run) ? ` · ${runCostText(run)}` : ''}</small>
              </summary>
              <ul className="lr-history-stages">
                {run.stages.map((stage) => (
                  <li key={stage.stage}>
                    <span>{stage.stage}</span>
                    <small>
                      {stage.details.resumedFromAttempt
                        ? `Reused from attempt ${String(stage.details.resumedFromAttempt)}`
                        : `${stage.status === 'COMPLETED' ? 'Completed' : stage.status === 'FAILED' ? 'Failed' : 'Running'} · ${seconds(stage.durationMs)} · ${provenance(stage.details)}`}
                      {usageLine(stage.details) ? ` · ${usageLine(stage.details)}` : ''}
                    </small>
                  </li>
                ))}
                {!run.stages.length && <li><span>No stage events recorded</span><small>{run.job?.status}</small></li>}
                {jobNote(run) && <li><span>Queue</span><small>{jobNote(run)}</small></li>}
              </ul>
            </details>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** How the signal stage gathered evidence: crawl, news search, excerpts and checked quotes. */
export function SignalCollection({ details }: { details?: StageDetails }) {
  if (!details) return null;
  const collection = details.collection as { website?: any; news?: any } | undefined;
  const website = collection?.website;
  const news = collection?.news;
  const from = details.excerptsFrom as { website: number; news: number } | undefined;
  const refused = Array.isArray(details.refusedSignals) ? details.refusedSignals.length : 0;
  const rows: Array<[string, string]> = [];
  if (website) {
    rows.push(['Company website', website.error
      ? `Crawl failed: ${website.error}`
      : [`${website.fetched} fetched`, `${website.stored} new or changed`, `${website.unchanged} unchanged${website.notModified ? ` (${website.notModified} answered "not modified")` : ''}`,
          website.rendered ? `${website.rendered} rendered in a browser` : '', website.retired ? `${website.retired} gone, retired` : '', website.skipped ? `${website.skipped} skipped` : '']
        .filter(Boolean).join(' · ')]);
  }
  if (news) {
    rows.push([`News search (${news.provider})`, news.error
      ? `Failed: ${news.error}`
      : news.unavailable
      ? `Not run: ${news.unavailable}`
      : [`${news.hits} articles proposed`, `${news.stored} stored`, news.offTopic ? `${news.offTopic} not about this company` : '', news.skipped ? `${news.skipped} skipped` : ''].filter(Boolean).join(' · ')]);
  }
  // Runs recorded before the trace kept `collection` cannot say whether they crawled.
  if (!collection && from && details.evidenceMode === 'evidence') rows.push(['Evidence', 'Stored pages were less than 7 days old; not re-crawled this run.']);
  if (details.evidenceMode === 'evidence') {
    rows.push(['Excerpts shown to the model', `${details.excerptsShown ?? 0}${from ? ` (${from.website} from the company's site, ${from.news} from news)` : ''}`]);
    rows.push(['Signals', `${details.evidencedSignals ?? 0} quoted word for word from a stored page${refused ? ` · ${refused} refused (quote not found)` : ''}`]);
  } else if (details.evidenceMode) {
    rows.push(['Signals', `${details.signalCount ?? 0} from model memory, unverified${details.noEvidenceReason ? `: no stored evidence (${details.noEvidenceReason})` : ''}`]);
  }
  if (!rows.length) return null;
  return (
    <details className="agent-trace-raw-tools">
      <summary>How the evidence was gathered</summary>
      <ul className="agent-trace-detail-list">
        {rows.map(([label, text]) => <li key={label}><span><strong>{label}</strong><span>{text}</span></span></li>)}
      </ul>
    </details>
  );
}

/** The claim verifier's verdicts on a draft. */
export function DraftFactCheck({ details }: { details?: StageDetails }) {
  if (!details) return null;
  const verdicts = details.claimVerdicts as { claims: number; supported: number; unsupported: number; contradicted: number; unchecked: number } | undefined;
  const flagged = Array.isArray(details.flaggedClaims) ? (details.flaggedClaims as Array<{ verdict: string; text: string; reason?: string }>) : [];
  if (!verdicts && !details.verifierError && !flagged.length) return null;
  return (
    <>
      {verdicts && (
        <p className="agent-trace-factcheck">
          Fact-check: {verdicts.supported} of {verdicts.claims} claim{verdicts.claims === 1 ? '' : 's'} supported by the cited sources
          {verdicts.unsupported ? ` · ${verdicts.unsupported} unsupported` : ''}
          {verdicts.contradicted ? ` · ${verdicts.contradicted} contradicted` : ''}
          {verdicts.unchecked ? ` · ${verdicts.unchecked} not checked` : ''}
        </p>
      )}
      {typeof details.verifierError === 'string' && <p className="agent-trace-fallback">Fact-check unavailable: {details.verifierError}</p>}
      {flagged.length > 0 && (
        <ul className="agent-trace-detail-list">
          {flagged.map((claim, index) => (
            <li key={index}><span><strong>{claim.verdict === 'CONTRADICTED' ? 'Contradicted' : 'Unsupported'}: {claim.text}</strong><span>{claim.reason}</span></span></li>
          ))}
        </ul>
      )}
    </>
  );
}
