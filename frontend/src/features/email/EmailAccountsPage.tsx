import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { AlertCircle, CheckCircle2, Mail, RefreshCw } from 'lucide-react';
import { api } from '@/shared/api';
import type { EmailAccount } from '@/shared/api';
import PageHeader from '@/shared/ui/PageHeader';
import { PROVIDERS, providerForAddress } from '@/features/email/providers';
import '@/features/email/email.css';

type Status = { kind: 'success' | 'error'; text: string } | null;

const EMPTY = { email: '', fromName: '', password: '', host: '', port: '587', username: '', imapHost: '', imapPort: '993' };
const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong.');

/** Whether replies are read from a mailbox, in words. */
const inboxText = ({ inbox }: EmailAccount) => {
  if (!inbox.host) return 'Send only: replies are not read';
  if (inbox.error) return `Replies could not be read: ${inbox.error}`;
  return inbox.checkedAt ? `Replies last read ${new Date(inbox.checkedAt).toLocaleString()}` : 'Replies will be read within five minutes';
};

/** Connect the mailboxes approved outreach is sent from. */
export default function EmailAccountsPage() {
  const [accounts, setAccounts] = useState<EmailAccount[] | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [providerId, setProviderId] = useState('gmail');
  const [providerPicked, setProviderPicked] = useState(false);
  const [readReplies, setReadReplies] = useState(true);
  const [testTo, setTestTo] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);

  const provider = PROVIDERS.find((p) => p.id === providerId)!;
  const custom = provider.id === 'other';
  const canRead = custom || Boolean(provider.imapHost);

  useEffect(() => {
    api.fetchEmailAccounts()
      .then(setAccounts)
      .catch((error) => setStatus({ kind: 'error', text: messageOf(error) }));
  }, []);

  const set = (key: keyof typeof EMPTY) => (event: { target: { value: string } }) => {
    const { value } = event.target;
    setForm((f) => ({ ...f, [key]: value }));
    // Suggest the provider from the address until the person picks one.
    if (key === 'email' && !providerPicked) {
      const match = providerForAddress(value);
      if (match) setProviderId(match.id);
    }
  };

  /** Runs one action at a time, then reloads the list and reports the result. */
  const run = async (key: string, action: () => Promise<unknown>, done: string) => {
    setBusy(key);
    setStatus(null);
    try {
      await action();
      setAccounts(await api.fetchEmailAccounts());
      setStatus({ kind: 'success', text: done });
      return true;
    } catch (error) {
      setStatus({ kind: 'error', text: messageOf(error) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleConnect = async (event: FormEvent) => {
    event.preventDefault();
    const email = form.email.trim();
    const connected = await run('connect', () => api.connectEmailAccount({
      email,
      fromName: form.fromName,
      password: form.password,
      host: custom ? form.host : provider.host,
      port: custom ? Number(form.port) : provider.port,
      username: custom ? form.username : provider.username,
      ...(readReplies && canRead ? { imapHost: custom ? form.imapHost : provider.imapHost, imapPort: custom ? Number(form.imapPort) : 993 } : {}),
    }), `${email} is connected.`);
    if (connected) {
      setForm(EMPTY);
      setProviderPicked(false);
    }
  };

  const handleLimit = (account: EmailAccount, value: string) => {
    const limit = Number(value);
    if (limit === account.dailyLimit) return;
    void run(`limit:${account.id}`, () => api.setEmailDailyLimit(account.id, limit), `${account.email} may send ${limit} emails in 24 hours.`);
  };

  const handleRemove = (account: EmailAccount) => {
    if (!window.confirm(`Remove ${account.email}? Its saved password is deleted.`)) return;
    void run(`remove:${account.id}`, () => api.removeEmailAccount(account.id), `${account.email} was removed.`);
  };

  return (
    <div className="em-page">
      <PageHeader
        eyebrow="Configuration"
        title="Email accounts"
        description="Connect the mailboxes you send from. When you send an approved draft, you choose the mailbox and the recipient."
        icon={Mail}
      />

      {status && (
        <div className={`lf-callout ${status.kind === 'success' ? 'tone-good' : 'tone-stop'}`} role={status.kind === 'error' ? 'alert' : 'status'}>
          {status.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}<div><p>{status.text}</p></div>
        </div>
      )}

      <section className="lf-stage" aria-labelledby="em-list-title">
        <header className="lf-stage-head">
          <div>
            <h3 id="em-list-title">Connected mailboxes</h3>
            <p>Everyone who uses this LeadFlow workspace can send from these mailboxes.</p>
          </div>
        </header>
        {accounts === null ? (
          <p className="em-empty">{status?.kind === 'error' ? 'The mailboxes could not be loaded.' : 'Loading mailboxes…'}</p>
        ) : accounts.length === 0 ? (
          <p className="em-empty">No mailbox is connected yet.</p>
        ) : (
          <>
            <ul className="em-list">
              {accounts.map((account) => (
                <li key={account.id}>
                  <div className="em-account">
                    <strong>{account.email}{account.isDefault && <span className="em-default">Default</span>}</strong>
                    <span>{account.fromName ? `${account.fromName} · ` : ''}{account.host}:{account.port}{!account.editable && ' · set in backend/.env'}</span>
                    <span>{inboxText(account)}</span>
                    {account.editable && (
                      <label className="em-limit">
                        At most
                        <input key={account.dailyLimit} type="number" min={1} max={2000} className="form-input" aria-label={`Daily limit for ${account.email}`} defaultValue={account.dailyLimit} disabled={busy !== null} onBlur={(event) => handleLimit(account, event.target.value)} />
                        emails in 24 hours
                      </label>
                    )}
                  </div>
                  <div className="em-account-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      aria-label={`Send a test from ${account.email}`}
                      disabled={busy !== null || !testTo.trim()}
                      title={testTo.trim() ? undefined : 'Enter a test recipient below first'}
                      onClick={() => run(`test:${account.id}`, () => api.testEmailAccount(account.id, testTo.trim()), `The mail server accepted a test from ${account.email} to ${testTo.trim()}. Check that inbox.`)}
                    >
                      {busy === `test:${account.id}` ? 'Sending…' : 'Send test'}
                    </button>
                    {account.editable && !account.isDefault && (
                      <button type="button" className="btn btn-secondary" aria-label={`Make ${account.email} the default`} disabled={busy !== null} onClick={() => run(`default:${account.id}`, () => api.setDefaultEmailAccount(account.id), `${account.email} is now the default.`)}>
                        Make default
                      </button>
                    )}
                    {account.editable && (
                      <button type="button" className="btn btn-secondary" aria-label={`Remove ${account.email}`} disabled={busy !== null} onClick={() => handleRemove(account)}>Remove</button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <label className="em-field em-test">
              <span>Test recipient</span>
              <input type="email" className="form-input" placeholder="any@address.com" value={testTo} onChange={(event) => setTestTo(event.target.value)} />
            </label>
          </>
        )}
      </section>

      <form className="lf-stage" aria-labelledby="em-form-title" onSubmit={handleConnect}>
        <header className="lf-stage-head">
          <div>
            <h3 id="em-form-title">Connect a mailbox</h3>
            <p>LeadFlow signs in once to check the details, then stores the password encrypted. To change a mailbox’s password, connect the same address again.</p>
          </div>
        </header>
        <div className="em-grid">
          <label className="em-field">
            <span>Email address</span>
            <input type="email" required className="form-input" autoComplete="off" placeholder="you@company.com" value={form.email} onChange={set('email')} />
          </label>
          <label className="em-field">
            <span>Sender name <small>optional</small></span>
            <input type="text" maxLength={100} className="form-input" autoComplete="off" placeholder="Name recipients see" value={form.fromName} onChange={set('fromName')} />
          </label>
          <label className="em-field">
            <span>Email provider</span>
            <select className="form-input" value={providerId} onChange={(event) => { setProviderId(event.target.value); setProviderPicked(true); }}>
              {PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <label className="em-field">
            <span>{provider.id === 'sendgrid' ? 'API key' : 'Password or app password'}</span>
            <input type="password" required className="form-input" autoComplete="new-password" value={form.password} onChange={set('password')} />
          </label>
          {custom && (
            <>
              <label className="em-field">
                <span>Mail server</span>
                <input type="text" required className="form-input" placeholder="smtp.example.com" value={form.host} onChange={set('host')} />
              </label>
              <label className="em-field">
                <span>Port <small>465 or 587 for most servers</small></span>
                <input type="number" required className="form-input" value={form.port} onChange={set('port')} />
              </label>
              <label className="em-field">
                <span>Username <small>if it is not the email address</small></span>
                <input type="text" className="form-input" autoComplete="off" value={form.username} onChange={set('username')} />
              </label>
              {readReplies && (
                <>
                  <label className="em-field">
                    <span>Incoming mail server <small>IMAP</small></span>
                    <input type="text" required className="form-input" placeholder="imap.example.com" value={form.imapHost} onChange={set('imapHost')} />
                  </label>
                  <label className="em-field">
                    <span>IMAP port <small>993 for most servers</small></span>
                    <input type="number" required className="form-input" value={form.imapPort} onChange={set('imapPort')} />
                  </label>
                </>
              )}
            </>
          )}
        </div>
        {canRead ? (
          <label className="em-check">
            <input type="checkbox" checked={readReplies} onChange={(event) => setReadReplies(event.target.checked)} />
            <span>Read replies and bounces from this inbox <small>Only mail that answers an email sent from LeadFlow is kept. Nothing in the inbox is changed.</small></span>
          </label>
        ) : <p className="em-empty">Replies cannot be read from this provider. Log them by hand in Reply Triage.</p>}
        <footer className="em-form-foot">
          <p>{provider.help}{provider.helpUrl && <> <a href={provider.helpUrl} target="_blank" rel="noreferrer">Create one</a></>}</p>
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>
            {busy === 'connect' && <RefreshCw size={14} className="animate-spin" />}{busy === 'connect' ? 'Checking sign-in…' : 'Connect mailbox'}
          </button>
        </footer>
      </form>
    </div>
  );
}
