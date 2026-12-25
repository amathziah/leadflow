import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '@/shared/api';
import type { LeadFactItem } from '@/shared/api';

type Props = {
  leadId: string;
  /** Called with the saved fact. */
  onAdded: (fact: LeadFactItem) => void;
};

/** Adds a fact a draft may cite. The source is required: without it nobody can check the claim later. */
export default function AddFactForm({ leadId, onAdded }: Props) {
  const [text, setText] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const fact = await api.addFact(leadId, text, sourceUrl);
      setText('');
      setSourceUrl('');
      onAdded(fact);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The fact could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="lf-inline-form" onSubmit={submit}>
      <label className="is-wide">
        <span>Fact</span>
        <input className="form-input" required minLength={5} maxLength={500} placeholder="They opened a second clinic in Pune in October" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <label className="is-wide">
        <span>Where it can be checked</span>
        <input className="form-input" required type="url" maxLength={1000} placeholder="https://…" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} />
      </label>
      <button type="submit" className="btn btn-secondary" disabled={busy}>{busy ? 'Saving…' : 'Add fact'}</button>
      {error && <p className="lf-inline-error" role="alert">{error}</p>}
    </form>
  );
}
