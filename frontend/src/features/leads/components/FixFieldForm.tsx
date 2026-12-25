import { useState } from 'react';
import type { FormEvent } from 'react';

type Props = {
  label: string;
  value: string | null;
  /** What produced the value, when it is an estimate. */
  estimatedBy?: string;
  disabled: boolean;
  /** Saves the value; the rules then decide again. */
  onSave: (value: string) => Promise<void>;
};

/** One uncertain field in a fit review: what is recorded, where it came from, and a box to correct it. */
export default function FixFieldForm({ label, value, estimatedBy, disabled, onSave }: Props) {
  const [draft, setDraft] = useState(value ?? '');
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try { await onSave(draft); } finally { setSaving(false); }
  };

  return (
    <form className="lf-inline-form" onSubmit={submit}>
      <label className="is-wide">
        <span>{label} <small>{value === null ? 'no value found' : estimatedBy ? `estimated by: ${estimatedBy}` : 'recorded value'}</small></span>
        <input className="form-input" required maxLength={300} value={draft} onChange={(e) => setDraft(e.target.value)} />
      </label>
      <button type="submit" className="btn btn-secondary" disabled={disabled || saving || !draft.trim()}>
        {saving ? 'Saving…' : value !== null && draft.trim() === value ? 'Confirm' : 'Save'}
      </button>
    </form>
  );
}
