import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { AlertCircle, Ban, CheckCircle2, Search } from 'lucide-react';
import { api } from '@/shared/api';
import type { DoNotContactEntry, DoNotContactReason } from '@/shared/api';
import PageHeader from '@/shared/ui/PageHeader';
import '@/features/email/email.css';

const REASONS: Record<DoNotContactReason, string> = {
  UNSUBSCRIBED: 'Asked not to be contacted',
  HARD_BOUNCE: 'Address does not exist',
  CUSTOMER: 'Existing customer',
  MANUAL: 'Added by hand',
};
/** Reasons a person can give; opt-outs and bounces are also added by LeadFlow itself. */
const CHOICES: DoNotContactReason[] = ['MANUAL', 'CUSTOMER', 'UNSUBSCRIBED'];
const SHOWN = 100;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong.');

/** Everyone LeadFlow must never email. Checked at import and again before every send. */
export default function DoNotContactPage() {
  const [entries, setEntries] = useState<DoNotContactEntry[] | null>(null);
  const [values, setValues] = useState('');
  const [reason, setReason] = useState<DoNotContactReason>('MANUAL');
  const [note, setNote] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    api.fetchDoNotContact().then(setEntries).catch((error) => setStatus({ kind: 'error', text: messageOf(error) }));
  }, []);

  const run = async (action: () => Promise<{ kind: 'success' | 'error'; text: string }>) => {
    setBusy(true);
    setStatus(null);
    try {
      const result = await action();
      setEntries(await api.fetchDoNotContact());
      setStatus(result);
    } catch (error) {
      setStatus({ kind: 'error', text: messageOf(error) });
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const { added, rejected } = await api.addDoNotContact(values, reason, note);
      setValues(rejected.map((r) => r.value).join('\n'));
      if (!rejected.length) setNote('');
      return rejected.length
        ? { kind: 'error', text: `${added} added. Not added: ${rejected.slice(0, 5).map((r) => `${r.value} (${r.error})`).join('; ')}${rejected.length > 5 ? ` and ${rejected.length - 5} more` : ''}` }
        : { kind: 'success', text: `${added} on the list. Unsent drafts to ${added === 1 ? 'it' : 'them'} were withdrawn.` };
    });
  };

  const handleRemove = (entry: DoNotContactEntry) => {
    const warning = entry.reason === 'UNSUBSCRIBED' ? 'They asked not to be contacted; emailing them again may be against the law.' : 'LeadFlow will be able to email them again.';
    if (!window.confirm(`Take ${entry.value} off the list? ${warning}`)) return;
    void run(async () => { await api.removeDoNotContact(entry.id); return { kind: 'success', text: `${entry.value} was taken off the list.` }; });
  };

  const query = search.trim().toLowerCase();
  const matching = (entries ?? []).filter((e) => !query || `${e.value} ${e.note ?? ''}`.toLowerCase().includes(query));

  return (
    <div className="em-page">
      <PageHeader
        eyebrow="Configuration"
        title="Do not contact"
        description="Nobody on this list is imported or emailed, and nothing overrides it. People who unsubscribe and addresses that bounce are added automatically."
        icon={Ban}
      />

      {status && (
        <div className={`lf-callout ${status.kind === 'success' ? 'tone-good' : 'tone-stop'}`} role={status.kind === 'error' ? 'alert' : 'status'}>
          {status.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}<div><p>{status.text}</p></div>
        </div>
      )}

      <form className="lf-stage" aria-labelledby="dnc-form-title" onSubmit={handleAdd}>
        <header className="lf-stage-head">
          <div>
            <h3 id="dnc-form-title">Add addresses or domains</h3>
            <p>One per line, or separated by commas. A domain such as acme.com blocks everyone there.</p>
          </div>
        </header>
        <label className="em-field">
          <span>Addresses and domains</span>
          <textarea className="form-textarea" required rows={4} placeholder={'ann@acme.com\nacme.com'} value={values} onChange={(event) => setValues(event.target.value)} />
        </label>
        <div className="em-grid">
          <label className="em-field">
            <span>Reason</span>
            <select className="form-input" value={reason} onChange={(event) => setReason(event.target.value as DoNotContactReason)}>
              {CHOICES.map((r) => <option key={r} value={r}>{REASONS[r]}</option>)}
            </select>
          </label>
          <label className="em-field">
            <span>Note <small>optional</small></span>
            <input className="form-input" maxLength={300} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
        </div>
        <footer className="em-form-foot">
          <p>Tip: paste your customer list here, so prospecting never reaches them.</p>
          <button type="submit" className="btn btn-primary" disabled={busy || !values.trim()}>Add to list</button>
        </footer>
      </form>

      <section className="lf-stage" aria-labelledby="dnc-list-title">
        <header className="lf-stage-head">
          <div><h3 id="dnc-list-title">On the list {entries && <span className="lf-chip">{entries.length}</span>}</h3></div>
          {Boolean(entries?.length) && (
            <div className="lf-search">
              <Search size={15} aria-hidden="true" />
              <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search the list" aria-label="Search the list" />
            </div>
          )}
        </header>
        {entries === null ? (
          <p className="em-empty">{status?.kind === 'error' ? 'The list could not be loaded.' : 'Loading…'}</p>
        ) : !matching.length ? (
          <p className="em-empty">{entries.length ? 'Nothing matches.' : 'The list is empty.'}</p>
        ) : (
          <>
            <ul className="em-list">
              {matching.slice(0, SHOWN).map((entry) => (
                <li key={entry.id}>
                  <div className="em-account">
                    <strong>{entry.value}</strong>
                    <span>{REASONS[entry.reason]}{entry.note ? ` · ${entry.note}` : ''} · {new Date(entry.createdAt).toLocaleDateString()}</span>
                  </div>
                  <button type="button" className="btn btn-secondary" disabled={busy} aria-label={`Take ${entry.value} off the list`} onClick={() => handleRemove(entry)}>Remove</button>
                </li>
              ))}
            </ul>
            {matching.length > SHOWN && <p className="em-empty">Showing the newest {SHOWN} of {matching.length}. Search to find others.</p>}
          </>
        )}
      </section>
    </div>
  );
}
