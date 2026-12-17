import { useEffect, useState } from 'react';
import { AlertCircle, BadgeCheck, CheckCircle2, FileText, ListChecks, Package, RefreshCw, Save } from 'lucide-react';
import { api } from '../services/api';
import Panel from './ui/Panel';

/** One value per line; blank lines are dropped. */
const toLines = (value: string) => value.split('\n').map((line) => line.trim()).filter(Boolean);

/**
 * What we sell. The outreach writer may describe our offer only with this
 * text; until it is saved, drafts are told not to describe any product.
 */
export default function SellerProfilePanel() {
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const [companyName, setCompanyName] = useState('');
  const [offer, setOffer] = useState('');
  const [valueProps, setValueProps] = useState('');
  const [proofPoints, setProofPoints] = useState('');

  useEffect(() => {
    api
      .fetchSellerProfile()
      .then((profile) => {
        if (!profile) return;
        setConfigured(true);
        setCompanyName(profile.companyName);
        setOffer(profile.offer);
        setValueProps(profile.valueProps.join('\n'));
        setProofPoints(profile.proofPoints.join('\n'));
      })
      .catch((error) => setStatus({ kind: 'error', text: error instanceof Error ? error.message : 'Unable to load the seller profile.' }))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    try {
      setSaving(true);
      setStatus(null);
      await api.updateSellerProfile({
        companyName: companyName.trim(),
        offer: offer.trim(),
        valueProps: toLines(valueProps),
        proofPoints: toLines(proofPoints),
      });
      setConfigured(true);
      setStatus({ kind: 'success', text: 'Offer saved. New drafts will describe it using only this text.' });
    } catch (error) {
      setStatus({ kind: 'error', text: error instanceof Error ? error.message : 'Unable to save the offer.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel className="icp-form-panel">
      <div className="icp-section-heading icp-offer-heading">
        <div>
          <span className="icp-section-kicker"><Package size={14} />Step 2: what you sell</span>
          <h2>Your offer <span className={`icp-offer-state ${configured ? 'is-set' : ''}`}>{configured ? 'Configured' : 'Not configured'}</span></h2>
          <p>
            The profile above decides <strong>who</strong> you contact; this decides <strong>what you are reaching out about</strong>.
            Drafts describe your offer using only this text, so they never invent features, customers or results.
            Changes apply to new drafts: run the pipeline on a lead to refresh its draft.
            {!configured && ' Until it is saved, drafts ask for a conversation but describe no product.'}
          </p>
        </div>
        <button onClick={handleSave} disabled={saving || loading} className="btn btn-primary icp-save-button" type="button">
          {saving ? <RefreshCw size={15} className="animate-spin" /> : <Save size={15} />}
          {saving ? 'Saving…' : 'Save offer'}
        </button>
      </div>

      {status && (
        <div className={`icp-save-status ${status.kind}`} role="status" aria-live="polite">
          {status.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{status.text}</span>
        </div>
      )}

      <div className="icp-form-grid">
        <div className="icp-field full-width">
          <label htmlFor="seller-company"><Package size={14} />Company name</label>
          <input id="seller-company" className="form-input" type="text" placeholder="e.g. Northwind Finance" value={companyName} onChange={(event) => setCompanyName(event.target.value)} />
        </div>

        <div className="icp-field full-width">
          <label htmlFor="seller-offer"><FileText size={14} />What you sell</label>
          <textarea id="seller-offer" className="form-textarea" rows={3} placeholder="One or two sentences describing your product and who it is for." value={offer} onChange={(event) => setOffer(event.target.value)} />
        </div>

        <div className="icp-field">
          <label htmlFor="seller-value"><ListChecks size={14} />Value propositions</label>
          <textarea id="seller-value" className="form-textarea" rows={6} placeholder="One per line" value={valueProps} onChange={(event) => setValueProps(event.target.value)} />
          <span className="icp-field-help">One per line, up to 8.</span>
        </div>

        <div className="icp-field">
          <label htmlFor="seller-proof"><BadgeCheck size={14} />Proof points (optional)</label>
          <textarea id="seller-proof" className="form-textarea" rows={6} placeholder="Customers or results you can cite, one per line" value={proofPoints} onChange={(event) => setProofPoints(event.target.value)} />
          <span className="icp-field-help">Only real, citable facts. Drafts may quote these.</span>
        </div>
      </div>
    </Panel>
  );
}
