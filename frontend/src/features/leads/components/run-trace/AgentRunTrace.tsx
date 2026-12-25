import {
  dateTime,
  jobNote,
  provenance,
  runCostText,
  runOutcome,
  seconds,
  totalMs,
  usageLine,
  type RunView,
  type StageDetails,
} from '@/features/leads/components/run-trace/runTrace';

/**
 * Run details for the lead dossier: the history of all runs, how evidence was
 * gathered, and the fact-check of a draft. Stage results (checks, score,
 * research, draft) are shown once, in the dossier's stage tabs.
 */

/** Every run, newest first: when, outcome and duration. Expand for stage timings. */
export function RunHistory({ runs }: { runs: RunView[] }) {
  if (!runs.length) return null;
  return (
    <ol className="lr-history-list">
      {runs.map((run, index) => (
        <li key={run.id}>
          <details open={index === 0}>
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
  } else if (details.evidenceMode === 'none') {
    rows.push(['Signals', `None${details.noEvidenceReason ? `: ${details.noEvidenceReason}` : ': no stored page to quote from'}`]);
  } else if (details.evidenceMode) {
    // Runs from before signals had to be quoted.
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
  const removed = Array.isArray(details.removedClaims) ? (details.removedClaims as string[]) : [];
  if (!verdicts && !details.verifierError && !flagged.length && !removed.length) return null;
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
      {details.rewrites === 1 && <p className="agent-trace-factcheck">Rewritten once after the first check found a problem.</p>}
      {removed.length > 0 && (
        <ul className="agent-trace-detail-list">
          {removed.map((text) => <li key={text}><span><strong>Removed, not supported: {text}</strong></span></li>)}
        </ul>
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
