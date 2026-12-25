import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  Circle,
  Cpu,
  FileText,
  Globe2,
  HelpCircle,
  History,
  Loader2,
  Lightbulb,
  Mail,
  MapPin,
  MinusCircle,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Send,
  Target,
  Trash2,
  Users,
  Wrench,
} from 'lucide-react';
import type { EvidenceDocumentItem, Lead360Data, LeadFactItem } from '@/shared/api';
import AddFactForm from '@/shared/ui/AddFactForm';
import FixFieldForm from '@/features/leads/components/FixFieldForm';
import { statusMeta } from '@/features/leads/leadStatus';
import { DraftFactCheck, RunHistory, SignalCollection } from '@/features/leads/components/run-trace/AgentRunTrace';
import {
  buildRunViews,
  dateTime,
  isActive,
  jobNote,
  runCostText,
  runOutcome,
  shortTime,
  stageOf,
  stepState,
  stoppedAtQualification,
  type RunView,
  type StageDetails,
  type StageKey,
  type StepState,
  usageLine,
  versionsLine,
} from '@/features/leads/components/run-trace/runTrace';

/** The dossier's tabs: one per pipeline stage, then the run history. */
export type DossierTab = 'fit' | 'data' | 'signals' | 'score' | 'research' | 'draft' | 'runs';

const STAGE_TABS: ReadonlyArray<{ tab: Exclude<DossierTab, 'runs'>; stage: StageKey; label: string }> = [
  { tab: 'data', stage: 'Company enrichment', label: 'Company' },
  { tab: 'fit', stage: 'ICP qualification', label: 'Fit' },
  { tab: 'signals', stage: 'Market signal detection', label: 'Signals' },
  { tab: 'score', stage: 'Lead scoring', label: 'Score' },
  { tab: 'research', stage: 'Research synthesis', label: 'Research' },
  { tab: 'draft', stage: 'Outreach drafting', label: 'Draft' },
];
const TAB_VALUES: ReadonlySet<string> = new Set([...STAGE_TABS.map((t) => t.tab), 'runs']);

const STEP_ICON: Record<StepState, typeof Circle> = {
  done: CheckCircle2, failed: AlertCircle, rejected: Ban, running: Loader2, skipped: MinusCircle, pending: Circle,
};

type Props = {
  data: Lead360Data;
  /** The open tab, from the URL; null picks the most useful one for the lead. */
  tab: DossierTab | null;
  onTabChange: (tab: DossierTab) => void;
  processing: boolean;
  pipelineBusy: boolean;
  onRunPipeline: () => void;
  /** Opens this lead's draft in the review queue. */
  onOpenOutreachReview?: (messageId: string) => void;
  /** Records a person's fit decision (QUALIFIED re-runs the pipeline). */
  onFitDecision?: (decision: 'QUALIFIED' | 'DISQUALIFIED' | 'CLEAR') => Promise<void>;
  /** What a person can do when a lead stopped short of a draft. */
  actions: LeadActions;
};

export type LeadActions = {
  fixField: (field: string, value: string) => Promise<void>;
  park: () => Promise<void>;
  unpark: () => Promise<void>;
  writeDraft: () => Promise<void>;
  recordMeeting: () => Promise<void>;
  removeFact: (factId: string) => Promise<void>;
  reload: () => Promise<void>;
};

/** Fields a person may correct during a fit review (mirrors the backend). */
const CORRECTABLE = (field: string) => field.startsWith('custom:')
  || ['industry', 'country', 'employeeCount', 'fundingStage', 'technologies', 'city', 'role'].includes(field);
const fieldName = (field: string) => (field === 'employeeCount' ? 'Employees' : checkLabel(field.replace(/^custom:/, '')));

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

const sentence = (value: string) => value.charAt(0) + value.slice(1).replace(/_/g, ' ').toLowerCase();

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
  passed: 'Passed', failed: 'Failed', unknown: 'Missing data', uncertain: 'Not sure', excluded: 'Excluded', not_matched: 'No points',
};

export default function LeadDossier({ data, tab, onTabChange, processing, pipelineBusy, onRunPipeline, onOpenOutreachReview, onFitDecision, actions }: Props) {
  const { lead, score, signals, research, outreach, agentTrace, evidence, facts } = data;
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
  const checks: StageDetails['checks'] = agentTrace.qualification?.metadata?.checks || qualificationStage?.details.checks;
  const disqualifyReason = qualificationStage?.details.disqualificationReasons?.[0];
  // The latest qualification record: newer than the run trace after a person decides by hand.
  const qualMeta = agentTrace.qualification?.metadata as {
    outcome?: string; mode?: string; reviewReasons?: string[]; disqualificationReasons?: string[];
    fitPoints?: number; fitMax?: number; override?: { decision: string; at: string } | null;
  } | undefined;
  const fitReview = lead.status === 'FIT_REVIEW';
  // The newest check of each rule: a corrected field re-checks without a pipeline run.
  const doubtful = Object.values(checks ?? {})
    .filter((c) => c.field && CORRECTABLE(c.field) && (c.state === 'unknown' || c.state === 'uncertain'))
    .filter((c, i, all) => all.findIndex((other) => other.field === c.field) === i);
  const override = qualMeta?.override ?? null;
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

  const status = statusMeta(lead.status);
  const parked = lead.status === 'PARKED';
  const needsFacts = lead.status === 'NEEDS_FACTS';
  const scoring = stageOf(sourceRun('Lead scoring'), 'Lead scoring')?.details;
  const budgetSpent = stageOf(latest, 'Outreach drafting')?.details.exit === 'BUDGET_SPENT';
  const [acting, setActing] = useState(false);
  const act = async (action: () => Promise<void>) => {
    setActing(true);
    try { await action(); } finally { setActing(false); }
  };
  const running = processing || Boolean(latest && isActive(latest));
  // With no tab in the URL, open the one that needs the person: the fit
  // decision, then a draft to review, otherwise the fit checks.
  const activeTab: DossierTab = tab && TAB_VALUES.has(tab)
    ? tab
    : fitReview || disqualified ? 'fit' : parked ? 'score' : latestDraft ? 'draft' : 'fit';

  const tabMeta: Record<Exclude<DossierTab, 'runs'>, string> = {
    fit: checks ? (fitReview ? 'Review' : disqualified ? 'No' : 'Pass') : '',
    data: enrichment.length ? String(enrichment.length) : '',
    signals: signals.length ? String(signals.length) : '',
    score: score.totalScore != null && !disqualified ? String(score.totalScore) : '',
    research: research ? `${Math.round(research.confidenceScore * 100)}%` : '',
    draft: latestDraft ? (latestDraft.holdReason ? 'Held' : 'Ready') : '',
  };

  return (
    <article className="lf-dossier">
      <header className="lf-head">
        <div className="lf-head-id">
          <span className="lf-avatar is-large" aria-hidden="true">{lead.companyName?.slice(0, 2).toUpperCase()}</span>
          <div>
            <div className="lf-head-title">
              <h2>{lead.companyName}</h2>
              <span className={`lf-status tone-${status.tone}`}><i aria-hidden="true" />{status.label}</span>
            </div>
            <p>{lead.fullName || 'No contact yet'}{lead.role ? ` · ${lead.role}` : ''}</p>
          </div>
        </div>
        <div className="lf-head-actions">
          {disqualified ? (
            <div className="lf-score is-empty" title={disqualifyReason}><strong>—</strong><small>Not a fit</small></div>
          ) : (
            <div className="lf-score" title={score.formulaVersion ? `Formula ${score.formulaVersion}` : 'Not scored yet'}>
              <ScoreRing value={score.totalScore} />
              <small>{score.totalScore != null ? 'Lead score' : 'Not scored'}</small>
            </div>
          )}
          <button type="button" className="btn btn-primary" onClick={onRunPipeline} disabled={pipelineBusy}>
            {processing ? <><RefreshCw size={15} className="animate-spin" /> Running…</> : <><Cpu size={15} /> {disqualified ? 'Re-check fit' : latest ? 'Re-run pipeline' : 'Run pipeline'}</>}
          </button>
        </div>
        <ul className="lf-head-meta">
          {lead.industry && <li>{lead.industry}</li>}
          {lead.country && <li><MapPin size={13} />{lead.country}</li>}
          {lead.employeeCount != null && <li><Users size={13} />{lead.employeeCount.toLocaleString()} employees</li>}
          {lead.fundingStage && <li>{lead.fundingStage}</li>}
          {website && <li><a href={website} target="_blank" rel="noreferrer"><Globe2 size={13} />{website.replace(/^https?:\/\//, '').replace(/\/$/, '')}<ArrowUpRight size={12} /></a></li>}
          {lead.email && <li><a href={`mailto:${lead.email}`}><Mail size={13} />{lead.email}</a></li>}
        </ul>
      </header>

      {disqualified && (
        <section className="lf-callout tone-stop" role="status">
          <Ban size={16} />
          <div>
            <strong>{override?.decision === 'DISQUALIFIED' ? 'You marked this lead as not a fit' : 'Stopped at qualification: not a fit for your ICP'}</strong>
            {failedReasons.length > 0
              ? <ul>{failedReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
              : <p>This lead does not match your ideal customer profile.</p>}
            <p className="lf-callout-note">Signals, scoring, research and drafting don't run for leads that aren't a fit. Change the rules in ICP Studio or the lead's details, or decide by hand.</p>
          </div>
          {onFitDecision && (override
            ? <button type="button" className="btn btn-secondary" disabled={deciding || pipelineBusy} onClick={() => decide('CLEAR')}>Undo my decision</button>
            : <button type="button" className="btn btn-secondary" disabled={deciding || pipelineBusy} onClick={() => decide('QUALIFIED')}>Qualify anyway</button>)}
        </section>
      )}

      {fitReview && (
        <section className="lf-callout tone-attention" role="status">
          <HelpCircle size={16} />
          <div>
            <strong>Your call: is this lead a fit?</strong>
            <p>A rule depends on something that is missing or only estimated, so the pipeline stopped before spending more.{doubtful.length > 0 ? ' Correct or confirm it and the rules decide again, or decide yourself.' : ''}</p>
            {reviewReasons.length > 0 && <ul>{reviewReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
            {doubtful.map((c) => (
              <FixFieldForm key={`${lead.id}:${c.field}:${c.value ?? ''}`} label={fieldName(c.field!)} value={c.value ?? null} estimatedBy={c.estimatedBy}
                disabled={deciding || pipelineBusy} onSave={(value) => actions.fixField(c.field!, value)} />
            ))}
          </div>
          {onFitDecision && (
            <div className="lf-callout-actions">
              <button type="button" className="btn btn-primary" disabled={deciding || pipelineBusy} onClick={() => decide('QUALIFIED')}>It's a fit</button>
              <button type="button" className="btn btn-secondary" disabled={deciding || pipelineBusy} onClick={() => decide('DISQUALIFIED')}>Not a fit</button>
            </div>
          )}
        </section>
      )}

      {!disqualified && !fitReview && lead.status === 'OUTREACH_PENDING_APPROVAL' && latestDraft && onOpenOutreachReview && !running && (
        <section className="lf-callout tone-attention" role="status">
          <Send size={16} />
          <div>
            <strong>A draft is waiting for your review</strong>
            {latestDraft.holdReason && <p>Held by the fact check: {latestDraft.holdReason}</p>}
            <p>Nothing is sent until a person approves it.{latestDraft.subject ? ` Subject: “${latestDraft.subject}”` : ''}</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => onOpenOutreachReview(latestDraft.id)}>Review draft <ArrowUpRight size={14} /></button>
        </section>
      )}

      {parked && !running && (
        <section className="lf-callout tone-active" role="status">
          <PauseCircle size={16} />
          <div>
            <strong>Parked{lead.recheckAt ? ` until ${dateText(lead.recheckAt)}` : ''}</strong>
            <p>{scoring?.route === 'park' ? `It scored ${score.totalScore ?? '—'}, below your cutoff of ${scoring.cutoff}. ` : ''}No research and no draft, so no cost. LeadFlow then looks for new signals and scores it again.</p>
          </div>
          <button type="button" className="btn btn-secondary" disabled={acting || pipelineBusy} onClick={() => act(actions.unpark)}>Continue anyway</button>
        </section>
      )}

      {needsFacts && !running && (
        <section className="lf-callout tone-attention" role="status">
          <Lightbulb size={16} />
          <div>
            <strong>Not enough confirmed facts to write an email</strong>
            <p>Nothing quoted from a page gives a reason to write. If you know one, add it with its source, then write the draft. Otherwise park the lead.</p>
            <FactList facts={facts} disabled={acting} onRemove={(id) => act(() => actions.removeFact(id))} />
            <AddFactForm key={lead.id} leadId={lead.id} onAdded={() => void actions.reload()} />
          </div>
          <div className="lf-callout-actions">
            <button type="button" className="btn btn-primary" disabled={!facts.length || acting || pipelineBusy} title={facts.length ? undefined : 'Add a fact first'} onClick={() => act(actions.writeDraft)}>Write draft</button>
            <button type="button" className="btn btn-secondary" disabled={acting || pipelineBusy} onClick={() => act(actions.park)}>Park</button>
          </div>
        </section>
      )}

      {budgetSpent && !running && !needsFacts && (
        <section className="lf-callout tone-attention" role="status">
          <PauseCircle size={16} />
          <div>
            <strong>No draft: this run spent its model budget</strong>
            <p>The facts it found are kept. Writing the draft from them starts a new budget.</p>
          </div>
          <button type="button" className="btn btn-primary" disabled={acting || pipelineBusy} onClick={() => act(actions.writeDraft)}>Write draft</button>
        </section>
      )}

      {lead.status === 'RESPONDED' && lead.conversationStage !== 'MEETING_BOOKED' && (
        <section className="lf-callout tone-good" role="status">
          <CheckCircle2 size={16} />
          <div><strong>This lead replied</strong><p>Once a meeting is agreed, record it here. It is what scores and cutoffs are measured against.</p></div>
          <button type="button" className="btn btn-secondary" disabled={acting} onClick={() => act(actions.recordMeeting)}>Meeting booked</button>
        </section>
      )}

      {!latest && !running && (
        <section className="lf-callout tone-active" role="status">
          <PlayCircle size={16} />
          <div>
            <strong>Not processed yet</strong>
            <p>Run the pipeline to check this lead against your ICP, gather evidence, score it and write a draft.</p>
          </div>
        </section>
      )}

      {override?.decision === 'QUALIFIED' && !disqualified && !fitReview && (
        <p className="lf-override">
          You marked this lead as a fit on {new Date(override.at).toLocaleDateString()}.
          {onFitDecision && <button type="button" className="li-text-action" disabled={deciding || pipelineBusy} onClick={() => decide('CLEAR')}>Undo</button>}
        </p>
      )}

      {latest && (
        <div className="lf-run-line">
          {/* A stop at qualification is already explained in the box above. */}
          {(running || !(disqualified || fitReview)) && <span className={`lf-run-outcome${running ? ' is-running' : ''}`}>{running && <Loader2 size={13} className="animate-spin" />}{runOutcome(latest)}</span>}
          <span>Latest run {dateTime(latest.startedAt)}{runCostText(latest) ? ` · ${runCostText(latest)}` : ''}</span>
        </div>
      )}
      {latest && jobNote(latest) && <p className="agent-trace-job-note">{jobNote(latest)}</p>}

      <nav className="lf-tabs" aria-label="Pipeline stages" role="tablist">
        {STAGE_TABS.map(({ tab: key, stage, label }) => {
          const state: StepState | null = latest ? stepState(latest, stage) : null;
          const Icon = state ? STEP_ICON[state] : Circle;
          const fallback = stageOf(latest, stage)?.details.fallbackReason;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              className={`lf-tab is-${state ?? 'none'}${activeTab === key ? ' is-active' : ''}`}
              onClick={() => onTabChange(key)}
              title={fallback ? `Fallback used: ${fallback}` : undefined}
            >
              <Icon size={13} className={state === 'running' ? 'animate-spin' : undefined} aria-hidden="true" />
              <span>{label}</span>
              {tabMeta[key] && <em>{tabMeta[key]}</em>}
            </button>
          );
        })}
        <button type="button" role="tab" aria-selected={activeTab === 'runs'} title="Every pipeline run for this lead" className={`lf-tab is-history${activeTab === 'runs' ? ' is-active' : ''}`} onClick={() => onTabChange('runs')}>
          <History size={13} aria-hidden="true" /><span>Runs</span>{runs.length > 0 && <em>{runs.length}</em>}
        </button>
      </nav>

      <div className="lf-panel" role="tabpanel">
      {activeTab === 'fit' && (
      <StageSection title="ICP qualification"
        description="Your rules from ICP Studio, applied by code. Must-haves decide, exclusions rule out, nice-to-haves add points."
        {...sectionProps('ICP qualification')}
        meta={checks ? (fitReview ? 'Needs review' : disqualified || stoppedAtQualification(sourceRun('ICP qualification')) ? 'Not a fit' : `Passed${fitPoints ? ` · ${fitPoints}` : ''}`) : 'Not evaluated'}>
        {checks ? (
          <ul className="lf-checks">
            {Object.entries(checks).map(([key, check]) => {
              const tone = check.state === 'unknown' || check.state === 'uncertain' ? 'attention' : check.passed ? 'good' : 'stop';
              return (
                <li key={key} className={`tone-${tone}`}>
                  <span className="lf-check-icon" aria-hidden="true">{tone === 'good' ? <CheckCircle2 size={15} /> : tone === 'stop' ? <Ban size={15} /> : <HelpCircle size={15} />}</span>
                  <span className="lf-check-copy">
                    <strong>{check.label || checkLabel(key)}{check.kind === 'nice' ? <em>nice to have</em> : check.kind === 'exclude' ? <em>exclusion</em> : null}</strong>
                    <small>{check.reason}{check.estimatedBy && !check.reason.includes(check.estimatedBy) ? ` · estimated by ${check.estimatedBy}` : ''}</small>
                  </span>
                  <span className="lf-check-state">
                    {check.state === 'matched' ? `+${check.points ?? 0}` : check.state ? CHECK_STATE_TEXT[check.state] ?? check.state : check.passed ? 'Passed' : 'Failed'}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : <EmptyInline icon={Target} title="Not evaluated yet" detail="Run the pipeline to check this lead against your ICP." {...runButton('Run pipeline')} />}
      </StageSection>
      )}

      {activeTab === 'data' && (
      <StageSection title="Company data" description="Each field once, with where its value came from. Only missing fields are looked up; imported values are never replaced." {...sectionProps('Company enrichment')}
        meta={`${enrichment.length} field${enrichment.length === 1 ? '' : 's'}`}>
        {enrichment.length ? (
          <dl className="lf-fields">
            {enrichment.map((item) => (
              <div key={item.field}>
                <dt>{checkLabel(item.field)}</dt>
                <dd><strong>{fieldValue(item.value)}</strong><small>{item.source} · {Math.round(item.confidence * 100)}% confidence</small></dd>
              </div>
            ))}
          </dl>
        ) : <p className="agent-trace-muted">No company fields have been recorded yet.</p>}
      </StageSection>
      )}

      {activeTab === 'signals' && (
      <StageSection title="Buying signals" description="Recent events that give a reason to reach out now." {...sectionProps('Market signal detection')}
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
                      className={`lf-status ${signal.verification === 'EVIDENCED' ? 'tone-good' : 'tone-attention'}`}
                      title={signal.verification === 'EVIDENCED'
                        ? 'The quote below was found word for word on the linked page.'
                        : 'Suggested by the model from memory; nothing stored to check it against.'}
                    >
                      <i aria-hidden="true" />{signal.verification === 'EVIDENCED' ? 'Verified source' : 'Unverified'} · {Math.round(signal.confidence * 100)}%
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
        ) : <p className="agent-trace-muted">{crawlNote ? `The last check found no usable source: ${crawlNote}.` : sourceRun('Market signal detection') ? 'No stored page or recent news gave a signal that could be quoted word for word.' : 'Signals are detected when the pipeline runs.'}</p>}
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
      )}

      {activeTab === 'score' && (
      <StageSection title="Lead score" description="Fit with your own ICP rules, recent buying signals and, once you have written to them, engagement. Every point names its reason." {...sectionProps('Lead scoring')}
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
      )}

      {activeTab === 'research' && (
      <StageSection title="Research brief" description="The model reads stored pages and news in a few steps, 3, 5 or 8 depending on the score, and stops early once it has enough. It lists what it could not find." {...sectionProps('Research synthesis')}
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
      )}

      {activeTab === 'draft' && (
      <StageSection title="Outreach draft" description="Kept for a person to approve, edit or reject before anything is sent." {...sectionProps('Outreach drafting')}
        meta={latestDraft ? sentence(latestDraft.state) : 'No draft'}
        action={onOpenOutreachReview && latestDraft ? <button type="button" className="btn btn-secondary" onClick={() => onOpenOutreachReview(latestDraft.id)}>Open in review queue <ArrowUpRight size={13} /></button> : undefined}>
        {latestDraft ? (
          <div className="lf-email">
            {lead.email && <p className="lf-email-to"><span>To</span>{lead.fullName ? `${lead.fullName} <${lead.email}>` : lead.email}</p>}
            {latestDraft.holdReason && <p className="agent-trace-fallback">Held by the fact check: {latestDraft.holdReason}</p>}
            {latestDraft.subject && <p className="lf-email-subject"><span>Subject</span>{latestDraft.subject}</p>}
            <div className="lf-email-body">{latestDraft.body}</div>
            {latestDraft.generation?.fallbackReason && <p className="agent-trace-fallback">Draft fallback: {latestDraft.generation.fallbackReason}</p>}
            <DraftFactCheck details={draftStage?.details} />
          </div>
        ) : <p className="agent-trace-muted">{draftStage?.details.exitReason ?? 'A draft is written at the end of a run, when the lead fits and there are confirmed facts to write from.'}</p>}
        {!needsFacts && !disqualified && (
          <details className="agent-trace-raw-tools">
            <summary>Facts added by your team ({facts.length}). A draft may cite these too</summary>
            <FactList facts={facts} disabled={acting} onRemove={(id) => act(() => actions.removeFact(id))} />
            <AddFactForm key={lead.id} leadId={lead.id} onAdded={() => void actions.reload()} />
          </details>
        )}
      </StageSection>
      )}

      {activeTab === 'runs' && (
        <section className="lf-stage">
          <header className="lf-stage-head">
            <div><h3>Run history</h3><p>Every pipeline run for this lead, newest first. Open one for its stage timings.</p></div>
          </header>
          {runs.length ? <RunHistory runs={runs} /> : <p className="agent-trace-muted">No pipeline run yet.</p>}
          {latest?.stages.filter((st) => st.details.fallbackReason).map((st) => (
            <p className="agent-trace-fallback" key={st.stage}>{st.stage} used its fallback in the latest run: {st.details.fallbackReason}</p>
          ))}
        </section>
      )}
      </div>
    </article>
  );
}

/** Facts people added, each with its source. */
function FactList({ facts, disabled, onRemove }: { facts: LeadFactItem[]; disabled: boolean; onRemove: (id: string) => void }) {
  if (!facts.length) return null;
  return (
    <ul className="lf-facts">
      {facts.map((fact) => {
        const href = externalUrl(fact.sourceUrl);
        return (
          <li key={fact.id}>
            <span>{fact.text} {href && <a href={href} target="_blank" rel="noreferrer">source <ArrowUpRight size={11} /></a>}</span>
            <button type="button" className="lf-icon-btn" disabled={disabled} onClick={() => onRemove(fact.id)} aria-label={`Remove fact: ${fact.text}`}><Trash2 size={13} /></button>
          </li>
        );
      })}
    </ul>
  );
}

/** The lead score as a ring; empty until the lead is scored. */
function ScoreRing({ value }: { value: number | null | undefined }) {
  const r = 19;
  const c = 2 * Math.PI * r;
  const pct = value == null ? 0 : Math.max(0, Math.min(100, value)) / 100;
  return (
    <span className="lf-ring" aria-label={value == null ? 'Not scored' : `Score ${value} of 100`}>
      <svg viewBox="0 0 48 48" width="48" height="48" aria-hidden="true">
        <circle cx="24" cy="24" r={r} className="lf-ring-track" />
        <circle cx="24" cy="24" r={r} className="lf-ring-value" strokeDasharray={`${c * pct} ${c}`} transform="rotate(-90 24 24)" />
      </svg>
      <strong>{value ?? '—'}</strong>
    </span>
  );
}

/**
 * One pipeline stage's result. If the latest run did not reach this stage,
 * the result is from an earlier run: it is labelled as such and collapsed.
 */
function StageSection({
  title, description, meta, action, freshness, source, latest, stageKey, children,
}: {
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
    <section className={`lf-stage${stale || neverRan ? ' is-stale' : ''}`}>
      <header className="lf-stage-head">
        <div><h3>{title}<span className="lf-chip">{neverRan ? 'Not run' : meta}</span></h3><p>{description}</p></div>
        {action}
      </header>

      {neverRan ? (
        <p className="agent-trace-muted">Not reached: {latest && stoppedAtQualification(latest)
          ? (stageOf(latest, 'ICP qualification')?.details.outcome === 'FIT_REVIEW' ? 'the lead is waiting for your fit review.' : 'the lead was not a fit.')
          : latest && stageOf(latest, 'Lead scoring')?.details.route === 'park' ? 'the lead was parked after scoring.'
          : 'the latest run stopped earlier.'}</p>
      ) : stale ? (
        <details className="stage-stale">
          <summary>
            Out of date: from the run at {shortTime(source?.startedAt)}. The latest run{latest && stoppedAtQualification(latest) ? ' found this lead not to be a fit' : ' stopped before this stage'}. Show the earlier result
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
