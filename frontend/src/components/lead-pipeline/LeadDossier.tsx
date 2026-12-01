import AgentRunTrace from '../AgentRunTrace';
import type { EvidenceDocumentItem, Lead360Data } from '../../services/api';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  ArrowUpRight,
  Building2,
  Ban,
  Cpu,
  FileText,
  Globe2,
  Mail,
  MapPin,
  RefreshCw,
  Send,
  ShieldCheck,
  Users,
  Zap,
} from 'lucide-react';

type Props = {
  data: Lead360Data;
  processing: boolean;
  pipelineBusy: boolean;
  onRunPipeline: () => void;
  onOpenOutreachReview?: () => void;
};

const externalWebsite = (website: string) => {
  try {
    const url = new URL(website.includes('://') ? website : `https://${website}`);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

const safeSourceUrl = (value: string) => {
  try {
    const url = new URL(value);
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

/** ICP checks the lead failed, from the latest qualification snapshot. */
const failedChecks = (qualification: Lead360Data['agentTrace']['qualification']): string[] => {
  const checks = qualification?.metadata?.checks;
  if (!checks || typeof checks !== 'object') return [];
  return Object.values(checks as Record<string, { passed?: boolean; reason?: string }>)
    .filter((c) => c && c.passed === false && c.reason)
    .map((c) => c.reason as string);
};

/** Why the last signal stage had no pages to work from, if it said. */
const noEvidenceReason = (events: Lead360Data['agentTrace']['events']): string | null => {
  const latest = events.find((e) => e.metadata?.stage === 'Market signal detection' && e.metadata?.status === 'COMPLETED');
  return typeof latest?.metadata?.noEvidenceReason === 'string' ? latest.metadata.noEvidenceReason : null;
};

const painPointText = (point: string | { area?: string; description?: string }, index: number) => {
  if (typeof point === 'string') return point;
  return [point.area || `Insight ${index + 1}`, point.description].filter(Boolean).join(' — ');
};

export default function LeadDossier({ data, processing, pipelineBusy, onRunPipeline, onOpenOutreachReview }: Props) {
  const { lead, score, signals, research, outreach, agentTrace, evidence } = data;
  const website = lead.website ? externalWebsite(lead.website) : null;
  const latestDraft = outreach[0];
  // The pipeline stops at qualification for leads outside the ICP; later
  // sections are "not run", not "not run yet".
  const disqualified = lead.status === 'DISQUALIFIED';
  const failed = failedChecks(agentTrace.qualification);
  const stopped = disqualified
    ? { title: 'Not run: lead is outside the ICP', detail: 'The pipeline stops after qualification for disqualified leads.' }
    : null;
  const documents = evidence?.documents ?? [];
  const livePages = documents.filter((d) => !d.retiredAt).length;
  const crawl = evidence?.crawl;
  const crawlNote = noEvidenceReason(agentTrace.events);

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
          <div className="li-profile-score">
            <strong>{score.totalScore ?? '—'}</strong><span>/ 100</span>
            <small>{score.formulaVersion ? `Formula ${score.formulaVersion}` : 'Not scored yet'}</small>
          </div>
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
            <strong>Stopped at ICP qualification</strong>
            {failed.length > 0
              ? <ul>{failed.map((reason) => <li key={reason}>{reason}</li>)}</ul>
              : <p>This lead does not match the ideal customer profile.</p>}
            <p>Scoring, signals, research and drafting do not run for disqualified leads. Running the pipeline again only repeats this check; to change the outcome, update the ICP or the lead's details.</p>
          </div>
        </section>
      )}

      <AgentRunTrace
        events={agentTrace.events}
        runs={agentTrace.runs}
        qualification={agentTrace.qualification}
        enrichment={agentTrace.enrichment}
        signals={signals}
        research={research}
        score={score}
        outreach={outreach}
      />

      <section className="li-dossier-card">
        <SectionHeading icon={ShieldCheck} title="Score breakdown" description="Understand which factors contributed to the current score." meta={score.explanation?.length ? `${score.explanation.length} factors` : 'Awaiting score'} />
        {score.explanation?.length ? (
          <div className="li-factor-list">
            {score.explanation.map((factor, index) => (
              <article className="li-factor" key={`${factor.factor}-${index}`}>
                <div className="li-factor-top"><strong>{factor.factor}</strong><span>{factor.points} <small>/ {factor.max}</small></span></div>
                <p>{factor.reason}</p>
                <div className="li-factor-track" aria-label={`${factor.factor}: ${factor.points} of ${factor.max}`}>
                  <span style={{ width: `${factor.max ? Math.max(0, Math.min(100, factor.points / factor.max * 100)) : 0}%` }} />
                </div>
              </article>
            ))}
          </div>
        ) : stopped ? <EmptyInline icon={ShieldCheck} {...stopped} /> : <EmptyInline icon={ShieldCheck} title="Scoring details are not available" detail="Run the pipeline to evaluate and explain this lead's score." onAction={onRunPipeline} actionLabel={processing ? 'Running…' : 'Run pipeline'} disabled={pipelineBusy} />}
      </section>

      <section className="li-dossier-card">
        <SectionHeading icon={Zap} title="Market signals" description="Events recorded for this company, with source details where available." meta={`${signals.length} ${signals.length === 1 ? 'signal' : 'signals'}`} />
        {signals.length ? (
          <div className="li-signal-list">
            {signals.map((signal) => (
              <article className="li-signal" key={signal.id}>
                <div className="li-signal-top">
                  <strong>{signal.headline}</strong>
                  <span
                    className={`li-signal-verification ${signal.verification === 'EVIDENCED' ? 'is-evidenced' : 'is-unverified'}`}
                    title={signal.verification === 'EVIDENCED'
                      ? 'The quote below was found word for word on the linked page.'
                      : 'Suggested by the model from memory; nothing stored to check it against.'}
                  >
                    {signal.verification === 'EVIDENCED' ? 'Verified source' : 'Unverified'}
                  </span>
                </div>
                {signal.detail && <p>{signal.detail}</p>}
                {signal.evidenceQuote && (
                  <blockquote className="li-signal-quote">
                    “{signal.evidenceQuote}”
                    {signal.evidenceDate && <small> · published {new Date(signal.evidenceDate).toLocaleDateString()}</small>}
                  </blockquote>
                )}
                <div className="li-signal-meta"><span>{signal.type.replace(/_/g, ' ')}</span><span>{signal.source}</span><time dateTime={signal.detectedAt}>{new Date(signal.detectedAt).toLocaleDateString()}</time>{signal.sourceUrl && safeSourceUrl(signal.sourceUrl) && <a href={safeSourceUrl(signal.sourceUrl)!} target="_blank" rel="noreferrer">Open source <ArrowUpRight size={12} /></a>}</div>
              </article>
            ))}
          </div>
        ) : stopped ? <EmptyInline icon={Zap} {...stopped} /> : <EmptyInline icon={Zap} title="No signals recorded" detail={crawlNote ? `The last check found no usable source: ${crawlNote}.` : 'Signals will appear here after the pipeline checks this company.'} onAction={onRunPipeline} actionLabel={processing ? 'Running…' : 'Run signal research'} disabled={pipelineBusy} />}
      </section>

      <section className="li-dossier-card">
        <SectionHeading
          icon={FileText}
          title="Website evidence"
          description="Pages stored from the company's site and from news coverage. Signals must quote one of these word for word."
          meta={documents.length ? `${livePages} ${livePages === 1 ? 'page' : 'pages'}${documents.length > livePages ? ` · ${documents.length - livePages} gone` : ''}` : crawlNote ? 'No usable pages' : 'Not crawled'}
        />
        {crawl && (crawl.lastCrawledAt || Object.keys(crawl.targetsByStatus).length > 0) && (
          <p className="li-crawl-summary">
            {[
              crawl.lastCrawledAt && `Last crawled ${dateText(crawl.lastCrawledAt)}`,
              crawl.nextCrawlAt && `next check due ${dateText(crawl.nextCrawlAt)}`,
              `${Object.values(crawl.targetsByStatus).reduce((n, c) => n + (c ?? 0), 0)} pages tracked`,
              crawl.targetsByStatus.FAILED && `${crawl.targetsByStatus.FAILED} failing`,
              crawl.targetsByStatus.SKIPPED && `${crawl.targetsByStatus.SKIPPED} without enough text`,
              crawl.rendered > 0 && `${crawl.rendered} needed a browser to render`,
            ].filter(Boolean).join(' · ')}
          </p>
        )}
        {documents.length ? (
          <div className="li-signal-list">
            {documents.map((doc) => (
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
                  {safeSourceUrl(doc.url) && <a href={safeSourceUrl(doc.url)!} target="_blank" rel="noreferrer">Open page <ArrowUpRight size={12} /></a>}
                </div>
                {doc.retiredAt && <p>No longer used for new signals; kept so existing citations still resolve.</p>}
              </article>
            ))}
          </div>
        ) : stopped
          ? <EmptyInline icon={FileText} title="Not crawled: lead is outside the ICP" detail="The website is only crawled for qualified leads." />
          : <EmptyInline icon={FileText} title="No pages stored" detail={crawlNote ? `Last attempt: ${crawlNote}.` : "Pages are fetched from the company's site when the pipeline looks for signals."} />}
      </section>

      <section className="li-dossier-card">
        <SectionHeading icon={Globe2} title="Research dossier" description="Company context synthesized from available profile, signal, and history data." meta={research ? `${Math.round(research.confidenceScore * 100)}% confidence` : 'Not researched'} />
        {research ? (
          <div className="li-research-content">
            <p className="li-research-summary">{research.summary}</p>
            {research.painPoints?.length > 0 && (
              <div className="li-pain-points"><h4>Potential operating priorities</h4><ul>{research.painPoints.map((point, index) => <li key={index}>{painPointText(point, index)}</li>)}</ul></div>
            )}
            {research.qualificationReasons?.length > 0 && (
              <div className="li-pain-points"><h4>Qualification context</h4><ul>{research.qualificationReasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul></div>
            )}
            <p className="li-research-footnote">Treat model-synthesized context as a research lead and verify claims against the linked evidence.</p>
          </div>
) : stopped ? <EmptyInline icon={Globe2} {...stopped} /> : <EmptyInline icon={Globe2} title="Research has not been generated" detail="Run the pipeline to collect context and produce a structured company dossier." onAction={onRunPipeline} actionLabel={processing ? 'Running…' : 'Run research'} disabled={pipelineBusy} />}
      </section>

      <section className="li-dossier-card">
        <SectionHeading
          icon={Send}
          title="Outreach draft"
          description="Personalized copy is kept for human review before delivery."
          meta={latestDraft?.state || 'No draft'}
          action={onOpenOutreachReview ? <button type="button" className="li-text-action" onClick={onOpenOutreachReview}>Open review queue <ArrowUpRight size={13} /></button> : undefined}
        />
        {latestDraft ? (
          <div className="li-draft-preview">
            {latestDraft.subject && <h4>{latestDraft.subject}</h4>}
            <p>{latestDraft.body}</p>
            {latestDraft.generation?.generatedBy && <small>Generated by {latestDraft.generation.generatedBy === 'llm' ? 'model' : 'fallback'}{latestDraft.generation.model ? ` · ${latestDraft.generation.model}` : ''}</small>}
          </div>
) : stopped ? <EmptyInline icon={Send} {...stopped} /> : <EmptyInline icon={Send} title="No outreach draft yet" detail="Run the pipeline to generate a draft grounded in the research and signals." onAction={onRunPipeline} actionLabel={processing ? 'Running…' : 'Generate outreach'} disabled={pipelineBusy} />}
      </section>
    </div>
  );
}

function SectionHeading({
  icon: Icon,
  title,
  description,
  meta,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  meta: string;
  action?: ReactNode;
}) {
  return (
    <header className="li-section-heading">
      <span className="li-section-icon"><Icon size={16} /></span>
      <div className="li-section-copy"><h3>{title}</h3><p>{description}</p></div>
      {action}
      <span className="li-section-meta">{meta}</span>
    </header>
  );
}

function EmptyInline({
  icon: Icon,
  title,
  detail,
  onAction,
  actionLabel,
  disabled = false,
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
