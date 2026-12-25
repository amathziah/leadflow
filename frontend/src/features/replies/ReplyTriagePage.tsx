import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { AlertCircle, Inbox, MessagesSquare, RefreshCw, Search, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { ROUTES } from '@/app/routes';
import { api } from '@/shared/api';
import type { AwaitingReply, EmailAccount, LeadItem, ReplyIntent } from '@/shared/api';
import { CONTACTED, statusMeta } from '@/features/leads/leadStatus';
import LeadListItem from '@/features/leads/components/LeadListItem';
import AwaitingReplies from '@/features/replies/components/AwaitingReplies';
import ReplyComposer from '@/features/replies/components/ReplyComposer';
import TriageOutcome from '@/features/replies/components/TriageOutcome';
import { Activity, Conversation } from '@/features/replies/components/ReplyHistory';
import type { TimelineData, TriageResult } from '@/features/replies/types';
import '@/features/replies/replies.css';

const CHECK_EVERY_MS = 60_000;

/** Replies come from leads who were emailed; "awaiting" have not answered yet. */
const FILTERS = [
  { value: 'awaiting', label: 'Awaiting reply', statuses: ['OUTREACH_SENT'] },
  { value: 'replied', label: 'Replied', statuses: CONTACTED.filter((s) => s !== 'OUTREACH_SENT') },
  { value: 'all', label: 'All leads', statuses: null },
] as const;
type Filter = (typeof FILTERS)[number]['value'];
const inFilter = (lead: LeadItem, filter: Filter) => {
  const statuses = FILTERS.find((f) => f.value === filter)?.statuses;
  return !statuses || (statuses as readonly string[]).includes(lead.status);
};

/** Reply triage. /replies/:leadId selects the lead whose reply is being logged. */
export default function ReplyTriagePage() {
  const navigate = useNavigate();
  const { leadId } = useParams();
  const [leads, setLeads] = useState<LeadItem[]>([]);
  const [search, setSearch] = useState('');
  const [chosenFilter, setChosenFilter] = useState<Filter | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [loadingLeads, setLoadingLeads] = useState(true);
  const [timelineLoadedFor, setTimelineLoadedFor] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [leadLoadAttempt, setLeadLoadAttempt] = useState(0);
  const [timelineLoadAttempt, setTimelineLoadAttempt] = useState(0);
  const [leadsError, setLeadsError] = useState<string | null>(null);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TriageResult | null>(null);
  const [timeline, setTimeline] = useState<TimelineData | null>(null);
  const [awaiting, setAwaiting] = useState<AwaitingReply[]>([]);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** Mailboxes replies are read from; null until the first check. */
  const [inboxes, setInboxes] = useState<EmailAccount[] | null>(null);
  const checkingRef = useRef(false);
  const leadsRef = useRef<LeadItem[]>([]);
  const checkRef = useRef<((quiet: boolean) => Promise<void>) | null>(null);

  const loadAwaiting = () => api.fetchAwaitingReplies().then(setAwaiting).catch(() => setAwaiting([]));
  useEffect(() => { void loadAwaiting(); }, []);

  const handleDecide = async (reply: AwaitingReply, intent: ReplyIntent) => {
    setError(null);
    try {
      await api.decideReply(reply.id, intent);
      await loadAwaiting();
      setResult(null);
      setLeadLoadAttempt((n) => n + 1);
      setTimelineLoadAttempt((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The answer could not be saved.');
    }
  };

  /**
   * Reads the connected inboxes, then shows what came in. `quiet` is the check
   * the page makes by itself: it speaks up only about a new reply.
   */
  const checkInboxes = async (quiet: boolean) => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    if (!quiet) { setChecking(true); setError(null); setNotice(null); }
    try {
      const found = (await api.readInboxes()).filter((a) => a.inbox.host);
      setInboxes(found);
      const failed = found.filter((a) => a.inbox.error);
      if (!quiet && failed.length) setError(failed.map((a) => `${a.email}: ${a.inbox.error}`).join(' '));
      const waiting = new Set(leadsRef.current.filter((l) => l.status === 'OUTREACH_SENT').map((l) => l.id));
      const fresh = await api.fetchLeads();
      const answered = fresh.filter((l) => waiting.has(l.id) && l.status !== 'OUTREACH_SENT');
      setLeads(fresh);
      if (answered.length) setNotice(`New answer from ${answered.map((l) => l.companyName).join(', ')}.`);
      else if (!quiet && !failed.length) setNotice(found.length ? `Checked ${found.map((a) => a.email).join(', ')}. Nothing new from leads awaiting a reply.` : 'No mailbox is set up for reading. Connect one on the Email accounts page, or log replies by hand below.');
      await loadAwaiting();
      setTimelineLoadAttempt((n) => n + 1);
    } catch (err) {
      if (!quiet) setError(err instanceof Error ? err.message : 'The inboxes could not be read.');
    } finally {
      checkingRef.current = false;
      if (!quiet) setChecking(false);
    }
  };

  // While this page is open and visible, look for replies every minute.
  useEffect(() => { leadsRef.current = leads; }, [leads]);
  useEffect(() => { checkRef.current = checkInboxes; });
  useEffect(() => {
    const check = () => { if (document.visibilityState === 'visible') void checkRef.current?.(true); };
    const first = setTimeout(check, 1000);
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, []);

  const counts = useMemo(
    () => Object.fromEntries(FILTERS.map((f) => [f.value, leads.filter((lead) => inFilter(lead, f.value)).length])) as Record<Filter, number>,
    [leads],
  );
  // Until the person picks a tab, show who might reply; if nobody was emailed, show everyone.
  const filter: Filter = chosenFilter ?? (counts.awaiting ? 'awaiting' : counts.replied ? 'replied' : 'all');

  const listed = useMemo(() => {
    const query = search.trim().toLowerCase();
    return leads.filter((lead) => inFilter(lead, filter) && (!query
      || [lead.fullName, lead.companyName, lead.role, lead.email].filter(Boolean).join(' ').toLowerCase().includes(query)));
  }, [leads, filter, search]);

  // The lead in the URL, else the first one listed.
  const selectedLeadId = leadId ?? listed[0]?.id ?? '';
  const selectedLead = leads.find((lead) => lead.id === selectedLeadId) || null;
  const loadingTimeline = Boolean(selectedLeadId && timelineLoadedFor !== selectedLeadId);

  // A different lead (a click, Back, or a link) starts from a clean slate.
  const [shownLeadId, setShownLeadId] = useState(selectedLeadId);
  if (shownLeadId !== selectedLeadId) {
    setShownLeadId(selectedLeadId);
    setTimeline(null);
    setTimelineError(null);
    setTimelineLoadedFor(null);
    setResult(null);
    setError(null);
  }

  useEffect(() => {
    let cancelled = false;
    api.fetchLeads()
      .then((data) => { if (!cancelled) { setLeads(data); setLeadsError(null); } })
      .catch((err) => { if (!cancelled) setLeadsError(err instanceof Error ? err.message : 'Failed to load leads.'); })
      .finally(() => { if (!cancelled) setLoadingLeads(false); });
    return () => { cancelled = true; };
  }, [leadLoadAttempt]);

  useEffect(() => {
    if (!selectedLeadId) return;
    let cancelled = false;
    api.fetchLeadTimeline(selectedLeadId)
      .then((data) => {
        if (!cancelled) {
          setTimeline(data);
          setTimelineError(null);
          setTimelineLoadedFor(selectedLeadId);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setTimeline(null);
          setTimelineError(err instanceof Error ? err.message : 'Could not load lead history.');
          setTimelineLoadedFor(selectedLeadId);
        }
      });
    return () => { cancelled = true; };
  }, [selectedLeadId, timelineLoadAttempt]);

  const replyText = replyDrafts[selectedLeadId] || '';
  const contact = selectedLead?.fullName && !selectedLead.fullName.startsWith('Lead @') ? selectedLead.fullName : 'this lead';

  const handleSelectLead = (id: string) => {
    if (id !== selectedLeadId) navigate(ROUTES.repliesLead(id));
  };

  const handleTriage = async () => {
    if (!selectedLeadId || !replyText.trim() || submitting) return;
    const id = selectedLeadId;
    const previousScore = selectedLead?.leadScore ?? null;
    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const response = await api.submitResponse(id, replyText.trim());
      const data = response?.data ?? response;
      setResult({ ...data, previousScore });
      setReplyDrafts((drafts) => ({ ...drafts, [id]: '' }));
      const [leadRefresh, timelineRefresh] = await Promise.allSettled([api.fetchLeads(), api.fetchLeadTimeline(id)]);
      if (leadRefresh.status === 'fulfilled') setLeads(leadRefresh.value);
      if (timelineRefresh.status === 'fulfilled') {
        setTimeline(timelineRefresh.value);
        setTimelineError(null);
      } else {
        setTimelineError('The reply was classified, but the history could not be refreshed.');
      }
      setTimelineLoadedFor(id);
      void loadAwaiting();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The reply could not be classified.');
    } finally {
      setSubmitting(false);
    }
  };

  const status = selectedLead ? statusMeta(selectedLead.status) : null;
  const retryTimeline = () => { setTimelineError(null); setTimelineLoadedFor(null); setTimelineLoadAttempt((n) => n + 1); };

  return (
    <div className="lf-page">
      <header className="lf-toolbar">
        <div className="lf-title">
          <h1>Reply triage</h1>
          <span>
            {inboxes === null ? 'Looking for new replies…'
              : !inboxes.length ? <>No inbox is connected, so replies are not read. <Link className="li-text-action" to={ROUTES.email}>Connect one</Link></>
              : inboxes.some((a) => a.inbox.error) ? <>Replies could not be read from {inboxes.filter((a) => a.inbox.error).map((a) => a.email).join(', ')}. <Link className="li-text-action" to={ROUTES.email}>See why</Link></>
              : `Reading ${inboxes.map((a) => a.email).join(', ')} every minute`}
          </span>
        </div>
        <div className="lf-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name, company, email or role" aria-label="Search leads" />
          {search && <button type="button" className="lf-icon-btn" onClick={() => setSearch('')} aria-label="Clear search"><X size={14} /></button>}
        </div>
        <div className="lf-toolbar-actions">
          <button type="button" className="btn btn-secondary" disabled={checking} onClick={() => void checkInboxes(false)}><RefreshCw size={15} className={checking ? 'animate-spin' : ''} /> Check now</button>
        </div>
      </header>

      <nav className="lf-filters" aria-label="Filter leads">
        {FILTERS.map(({ value, label }) => (
          <button key={value} type="button" className={`lf-filter${filter === value ? ' is-active' : ''}${counts[value] ? '' : ' is-zero'}`} aria-pressed={filter === value} onClick={() => setChosenFilter(value)}>
            {label}<span>{counts[value] ?? 0}</span>
          </button>
        ))}
      </nav>

      {awaiting.length > 0 && <AwaitingReplies key={awaiting[0].id} replies={awaiting} onOpen={handleSelectLead} onDecide={handleDecide} />}

      {notice && (
        <div className="lf-callout tone-active" role="status">
          <Inbox size={16} /><div><p>{notice}</p></div>
          <button type="button" className="lf-icon-btn" onClick={() => setNotice(null)} aria-label="Dismiss"><X size={14} /></button>
        </div>
      )}

      {error && (
        <div className="lf-callout tone-stop" role="alert">
          <AlertCircle size={16} /><div><p>{error}</p></div>
          <button type="button" className="lf-icon-btn" onClick={() => setError(null)} aria-label="Dismiss"><X size={14} /></button>
        </div>
      )}

      <div className="lf-split">
        <section className="lf-list" aria-label="Leads">
          {loadingLeads ? (
            <State icon={RefreshCw} title="Loading leads" detail="Fetching your workspace…" spin />
          ) : leadsError ? (
            <State icon={AlertCircle} title="Could not load leads" detail={leadsError}
              action={<button type="button" className="btn btn-secondary" onClick={() => { setLoadingLeads(true); setLeadLoadAttempt((n) => n + 1); }}>Retry</button>} />
          ) : listed.length ? (
            <ul>
              {listed.map((lead) => (
                <LeadListItem key={lead.id} lead={lead} selected={lead.id === selectedLeadId} processing={false} onSelect={() => handleSelectLead(lead.id)} />
              ))}
            </ul>
          ) : (
            <State icon={Inbox}
              title={search ? 'No leads match' : filter === 'awaiting' ? 'Nobody is awaiting a reply' : filter === 'replied' ? 'No replies yet' : 'No leads yet'}
              detail={search ? 'Try another name, company or role.' : filter === 'all' ? 'Import leads in Lead Intelligence first.' : 'Leads appear here once their outreach is sent.'} />
          )}
        </section>

        <section className="lf-detail" aria-live="polite" aria-label="Reply">
          {!selectedLead ? (
            <State icon={MessagesSquare} title="Select a lead" detail="Choose who replied to see your emails to them and log their answer." />
          ) : (
            <article className="rp-detail">
              <header className="rp-head">
                <span className="lf-avatar" aria-hidden="true">{selectedLead.companyName?.slice(0, 2).toUpperCase()}</span>
                <div>
                  <h2>{selectedLead.companyName}</h2>
                  <p>{selectedLead.fullName || 'No contact yet'}{selectedLead.role ? ` · ${selectedLead.role}` : ''}{selectedLead.email ? ` · ${selectedLead.email}` : ''}</p>
                </div>
                {status && <span className={`lf-status tone-${status.tone}`}><i aria-hidden="true" />{status.label}</span>}
                {selectedLead.status !== 'DISQUALIFIED' && selectedLead.leadScore != null && <span className="lf-row-score" title="Lead score">{selectedLead.leadScore}</span>}
                <Link className="btn btn-secondary" to={ROUTES.lead(selectedLead.id)}>Open lead</Link>
              </header>

              <section className="lf-stage rp-conversation" aria-labelledby="rp-conversation-title">
                <header className="lf-stage-head"><div><h3 id="rp-conversation-title">Conversation</h3></div></header>
                {loadingTimeline ? (
                  <p className="agent-trace-muted">Loading the conversation…</p>
                ) : timelineError ? (
                  <p className="agent-trace-fallback">{timelineError} <button type="button" className="li-text-action" onClick={retryTimeline}>Retry</button></p>
                ) : timeline ? (
                  <Conversation timeline={timeline} contact={contact === 'this lead' ? 'the lead' : contact} />
                ) : null}
                {result && <TriageOutcome result={result} />}
                <ReplyComposer
                  collapsed={Boolean(inboxes?.some((a) => !a.inbox.error))}
                  contact={contact}
                  value={replyText}
                  submitting={submitting}
                  onChange={(value) => setReplyDrafts((drafts) => ({ ...drafts, [selectedLeadId]: value }))}
                  onSubmit={handleTriage}
                />
              </section>

              {timeline && !loadingTimeline && <Activity timeline={timeline} />}
            </article>
          )}
        </section>
      </div>
    </div>
  );
}

function State({ icon: Icon, title, detail, action, spin = false }: { icon: LucideIcon; title: string; detail: string; action?: ReactNode; spin?: boolean }) {
  return (
    <div className="li-state">
      <span className="li-state-icon"><Icon size={19} className={spin ? 'animate-spin' : undefined} /></span>
      <strong>{title}</strong>
      <p>{detail}</p>
      {action}
    </div>
  );
}
