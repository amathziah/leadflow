import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Wrench,
} from 'lucide-react';
import type {
  AgentPipelineRunItem,
  AgentStageTraceItem,
  CompanySignalItem,
  LeadScoreItem,
  OutreachMessageItem,
  ResearchDossierItem,
} from '../services/api';
import Panel from './ui/Panel';

type EnrichmentItem = {
  field: string;
  value: any;
  source: string;
  confidence: number;
  createdAt: string;
};

type Props = {
  events: AgentStageTraceItem[];
  runs: AgentPipelineRunItem[];
  qualification: { timestamp: string; metadata: any } | null;
  enrichment: EnrichmentItem[];
  signals: CompanySignalItem[];
  research: ResearchDossierItem | null;
  score: { scoredAt?: string; explanation: LeadScoreItem[] };
  outreach: OutreachMessageItem[];
};

type StageView = {
  stage: string;
  startedAt?: string;
  finishedAt: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  durationMs?: number;
  details: Record<string, any>;
};

type RunView = {
  id: string;
  attempt: number;
  job?: AgentPipelineRunItem;
  stages: StageView[];
};

/** The pipeline's stages, in the order they run (queueService.ts). */
const PIPELINE: Array<{ stage: string; label: string }> = [
  { stage: 'ICP qualification', label: 'Qualify' },
  { stage: 'Company enrichment', label: 'Enrich' },
  { stage: 'Market signal detection', label: 'Evidence' },
  { stage: 'Lead scoring', label: 'Score' },
  { stage: 'Research synthesis', label: 'Research' },
  { stage: 'Outreach drafting', label: 'Draft' },
];
const stageOrder = (stage: string) => {
  const i = PIPELINE.findIndex((p) => p.stage === stage);
  return i === -1 ? PIPELINE.length : i;
};

type StripState = 'done' | 'reused' | 'failed' | 'running' | 'skipped' | 'pending' | 'not-reached';
const STRIP_LABELS: Record<StripState, string> = {
  done: 'Done', reused: 'Reused', failed: 'Failed', running: 'Running', skipped: 'Skipped', pending: 'Waiting', 'not-reached': 'Not reached',
};

/** Each pipeline stage's state in one run, including stages it never started. */
const stripFor = (run: RunView): Array<{ label: string; state: StripState }> => {
  const qualification = run.stages.find((s) => s.stage === 'ICP qualification');
  const disqualified = qualification?.status === 'COMPLETED' && qualification.details.qualified === false;
  const jobOpen = run.job && ['WAITING', 'ACTIVE'].includes(run.job.status);
  return PIPELINE.map(({ stage, label }) => {
    const seen = run.stages.find((s) => s.stage === stage);
    if (seen) return { label, state: seen.status === 'COMPLETED' ? (seen.details.resumedFromAttempt ? 'reused' : 'done') : seen.status === 'FAILED' ? 'failed' : jobOpen ? 'running' : 'failed' };
    if (disqualified) return { label, state: 'skipped' };
    return { label, state: jobOpen ? 'pending' : 'not-reached' };
  });
};

const duration = (ms?: number) => {
  if (ms === undefined || ms === null) return '';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
};

const timeOnly = (value?: string | null) => (value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

/** The queue state of a run, in words. */
const jobState = (run: RunView): { label: string; note?: string } => {
  const job = run.job;
  if (!job) return { label: run.stages.some((stage) => stage.status === 'FAILED') ? 'FAILED' : 'RECORDED' };
  if (job.status === 'WAITING' && (job.deferrals ?? 0) > 0) {
    return { label: 'WAITING', note: `Paused: the model API or network was unavailable. Retrying ${job.scheduledAt ? `at ${timeOnly(job.scheduledAt)}` : 'soon'} (pause ${job.deferrals} of 10); no attempt is used.` };
  }
  if (job.status === 'WAITING' && job.attempts > 0) {
    return { label: 'WAITING', note: `Attempt ${job.attempts} failed; retrying ${job.scheduledAt ? `at ${timeOnly(job.scheduledAt)}` : 'soon'}.` };
  }
  if (job.status === 'WAITING') return { label: 'QUEUED' };
  if (job.status === 'ACTIVE') return { label: 'RUNNING' };
  if (job.status === 'DLQ' && /over budget/i.test(job.lastError ?? '')) return { label: 'STOPPED', note: 'Stopped: the run spent its model budget (PIPELINE_RUN_BUDGET_USD).' };
  if (job.status === 'DLQ') return { label: 'FAILED', note: 'Gave up after its retries; it will not run again unless re-queued.' };
  return { label: job.status };
};

const usd = (v: number) => (v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`);

/** A stage's model calls, tokens and cost, as recorded by the model gateway. */
const usageLine = (usage: any): string | null => {
  if (!usage || !usage.modelCalls) return null;
  const cost = usage.costUsd === null || usage.costUsd === undefined ? 'cost unknown (no price for the model)' : usd(usage.costUsd);
  return `${usage.modelCalls} model call${usage.modelCalls === 1 ? '' : 's'} · ${(usage.inputTokens ?? 0).toLocaleString()} in / ${(usage.outputTokens ?? 0).toLocaleString()} out tokens · ${cost}`;
};

/** What a run's own stages cost (resumed stages were paid for by an earlier attempt); null if any cost is unknown. */
const runCost = (run: RunView): { calls: number; cost: number } | null => {
  const usages = run.stages.filter((s) => !s.details.resumedFromAttempt).map((s) => s.details.usage).filter((u) => u && u.modelCalls);
  if (!usages.length || usages.some((u) => typeof u.costUsd !== 'number')) return null;
  return { calls: usages.reduce((n, u) => n + u.modelCalls, 0), cost: usages.reduce((n, u) => n + u.costUsd, 0) };
};

const dateTime = (value?: string | null) => {
  if (!value) return 'Time unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Time unavailable' : date.toLocaleString();
};

const safeExternalUrl = (value?: string | null) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

const runViews = (events: AgentStageTraceItem[], jobs: AgentPipelineRunItem[]): RunView[] => {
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
    const view = runs.get(runId) || {
      id: runId,
      attempt: Number(attemptValue) || 1,
      job: jobs.find((job) => job.id === jobId),
      stages: [],
    };
    const started = entries.find((entry) => entry.metadata.status === 'RUNNING');
    // Prefer the execution itself over a later "reused" record of it (a
    // shutdown hand-back keeps the attempt number, so both share a run).
    const terminal =
      [...entries].reverse().find((entry) => entry.metadata.status !== 'RUNNING' && !entry.metadata.resumedFromAttempt) ??
      [...entries].reverse().find((entry) => entry.metadata.status !== 'RUNNING');
    const last = terminal || entries[entries.length - 1];
    const status = (last.metadata.status || (view.job?.status === 'DLQ' ? 'FAILED' : 'RUNNING')) as StageView['status'];
    view.stages.push({
      stage,
      startedAt: started?.timestamp,
      finishedAt: last.timestamp,
      status,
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

  for (const run of runs.values()) run.stages.sort((a, b) => stageOrder(a.stage) - stageOrder(b.stage));

  return [...runs.values()].sort((a, b) => {
    const aTime = a.job?.createdAt || a.stages[0]?.startedAt || '';
    const bTime = b.job?.createdAt || b.stages[0]?.startedAt || '';
    return new Date(bTime).getTime() - new Date(aTime).getTime();
  });
};

function StageDetails({ stage, details }: { stage: string; details: Record<string, any> }) {
  if (stage === 'ICP qualification' && details.checks) {
    return (
      <ul className="agent-trace-checks">
        {Object.entries(details.checks).map(([key, check]: [string, any]) => (
          <li key={key}>
            <span className="agent-trace-check-state">{check.passed ? 'Passed' : 'Failed'}</span>
            <span><strong>{key.replace(/([A-Z])/g, ' $1').replace(/^./, (c: string) => c.toUpperCase())}</strong><small>{check.reason}</small></span>
          </li>
        ))}
      </ul>
    );
  }

  if (stage === 'Company enrichment' && Array.isArray(details.fieldsUpdated)) {
    return details.fieldsUpdated.length ? (
      <ul className="agent-trace-detail-list">
        {details.fieldsUpdated.map((item: any, index: number) => (
          <li key={`${item.field}-${index}`}><strong>{item.field}</strong><span>{item.source}</span></li>
        ))}
      </ul>
    ) : <p className="agent-trace-muted">
      {details.generatedBy === 'not_needed'
        ? 'Imported profile already contained the fields used by qualification.'
        : details.generatedBy === 'fallback'
        ? 'No enrichment fields were saved because the lookup fell back.'
        : 'No missing company fields were returned by enrichment.'}
    </p>;
  }

  if (stage === 'Lead scoring' && Array.isArray(details.explanation)) {
    return (
      <ul className="agent-trace-detail-list">
        {details.explanation.map((item: LeadScoreItem, index: number) => (
          <li key={`${item.factor}-${index}`}><strong>{item.factor}: {item.points}/{item.max}</strong><span>{item.reason}</span></li>
        ))}
      </ul>
    );
  }

  if (stage === 'Research synthesis' && Array.isArray(details.tools)) {
    return <div className="agent-trace-tool-list">{details.tools.map((tool: string) => <span key={tool}><Wrench size={12} />{tool}</span>)}</div>;
  }

  if (stage === 'Outreach drafting') {
    const verdicts = details.claimVerdicts as { claims: number; supported: number; unsupported: number; contradicted: number; unchecked: number } | undefined;
    const flagged = Array.isArray(details.flaggedClaims) ? details.flaggedClaims : [];
    const used = Array.isArray(details.usedSignals) ? details.usedSignals : [];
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
        {details.verifierError && <p className="agent-trace-fallback">Fact-check unavailable: {details.verifierError}</p>}
        {(flagged.length > 0 || used.length > 0) && (
          <ul className="agent-trace-detail-list">
            {flagged.map((claim: any, index: number) => (
              <li key={`flag-${index}`}><strong>{claim.verdict === 'CONTRADICTED' ? 'Contradicted' : 'Unsupported'}: {claim.text}</strong><span>{claim.reason}</span></li>
            ))}
            {used.map((signal: any, index: number) => (
              <li key={`${signal.signalId || signal.headline}-${index}`}><strong>{signal.headline}</strong><span>{signal.reasoning}</span></li>
            ))}
          </ul>
        )}
      </>
    );
  }

  if (stage === 'Market signal detection') {
    const website = details.collection?.website;
    const news = details.collection?.news;
    const from = details.excerptsFrom;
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
    // Runs recorded before the trace kept `excerptsFrom` cannot say whether they crawled.
    if (!details.collection && from && details.evidenceMode === 'evidence') rows.push(['Evidence', 'Stored pages were less than 7 days old; not re-crawled this run.']);
    if (details.evidenceMode === 'evidence') {
      rows.push(['Excerpts shown to the model', `${details.excerptsShown ?? 0}${from ? ` (${from.website} from the company's site, ${from.news} from news)` : ''}`]);
      rows.push(['Signals', `${details.evidencedSignals ?? 0} quoted word for word from a stored page${details.refusedSignals?.length ? ` · ${details.refusedSignals.length} refused (quote not found)` : ''}`]);
    } else {
      rows.push(['Signals', `${details.signalCount ?? 0} from model memory, unverified${details.noEvidenceReason ? `: no stored evidence (${details.noEvidenceReason})` : ''}`]);
    }
    return (
      <ul className="agent-trace-detail-list">
        {rows.map(([label, text]) => <li key={label}><strong>{label}</strong><span>{text}</span></li>)}
      </ul>
    );
  }

  return null;
}

export default function AgentRunTrace({ events, runs, qualification, enrichment, signals, research, score, outreach }: Props) {
  const history = runViews(events, runs);
  const researchMeta = research?.toolOutputs?._agentRun;
  const latestOutreach = outreach[0];
  const outreachGeneration = latestOutreach?.generation;
  const toolOutputs = research?.toolOutputs;
  const toolNames = toolOutputs && typeof toolOutputs === 'object'
    ? Object.keys(toolOutputs).filter((key) => key !== '_agentRun')
    : [];
  const toolFallbacks = toolNames.flatMap((tool) => {
    const provenance = toolOutputs?.[tool]?._agent;
    return provenance?.generatedBy === 'fallback'
      ? [{ tool, reason: provenance.fallbackReason || 'Tool returned a fallback result.' }]
      : [];
  });

  return (
    <Panel className="agent-trace-panel">
      <div className="agent-trace-heading">
        <div className="lead-intel-panel-title">
          <span className="lead-intel-panel-icon"><Activity size={16} /></span>
          <div><h3>Agent run trace</h3><p>Stages, evidence, tool outputs, and recovery details for this lead.</p></div>
        </div>
        <span className="lead-intel-count">{history.length} run{history.length === 1 ? '' : 's'}</span>
      </div>

      {history.length ? (
        <div className="agent-trace-runs">
          {history.map((run, index) => (
            <details className="agent-trace-run" key={run.id} open={index === 0}>
              <summary>
                <span><strong>{index === 0 ? 'Latest pipeline run' : 'Pipeline run'}</strong><small>Attempt {run.attempt} · {dateTime(run.job?.createdAt || run.stages[0]?.startedAt)}{(() => { const c = runCost(run); return c ? ` · ${c.calls} model call${c.calls === 1 ? '' : 's'}, ${usd(c.cost)}` : ''; })()}</small></span>
                <span className="agent-trace-job-state">{jobState(run).label}</span>
              </summary>
              <ol className="agent-trace-strip" aria-label="Pipeline stages">
                {stripFor(run).map(({ label, state }) => (
                  <li key={label} className={`is-${state}`} title={state === 'skipped' ? 'Not run: the lead is outside the ICP' : STRIP_LABELS[state]}>
                    <span>{label}</span><small>{STRIP_LABELS[state]}</small>
                  </li>
                ))}
              </ol>
              {jobState(run).note && <p className="agent-trace-job-note">{jobState(run).note}</p>}
              <ol className="agent-trace-timeline">
                {run.stages.map((stage, stageIndex) => (
                  <li className="agent-trace-stage" key={`${stage.stage}-${stageIndex}`}>
                    <span className="agent-trace-stage-icon">
                      {stage.status === 'COMPLETED' ? <CheckCircle2 size={15} /> : stage.status === 'FAILED' ? <AlertCircle size={15} /> : <Clock3 size={15} />}
                    </span>
                    <div className="agent-trace-stage-content">
                      <div className="agent-trace-stage-topline">
                        <strong>{stage.stage}</strong>
                        <span>{stage.status === 'COMPLETED' ? 'Completed' : stage.status === 'FAILED' ? 'Failed' : 'In progress'}</span>
                      </div>
                      <small>
                        {stage.startedAt ? `Started ${dateTime(stage.startedAt)}` : `Updated ${dateTime(stage.finishedAt)}`}
                        {stage.status !== 'RUNNING' ? ` · Ended ${dateTime(stage.finishedAt)}` : ''}
                        {stage.durationMs !== undefined ? ` · ${duration(stage.durationMs)}` : ''}
                      </small>
                      {stage.details.resumedFromAttempt && <p className="agent-trace-provenance">Reused from attempt {String(stage.details.resumedFromAttempt)}: completed before the retry, not run again.</p>}
                      <StageDetails stage={stage.stage} details={stage.details} />
                      {!stage.details.resumedFromAttempt && usageLine(stage.details.usage) && <p className="agent-trace-provenance">{usageLine(stage.details.usage)}</p>}
                      {stage.details.versions?.prompts && Object.keys(stage.details.versions.prompts).length > 0 && (
                        <p className="agent-trace-provenance">Prompts {Object.entries(stage.details.versions.prompts).map(([k, v]) => `${k} ${v}`).join(' · ')}{stage.details.versions.models?.length ? ` · ${stage.details.versions.models.join(', ')}` : ''}</p>
                      )}
                      {stage.details.generatedBy && (
                        <p className="agent-trace-provenance">
                          {stage.details.generatedBy === 'llm' ? 'Model generated' : stage.details.generatedBy === 'fallback' ? 'Fallback used' : 'No model call required'}
                          {stage.details.model ? ` · ${stage.details.model}` : ''}
                        </p>
                      )}
                      {stage.details.fallbackReason && <p className="agent-trace-fallback">Fallback: {stage.details.fallbackReason}</p>}
                      {stage.details.error && <p className="agent-trace-fallback">Failure: {stage.details.error}</p>}
                    </div>
                  </li>
                ))}
                {run.job?.lastError && !jobState(run).note && !run.stages.some((stage) => stage.status === 'FAILED') && (
                  <li className="agent-trace-job-error"><AlertCircle size={14} /><span>{/Released by worker .* on shutdown/.test(run.job.lastError) ? 'The server restarted during this run; the job was handed back and resumed from its step journal.' : `Queue error: ${run.job.lastError}`}</span></li>
                )}
              </ol>
            </details>
          ))}
        </div>
      ) : (
        <div className="agent-trace-empty"><Clock3 size={16} /><span>No recorded pipeline run yet. Run the pipeline to capture each stage as it executes.</span></div>
      )}

      <div className="agent-trace-evidence-grid">
        <section className="agent-trace-evidence">
          <h4>Signals and source evidence <span>{signals.length}</span></h4>
          {signals.length ? signals.slice(0, 5).map((signal) => {
            const href = safeExternalUrl(signal.sourceUrl);
            return (
              <article key={signal.id}>
                <strong>{signal.headline}</strong>
                <p>{signal.detail || 'No additional evidence detail recorded.'}</p>
                <small>{signal.source} · {Math.round(signal.confidence * 100)}% confidence · {dateTime(signal.detectedAt)}</small>
                {href && <a href={href} target="_blank" rel="noreferrer">Open source <ExternalLink size={12} /></a>}
              </article>
            );
          }) : <p className="agent-trace-muted">No market signals are currently recorded.</p>}
        </section>

        <section className="agent-trace-evidence">
          <h4>Research tools <span>{toolNames.length}</span></h4>
          {toolNames.length ? (
            <>
              <div className="agent-trace-tool-list">{toolNames.map((tool) => <span key={tool}><Wrench size={12} />{tool}</span>)}</div>
              {toolFallbacks.map(({ tool, reason }) => <p className="agent-trace-fallback" key={tool}>{tool} fallback: {reason}</p>)}
              <details className="agent-trace-raw-tools">
                <summary>Inspect collected tool context</summary>
                {toolNames.map((tool) => (
                  <div key={tool}><strong>{tool.replace(/_/g, ' ')}</strong><pre>{JSON.stringify(toolOutputs[tool], null, 2)}</pre></div>
                ))}
              </details>
            </>
          ) : <p className="agent-trace-muted">Research tool outputs are not available yet.</p>}
          {research?.generatedAt && <small className="agent-trace-time">Research saved {dateTime(research.generatedAt)} · {research.agentVersion || 'agent version unavailable'}{research.generatedBy ? ` · ${research.generatedBy === 'fallback' ? 'fallback' : 'model generated'}` : ''}</small>}
          {researchMeta?.fallbackReason && <p className="agent-trace-fallback">Research fallback: {researchMeta.fallbackReason}</p>}
        </section>

        <section className="agent-trace-evidence">
          <h4>Qualification checks <span>{qualification || events.some((event) => event.metadata.stage === 'ICP qualification') ? 'Recorded' : '—'}</span></h4>
          {(() => {
            const latestCheckEvent = events.find((event) => event.metadata.stage === 'ICP qualification' && event.metadata.status === 'COMPLETED');
            const checks = qualification?.metadata?.checks || latestCheckEvent?.metadata.checks;
            return checks ? (
              <ul className="agent-trace-checks">
                {Object.entries(checks).map(([key, check]: [string, any]) => (
                  <li key={key}><span className="agent-trace-check-state">{check.passed ? 'Passed' : 'Failed'}</span><span><strong>{key.replace(/([A-Z])/g, ' $1').replace(/^./, (c: string) => c.toUpperCase())}</strong><small>{check.reason}</small></span></li>
                ))}
              </ul>
            ) : <p className="agent-trace-muted">Qualification checks appear after a lead has been evaluated against an ICP.</p>;
          })()}
        </section>

        <section className="agent-trace-evidence">
          <h4>Enrichment and outreach <span>{enrichment.length + outreach.length}</span></h4>
          {enrichment.length ? (
            <ul className="agent-trace-detail-list">
              {enrichment.slice(0, 8).map((item, index) => <li key={`${item.field}-${index}`}><strong>{item.field}</strong><span>{item.source} · {Math.round(item.confidence * 100)}% · {dateTime(item.createdAt)}</span></li>)}
            </ul>
          ) : <p className="agent-trace-muted">No enrichment records are available.</p>}
          {latestOutreach && (
            <div className="agent-trace-outreach-meta">
              <strong>Latest draft · {latestOutreach.state}</strong>
              <small>{dateTime(latestOutreach.createdAt)}{latestOutreach.generation?.generatedBy ? ` · ${latestOutreach.generation.generatedBy}` : ''}</small>
              {outreachGeneration?.fallbackReason && <p className="agent-trace-fallback">Draft fallback: {outreachGeneration.fallbackReason}</p>}
            </div>
          )}
          {score.scoredAt && <small className="agent-trace-time">Score calculated {dateTime(score.scoredAt)}</small>}
        </section>
      </div>
    </Panel>
  );
}
