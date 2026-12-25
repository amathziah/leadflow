import { useState, useEffect } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ROUTES } from '@/app/routes';
import { api, refusedSentences, REJECTION_REASON_LABELS } from '@/shared/api';
import type { OutreachMessageItem, EmailAccount, LeadFactItem, RefusedSentence, RejectionReason, ClaimVerdict, UnclearSend } from '@/shared/api';
import AddFactForm from '@/shared/ui/AddFactForm';
import PageHeader from '@/shared/ui/PageHeader';
import {
  ShieldAlert,
  CheckCircle2,
  Send,
  XCircle,
  FileEdit,
  ShieldCheck,
  Sparkles,
  RefreshCw,
  Building2,
  Mail,
  Globe,
  Copy,
  Download,
  AlertTriangle,
  Zap,
} from 'lucide-react';

type Status = { kind: 'info' | 'success' | 'error'; text: string } | null;

const VERDICT_LABELS: Record<ClaimVerdict, string> = {
  SUPPORTED: 'Supported',
  UNSUPPORTED: 'Not supported by its sources',
  CONTRADICTED: 'Contradicted by its sources',
  UNCHECKED: 'Not checked',
};

/** Added below every email when it is sent (mirrors the backend). */
const OPT_OUT_LINE = 'If you would rather not hear from me again, reply "unsubscribe".';

/** RFC-4180 quoting so exported copy survives commas, quotes and newlines. */
const csvCell = (value: unknown): string => {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${s.replace(/"/g, '""')}"`;
};

const formatDate = (value?: string | null) => {
  if (!value) return 'Recently created';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Recently created' : date.toLocaleString();
};

/** The review queue. /review/:messageId opens that draft; Back returns to the previous one. */
export default function OutreachReviewPage() {
  const navigate = useNavigate();
  const { messageId } = useParams();
  const [messages, setMessages] = useState<OutreachMessageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedMessage, setSelectedMessage] = useState<OutreachMessageItem | null>(null);
  const [editedSubject, setEditedSubject] = useState('');
  const [editedBody, setEditedBody] = useState('');
  const [rejectReason, setRejectReason] = useState<RejectionReason | ''>('');
  const [reviewerNotes, setReviewerNotes] = useState('');
  const [actionStatus, setActionStatus] = useState<Status>(null);
  // null while loading, or when the list could not be read.
  const [accounts, setAccounts] = useState<EmailAccount[] | null>(null);
  const [accountId, setAccountId] = useState('');
  const [recipient, setRecipient] = useState('');
  /** Sentences the fact check refused on the last approval attempt. */
  const [refused, setRefused] = useState<RefusedSentence[]>([]);
  const [unclear, setUnclear] = useState<UnclearSend[]>([]);

  const loadUnclear = () => api.fetchUnclearSends().then(setUnclear).catch(() => setUnclear([]));

  const loadPending = async (preserveSelection = false) => {
    try {
      setLoading(true);
      const data = await api.fetchPendingOutreach();
      setMessages(data);
      if (preserveSelection && selectedMessage) return;
      if (selectedMessage && data.some((message) => message.id === selectedMessage.id)) {
        return;
      }
      if (data.length > 0) {
        // The draft named in the URL if it is still in the queue, else the first.
        selectMessage(data.find((message) => message.id === messageId) ?? data[0]);
      } else {
        if (messageId) navigate(ROUTES.review, { replace: true });
        setSelectedMessage(null);
        setEditedSubject('');
        setEditedBody('');
        setReviewerNotes('');
      }
    } catch (err: any) {
      setActionStatus({ kind: 'error', text: err.message || 'Failed to load the review queue.' });
    } finally {
      setLoading(false);
    }
  };

  // Back/forward, or a link from a lead: open the draft the URL names.
  useEffect(() => {
    if (!messageId || messageId === selectedMessage?.id) return;
    const named = messages.find((message) => message.id === messageId);
    if (named) selectMessage(named);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageId, messages]);

  useEffect(() => {
    loadPending();
    void loadUnclear();
    api.fetchEmailAccounts()
      .then((list) => {
        setAccounts(list);
        setAccountId(list.find((account) => account.isDefault)?.id ?? '');
      })
      .catch(() => setAccounts(null));
  }, []);

  /** Shows a draft and puts its id in the URL (replacing, unless the reviewer clicked it). */
  const selectMessage = (msg: OutreachMessageItem, history: 'push' | 'replace' = 'replace') => {
    if (msg.id !== messageId) navigate(ROUTES.reviewDraft(msg.id), { replace: history === 'replace' });
    setSelectedMessage(msg);
    setEditedSubject(msg.subject || '');
    setEditedBody(msg.body);
    setRecipient(msg.lead?.email || '');
    setReviewerNotes('');
    setRejectReason('');
    setRefused([]);
    setActionStatus(null);
    // Starts this draft's review clock (first open only); best effort.
    api.startReview(msg.id).catch(() => {});
  };

  const handleApprove = async () => {
    if (!selectedMessage) return;
    try {
      setRefused([]);
      setActionStatus({ kind: 'info', text: 'Checking the text against its sources…' });
      await api.approveOutreach(selectedMessage.id, reviewerNotes, editedSubject, editedBody);
      setSelectedMessage({ ...selectedMessage, state: 'APPROVED', subject: editedSubject, body: editedBody, holdReason: null });
      await loadPending(true);
      setActionStatus({ kind: 'success', text: 'Approved. You can now send or copy it.' });
    } catch (err: any) {
      setRefused(refusedSentences(err));
      setActionStatus({ kind: 'error', text: err.message });
    }
  };

  const handleReject = async () => {
    if (!selectedMessage) return;
    if (!rejectReason) {
      setActionStatus({ kind: 'error', text: 'Choose a rejection reason first. Reasons are counted per prompt version to improve the drafts.' });
      return;
    }
    try {
      setActionStatus({ kind: 'info', text: 'Rejecting...' });
      await api.rejectOutreach(selectedMessage.id, rejectReason, reviewerNotes || undefined);
      await loadPending();
      setActionStatus({ kind: 'success', text: 'Rejected.' });
    } catch (err: any) {
      setActionStatus({ kind: 'error', text: err.message });
    }
  };

  /**
   * Sends for real over SMTP. The server only advances the message to SENT
   * once the mail server has accepted it, so a failure here means nothing was
   * delivered and the draft stays APPROVED.
   */
  const handleSend = async () => {
    if (!selectedMessage) return;
    const to = recipient.trim();
    const from = accounts?.find((account) => account.id === accountId)?.email;
    if (!window.confirm(`Send this email from ${from} to ${to}? This delivers a real message.`)) return;
    try {
      setActionStatus({ kind: 'info', text: `Sending to ${to}...` });
      await api.dispatchOutreach(selectedMessage.id, { accountId, to });
      await loadPending();
      setActionStatus({ kind: 'success', text: `Sent to ${to} from ${from}.` });
    } catch (err: any) {
      setActionStatus({ kind: 'error', text: err.message });
      void loadUnclear();
    }
  };

  const handleFactAdded = (fact: LeadFactItem) => {
    if (!selectedMessage?.lead) return;
    const lead = { ...selectedMessage.lead, facts: [...(selectedMessage.lead.facts ?? []), fact] };
    setSelectedMessage({ ...selectedMessage, lead });
    setMessages((list) => list.map((m) => (m.lead?.id === lead.id ? { ...m, lead: { ...m.lead, facts: lead.facts } } : m)));
    setRefused([]);
    setActionStatus({ kind: 'success', text: 'Fact saved. Approve again to check the text against it.' });
  };

  /** A person says whether a cut-off email arrived. LeadFlow never sends it again by itself. */
  const handleResolve = async (item: UnclearSend, wasSent: boolean) => {
    try {
      await api.resolveUnclearSend(item.id, wasSent);
      await Promise.all([loadUnclear(), loadPending(true)]);
      setActionStatus({ kind: 'success', text: wasSent ? 'Recorded as sent.' : 'Recorded as not sent. It is back in the queue, approved, and can be sent again.' });
    } catch (err: any) {
      setActionStatus({ kind: 'error', text: err.message });
    }
  };

  /** Manual path: works regardless of whether SMTP is set up. */
  const handleCopy = async () => {
    if (!selectedMessage) return;
    const body = `${editedBody}\n\n${OPT_OUT_LINE}`;
    const text = editedSubject ? `Subject: ${editedSubject}\n\n${body}` : body;
    try {
      await navigator.clipboard.writeText(text);
      setActionStatus({ kind: 'success', text: 'Copied to clipboard.' });
    } catch {
      setActionStatus({ kind: 'error', text: 'Clipboard blocked by the browser. Select the text manually.' });
    }
  };

  /** Exports the whole queue so it can be worked in a mail merge or CRM. */
  const handleExportCsv = () => {
    if (messages.length === 0) return;
    const header = ['Name', 'Email', 'Company', 'Role', 'Channel', 'State', 'Subject', 'Body'];
    const rows = messages.map((m) =>
      [
        m.lead?.fullName,
        m.lead?.email,
        m.lead?.companyName,
        m.lead?.role,
        m.channel,
        m.state,
        m.subject,
        m.body,
      ]
        .map(csvCell)
        .join(',')
    );
    const blob = new Blob([[header.map(csvCell).join(','), ...rows].join('\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `leadflow-outreach-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setActionStatus({ kind: 'success', text: `Exported ${messages.length} message(s).` });
  };

  // The server sends the approved text, so a later edit must be approved first.
  const editedSinceApproval = selectedMessage?.state === 'APPROVED'
    && (editedSubject !== (selectedMessage.subject ?? '') || editedBody !== selectedMessage.body);

  // Why sending may be unavailable — shown to the user instead of a dead button.
  const sendBlockedReason = (): string | null => {
    if (!selectedMessage) return 'No message selected.';
    if (selectedMessage.state !== 'APPROVED') return 'Approve the message before sending.';
    if (editedSinceApproval) return 'You changed the text. Approve it again before sending.';
    if (selectedMessage.channel !== 'EMAIL')
      return 'Automated sending supports email only — use Copy for LinkedIn.';
    if (accounts?.length === 0) return 'No mailbox is connected — use Copy or Export instead.';
    if (!accountId) return 'Choose a mailbox to send from.';
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(recipient.trim())) return 'Enter one valid recipient address.';
    return null;
  };
  const blockedReason = sendBlockedReason();
  const actionBusy = actionStatus?.kind === 'info';

  return (
    <div className="outreach-review-page">
      <PageHeader
        eyebrow="Governance gate"
        title="Outreach review"
        description={<>Best leads first. Every message moves through <strong>Draft → Approved → Sent</strong>. Each lead has at most one open draft: a newer run or a disqualification retires the older one.</>}
        icon={ShieldAlert}
        actions={<div className="or-header-actions">
          <button
            onClick={handleExportCsv}
            disabled={messages.length === 0}
            className="btn btn-secondary or-header-button"
            title="Download the queue as CSV"
          >
            <Download size={15} /> Export queue
          </button>
          <button onClick={() => loadPending()} className="btn btn-secondary or-header-button" disabled={loading}>
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} /> Refresh queue
          </button>
        </div>}
      />

      {accounts?.length === 0 && (
        <div className="or-manual-notice" role="status">
          <AlertTriangle size={17} />
          <div>
            <strong>Email is in manual mode</strong>
            <p>No mailbox is connected. <Link to={ROUTES.email}>Connect one</Link> to send from here, or copy or export approved drafts and send them yourself.</p>
          </div>
        </div>
      )}

      {actionStatus && (
        <div className={`or-feedback ${actionStatus.kind}`} role={actionStatus.kind === 'error' ? 'alert' : 'status'} aria-live="polite">
          {actionStatus.kind === 'error' ? <AlertTriangle size={16} /> : actionStatus.kind === 'success' ? <CheckCircle2 size={16} /> : <RefreshCw size={16} className="animate-spin" />}
          <span>{actionStatus.text}</span>
        </div>
      )}

      {unclear.map((item) => (
        <div key={item.id} className="lf-callout tone-attention or-unclear" role="status">
          <AlertTriangle size={16} />
          <div>
            <strong>Did this email arrive? {item.lead.companyName}{item.subject ? `: “${item.subject}”` : ''}</strong>
            <p>{item.sendUnclear} Look in the sent folder of {item.sentFrom ?? 'the mailbox'} for a message to {item.sentTo ?? 'the lead'} on {formatDate(item.sentAt)}. LeadFlow will not send it again by itself.</p>
          </div>
          <div className="lf-callout-actions">
            <button type="button" className="btn btn-secondary" onClick={() => handleResolve(item, true)}>It was sent</button>
            <button type="button" className="btn btn-secondary" onClick={() => handleResolve(item, false)}>It was not</button>
          </div>
        </div>
      ))}

      <div className="or-workspace">
        <section className="or-queue" aria-labelledby="or-queue-title">
          <header className="or-section-header">
            <div>
              <p className="or-overline">Human approval</p>
              <h2 id="or-queue-title">Review queue</h2>
            </div>
            <span className="or-count">{messages.length}</span>
          </header>
          <div className="or-queue-list">
            {loading && messages.length === 0 ? (
              <div className="or-queue-state">
                <RefreshCw size={18} className="animate-spin" />
                <span>Loading review queue…</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="or-queue-empty">
                <CheckCircle2 size={22} />
                <strong>Nothing to review or send</strong>
                <p>New drafts will appear here after the lead pipeline generates them.</p>
              </div>
            ) : messages.map((message) => {
              const isSelected = selectedMessage?.id === message.id;
              return (
                <button
                  key={message.id}
                  type="button"
                  className={`or-queue-item ${isSelected ? 'selected' : ''}`}
                  onClick={() => selectMessage(message, 'push')}
                  disabled={actionBusy}
                  aria-pressed={isSelected}
                  aria-label={`Review ${message.lead?.fullName || 'Target Lead'} at ${message.lead?.companyName || 'unknown company'}`}
                >
                  <span className="or-item-topline">
                    <span className="or-person-name">{message.lead?.fullName || 'Target Lead'}</span>
                    <span className={`or-state ${message.state.toLowerCase()}`}>{message.holdReason ? 'HELD' : message.state}</span>
                  </span>
                  <span className="or-company-line">
                    {message.lead?.companyName || 'Company unavailable'}
                    {message.lead?.role ? ` · ${message.lead.role}` : ''}
                  </span>
                  <span className="or-item-meta">
                    <span>{message.channel === 'EMAIL' ? <Mail size={13} /> : <Globe size={13} />}{message.channel === 'EMAIL' ? 'Email' : 'LinkedIn'}</span>
                    {message.lead?.leadScore != null && <span title="Lead score">Score {message.lead.leadScore}</span>}
                    <span>{formatDate(message.createdAt)}</span>
                  </span>
                  <span className="or-item-subject">{message.subject || 'No subject line'}</span>
                  <span className="or-item-preview">{message.body}</span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="or-editor" aria-labelledby="or-editor-title">
          {!selectedMessage ? (
            <div className="or-editor-empty">
              <span className="or-empty-icon"><FileEdit size={20} /></span>
              <h2 id="or-editor-title">Select a draft to review</h2>
              <p>Choose a message from the queue to inspect its evidence, edit the copy, and record your decision.</p>
            </div>
          ) : (
            <>
              <header className="or-editor-header">
                <div className="or-editor-identity">
                  <span className="or-company-icon"><Building2 size={18} /></span>
                  <div className="or-identity-copy">
                    <p className="or-overline">{selectedMessage.channel === 'EMAIL' ? 'Email draft' : 'LinkedIn draft'}</p>
                    <h2 id="or-editor-title">{selectedMessage.lead?.companyName || 'Company unavailable'}</h2>
                    <p>{selectedMessage.lead?.fullName || 'Target Lead'}{selectedMessage.lead?.role ? ` · ${selectedMessage.lead.role}` : ''}</p>
                  </div>
                </div>
                <span className={`or-state or-state-large ${selectedMessage.state.toLowerCase()}`}>{selectedMessage.state}</span>
              </header>

              <div className="or-editor-body">
                {selectedMessage.holdReason && (
                  <div className="lf-callout tone-attention" role="status">
                    <AlertTriangle size={16} />
                    <div><strong>Held by the fact check</strong><p>{selectedMessage.holdReason}</p></div>
                  </div>
                )}
                <section className="or-evidence" aria-labelledby="or-evidence-title">
                  <div className="or-evidence-heading">
                    <span className="or-evidence-icon"><Sparkles size={15} /></span>
                    <div>
                      <h3 id="or-evidence-title">Evidence used in this draft</h3>
                      <p>Review the signals behind the message before approving its claims.</p>
                    </div>
                  </div>
                  {Array.isArray(selectedMessage.usedSignals) && selectedMessage.usedSignals.length > 0 ? (
                    <ul className="or-signal-list">
                      {selectedMessage.usedSignals.map((signal: any, index: number) => (
                        <li key={signal.signalId || `${signal.headline || signal.signal}-${index}`}>
                          <Zap size={14} />
                          <p><strong>{signal.headline || signal.signal || 'Market signal'}</strong><span>{signal.reasoning || signal.evidence || 'No additional reasoning recorded.'}</span></p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="or-no-evidence">No market signals were attached to this draft. Review any timing or company-specific claims carefully.</p>
                  )}
                </section>

                {Array.isArray(selectedMessage.claims) && selectedMessage.claims.some((c) => c.kind === 'claim') && (
                  <section className="or-evidence or-claims" aria-labelledby="or-claims-title">
                    <div className="or-evidence-heading">
                      <span className="or-evidence-icon"><ShieldCheck size={15} /></span>
                      <div>
                        <h3 id="or-claims-title">Claims and sources</h3>
                        <p>
                          Each statement the draft makes about the prospect, and the facts it cites
                          {selectedMessage.citationCoverage != null && ` · ${Math.round(selectedMessage.citationCoverage * 100)}% of claims cite a source`}.
                          {' '}This describes the generated draft, before your edits.
                        </p>
                        {Array.isArray(selectedMessage.claimChecks) && selectedMessage.claimChecks.length > 0 && (() => {
                          const checks = selectedMessage.claimChecks!;
                          const flagged = checks.filter((c) => c.verdict === 'UNSUPPORTED' || c.verdict === 'CONTRADICTED').length;
                          const unchecked = checks.filter((c) => c.verdict === 'UNCHECKED').length;
                          return (
                            <p className={`or-verify-summary ${flagged > 0 ? 'is-flagged' : ''}`}>
                              Fact-check: {checks.length - flagged - unchecked} of {checks.length} supported by their sources
                              {flagged > 0 && ` · ${flagged} need${flagged === 1 ? 's' : ''} attention`}
                              {unchecked > 0 && ` · ${unchecked} not checked`}
                            </p>
                          );
                        })()}
                      </div>
                    </div>
                    <ul className="or-claim-list">
                      {selectedMessage.claims.map((claim, position) => ({ claim, position })).filter(({ claim }) => claim.kind === 'claim').map(({ claim, position }) => {
                        const check = selectedMessage.claimChecks?.find((c) => c.index === position);
                        const flagged = check?.verdict === 'UNSUPPORTED' || check?.verdict === 'CONTRADICTED';
                        return (
                        <li key={`${claim.start}-${position}`} className={claim.uncited || flagged ? 'is-uncited' : ''}>
                          <p>{claim.text}</p>
                          {check && !claim.uncited && (
                            <p className={`or-verdict is-${check.verdict.toLowerCase()}`}>
                              <strong>{VERDICT_LABELS[check.verdict]}</strong>
                              {check.verdict === 'SUPPORTED' && check.basis === 'unverified' && ' (by an unverified source)'}
                              {check.reason && <span> · {check.reason}</span>}
                            </p>
                          )}
                          <div className="or-claim-sources">
                            {claim.uncited && <span className="or-fact-chip is-missing">No source cited: check before approving</span>}
                            {claim.factIds.map((id) => {
                              const fact = selectedMessage.facts?.find((f) => f.id === id);
                              if (!fact) return null;
                              const label = { evidence: 'Verified source', unverified_signal: 'Unverified', record: 'Lead record', inference: 'Hypothesis', person: 'Added by your team' }[fact.kind];
                              const title = fact.quote ? `${fact.text}\n\nQuote: "${fact.quote}"` : fact.text;
                              return fact.sourceUrl && /^https?:\/\//i.test(fact.sourceUrl) ? (
                                <a key={id} className={`or-fact-chip is-${fact.kind}`} href={fact.sourceUrl} target="_blank" rel="noreferrer" title={title}>
                                  {id} · {label}{fact.date ? ` · ${fact.date}` : ''} ↗
                                </a>
                              ) : (
                                <span key={id} className={`or-fact-chip is-${fact.kind}`} title={title}>{id} · {label}</span>
                              );
                            })}
                          </div>
                        </li>
                        );
                      })}
                    </ul>
                  </section>
                )}

                {selectedMessage.lead && (
                  <details className="or-evidence or-facts">
                    <summary>Facts added by your team ({selectedMessage.lead.facts?.length ?? 0})</summary>
                    {Boolean(selectedMessage.lead.facts?.length) && (
                      <ul className="lf-facts">
                        {selectedMessage.lead.facts!.map((fact) => <li key={fact.id}><span>{fact.text} <a href={fact.sourceUrl} target="_blank" rel="noreferrer">source</a></span></li>)}
                      </ul>
                    )}
                    <AddFactForm key={selectedMessage.lead.id} leadId={selectedMessage.lead.id} onAdded={handleFactAdded} />
                  </details>
                )}

                <div className="or-form-grid">
                  {selectedMessage.channel === 'EMAIL' && (
                    <div className="or-address-row">
                      <div className="or-field">
                        <label htmlFor="or-from">From</label>
                        <select
                          id="or-from"
                          className="form-input"
                          disabled={actionBusy || !accounts?.length}
                          value={accountId}
                          onChange={(event) => setAccountId(event.target.value)}
                        >
                          {!accountId && <option value="">{accounts?.length === 0 ? 'No mailbox connected' : 'Choose a mailbox…'}</option>}
                          {accounts?.map((account) => (
                            <option key={account.id} value={account.id}>{account.fromName ? `${account.fromName} <${account.email}>` : account.email}</option>
                          ))}
                        </select>
                      </div>
                      <div className="or-field">
                        <label htmlFor="or-to">To</label>
                        <input
                          id="or-to"
                          type="email"
                          className="form-input"
                          disabled={actionBusy}
                          value={recipient}
                          onChange={(event) => setRecipient(event.target.value)}
                        />
                      </div>
                    </div>
                  )}
                  <div className="or-field">
                    <label htmlFor="or-subject">Subject line</label>
                    <input
                      id="or-subject"
                      type="text"
                      className="form-input"
                      disabled={actionBusy}
                      value={editedSubject}
                      onChange={(event) => setEditedSubject(event.target.value)}
                    />
                  </div>
                  <div className="or-field">
                    <label htmlFor="or-body">Message body</label>
                    <textarea
                      id="or-body"
                      rows={10}
                      className="form-textarea"
                      disabled={actionBusy}
                      value={editedBody}
                      onChange={(event) => setEditedBody(event.target.value)}
                    />
                    <span className="or-field-hint">Added below it when sent: {OPT_OUT_LINE}</span>
                    <span className="or-field-hint">Edits are fact-checked and saved when you approve.</span>
                  </div>
                  <div className="or-field">
                    <label htmlFor="or-reject-reason">Rejection reason <span>Required to reject</span></label>
                    <select
                      id="or-reject-reason"
                      className="form-input"
                      disabled={actionBusy}
                      value={rejectReason}
                      onChange={(event) => setRejectReason(event.target.value as RejectionReason | '')}
                    >
                      <option value="">Choose a reason…</option>
                      {(Object.keys(REJECTION_REASON_LABELS) as RejectionReason[]).map((code) => (
                        <option key={code} value={code}>{REJECTION_REASON_LABELS[code]}</option>
                      ))}
                    </select>
                  </div>
                  <div className="or-field">
                    <label htmlFor="or-notes">Reviewer notes <span>Optional</span></label>
                    <input
                      id="or-notes"
                      type="text"
                      placeholder="Record evidence checks or changes made"
                      className="form-input"
                      disabled={actionBusy}
                      value={reviewerNotes}
                      onChange={(event) => setReviewerNotes(event.target.value)}
                    />
                  </div>
                </div>

                {refused.length > 0 && (
                  <div className="lf-callout tone-stop" role="alert">
                    <AlertTriangle size={16} />
                    <div>
                      <strong>No source supports {refused.length === 1 ? 'this sentence' : 'these sentences'}</strong>
                      <ul>{refused.map((r) => <li key={r.text}>“{r.text}” {r.reason}</li>)}</ul>
                      <p>Change or remove {refused.length === 1 ? 'it' : 'them'}. If you know it is true, add the fact with its source under “Facts added by your team”.</p>
                    </div>
                  </div>
                )}

                <footer className="or-action-footer">
                  <div className="or-action-copy">
                    <strong>Review decision</strong>
                    <span>{blockedReason || 'Check the message and evidence before taking action.'}</span>
                  </div>
                  <div className="or-actions">
                    <button onClick={handleReject} disabled={actionBusy} className="btn btn-secondary or-action-button">
                      <XCircle size={15} /> Reject
                    </button>
                    <button onClick={handleCopy} disabled={actionBusy} className="btn btn-secondary or-action-button" title="Copy the edited subject and body">
                      <Copy size={15} /> Copy
                    </button>
                    <button
                      onClick={handleApprove}
                      disabled={actionBusy || (selectedMessage.state === 'APPROVED' && !editedSinceApproval)}
                      className={`btn ${selectedMessage.state === 'APPROVED' && !editedSinceApproval ? 'btn-secondary' : 'btn-primary'} or-action-button`}
                    >
                      <CheckCircle2 size={15} /> {selectedMessage.state === 'APPROVED' && !editedSinceApproval ? 'Approved' : 'Approve'}
                    </button>
                    <button
                      onClick={handleSend}
                      disabled={Boolean(blockedReason) || actionBusy}
                      className={`btn ${!blockedReason ? 'btn-primary' : 'btn-secondary'} or-action-button`}
                      title={blockedReason || `Send this email to ${recipient.trim()}`}
                    >
                      <Send size={15} /> {selectedMessage.channel === 'EMAIL' ? 'Send email' : 'Email unavailable'}
                    </button>
                  </div>
                </footer>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
