import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react';
import { api } from '@/shared/api';

/** One value per line; blank lines are dropped. */
const toLines = (value: string) => value.split('\n').map((line) => line.trim()).filter(Boolean);

type Offer = { companyName: string; offer: string; valueProps: string; proofPoints: string };
const EMPTY: Offer = { companyName: '', offer: '', valueProps: '', proofPoints: '' };

/**
 * What we sell. The outreach writer may describe our offer only with this
 * text; until it is saved, drafts are told not to describe any product.
 */
export default function OfferForm({ onConfiguredChange }: { onConfiguredChange?: (configured: boolean) => void }) {
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [saved, setSaved] = useState<Offer>(EMPTY);
  const [form, setForm] = useState<Offer>(EMPTY);

  useEffect(() => {
    api.fetchSellerProfile()
      .then((profile) => {
        if (!profile) return;
        const loaded = { companyName: profile.companyName, offer: profile.offer, valueProps: profile.valueProps.join('\n'), proofPoints: profile.proofPoints.join('\n') };
        setSaved(loaded);
        setForm(loaded);
        setConfigured(true);
      })
      .catch((error) => setStatus({ kind: 'error', text: error instanceof Error ? error.message : 'Unable to load your offer.' }))
      .finally(() => setLoading(false));
  }, []);

  const dirty = (Object.keys(form) as Array<keyof Offer>).some((key) => form[key] !== saved[key]);
  const set = (key: keyof Offer) => (event: { target: { value: string } }) => { setForm((f) => ({ ...f, [key]: event.target.value })); setStatus(null); };
  const valueCount = toLines(form.valueProps).length;
  const proofCount = toLines(form.proofPoints).length;

  const handleSave = async () => {
    try {
      setSaving(true);
      setStatus(null);
      await api.updateSellerProfile({
        companyName: form.companyName.trim(),
        offer: form.offer.trim(),
        valueProps: toLines(form.valueProps),
        proofPoints: toLines(form.proofPoints),
      });
      setSaved(form);
      setConfigured(true);
      onConfiguredChange?.(true);
      setStatus({ kind: 'success', text: 'Saved. New drafts describe your offer using only this text; re-run the pipeline on a lead to refresh its draft.' });
    } catch (error) {
      setStatus({ kind: 'error', text: error instanceof Error ? error.message : 'Unable to save your offer.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="lf-stage ic-offer" aria-labelledby="ic-offer-title">
      <header className="lf-stage-head">
        <div>
          <h3 id="ic-offer-title">Your offer</h3>
          <p>Drafts describe what you sell using only this text, so they never invent features, customers or results.{!configured && !loading && ' Until it is saved, drafts ask for a conversation but describe no product.'}</p>
        </div>
      </header>

      <div className="ic-form">
        <label className="ic-field">
          <span>Company name</span>
          <input type="text" placeholder="e.g. Northwind Finance" value={form.companyName} onChange={set('companyName')} disabled={loading} />
        </label>
        <label className="ic-field">
          <span>What you sell</span>
          <textarea rows={3} placeholder="One or two sentences: your product and who it is for." value={form.offer} onChange={set('offer')} disabled={loading} />
        </label>
        <div className="ic-form-row">
          <label className="ic-field">
            <span>Value propositions <small>{valueCount}/8 · one per line</small></span>
            <textarea rows={6} placeholder="What a customer gets, one per line" value={form.valueProps} onChange={set('valueProps')} disabled={loading} />
          </label>
          <label className="ic-field">
            <span>Proof points <small>optional · {proofCount}/8 · one per line</small></span>
            <textarea rows={6} placeholder="Real customers or results you can cite" value={form.proofPoints} onChange={set('proofPoints')} disabled={loading} />
          </label>
        </div>
      </div>

      <footer className="ic-actions">
        <span className="ic-spacer" />
        {dirty && <span className="ic-unsaved">Unsaved changes</span>}
        {dirty && <button type="button" className="btn btn-secondary" onClick={() => { setForm(saved); setStatus(null); }} disabled={saving}>Discard</button>}
        <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving || loading || !dirty || !form.companyName.trim() || !form.offer.trim()}>
          {saving && <RefreshCw size={14} className="animate-spin" />}{saving ? 'Saving…' : 'Save offer'}
        </button>
      </footer>

      {status && (
        <div className={`lf-callout ${status.kind === 'success' ? 'tone-good' : 'tone-stop'}`} role="status" aria-live="polite">
          {status.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}<div><p>{status.text}</p></div>
        </div>
      )}
    </section>
  );
}
