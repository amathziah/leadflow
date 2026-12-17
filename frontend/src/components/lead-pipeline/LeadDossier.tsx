import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  ArrowUpRight,
  Ban,
  HelpCircle,
  Building2,
  Cpu,
  Database,
  FileText,
  Globe2,
  Mail,
  MapPin,
  RefreshCw,
  Send,
  ShieldCheck,
  Target,
  Users,
  Wrench,
  Zap,
} from 'lucide-react';
import type { EvidenceDocumentItem, Lead360Data } from '../../services/api';
import { DraftFactCheck, LatestRunSummary, RunHistory, SignalCollection } from '../AgentRunTrace';
import {
  buildRunViews,
  dateTime,
  shortTime,
  stageOf,
  stoppedAtQualification,
  type RunView,
  type StageDetails,
  type StageKey,
  usageLine,
  versionsLine,
} from '../runTrace';

type Props = {
  data: Lead360Data;
  processing: boolean;
  pipelineBusy: boolean;
  onRunPipeline: () => void;
  onOpenOutreachReview?: () => void;
  /** Records a person's fit decision (QUALIFIED re-runs the pipeline). */
  onFitDecision?: (decision: 'QUALIFIED' | 'DISQUALIFIED' | 'CLEAR') => Promise<void>;
};

/** How a section's content relates to the latest run. */
type Freshness = 'current' | 'updating' | 'stale' | 'none';

const externalUrl = (value?: string | null) => {
  if (!value) return null;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

const SOURCE_LABELS: Record<EvidenceDocumentItem['sourceType'], string> = {
  COMPANY_WEBSITE: 'Company page',
  NEWS: 'News / blog',
  PRESS_RELEASE: 'Press',
  JOB_POSTING: 'Careers',
  OTHER: 'Other',
};

const pagePath = (url: string) => {
  try {
    const u = new URL(url);
    return u.pathname === '/' ? u.host : u.pathname.replace(/\/$/, '');
  } catch {
    return url;
  }
};

const dateText = (value: string | null | undefined) => (value ? new Date(value).toLocaleDateString() : null);

const painPointText = (point: string | { area?: string; description?: string }, index: number) =>
  typeof point === 'string' ? point : [point.area || `Insight ${index + 1}`, point.description].filter(Boolean).join(' — ');

const checkLabel = (key: string) => key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

const fieldValue = (value: unknown): string => {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'val' in (value as Record<string, unknown>)) return fieldValue((value as { val: unknown }).val);
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'number') return value.toLocaleString();
  return value == null ? '—' : String(value);
};

const provenanceText = (details?: StageDetails) => {
  if (!details?.generatedBy) return null;
  const who = details.generatedBy === 'llm' ? 'Model generated' : details.generatedBy === 'fallback' ? 'Fallback used' : 'No model call needed';
  return `${who}${details.model ? ` · ${details.model}` : ''}`;
};

const CHECK_STATE_TEXT: Record<string, string> = {
  passed: 'Passed', failed: 'Failed', unknown: 'Missing data', excluded: 'Excluded', not_matched: 'No points',
};

export default function LeadDossier({ data, processing, pipelineBusy, onRunPipeline, onOpenOutreachReview, onFitDecision }: Props) {
  const { lead, score, signals, research, outreach, agentTrace, evidence } = data;
  const runs = buildRunViews(agentTrace.events, agentTrace.runs);
  const latest = runs[0];
  const website = externalUrl(lead.website);
  const latestDraft = outreach[0];
  const disqualified = lead.status === 'DISQUALIFIED';

  /** The newest run that completed this stage, i.e. the run that produced what is shown. */
  const sourceRun = (key: StageKey): RunView | undefined => runs.find((run) => stageOf(run, key)?.status === 'COMPLETED');
  const freshness = (key: StageKey): Freshness => {
    if (!latest) return 'none';
    if (stageOf(latest, key)?.status === 'COMPLETED') return 'current';
    if (['WAITING', 'ACTIVE'].includes(latest.job?.status || '') || latest.stages.some((s) => s.status === 'RUNNING')) return 'updating';
    return 'stale';
  };

  const qualificationStage = stageOf(sourceRun('ICP qualification'), 'ICP qualification');
  const checks: StageDetails['checks'] = qualificationStage?.details.checks || agentTrace.qualification?.metadata?.checks;
  const disqualifyReason = qualificationStage?.details.disqualificationReasons?.[0];
  // The latest qualification record: newer than the run trace after a person decides by hand.
  const qualMeta = agentTrace.qualification?.metadata as {
    outcome?: string; mode?: string; reviewReasons?: string[]; disqualificationReasons?: string[];
    fitPoints?: number; fitMax?: number; override?: { decision: string; at: string } | null;
  } | undefined;
  const fitReview = lead.status === 'FIT_REVIEW';
  const override = qualMeta?.override ?? null;
  const customCriteria = qualMeta?.mode === 'criteria' || qualificationStage?.details.mode === 'criteria';
  const failedReasons = qualMeta?.disqualificationReasons?.length
    ? qualMeta.disqualificationReasons
    : checks ? Object.values(checks).filter((c) => !c.passed && c.reason).map((c) => c.reason) : [];
  const reviewReasons = qualMeta?.reviewReasons ?? [];
  const fitPoints = qualMeta?.fitMax ? `${qualMeta.fitPoints ?? 0} / ${qualMeta.fitMax} fit points` : '';
  const [deciding, setDeciding] = useState(false);
  const decide = async (decision: 'QUALIFIED' | 'DISQUALIFIED' | 'CLEAR') => {
    if (!onFitDecision) return;
    setDeciding(true);
    try { await onFitDecision(decision); } finally { setDeciding(false); }
  };

  const signalStage = stageOf(sourceRun('Market signal detection'), 'Market signal detection');
  const crawlNote = typeof signalStage?.details.noEvidenceReason === 'string' ? signalStage.details.noEvidenceReason : null;
  const documents = evidence?.documents ?? [];
  const livePages = documents.filter((d) => !d.retiredAt).length;
  const crawl = evidence?.crawl;
  const crawlSummary = crawl && (crawl.lastCrawledAt || Object.keys(crawl.targetsByStatus).length > 0)
    ? [
        crawl.lastCrawledAt && `Last crawled ${dateText(crawl.lastCrawledAt)}`,
        crawl.nextCrawlAt && `next check due ${dateText(crawl.nextCrawlAt)}`,
        `${Object.values(crawl.targetsByStatus).reduce((n, c) => n + (c ?? 0), 0)} pages tracked`,
        crawl.targetsByStatus.FAILED && `${crawl.targetsByStatus.FAILED} failing`,
        crawl.targetsByStatus.SKIPPED && `${crawl.targetsByStatus.SKIPPED} without enough text`,
        crawl.rendered > 0 && `${crawl.rendered} needed a browser to render`,
      ].filter(Boolean).join(' · ')
    : null;
  const draftStage = stageOf(sourceRun('Outreach drafting'), 'Outreach drafting');

  // One row per field: the newest value recorded.
  const newestByField = new Map<string, (typeof agentTrace.enrichment)[number]>();
  for (const item of [...agentTrace.enrichment].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())) {
    if (!newestByField.has(item.field)) newestByField.set(item.field, item);
  }
  const enrichment = [...newestByField.values()];

  const toolOutputs = research?.toolOutputs && typeof research.toolOutputs === 'object' ? research.toolOutputs : null;
  const toolNames = toolOutputs ? Object.keys(toolOutputs).filter((key) => key !== '_agentRun') : [];
  const toolFallbacks = toolNames.flatMap((tool) => {
    const meta = toolOutputs?.[tool]?._agent;
    return meta?.generatedBy === 'fallback' ? [{ tool, reason: meta.fallbackReason || 'Tool returned a fallback result.' }] : [];
  });

  const sectionProps = (key: StageKey) => ({ freshness: freshness(key), source: sourceRun(key), latest, stageKey: key });
  const runButton = (label: string) => ({ onAction: onRunPipeline, actionLabel: processing ? 'Running…' : label, disabled: pipelineBusy });

  return (
    <div className="li-dossier">
      <section className="li-profile-card">
        <div className="li-profile-identity">
          <span className="li-profile-mark"><Building2 size={20} /></span>
          <div className="li-profile-copy">
            <div className="li-profile-eyebrow"><span className="li-kicker">Company profile</span><span className="li-status-pill">{lead.status.replace(/_/g, ' ')}</span></div>
            <h2>{lead.companyName}</h2>
            <p>{lead.fullName || 'Contact not added'}{lead.role ? <><span aria-hidden="true"> · </span>{lead.role}</> : null}</p>
          </div>
        </div>
        <div className="li-profile-actions">
          {disqualified ? (
            <div className="li-profile-score is-disqualified" title={disqualifyReason}>
              <strong>Not a fit</strong>
              <small>Disqualified by ICP</small>
            </div>
          ) : (
            <div className="li-profile-score">
              <strong>{score.totalScore ?? '—'}</strong><span>/ 100</span>
              <small>{score.formulaVersion ? `Formula ${score.formulaVersion}` : 'Not scored yet'}</small>
            </div>
          )}
          <button type="button" className="btn btn-primary li-run-primary" onClick={onRunPipeline} disabled={pipelineBusy}>
            {processing ? <><RefreshCw size={15} className="animate-spin" /> Running pipeline</> : <><Cpu size={15} /> {disqualified ? 'Re-check fit' : 'Run pipeline'}</>}
          </button>
        </div>
        <div className="li-profile-meta">
          {lead.industry && <span>{lead.industry}</span>}
          {lead.country && <span><MapPin size={13} />{lead.country}</span>}
          {lead.employeeCount != null && <span><Users size={13} />{lead.employeeCount.toLocaleString()} employees</span>}
          {lead.fundingStage && <span>{lead.fundingStage}</span>}
          {website && <a href={website} target="_blank" rel="noreferrer"><Globe2 size={13} />{website.replace(/^https?:\/\//, '').replace(/\/$/, '')}<ArrowUpRight size={12} /></a>}
          {lead.email && <a href={`mailto:${lead.email}`}><Mail size={13} />{lead.email}</a>}
        </div>
      </section>

      {disqualified && (
        <section className="li-stop-banner" role="status">
          <span><Ban size={16} /></span>
          <div>
            <strong>{override?.decision === 'DISQUALIFIED' ? 'Marked not a fit by you' : 'Stopped at ICP qualification'}</strong>
            {failedReasons.length > 0
              ? <ul>{failedReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
              : <p>This lead does not match the ideal customer profile.</p>}
            <p>Scoring, signals, research and drafting do not run for disqualified leads. To change the outcome, update the criteria in ICP Studio or the lead's details, or decide by hand.</p>
            {onFitDecision && (
              <div className="li-fit-actions">
                {override
                  ? <button type="button" className="btn btn-secondary" disabled={deciding || pipelineBusy} onClick={() => decide('CLEAR')}>Undo my decision</button>
                  : <button type="button" className="btn btn-secondary" disabled={deciding || pipelineBusy} onClick={() => decide('QUALIFIED')}>Qualify anyway and run</button>}
              </div>
            )}
          </div>
        </section>
      )}

      {fitReview && (
        <section className="li-stop-banner is-review" role="status">
          <span><HelpCircle size={16} /></span>
          <div>
            <strong>Needs your fit review</strong>
            <p>A must-have rule has no data for this lead, even after enrichment, so the pipeline stopped before spending more:</p>
            {reviewReasons.length > 0 && <ul>{reviewReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
            {onFitDecision && (
              <div className="li-fit-actions">
                <button type="button" className="btn btn-primary" disabled={deciding || pipelineBusy} onClick={() => decide('QUALIFIED')}>It's a fit: continue</button>
                <button type="button" className="btn btn-secondary" disabled={deciding || pipelineBusy} onClick={() => decide('DISQUALIFIED')}>Not a fit</button>
              </div>
            )}
          </div>
        </section>
      )}

      {override?.decision === 'QUALIFIED' && !disqualified && !fitReview && (
        <p className="li-fit-override">
          You marked this lead as a fit on {new Date(override.at).toLocaleDateString()}.
          {onFitDecision && <button type="button" className="li-text-action" disabled={deciding || pipelineBusy} onClick={() => decide('CLEAR')}>Undo</button>}
        </p>
      )}

      <LatestRunSummary run={latest} />

      <StageSection n={1} icon={Target} title="ICP qualification"
        description={customCriteria ? 'Your criteria from ICP Studio, applied by code. Must-haves decide, exclusions rule out, nice-to-haves add points.' : 'Four rule-based checks against the active ICP. All must pass.'}
        {...sectionProps('ICP qualification')}
        meta={checks ? (fitReview ? 'Needs review' : disqualified || stoppedAtQualification(sourceRun('ICP qualification')) ? 'Not a fit' : `Passed${fitPoints ? ` · ${fitPoints}` : ''}`) : 'Not evaluated'}>
        {checks ? (
          <ul className="agent-trace-checks">
            {Object.entries(checks).map(([key, check]) => (
              <li key={key} className={check.state === 'unknown' ? 'is-unknown' : check.passed ? '' : 'is-failed'}>
                <span>
                  <strong>{check.label || checkLabel(key)}{check.kind === 'nice' ? ' (nice to have)' : check.kind === 'exclude' ? ' (exclusion)' : ''}</strong>
                  <small>{check.reason}</small>
                </span>
                <span className="agent-trace-check-state">
                  {check.state === 'matched' ? `+${check.points ?? 0}` : check.state ? CHECK_STATE_TEXT[check.state] ?? check.state : check.passed ? 'Passed' : 'Failed'}
                </span>
              </li>
            ))}
          </ul>
        ) : <EmptyInline icon={Target} title="Not evaluated yet" detail="Run the pipeline to check this lead against the ICP." {...runButton('Run pipeline')} />}
      </StageSection>

      <StageSection n={2} icon={Database} title="Company data" description="Each field once, with where its value came from." {...sectionProps('Company enrichment')}
        meta={`${enrichment.length} field${enrichment.length === 1 ? '' : 's'}`}>
        {enrichment.length ? (
          <ul className="agent-trace-detail-list">
            {enrichment.map((item) => (
              <li key={item.field}>
                <span><strong>{item.field}: {fieldValue(item.value)}</strong><span>{item.source}</span></span>
                <span className="agent-trace-check-state">{Math.round(item.confidence * 100)}%</span>
              </li>
            ))}
          </ul>
        ) : <p className="agent-trace-muted">No company fields have been recorded yet.</p>}
      </StageSection>

      <StageSection n={3} icon={Zap} title="Buying signals" description="Recent events that give a reason to reach out now." {...sectionProps('Market signal detection')}
        meta={`${signals.length} signal${signals.length === 1 ? '' : 's'}`}>
        {signals.length ? (
          <div className="li-signal-list">
            {signals.map((signal) => {
              const href = externalUrl(signal.sourceUrl);
              return (
                <article className="li-signal" key={signal.id}>
                  <div className="li-signal-top">
                    <strong>{signal.headline}</strong>
                    <span
                      className={`li-signal-verification ${signal.verification === 'EVIDENCED' ? 'is-evidenced' : 'is-unverified'}`}
                      title={signal.verification === 'EVIDENCED'
                        ? 'The quote below was found word for word on the linked page.'
                        : 'Suggested by the model from memory; nothing stored to check it against.'}
                    >
                      {signal.verification === 'EVIDENCED' ? 'Verified source' : 'Unverified'} · {Math.round(signal.confidence * 100)}%
                    </span>
                  </div>
                  {signal.detail && <p>{signal.detail}</p>}
                  {signal.evidenceQuote && (
                    <blockquote className="li-signal-quote">
                      “{signal.evidenceQuote}”
                      {signal.evidenceDate && <small> · published {new Date(signal.evidenceDate).toLocaleDateString()}</small>}
                    </blockquote>
                  )}
                  <div className="li-signal-meta"><span>{signal.type.replace(/_/g, ' ')}</span><span>{signal.source}</span><time dateTime={signal.detectedAt}>{new Date(signal.detectedAt).toLocaleDateString()}</time>{href && <a href={href} target="_blank" rel="noreferrer">Open source <ArrowUpRight size={12} /></a>}</div>
                </article>
              );
            })}
          </div>
        ) : <p className="agent-trace-muted">{crawlNote ? `The last check found no usable source: ${crawlNote}.` : sourceRun('Market signal detection') ? 'The model reported no signals for this company. It is told not to guess.' : 'Signals are detected when the pipeline runs.'}</p>}
        <SignalCollection details={signalStage?.details} />
        {(documents.length > 0 || crawlSummary) && (
          <details className="agent-trace-raw-tools li-evidence">
            <summary><FileText size={13} /> Website evidence: {livePages} {livePages === 1 ? 'page' : 'pages'}{documents.length > livePages ? ` · ${documents.length - livePages} gone` : ''}. Signals must quote one of these word for word</summary>
            {crawlSummary && <p className="li-crawl-summary">{crawlSummary}</p>}
            <div className="li-signal-list">
              {documents.map((doc) => {
                const href = externalUrl(doc.url);
                return (
                  <article className={`li-signal li-evidence-page${doc.retiredAt ? ' is-retired' : ''}`} key={doc.id}>
                    <div className="li-signal-top">
                      <strong>{doc.title || pagePath(doc.url)}</strong>
                      <span>{doc.retiredAt ? `Gone · ${doc.retiredReason ?? 'removed'}` : doc.publisher ? `News · ${doc.publisher}` : SOURCE_LABELS[doc.sourceType]}</span>
                    </div>
                    <div className="li-signal-meta">
                      <span>{doc.publisher ? doc.publisher : pagePath(doc.url)}</span>
                      {doc.structuredType && <span title="The page's own schema.org description">{doc.structuredType}</span>}
                      {doc.publishedAt && <span>published {dateText(doc.publishedAt)}</span>}
                      <span>fetched {dateText(doc.fetchedAt)}</span>
                      <span>{doc.chunks} {doc.chunks === 1 ? 'passage' : 'passages'}</span>
                      {href && <a href={href} target="_blank" rel="noreferrer">Open page <ArrowUpRight size={12} /></a>}
                    </div>
                    {doc.retiredAt && <p>No longer used for new signals; kept so existing citations still resolve.</p>}
                  </article>
                );
              })}
            </div>
          </details>
        )}
      </StageSection>

      <StageSection n={4} icon={ShieldCheck} title="Lead score" description="Six factors measured against the ICP; every point has a reason." {...sectionProps('Lead scoring')}
        meta={score.totalScore != null ? `${score.totalScore} / 100${score.formulaVersion ? ` · ${score.formulaVersion}` : ''}` : 'Not scored'}>
        {score.explanation?.length ? (
          <div className="li-factor-list">
            {score.explanation.map((factor, index) => (
              <article className="li-factor" key={`${factor.factor}-${index}`}>
                <div className="li-factor-top"><strong>{factor.factor}</strong><span>{factor.points} <small>/ {factor.max}</small></span></div>
                <p>{factor.reason}</p>
                <div className="li-factor-track" aria-label={`${factor.factor}: ${factor.points} of ${factor.max}`}>
                  <span style={{ width: `${factor.max ? Math.max(0, Math.min(100, (factor.points / factor.max) * 100)) : 0}%` }} />
                </div>
              </article>
            ))}
          </div>
        ) : <p className="agent-trace-muted">Scoring runs after qualification passes.</p>}
      </StageSection>

      <StageSection n={5} icon={Globe2} title="Research brief" description="Four tools gather context (one asks the model); a second model call writes the brief." {...sectionProps('Research synthesis')}
        meta={research ? `${Math.round(research.confidenceScore * 100)}% confidence` : 'Not researched'}>
        {research ? (
          <div className="li-research-content">
            <p className="li-research-summary">{research.summary}</p>
            {research.painPoints?.length > 0 && (
              <div className="li-pain-points"><h4>Potential priorities</h4><ul>{research.painPoints.map((point, index) => <li key={index}>{painPointText(point, index)}</li>)}</ul></div>
            )}
            {research.qualificationReasons?.length > 0 && (
              <div className="li-pain-points"><h4>Why it fits</h4><ul>{research.qualificationReasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul></div>
            )}
            {toolNames.length > 0 && (
              <details className="agent-trace-raw-tools">
                <summary>Tools used: {toolNames.join(', ')} · inspect what the model was given</summary>
                <div className="agent-trace-tool-list">{toolNames.map((tool) => <span key={tool}><Wrench size={12} />{tool}</span>)}</div>
                {toolNames.map((tool) => <div key={tool}><strong>{tool.replace(/_/g, ' ')}</strong><pre>{JSON.stringify(toolOutputs[tool], null, 2)}</pre></div>)}
              </details>
            )}
            {toolFallbacks.map(({ tool, reason }) => <p className="agent-trace-fallback" key={tool}>{tool} fallback: {reason}</p>)}
            <p className="li-research-footnote">Model-written context: treat it as a lead and check it against the evidence.</p>
          </div>
        ) : <p className="agent-trace-muted">The brief is written after scoring.</p>}
      </StageSection>

      <StageSection n={6} icon={Send} title="Outreach draft" description="Kept for a person to approve, edit or reject before anything is sent." {...sectionProps('Outreach drafting')}
        meta={latestDraft?.state || 'No draft'}
        action={onOpenOutreachReview && latestDraft ? <button type="button" className="li-text-action" onClick={onOpenOutreachReview}>Open review queue <ArrowUpRight size={13} /></button> : undefined}>
        {latestDraft ? (
          <div className="li-draft-preview">
            {latestDraft.subject && <h4>{latestDraft.subject}</h4>}
            <p>{latestDraft.body}</p>
            {latestDraft.generation?.fallbackReason && <p className="agent-trace-fallback">Draft fallback: {latestDraft.generation.fallbackReason}</p>}
            <DraftFactCheck details={draftStage?.details} />
          </div>
        ) : <p className="agent-trace-muted">A draft is written at the end of a run that passes qualification.</p>}
      </StageSection>

      <RunHistory runs={runs} />
    </div>
  );
}

/**
 * One pipeline stage's result. If the latest run did not reach this stage,
 * the result is from an earlier run: it is labelled as such and collapsed.
 */
function StageSection({
  n, icon: Icon, title, description, meta, action, freshness, source, latest, stageKey, children,
}: {
  n: number;
  icon: LucideIcon;
  title: string;
  description: string;
  meta: string;
  action?: ReactNode;
  freshness: Freshness;
  source?: RunView;
  latest?: RunView;
  stageKey: StageKey;
  children: ReactNode;
}) {
  const details = stageOf(source, stageKey)?.details;
  const provenance = provenanceText(details);
  const usage = details ? usageLine(details) : null;
  const versions = details ? versionsLine(details) : null;
  const stale = freshness === 'stale' && Boolean(source);
  const neverRan = freshness === 'stale' && !source;

  return (
    <section className={`li-dossier-card stage-section ${stale || neverRan ? 'is-stale' : ''}`}>
      <header className="li-section-heading">
        <span className="li-section-icon"><Icon size={16} /></span>
        <div className="li-section-copy"><h3><span className="stage-n">{n}</span>{title}</h3><p>{description}</p></div>
        {action}
        <span className="li-section-meta li-status-pill">{neverRan ? 'Not run' : meta}</span>
      </header>

      {neverRan ? (
        <p className="agent-trace-muted">Not reached: {latest && stoppedAtQualification(latest)
          ? (stageOf(latest, 'ICP qualification')?.details.outcome === 'FIT_REVIEW' ? 'the lead is waiting for your fit review.' : 'the lead was disqualified at stage 1.')
          : 'the latest run stopped earlier.'}</p>
      ) : stale ? (
        <details className="stage-stale">
          <summary>
            Out of date: from the run at {shortTime(source?.startedAt)}. The latest run{latest && stoppedAtQualification(latest) ? ' disqualified this lead at stage 1' : ' stopped before this stage'}. Show the earlier result
          </summary>
          {children}
        </details>
      ) : (
        <>
          {freshness === 'updating' && <p className="agent-trace-muted">Updating in the current run…</p>}
          {children}
        </>
      )}

      {!neverRan && (provenance || usage || details?.durationMs !== undefined) && (
        <footer className="stage-footer">
          {provenance && <span>{provenance}</span>}
          {source?.startedAt && <span>Run {dateTime(source.startedAt)}</span>}
          {details?.durationMs !== undefined && <span>{details.durationMs < 1000 ? `${details.durationMs} ms` : `${(details.durationMs / 1000).toFixed(1)} s`}</span>}
          {details?.resumedFromAttempt != null && <span>Reused from attempt {String(details.resumedFromAttempt)}</span>}
          {usage && <span>{usage}</span>}
          {versions && <span>{versions}</span>}
        </footer>
      )}
    </section>
  );
}

function EmptyInline({
  icon: Icon, title, detail, onAction, actionLabel, disabled = false,
}: {
  icon: LucideIcon;
  title: string;
  detail: string;
  onAction?: () => void;
  actionLabel?: string;
  disabled?: boolean;
}) {
  return (
    <div className="li-inline-empty">
      <span><Icon size={16} /></span><div><strong>{title}</strong><p>{detail}</p></div>
      {onAction && actionLabel && <button type="button" className="btn btn-secondary" onClick={onAction} disabled={disabled}><Cpu size={14} />{actionLabel}</button>}
    </div>
  );
}
