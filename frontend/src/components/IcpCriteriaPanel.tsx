import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Eye, ListChecks, Plus, RefreshCw, Save, Sparkles, Trash2 } from 'lucide-react';
import { api } from '../services/api';
import type { CriteriaPreview, CriterionKind, CriterionOperator, IcpCriterion } from '../services/api';
import Panel from './ui/Panel';

/**
 * Custom qualification criteria for the active ICP.
 *
 * A person describes their customer in plain English, a model drafts the
 * criteria, and the person edits, previews and saves them. Qualification then
 * applies the saved criteria with plain code; the model never decides a lead.
 */

const STANDARD_FIELDS: Array<{ value: string; label: string; type: 'text' | 'number' | 'list' }> = [
  { value: 'industry', label: 'Industry', type: 'text' },
  { value: 'country', label: 'Country', type: 'text' },
  { value: 'role', label: 'Contact role', type: 'text' },
  { value: 'employeeCount', label: 'Employees', type: 'number' },
  { value: 'fundingStage', label: 'Funding stage', type: 'text' },
  { value: 'technologies', label: 'Technologies', type: 'list' },
  { value: 'city', label: 'City', type: 'text' },
  { value: 'companyName', label: 'Company name', type: 'text' },
  { value: 'domain', label: 'Website domain', type: 'text' },
  { value: 'email', label: 'Contact email', type: 'text' },
];

const OPERATOR_LABELS: Record<CriterionOperator, string> = {
  any_of: 'is any of',
  all_of: 'includes all of',
  between: 'is between',
  at_least: 'is at least',
  at_most: 'is at most',
  is_known: 'is known',
};

const KIND_LABELS: Record<CriterionKind, string> = { must: 'Must have', nice: 'Nice to have', exclude: 'Exclude if' };

const fieldType = (field: string): 'text' | 'number' | 'list' | 'custom' =>
  field.startsWith('custom:') ? 'custom' : STANDARD_FIELDS.find((f) => f.value === field)?.type ?? 'text';

const operatorsFor = (field: string): CriterionOperator[] => {
  const type = fieldType(field);
  if (type === 'number') return ['between', 'at_least', 'at_most', 'is_known'];
  if (type === 'list') return ['any_of', 'all_of', 'is_known'];
  if (type === 'custom') return ['any_of', 'between', 'at_least', 'at_most', 'is_known'];
  return ['any_of', 'is_known'];
};

const newId = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Fills defaults and drops leftovers from a previous operator, so the backend accepts it. */
const clean = (c: IcpCriterion): IcpCriterion => {
  const out: IcpCriterion = { id: c.id, field: c.field, operator: c.operator, kind: c.kind };
  if (c.label?.trim()) out.label = c.label.trim();
  if (c.operator === 'any_of' || c.operator === 'all_of') out.values = (c.values ?? []).map((v) => v.trim()).filter(Boolean);
  if (c.operator === 'between' || c.operator === 'at_least') out.min = c.min ?? null;
  if (c.operator === 'between' || c.operator === 'at_most') out.max = c.max ?? null;
  if (c.kind === 'nice') out.weight = c.weight ?? 10;
  if (c.kind === 'must') out.ifUnknown = c.ifUnknown ?? 'review';
  return out;
};

const problem = (c: IcpCriterion): string | null => {
  if ((c.operator === 'any_of' || c.operator === 'all_of') && !(c.values ?? []).some((v) => v.trim())) return 'Add at least one value.';
  if (c.operator === 'between' && (c.min == null || c.max == null)) return 'Enter both numbers.';
  if (c.operator === 'between' && c.min! > c.max!) return 'The first number must not be larger than the second.';
  if (c.operator === 'at_least' && c.min == null) return 'Enter a number.';
  if (c.operator === 'at_most' && c.max == null) return 'Enter a number.';
  return null;
};

type Props = {
  icpId: string;
  initial: IcpCriterion[];
  /** False until the ICP has saved rules. */
  configured: boolean;
  customFields: string[];
  onSaved: (criteria: IcpCriterion[]) => void;
};

export default function IcpCriteriaPanel({ icpId, initial, configured, customFields, onSaved }: Props) {
  const [criteria, setCriteria] = useState<IcpCriterion[]>(initial);
  const [description, setDescription] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [preview, setPreview] = useState<CriteriaPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [offerText, setOfferText] = useState<string | null>(null);

  // The seller's own offer often already says who they sell to: offer it as a starting point.
  useEffect(() => {
    api.fetchSellerProfile()
      .then((seller) => setOfferText(seller?.offer?.trim() ? `We are ${seller.companyName}. ${seller.offer.trim()}` : null))
      .catch(() => setOfferText(null));
  }, []);

  useEffect(() => { setCriteria(initial); setDirty(false); }, [initial]);

  const fields = useMemo(
    () => [...STANDARD_FIELDS.map((f) => ({ value: f.value, label: f.label })), ...customFields.map((name) => ({ value: `custom:${name}`, label: `${name} (your CSV)` }))],
    [customFields],
  );
  const problems = criteria.map(problem);
  const valid = problems.every((p) => !p);

  const update = (id: string, patch: Partial<IcpCriterion>) => {
    setCriteria((list) => list.map((c) => {
      if (c.id !== id) return c;
      const next = { ...c, ...patch };
      if (patch.field && !operatorsFor(patch.field).includes(next.operator)) next.operator = operatorsFor(patch.field)[0];
      return next;
    }));
    setDirty(true);
    setPreview(null);
  };
  const remove = (id: string) => { setCriteria((list) => list.filter((c) => c.id !== id)); setDirty(true); setPreview(null); };
  const add = () => {
    setCriteria((list) => [...list, { id: newId(), field: 'industry', operator: 'any_of', values: [], kind: 'must', ifUnknown: 'review' }]);
    setDirty(true);
    setPreview(null);
  };

  const draft = async () => {
    setDrafting(true);
    setMessage(null);
    try {
      const result = await api.draftCriteria(description);
      setCriteria(result.criteria.map((c) => ({ ...c, id: newId() })));
      setNotes(result.notes);
      setDirty(true);
      setPreview(null);
      setMessage({ kind: 'success', text: `Drafted ${result.criteria.length} criteria. Check them, preview, then save.` });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not draft criteria.' });
    } finally {
      setDrafting(false);
    }
  };

  const runPreview = async () => {
    if (!valid) return;
    setPreviewing(true);
    setMessage(null);
    try {
      setPreview(await api.previewCriteria(criteria.map(clean)));
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Preview failed.' });
    } finally {
      setPreviewing(false);
    }
  };

  const save = async (next: IcpCriterion[]) => {
    setSaving(true);
    setMessage(null);
    try {
      await api.updateIcp(icpId, { criteria: next.map(clean) });
      onSaved(next);
      setDirty(false);
      setMessage({ kind: 'success', text: 'Rules saved. Run the pipeline on a lead to apply them.' });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not save the criteria.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="icp-crit-section" aria-labelledby="icp-criteria-title">
      <Panel className="icp-crit-panel">
      <div className="icp-section-heading icp-crit-heading">
        <div>
          <span className="icp-section-kicker"><ListChecks size={14} />{configured ? 'Your rules' : 'Step 1: describe your customer'}</span>
          <h2 id="icp-criteria-title">{configured ? 'Qualification rules' : 'Who is your ideal customer?'}</h2>
          <p>
            Every lead is checked against your rules by code, the same way every time. <strong>Must have</strong> rules decide the fit,{' '}
            <strong>Exclude</strong> rules rule a lead out, and <strong>Nice to have</strong> rules add fit points; the lead score uses the same rules.
            When a must-have has no data, the pipeline first tries to enrich the company, then asks you.
          </p>
        </div>
      </div>

        <div className="icp-crit-describe">
          <label htmlFor="icp-describe"><Sparkles size={14} />Describe your ideal customer</label>
          <textarea
            id="icp-describe"
            className="form-input"
            rows={3}
            placeholder="e.g. Independent dental clinics in Bengaluru and Chennai with at least 5 staff; chains with 3+ locations are a plus. We talk to the owner or practice manager. Not hospitals, and not our existing customers smileco.in and brightdental.in."
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <div className="icp-crit-describe-row">
            <span className="icp-field-help">
              A model drafts the rules; you review them before anything is saved.
              {offerText && !description.trim() && (
                <> <button type="button" className="li-text-action" onClick={() => setDescription(offerText)}>Start from my offer</button></>
              )}
            </span>
            <button type="button" className="btn btn-secondary" onClick={draft} disabled={drafting || description.trim().length < 10}>
              {drafting ? <RefreshCw size={14} className="animate-spin" /> : <Sparkles size={14} />}{drafting ? 'Drafting…' : 'Draft criteria'}
            </button>
          </div>
          {notes.length > 0 && (
            <ul className="icp-crit-notes">{notes.map((note) => <li key={note}>{note}</li>)}</ul>
          )}
        </div>

        <ol className="icp-crit-list">
          {criteria.map((c, index) => {
            const stats = preview?.perCriterion[c.id];
            return (
              <li key={c.id} className={`icp-crit-row is-${c.kind}`}>
                <span className="icp-crit-n">{index + 1}</span>
                <div className="icp-crit-fields">
                  <select className="form-input" aria-label="Rule type" value={c.kind} onChange={(e) => update(c.id, { kind: e.target.value as CriterionKind })}>
                    {(Object.keys(KIND_LABELS) as CriterionKind[]).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
                  </select>
                  <select className="form-input" aria-label="Field" value={c.field} onChange={(e) => update(c.id, { field: e.target.value })}>
                    {fields.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
                    {!fields.some((f) => f.value === c.field) && <option value={c.field}>{c.field.replace(/^custom:/, '')}</option>}
                  </select>
                  <select className="form-input" aria-label="Condition" value={c.operator} onChange={(e) => update(c.id, { operator: e.target.value as CriterionOperator })}>
                    {operatorsFor(c.field).map((op) => <option key={op} value={op}>{OPERATOR_LABELS[op]}</option>)}
                  </select>
                  {(c.operator === 'any_of' || c.operator === 'all_of') && (
                    <input
                      className="form-input icp-crit-values"
                      aria-label="Values, separated by commas"
                      placeholder="Values, separated by commas"
                      defaultValue={(c.values ?? []).join(', ')}
                      onBlur={(e) => update(c.id, { values: e.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
                    />
                  )}
                  {(c.operator === 'between' || c.operator === 'at_least') && (
                    <input className="form-input icp-crit-num" type="number" aria-label="Minimum" placeholder="min" value={c.min ?? ''} onChange={(e) => update(c.id, { min: e.target.value === '' ? null : Number(e.target.value) })} />
                  )}
                  {c.operator === 'between' && <span className="icp-crit-and">and</span>}
                  {(c.operator === 'between' || c.operator === 'at_most') && (
                    <input className="form-input icp-crit-num" type="number" aria-label="Maximum" placeholder="max" value={c.max ?? ''} onChange={(e) => update(c.id, { max: e.target.value === '' ? null : Number(e.target.value) })} />
                  )}
                  {c.kind === 'nice' && (
                    <label className="icp-crit-inline">+<input className="form-input icp-crit-num" type="number" min={1} max={100} aria-label="Points" value={c.weight ?? 10} onChange={(e) => update(c.id, { weight: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })} /> pts</label>
                  )}
                  {c.kind === 'must' && (
                    <label className="icp-crit-inline">if unknown
                      <select className="form-input" aria-label="If the lead has no value" value={c.ifUnknown ?? 'review'} onChange={(e) => update(c.id, { ifUnknown: e.target.value as IcpCriterion['ifUnknown'] })}>
                        <option value="review">ask me</option>
                        <option value="fail">not a fit</option>
                        <option value="pass">accept</option>
                      </select>
                    </label>
                  )}
                </div>
                <button type="button" className="icp-crit-remove" onClick={() => remove(c.id)} aria-label={`Remove rule ${index + 1}`}><Trash2 size={14} /></button>
                {(problems[index] || stats || c.label) && (
                  <div className="icp-crit-meta">
                    {c.label && <span>{c.label}</span>}
                    {problems[index] && <span className="icp-field-error">{problems[index]}</span>}
                    {stats && (
                      <span className="icp-crit-stats">
                        {c.kind === 'nice' ? `${stats.matched} ${stats.matched === 1 ? 'lead matches' : 'leads match'}` : c.kind === 'exclude' ? `${stats.failed} ${stats.failed === 1 ? 'lead' : 'leads'} excluded` : `${stats.matched} pass · ${stats.failed} fail${stats.unknown ? ` · ${stats.unknown} missing data` : ''}`}
                      </span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
          {!criteria.length && (
            <li className="icp-crit-empty">
              No rules yet, so no lead is qualified or scored. Describe your customer above and click <strong>Draft criteria</strong>, or add rules by hand.
            </li>
          )}
        </ol>

        <div className="icp-crit-actions">
          <button type="button" className="btn btn-ghost" onClick={add}><Plus size={14} />Add rule</button>
          <span className="icp-crit-spacer" />
          <button type="button" className="btn btn-secondary" onClick={runPreview} disabled={!valid || previewing || !criteria.length}>
            {previewing ? <RefreshCw size={14} className="animate-spin" /> : <Eye size={14} />}Preview on my leads
          </button>
          <button type="button" className="btn btn-primary" onClick={() => save(criteria)} disabled={!valid || saving || !criteria.length || (!dirty && configured)}>
            {saving ? <RefreshCw size={14} className="animate-spin" /> : <Save size={14} />}Save rules
          </button>
        </div>

        {message && (
          <div className={`icp-save-status ${message.kind}`} role="status" aria-live="polite">
            {message.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}<span>{message.text}</span>
          </div>
        )}

        {preview && (
          <div className="icp-crit-preview" aria-live="polite">
            <div className="icp-crit-preview-counts">
              <span className="is-qualified"><strong>{preview.counts.QUALIFIED}</strong>qualify</span>
              <span className="is-review"><strong>{preview.counts.FIT_REVIEW}</strong>need your review</span>
              <span className="is-out"><strong>{preview.counts.DISQUALIFIED}</strong>not a fit</span>
              <small>of {preview.total} leads{preview.changed ? ` · ${preview.changed} would change from today's result` : ''}. Nothing is changed until you save and re-run.</small>
            </div>
            <div className="icp-crit-preview-examples">
              {(['QUALIFIED', 'FIT_REVIEW', 'DISQUALIFIED'] as const).map((outcome) => preview.examples[outcome].length > 0 && (
                <div key={outcome}>
                  <h4>{outcome === 'QUALIFIED' ? 'Qualify' : outcome === 'FIT_REVIEW' ? 'Need review' : 'Not a fit'}</h4>
                  <ul>{preview.examples[outcome].map((e) => <li key={e.leadId}><strong>{e.companyName}</strong>{e.contact && <span> · {e.contact}</span>}{e.reason && <small>{e.reason}</small>}</li>)}</ul>
                </div>
              ))}
            </div>
          </div>
        )}
      </Panel>
    </section>
  );
}
