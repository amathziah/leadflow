import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { AlertCircle, CheckCircle2, Gauge } from 'lucide-react';
import { api } from '@/shared/api';
import type { QualityRate, StopCheckItem, TuningReport } from '@/shared/api';
import { ROUTES } from '@/app/routes';
import PageHeader from '@/shared/ui/PageHeader';
import '@/features/email/email.css';
import '@/features/analytics/analytics.css';

const WINDOWS = [30, 90, 365];
const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong.');
const usd = (value: number) => `$${value.toFixed(value < 0.1 ? 3 : 2)}`;

/** How well LeadFlow does on this workspace's own leads, checks of stopped leads, and suggested changes. */
export default function QualityPage() {
  const [days, setDays] = useState(90);
  const [report, setReport] = useState<TuningReport | null>(null);
  const [checks, setChecks] = useState<StopCheckItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    const [tuning, stops] = await Promise.all([api.fetchTuning(days), api.fetchStopChecks()]);
    setReport(tuning);
    setChecks(stops);
  }, [days]);

  useEffect(() => { load().catch((error) => setStatus({ kind: 'error', text: messageOf(error) })); }, [load]);

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setStatus(null);
    try {
      await action();
      await load();
      setStatus({ kind: 'success', text: done });
    } catch (error) {
      setStatus({ kind: 'error', text: messageOf(error) });
    } finally {
      setBusy(false);
    }
  };

  const q = report?.quality;
  const suggestion = report?.suggestion;

  return (
    <div className="em-page">
      <PageHeader
        eyebrow="Configuration"
        title="Quality"
        description="How often LeadFlow gets it right on your own leads, and what your results suggest changing. Nothing changes until you approve it."
        icon={Gauge}
        actions={(
          <select className="form-input" aria-label="Period" value={days} onChange={(event) => setDays(Number(event.target.value))}>
            {WINDOWS.map((d) => <option key={d} value={d}>Last {d} days</option>)}
          </select>
        )}
      />

      {status && (
        <div className={`lf-callout ${status.kind === 'success' ? 'tone-good' : 'tone-stop'}`} role={status.kind === 'error' ? 'alert' : 'status'}>
          {status.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}<div><p>{status.text}</p></div>
        </div>
      )}

      <section className="lf-stage" aria-labelledby="qa-stops">
        <header className="lf-stage-head">
          <div>
            <h3 id="qa-stops">Was it right to stop these leads? {checks.length > 0 && <span className="lf-chip">{checks.length}</span>}</h3>
            <p>About one stopped lead in ten, picked at random. Your answers show how often the rules stop a lead they should not.</p>
          </div>
        </header>
        {checks.length ? (
          <ul className="em-list">
            {checks.map((check) => (
              <li key={check.id}>
                <div className="em-account">
                  <strong><Link to={ROUTES.lead(check.lead.id)}>{check.lead.companyName}</Link></strong>
                  <span>{[check.lead.fullName, check.lead.role].filter(Boolean).join(' · ')}</span>
                  <span>{check.reason}</span>
                </div>
                <div className="em-account-actions">
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => run(() => api.answerStopCheck(check.id, true), 'Recorded: the stop was right.')}>Right to stop</button>
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => run(() => api.answerStopCheck(check.id, false), `${check.lead.companyName} is marked as a fit and is being processed.`)}>It is a fit</button>
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="em-empty">No stopped lead is waiting for a check.</p>}
      </section>

      {!report || !q ? (
        <p className="em-empty">{status?.kind === 'error' ? 'The figures could not be loaded.' : 'Loading…'}</p>
      ) : (
        <>
          <section className="lf-stage" aria-labelledby="qa-figures">
            <header className="lf-stage-head"><div><h3 id="qa-figures">Results</h3><p>Counted from what you and your prospects did, last {report.windowDays} days.</p></div></header>
            <div className="an-table-wrap">
              <table className="an-table">
                <thead><tr><th>Measure</th><th>Rate</th><th>Count</th></tr></thead>
                <tbody>
                  <Row label="Drafts rejected for a false claim" note="of drafts reviewed" value={q.falseClaims} />
                  <Row label="Drafts edited before approval" note="of drafts approved" value={q.edited} />
                  <Row label="Drafts rejected" note="of drafts reviewed" value={q.rejected} />
                  <Row label="Leads wrongly stopped" note="of stops you checked" value={q.wrongStops} />
                  <Row label="Replies" note="of leads emailed" value={q.replied} />
                  <Row label="Interested replies" note="of leads emailed" value={q.interested} />
                  <Row label="Bounced" note="of leads emailed" value={q.bounced} />
                  <Row label="Industry classifier correct" note="of its values you checked in fit reviews" value={q.classifierIndustry} />
                  <Row label="Model estimates correct" note="of its values you checked in fit reviews" value={q.modelEstimates} />
                  <tr><td>Meetings booked</td><td>—</td><td>{q.meetings}</td></tr>
                  <tr>
                    <td>Model cost per lead{q.unpricedCalls > 0 && <small>{q.unpricedCalls} calls had no known price and are left out</small>}</td>
                    <td>{q.costPerLeadUsd === null ? '—' : usd(q.costPerLeadUsd)}</td><td />
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="lf-stage" aria-labelledby="qa-tuning">
            <header className="lf-stage-head">
              <div>
                <h3 id="qa-tuning">Suggested changes</h3>
                <p>Now: fit counts for {report.current.weights.fit} points and signals for {report.current.weights.signals}; {report.current.cutoff > 0 ? `leads scoring below ${report.current.cutoff} are parked` : 'no lead is parked'}.</p>
              </div>
            </header>
            {suggestion?.waitingFor ? (
              <p className="em-empty">Not enough results to suggest anything yet. {suggestion.waitingFor}</p>
            ) : !suggestion?.weights && !suggestion?.cutoff ? (
              <p className="em-empty">Nothing to change: the current settings do as well as any alternative on your {suggestion?.sent} emailed leads.</p>
            ) : (
              <ul className="em-list">
                {suggestion.weights && (
                  <li>
                    <div className="em-account">
                      <strong>Fit {suggestion.weights.proposed.fit}, signals {suggestion.weights.proposed.signals}</strong>
                      <span>With these weights a lead that worked out would have outscored one that did not {Math.round(suggestion.weights.proposedAuc * 100)}% of the time, instead of {Math.round(suggestion.weights.currentAuc * 100)}%.</span>
                    </div>
                    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(() => api.applyTuning({ weights: suggestion.weights!.proposed }), 'New weights saved. They apply as leads are next scored.')}>Approve</button>
                  </li>
                )}
                {suggestion.cutoff && (
                  <li>
                    <div className="em-account">
                      <strong>Park leads scoring below {suggestion.cutoff.proposed}</strong>
                      <span>That would have saved {suggestion.cutoff.wouldSkip} of {suggestion.sent} emails without losing an interested lead.</span>
                    </div>
                    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(() => api.applyTuning({ cutoff: suggestion.cutoff!.proposed }), 'New cutoff saved. It applies as leads are next scored.')}>Approve</button>
                  </li>
                )}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function Row({ label, note, value }: { label: string; note: string; value: QualityRate }) {
  return (
    <tr>
      <td>{label}<small>{note}</small></td>
      <td>{value.rate === null ? '—' : `${Math.round(value.rate * 100)}%`}</td>
      <td>{value.whole ? `${value.part} of ${value.whole}` : 'none yet'}</td>
    </tr>
  );
}
