import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { AlertCircle, ArrowRight, CheckCircle2, RefreshCw } from 'lucide-react';
import { api, REJECTION_REASON_LABELS } from '@/shared/api';
import type { AttentionCounts, CriteriaPreview, IcpCriterion, ManagerDashboardData, RejectionReason, ReviewReport } from '@/shared/api';
import { ROUTES } from '@/app/routes';
import '@/features/analytics/analytics.css';

const pct = (value: number | null | undefined) => (value == null ? '—' : `${Math.round(value)}%`);
const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);

/** A rule in words, for rules saved without a caption. */
const ruleText = (rule: IcpCriterion) => {
  const field = rule.field.replace(/^custom:/, '').replace(/([A-Z])/g, ' $1').toLowerCase();
  if (rule.operator === 'between') return `${field} between ${rule.min} and ${rule.max}`;
  if (rule.operator === 'at_least') return `${field} at least ${rule.min}`;
  if (rule.operator === 'at_most') return `${field} at most ${rule.max}`;
  if (rule.operator === 'is_known') return `${field} is known`;
  return `${field}: ${(rule.values ?? []).join(', ')}`;
};

/**
 * Analytics: what is waiting on you, how leads move through the pipeline,
 * why they drop out, and how replies and draft reviews are going.
 */
export default function SalesAnalyticsPage() {
  const [data, setData] = useState<ManagerDashboardData | null>(null);
  const [review, setReview] = useState<ReviewReport | null>(null);
  const [attention, setAttention] = useState<AttentionCounts | null>(null);
  const [rules, setRules] = useState<IcpCriterion[]>([]);
  const [ruleEffect, setRuleEffect] = useState<CriteriaPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setData(await api.fetchManagerDashboard());
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load analytics right now.');
    } finally {
      setLoading(false);
    }
    // Secondary panels: a failure in one must not blank the page.
    api.fetchReviewReport(30).then(setReview).catch(() => setReview(null));
    api.fetchAttention().then(setAttention).catch(() => setAttention(null));
    api.fetchIcp()
      .then(async (icp) => {
        const saved = icp.rules ?? [];
        setRules(saved);
        // The rules preview is plain code over the stored leads: no model call.
        setRuleEffect(saved.length ? await api.previewCriteria(saved) : null);
      })
      .catch(() => { setRules([]); setRuleEffect(null); });
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!data) {
    return (
      <div className="li-state route-state" role={loadError ? 'alert' : 'status'}>
        <span className="li-state-icon">{loading ? <RefreshCw size={19} className="animate-spin" /> : <AlertCircle size={19} />}</span>
        <strong>{loading ? 'Loading analytics…' : 'Analytics could not be loaded'}</strong>
        {!loading && <><p>{loadError || 'Try again in a moment.'}</p><button type="button" className="btn btn-secondary" onClick={load}>Try again</button></>}
      </div>
    );
  }

  const { overview, funnel, outreachPipeline: outreach, responseClassifications: replies, observability: queue } = data;
  const sent = outreach.dispatchedSent;
  const replyTotal = replies.interested + replies.followUp + replies.notInterested + replies.unsubscribe;
  const funnelPeak = Math.max(...funnel.map((s) => s.count), 1);

  const waiting = [
    { n: outreach.draftsPendingReview, text: `draft${outreach.draftsPendingReview === 1 ? '' : 's'} to review before sending`, to: ROUTES.review },
    { n: attention?.repliesToRead ?? 0, text: `${attention?.repliesToRead === 1 ? 'reply needs' : 'replies need'} a person to read`, to: ROUTES.replies },
    { n: attention?.unclearSends ?? 0, text: `email${attention?.unclearSends === 1 ? '' : 's'} may or may not have been sent`, to: ROUTES.review },
    { n: attention?.fitReview ?? 0, text: `lead${attention?.fitReview === 1 ? ' needs' : 's need'} your fit decision`, to: `${ROUTES.leads}?status=FIT_REVIEW` },
    { n: attention?.needsFacts ?? 0, text: `lead${attention?.needsFacts === 1 ? ' needs' : 's need'} a fact before a draft`, to: `${ROUTES.leads}?status=NEEDS_FACTS` },
    { n: attention?.stopChecks ?? 0, text: `stopped lead${attention?.stopChecks === 1 ? '' : 's'} to check`, to: ROUTES.quality },
    { n: outreach.approvedReadyToSend, text: `approved draft${outreach.approvedReadyToSend === 1 ? '' : 's'} not sent yet`, to: ROUTES.review },
  ].filter((item) => item.n > 0);

  // Rules that remove leads, most first. Nice-to-haves never remove a lead.
  const blockers = ruleEffect
    ? rules
      .filter((rule) => rule.kind !== 'nice')
      .map((rule) => ({ rule, stats: ruleEffect.perCriterion[rule.id] ?? { failed: 0, unknown: 0, matched: 0 } }))
      .sort((a, b) => (b.stats.failed + b.stats.unknown) - (a.stats.failed + a.stats.unknown))
    : [];
  const blockerPeak = Math.max(...blockers.map((b) => b.stats.failed + b.stats.unknown), 1);

  const groups = review?.groups ?? [];

  return (
    <div className="an-page">
      <header className="an-toolbar">
        <div>
          <h1>Analytics</h1>
          <p>Where your pipeline stands, what is waiting on you, and why leads drop out.</p>
        </div>
        <button type="button" className="btn btn-secondary lf-square" onClick={load} disabled={loading} aria-label="Refresh" title="Refresh">
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </header>

      {loadError && <div className="lf-callout tone-stop" role="alert"><AlertCircle size={16} /><div><p>Refresh failed: {loadError}</p></div></div>}

      <section className={`an-waiting${waiting.length ? '' : ' is-clear'}`} aria-label="Waiting on you">
        {waiting.length ? waiting.map((item) => (
          <Link key={item.text} to={item.to} className="an-waiting-item">
            <strong>{item.n}</strong><span>{item.text}</span><ArrowRight size={14} />
          </Link>
        )) : <p><CheckCircle2 size={15} /> Nothing is waiting on you.</p>}
      </section>

      <section className="an-kpis" aria-label="Headline numbers">
        <Kpi label="Leads" value={overview.totalLeads.toLocaleString()} note={`${overview.totalCompanies.toLocaleString()} companies`} />
        <Kpi label="Qualified" value={overview.qualifiedLeads.toLocaleString()} note={overview.qualificationRatePercent == null ? 'No leads yet' : `${pct(overview.qualificationRatePercent)} of leads fit your ICP`} />
        <Kpi label="Outreach sent" value={sent.toLocaleString()} note={sent ? `${share(sent, overview.qualifiedLeads) ?? '—'}% of qualified leads` : 'Nothing sent yet'} />
        <Kpi label="Reply rate" value={pct(overview.responseRatePercent)} note={overview.responseRatePercent == null ? 'Measured once outreach is sent' : `${replies.interested} interested`} />
      </section>

      <div className="an-grid">
        <section className="lf-stage" aria-labelledby="an-funnel">
          <header className="lf-stage-head"><div><h3 id="an-funnel">Funnel</h3><p>How many leads reach each stage.</p></div></header>
          <ol className="an-funnel">
            {funnel.map((step, index) => {
              const prev = funnel[index - 1]?.count;
              const conv = index > 0 ? share(step.count, prev ?? 0) : null;
              return (
                <li key={step.stage}>
                  <span className="an-funnel-label">{step.stage}</span>
                  <span className="an-bar"><span style={{ width: `${(step.count / funnelPeak) * 100}%` }} /></span>
                  <strong>{step.count.toLocaleString()}</strong>
                  <small>{conv == null ? '' : `${conv}%`}</small>
                </li>
              );
            })}
          </ol>
          <p className="an-foot">Percentages are the share of the previous stage that moved on.</p>
        </section>

        <section className="lf-stage" aria-labelledby="an-blockers">
          <header className="lf-stage-head">
            <div><h3 id="an-blockers">Why leads don't qualify</h3><p>How many leads each rule removes today.</p></div>
            <Link className="btn btn-secondary" to={ROUTES.icp}>Edit rules</Link>
          </header>
          {!rules.length ? (
            <p className="agent-trace-muted">No rules yet. Set up your ideal customer in ICP Studio.</p>
          ) : !ruleEffect ? (
            <p className="agent-trace-muted">Checking your leads…</p>
          ) : (
            <ul className="an-blockers">
              {blockers.map(({ rule, stats }) => {
                const out = stats.failed + stats.unknown;
                return (
                  <li key={rule.id} className={rule.kind === 'exclude' ? 'is-exclude' : ''}>
                    <span className="an-blocker-label">{rule.label || ruleText(rule)}<small>{rule.kind === 'exclude' ? 'Exclusion' : 'Must have'}{stats.unknown ? ` · ${stats.unknown} missing data` : ''}</small></span>
                    <span className="an-bar is-stop"><span style={{ width: `${(out / blockerPeak) * 100}%` }} /></span>
                    <strong>{out}</strong>
                  </li>
                );
              })}
            </ul>
          )}
          {ruleEffect && <p className="an-foot">Of {ruleEffect.total} leads, {ruleEffect.counts.QUALIFIED} pass every rule. A lead can fail more than one rule.</p>}
        </section>

        <section className="lf-stage" aria-labelledby="an-replies">
          <header className="lf-stage-head"><div><h3 id="an-replies">Replies</h3><p>{replyTotal ? `${replyTotal} repl${replyTotal === 1 ? 'y' : 'ies'} classified.` : 'Classified replies appear here once leads answer.'}</p></div></header>
          <ul className="an-replies">
            <li className="tone-good"><strong>{replies.interested}</strong><span>Interested</span></li>
            <li className="tone-attention"><strong>{replies.followUp}</strong><span>Follow up</span></li>
            <li className="tone-stop"><strong>{replies.notInterested}</strong><span>Not interested</span></li>
            <li className="tone-stop"><strong>{replies.unsubscribe}</strong><span>Unsubscribe</span></li>
          </ul>
        </section>

        <section className="lf-stage" aria-labelledby="an-review">
          <header className="lf-stage-head"><div><h3 id="an-review">Draft reviews</h3><p>How people treat the AI's drafts, last {review?.windowDays ?? 30} days.</p></div></header>
          {groups.length ? (
            <div className="an-table-wrap">
              <table className="an-table">
                <thead><tr><th>Prompt · model</th><th>Decided</th><th>Approved</th><th>Unedited</th><th>Top rejection</th></tr></thead>
                <tbody>
                  {groups.map((g) => {
                    const top = (Object.entries(g.rejectionReasons) as [RejectionReason, number][]).sort((a, b) => b[1] - a[1])[0];
                    const rate = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
                    return (
                      <tr key={`${g.promptVersion}|${g.model}|${g.generatedBy}`}>
                        <td>{g.promptVersion}<small>{g.generatedBy === 'llm' ? g.model : g.generatedBy === 'fallback' ? 'template fallback' : 'before tracking'}</small></td>
                        <td>{g.decided}</td>
                        <td>{rate(g.approvalRate)}</td>
                        <td>{rate(g.approvedUneditedRate)}</td>
                        <td>{top ? `${REJECTION_REASON_LABELS[top[0]]} (${top[1]})` : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : <p className="agent-trace-muted">No drafts approved or rejected yet. Decisions in Human Review show up here.</p>}
        </section>
      </div>

      <p className="an-status">
        Pipeline: {queue.activeQueueSize ? `${queue.activeQueueSize} run${queue.activeQueueSize === 1 ? '' : 's'} in progress` : 'idle'}
        {queue.dlq > 0 && <> · <span className="an-status-warn">{queue.dlq} run{queue.dlq === 1 ? '' : 's'} gave up after retrying</span> (see the lead's Runs tab)</>}
      </p>
    </div>
  );
}

function Kpi({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="an-kpi">
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{note}</small>
    </div>
  );
}
