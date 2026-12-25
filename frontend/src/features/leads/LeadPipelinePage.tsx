import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import type { FormEvent, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { STATUS_FILTERS, matchesFilter } from '@/features/leads/leadStatus';
import { api } from '@/shared/api';
import type { LeadItem, Lead360Data, QueuedRun } from '@/shared/api';
import { LEAD_QUERY, ROUTES } from '@/app/routes';
import LeadListItem from '@/features/leads/components/LeadListItem';
import LeadDossier, { type DossierTab, type LeadActions } from '@/features/leads/components/LeadDossier';
import CsvImportDialog from '@/features/leads/components/CsvImportDialog';
import '@/features/leads/leads.css';
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  FileSpreadsheet,
  RefreshCw,
  Search,
  Target,
  X,
} from 'lucide-react';

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const STATUS_VALUES: ReadonlySet<string> = new Set(STATUS_FILTERS.map((f) => f.value));

/**
 * Lead Intelligence. The URL holds the state worth sharing or going back to:
 * /leads/:leadId selects a lead; ?status=, ?q= and ?tab= hold the filter,
 * the search and the dossier tab.
 */
export default function LeadPipelinePage() {
  const navigate = useNavigate();
  const { leadId: selectedLeadId = null } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawStatus = searchParams.get(LEAD_QUERY.status) ?? 'ALL';
  const statusFilter = STATUS_VALUES.has(rawStatus) ? rawStatus : 'ALL';
  const appliedSearch = searchParams.get(LEAD_QUERY.search) ?? '';
  const tab = (searchParams.get(LEAD_QUERY.tab) || null) as DossierTab | null;
  /** Opens a lead, keeping the current filter and search in the URL. */
  const setSelectedLeadId = (id: string) => {
    if (id === selectedLeadId) return;
    navigate({ pathname: ROUTES.lead(id), search: searchParams.toString() ? `?${searchParams}` : '' });
  };
  const setQuery = (key: string, value: string, empty: string) => {
    setSearchParams((params) => {
      const next = new URLSearchParams(params);
      if (!value || value === empty) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  };
  const setStatusFilter = (value: string) => setQuery(LEAD_QUERY.status, value, 'ALL');
  const setAppliedSearch = (value: string) => setQuery(LEAD_QUERY.search, value, '');
  const setTab = (value: DossierTab) => setQuery(LEAD_QUERY.tab, value, '');
  // Leads are qualified only against the customer's own ICP rules.
  const [icpConfigured, setIcpConfigured] = useState<boolean | null>(null);
  useEffect(() => {
    api.fetchIcp().then((icp) => setIcpConfigured(icp.configured)).catch(() => setIcpConfigured(null));
  }, []);
  // Every lead matching the search; the status filter is applied here, so each tab can show its count.
  const [allLeads, setAllLeads] = useState<LeadItem[]>([]);
  const leads = useMemo(() => allLeads.filter((lead) => matchesFilter(lead.status, statusFilter)), [allLeads, statusFilter]);
  const counts = useMemo(
    () => Object.fromEntries(STATUS_FILTERS.map((f) => [f.value, allLeads.filter((lead) => matchesFilter(lead.status, f.value)).length])),
    [allLeads],
  );
  const [loading, setLoading] = useState(true);
  const [lead360, setLead360] = useState<Lead360Data | null>(null);
  const [settledLead360Id, setSettledLead360Id] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState(appliedSearch);
  // Keep the search box in step when the URL changes (Back, or a shared link).
  const [searchInUrl, setSearchInUrl] = useState(appliedSearch);
  if (searchInUrl !== appliedSearch) {
    setSearchInUrl(appliedSearch);
    setSearchQuery(appliedSearch);
  }
  const [isCsvModalOpen, setIsCsvModalOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [importing, setImporting] = useState(false);
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const selectedLeadIdRef = useRef<string | null>(null);
  const appliedSearchRef = useRef(appliedSearch);
  const cancelPipelineRef = useRef<(() => void) | null>(null);

  // The lead in the URL, even when the current filter hides it; else the first listed.
  const activeLeadId = selectedLeadId ?? leads[0]?.id ?? null;
  const visibleLead360 = lead360?.lead.id === activeLeadId ? lead360 : null;
  const loading360 = Boolean(activeLeadId && settledLead360Id !== activeLeadId);

  useEffect(() => { selectedLeadIdRef.current = activeLeadId; }, [activeLeadId]);
  useEffect(() => { appliedSearchRef.current = appliedSearch; }, [appliedSearch]);
  useEffect(() => () => cancelPipelineRef.current?.(), []);

  useEffect(() => {
    let cancelled = false;
    const fetchLeads = async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await api.fetchLeads({ search: appliedSearch });
        if (!cancelled) setAllLeads(data);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load leads.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void fetchLeads();
    return () => { cancelled = true; };
  }, [appliedSearch, reloadKey]);

  useEffect(() => {
    if (!activeLeadId) return;
    let cancelled = false;
    api.fetchLead360(activeLeadId)
      .then((data) => {
        if (!cancelled) {
          setLead360(data);
          setSettledLead360Id(activeLeadId);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLead360(null);
          setSettledLead360Id(activeLeadId);
          setError(err instanceof Error ? err.message : 'Could not load the lead dossier.');
        }
      });
    return () => { cancelled = true; };
  }, [activeLeadId]);

  const refreshLeads = () => setReloadKey((key) => key + 1);

  /** A person's fit decision on a lead. "A fit" re-runs the pipeline so the lead moves on. */
  const handleFitDecision = async (id: string, decision: 'QUALIFIED' | 'DISQUALIFIED' | 'CLEAR') => {
    setError(null);
    try {
      await api.setFitDecision(id, decision);
      if (decision === 'QUALIFIED') {
        await handleRunPipeline(id);
        return;
      }
      const latest = await api.fetchLead360(id);
      if (selectedLeadIdRef.current === id) setLead360(latest);
      refreshLeads();
      setNotice(decision === 'DISQUALIFIED' ? 'Marked as not a fit.' : 'Your decision was cleared; the criteria decide again on the next run.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the decision.');
    }
  };

  const handleSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAppliedSearch(searchQuery.trim());
  };

  const openImport = () => { setError(null); setIsCsvModalOpen(true); };

  const handleImportCsv = async () => {
    if (!csvText.trim() || importing) return;
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.importCsv(csvText, true);
      if (!result?.success) throw new Error(result?.error || 'CSV import failed.');
      setIsCsvModalOpen(false);
      setCsvText('');
      const skipped = Number(result?.data?.doNotContactSkipped ?? 0);
      setNotice([
        result?.data?.notice || `Import complete. ${result?.data?.createdLeadIds?.length ?? 0} new lead(s) queued for processing.`,
        result?.data?.duplicatesSkipped ? `${result.data.duplicatesSkipped} already in your workspace.` : '',
        skipped ? `${skipped} skipped: on the do-not-contact list.` : '',
      ].filter(Boolean).join(' '));
      refreshLeads();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'CSV import failed.');
    } finally {
      setImporting(false);
    }
  };

  const handleRunPipeline = (id: string) => followRun(id, async () => {
    const queued = await api.runPipeline(id);
    if (!queued?.data?.jobId) throw new Error(queued?.message || 'The pipeline could not be queued.');
    return { ...queued.data, reason: queued.message };
  });

  const reloadLead = async (id: string) => {
    const latest = await api.fetchLead360(id);
    if (selectedLeadIdRef.current === id) setLead360(latest);
    refreshLeads();
  };

  /** Runs a lead action that changes the lead at once, then shows the result. */
  const changeLead = async (id: string, action: () => Promise<string | null>) => {
    setError(null);
    setNotice(null);
    try {
      const done = await action();
      await reloadLead(id);
      if (done) setNotice(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.');
    }
  };

  /** Queues a run, then keeps the lead and the list up to date until it ends. */
  const followRun = async (id: string, queue: () => Promise<QueuedRun>) => {
    if (processingId) return;
    setProcessingId(id);
    selectedLeadIdRef.current = id;
    if (id !== activeLeadId) setSelectedLeadId(id);
    setError(null);
    setNotice(null);
    let cancelled = false;
    cancelPipelineRef.current = () => { cancelled = true; };
    try {
      const { jobId, reused, reason } = await queue();
      setNotice(reused
        ? `${reason ?? 'A run is already in progress.'} Following that run.`
        : 'Queued. Each stage appears here as it completes. A new draft replaces any earlier unreviewed draft.');
      let finished = false;

      // Keep refreshing the selected lead while this job is active so its trace
      // and the list reflect completed stages without a manual page refresh.
      for (let attempt = 0; attempt < 150; attempt += 1) {
        await wait(1400);
        if (cancelled) break;
        const [latest, latestLeads] = await Promise.all([
          api.fetchLead360(id),
          api.fetchLeads({ search: appliedSearchRef.current }),
        ]);
        if (selectedLeadIdRef.current === id) setLead360(latest);
        setAllLeads(latestLeads);
        const run = latest.agentTrace.runs.find((item) => item.id === jobId);
        if (run && !['WAITING', 'ACTIVE'].includes(run.status)) {
          finished = true;
          setNotice(run.status === 'COMPLETED' ? 'Finished. The result is below.' : `Pipeline finished with status ${run.status}. See the run trace for details.`);
          break;
        }
      }
      if (!cancelled && !finished) setNotice('The pipeline is still running. Refresh the lead trace shortly for the latest stage updates.');
    } catch (err) {
      if (!cancelled) setError(err instanceof Error ? err.message : 'Pipeline could not be run.');
    } finally {
      if (!cancelled) {
        setProcessingId(null);
        cancelPipelineRef.current = null;
      }
    }
  };

  /** What the open dossier can do with its lead. */
  const leadId = visibleLead360?.lead.id ?? '';
  const leadActions: LeadActions = {
    fixField: async (field, value) => {
      let run: QueuedRun | null = null;
      await changeLead(leadId, async () => {
        const result = await api.fixField(leadId, field, value);
        run = result.run;
        return result.qualification.outcome === 'DISQUALIFIED' ? 'Saved. With that value the lead is not a fit.' : run ? null : 'Saved. Another rule still needs your answer.';
      });
      if (run) await followRun(leadId, async () => run!);
    },
    park: () => changeLead(leadId, async () => `Parked until ${new Date((await api.parkLead(leadId)).recheckAt).toLocaleDateString()}.`),
    unpark: () => followRun(leadId, () => api.unparkLead(leadId)),
    writeDraft: () => followRun(leadId, () => api.writeDraft(leadId)),
    recordMeeting: () => changeLead(leadId, async () => { await api.recordMeeting(leadId); return 'Meeting recorded.'; }),
    removeFact: (factId) => changeLead(leadId, async () => { await api.removeFact(leadId, factId); return null; }),
    reload: () => reloadLead(leadId),
  };

  const filtered = Boolean(appliedSearch) || statusFilter !== 'ALL';

  return (
    <div className="lf-page">
      <header className="lf-toolbar">
        <div className="lf-title">
          <h1>Leads</h1>
          <span>{loading && !allLeads.length ? 'Loading…' : `${allLeads.length} ${appliedSearch ? 'matching' : 'in workspace'}`}</span>
        </div>
        <form className="lf-search" onSubmit={handleSearch} role="search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search company, contact, role or industry"
            aria-label="Search leads"
          />
          {searchQuery && (
            <button type="button" className="lf-icon-btn" onClick={() => { setSearchQuery(''); setAppliedSearch(''); }} aria-label="Clear search"><X size={14} /></button>
          )}
        </form>
        <div className="lf-toolbar-actions">
          <button type="button" onClick={refreshLeads} disabled={loading} className="btn btn-secondary lf-square" aria-label="Refresh leads" title="Refresh">
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          <button type="button" onClick={openImport} className="btn btn-primary">
            <FileSpreadsheet size={15} /> Import CSV
          </button>
        </div>
      </header>

      <nav className="lf-filters" aria-label="Filter leads by status">
        {STATUS_FILTERS.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            className={`lf-filter${statusFilter === value ? ' is-active' : ''}${counts[value] ? '' : ' is-zero'}`}
            aria-pressed={statusFilter === value}
            onClick={() => setStatusFilter(value)}
          >
            {label}<span>{counts[value] ?? 0}</span>
          </button>
        ))}
      </nav>

      {icpConfigured === false && (
        <section className="lf-callout tone-attention" role="status">
          <Target size={16} />
          <div>
            <strong>First, tell LeadFlow who your ideal customer is</strong>
            <p>Leads are qualified and scored only against your own rules. Describe your customer in ICP Studio, check the rules and save them; then run the pipeline.</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => navigate(ROUTES.icp)}>Set up ICP</button>
        </section>
      )}

      {(error || notice) && (
        <div className={`lf-callout ${error ? 'tone-stop' : 'tone-active'}`} role={error ? 'alert' : 'status'}>
          {error ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
          <div><p>{error || notice}</p></div>
          <button type="button" className="lf-icon-btn" onClick={() => { setError(null); setNotice(null); }} aria-label="Dismiss message"><X size={14} /></button>
        </div>
      )}

      <div className="lf-split">
        <section className="lf-list" aria-label="Leads">
          {loading && allLeads.length === 0 ? (
            <InlineState icon={RefreshCw} title="Loading leads" detail="Fetching your pipeline…" loading />
          ) : leads.length === 0 ? (
            <InlineState
              icon={Building2}
              title={filtered ? 'No matching leads' : 'No leads yet'}
              detail={filtered ? 'Try another search or status.' : 'Import a CSV of companies and contacts to start.'}
              action={!filtered ? <button type="button" className="btn btn-primary" onClick={openImport}><FileSpreadsheet size={15} /> Import CSV</button> : undefined}
            />
          ) : (
            <ul>
              {leads.map((lead) => (
                <LeadListItem
                  key={lead.id}
                  lead={lead}
                  selected={activeLeadId === lead.id}
                  processing={processingId === lead.id}
                  onSelect={() => setSelectedLeadId(lead.id)}
                />
              ))}
            </ul>
          )}
        </section>

        <section className="lf-detail" aria-live="polite" aria-label="Lead details">
          {loading360 ? (
            <InlineState icon={RefreshCw} title="Loading lead" detail="Gathering qualification, score, evidence and activity." loading />
          ) : visibleLead360 ? (
            <LeadDossier
              data={visibleLead360}
              tab={tab}
              onTabChange={setTab}
              actions={leadActions}
              onRunPipeline={() => activeLeadId && handleRunPipeline(activeLeadId)}
              processing={processingId === activeLeadId}
              pipelineBusy={processingId !== null}
              onOpenOutreachReview={(messageId) => navigate(ROUTES.reviewDraft(messageId))}
              onFitDecision={(decision) => activeLeadId ? handleFitDecision(activeLeadId, decision) : Promise.resolve()}
            />
          ) : (
            <InlineState icon={Building2} title="Select a lead" detail="Choose a lead to see its qualification, score, evidence and draft." />
          )}
        </section>
      </div>

      {isCsvModalOpen && (
        <CsvImportDialog
          value={csvText}
          busy={importing}
          error={error}
          onChange={setCsvText}
          onClose={() => !importing && setIsCsvModalOpen(false)}
          onImport={handleImportCsv}
        />
      )}
    </div>
  );
}

function InlineState({
  icon: Icon,
  title,
  detail,
  action,
  loading = false,
}: {
  icon: LucideIcon;
  title: string;
  detail: string;
  action?: ReactNode;
  loading?: boolean;
}) {
  return (
    <div className="li-state">
      <span className="li-state-icon">{loading ? <Icon className="animate-spin" size={19} /> : <Icon size={19} />}</span>
      <strong>{title}</strong>
      <p>{detail}</p>
      {action}
    </div>
  );
}
