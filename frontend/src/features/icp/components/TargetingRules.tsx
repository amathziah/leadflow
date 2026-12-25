import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Plus, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import { api } from '@/shared/api';
import type { CriteriaPreview, CriterionKind, CriterionOperator, IcpCriterion } from '@/shared/api';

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
const KIND_HELP: Record<CriterionKind, string> = {
  must: 'decides the fit',
  exclude: 'rules a lead out',
  nice: 'adds fit points',
};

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
  /** Version of the saved rules; each decision on a lead records the one it used. */
  version: number;
  /** Leads scoring below this are parked before research; 0 parks none. */
  cutoff: number;
  onSaved: (criteria: IcpCriterion[]) => void;
};

/**
 * The customer's targeting rules, with their effect on the current leads
 * recomputed as they are edited (the preview is code only, no model call).
 */
export default function TargetingRules({ icpId, initial, configured, customFields, version, cutoff, onSaved }: Props) {
  const [criteria, setCriteria] = useState<IcpCriterion[]>(initial);
  const [description, setDescription] = useState('');
  const [drafterOpen, setDrafterOpen] = useState(!configured);
  const [drafting, setDrafting] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [preview, setPreview] = useState<CriteriaPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [offerText, setOfferText] = useState<string | null>(null);
  // Bumped on every reset, so the comma-separated value inputs (uncontrolled) re-mount.
  const [revision, setRevision] = useState(0);

  // The seller's own offer often already says who they sell to: offer it as a starting point.
  useEffect(() => {
    api.fetchSellerProfile()
      .then((seller) => setOfferText(seller?.offer?.trim() ? `We are ${seller.companyName}. ${seller.offer.trim()}` : null))
      .catch(() => setOfferText(null));
  }, []);

  const [shownInitial, setShownInitial] = useState(initial);
  if (shownInitial !== initial) {
    setShownInitial(initial);
    setCriteria(initial);
    setDirty(false);
  }

  const fields = useMemo(
    () => [...STANDARD_FIELDS.map((f) => ({ value: f.value, label: f.label })), ...customFields.map((name) => ({ value: `custom:${name}`, label: `${name} (your CSV)` }))],
    [customFields],
  );
  const problems = criteria.map(problem);
  const valid = problems.every((p) => !p);
  const cleaned = useMemo(() => JSON.stringify(criteria.map(clean)), [criteria]);

  // Live impact: re-run the preview shortly after the rules stop changing.
  useEffect(() => {
    if (!valid || !criteria.length) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPreviewing(true);
      api.previewCriteria(JSON.parse(cleaned))
        .then((data) => { if (!cancelled) setPreview(data); })
        .catch(() => { if (!cancelled) setPreview(null); })
        .finally(() => { if (!cancelled) setPreviewing(false); });
    }, 400);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // `cleaned` captures the rules; `valid` and the count follow from them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cleaned]);
  const shownPreview = valid && criteria.length ? preview : null;

  const edit = (next: (list: IcpCriterion[]) => IcpCriterion[]) => {
    setCriteria(next);
    setDirty(true);
    setMessage(null);
  };
  const update = (id: string, patch: Partial<IcpCriterion>) => edit((list) => list.map((c) => {
    if (c.id !== id) return c;
    const next = { ...c, ...patch };
    if (patch.field && !operatorsFor(patch.field).includes(next.operator)) next.operator = operatorsFor(patch.field)[0];
    // A caption describes the condition; once the condition changes it would mislead, so it goes
    // and the backend describes the rule from its fields instead.
    const conditionChanged = (['field', 'operator', 'values', 'min', 'max'] as const)
      .some((key) => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(c[key]));
    if (conditionChanged) delete next.label;
    return next;
  }));
  const remove = (id: string) => edit((list) => list.filter((c) => c.id !== id));
  const add = () => edit((list) => [...list, { id: newId(), field: 'industry', operator: 'any_of', values: [], kind: 'must', ifUnknown: 'review' }]);
  const discard = () => { setCriteria(initial); setDirty(false); setNotes([]); setMessage(null); setRevision((n) => n + 1); };

  const draft = async () => {
    setDrafting(true);
    setMessage(null);
    try {
      const result = await api.draftCriteria(description);
      setCriteria(result.criteria.map((c) => ({ ...c, id: newId() })));
      setNotes(result.notes);
      setDirty(true);
      setRevision((n) => n + 1);
      setMessage({ kind: 'success', text: `Drafted ${result.criteria.length} rules. Check them and their effect, then save.` });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not draft rules.' });
    } finally {
      setDrafting(false);
    }
  };

  const saveCutoff = async (value: string) => {
    const next = Math.round(Number(value));
    if (value.trim() === '' || next === cutoff) return;
    setMessage(null);
    try {
      await api.updateIcp(icpId, { parkBelowScore: next });
      onSaved(criteria);
      setMessage({ kind: 'success', text: next > 0 ? `Leads scoring below ${next} are now parked before research.` : 'No lead is parked for a low score now.' });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not save the cutoff.' });
    }
  };

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      await api.updateIcp(icpId, { criteria: criteria.map(clean) });
      onSaved(criteria);
      setDirty(false);
      setMessage({ kind: 'success', text: 'Rules saved. New leads use them; re-run the pipeline on existing leads to apply them.' });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not save the rules.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ic-targeting">
      <section className="lf-stage ic-rules" aria-labelledby="ic-rules-title">
        <header className="lf-stage-head">
          <div>
            <h3 id="ic-rules-title">Rules{configured && <span className="lf-chip" title="Each decision on a lead records the version it used">version {version}</span>}</h3>
            <p className="ic-legend">
              {(Object.keys(KIND_LABELS) as CriterionKind[]).map((k) => (
                <span key={k} className={`ic-kind is-${k}`}><i aria-hidden="true" /><strong>{KIND_LABELS[k].replace(' if', '')}</strong> {KIND_HELP[k]}</span>
              ))}
            </p>
          </div>
          {!drafterOpen && (
            <button type="button" className="btn btn-secondary" onClick={() => setDrafterOpen(true)}><Sparkles size={14} />Draft with AI</button>
          )}
        </header>

        {drafterOpen && (
          <div className="ic-drafter">
            <div className="ic-drafter-head">
              <label htmlFor="ic-describe">Describe your ideal customer in plain words</label>
              {configured && <button type="button" className="lf-icon-btn" onClick={() => setDrafterOpen(false)} aria-label="Close"><X size={14} /></button>}
            </div>
            <textarea
              id="ic-describe"
              rows={3}
              placeholder="e.g. Independent dental clinics in Bengaluru and Chennai with at least 5 staff; chains with 3+ locations are a plus. We talk to the owner or practice manager. Not hospitals."
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
            <div className="ic-drafter-foot">
              <span>
                A model turns this into rules{configured ? ', replacing the ones below' : ''}. Nothing is saved until you click Save.
                {offerText && !description.trim() && <> <button type="button" className="li-text-action" onClick={() => setDescription(offerText)}>Start from my offer</button></>}
              </span>
              <button type="button" className="btn btn-primary" onClick={draft} disabled={drafting || description.trim().length < 10}>
                {drafting ? <RefreshCw size={14} className="animate-spin" /> : <Sparkles size={14} />}{drafting ? 'Drafting…' : 'Draft rules'}
              </button>
            </div>
            {notes.length > 0 && <ul className="ic-notes">{notes.map((note) => <li key={note}>{note}</li>)}</ul>}
          </div>
        )}

        <ol className="ic-rule-list" key={revision}>
          {criteria.map((c, index) => {
            const stats = shownPreview?.perCriterion[c.id];
            return (
              <li key={c.id} className={`ic-rule is-${c.kind}`}>
                <div className="ic-rule-fields">
                  <select className="ic-kind-select" aria-label="Rule type" value={c.kind} onChange={(e) => update(c.id, { kind: e.target.value as CriterionKind })}>
                    {(Object.keys(KIND_LABELS) as CriterionKind[]).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
                  </select>
                  <select aria-label="Field" value={c.field} onChange={(e) => update(c.id, { field: e.target.value })}>
                    {fields.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
                    {!fields.some((f) => f.value === c.field) && <option value={c.field}>{c.field.replace(/^custom:/, '')}</option>}
                  </select>
                  <select aria-label="Condition" value={c.operator} onChange={(e) => update(c.id, { operator: e.target.value as CriterionOperator })}>
                    {operatorsFor(c.field).map((op) => <option key={op} value={op}>{OPERATOR_LABELS[op]}</option>)}
                  </select>
                  {(c.operator === 'any_of' || c.operator === 'all_of') && (
                    <input
                      className="ic-values"
                      aria-label="Values, separated by commas"
                      placeholder="Values, separated by commas"
                      defaultValue={(c.values ?? []).join(', ')}
                      onBlur={(e) => update(c.id, { values: e.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
                    />
                  )}
                  {(c.operator === 'between' || c.operator === 'at_least') && (
                    <input className="ic-num" type="number" aria-label="Minimum" placeholder="min" value={c.min ?? ''} onChange={(e) => update(c.id, { min: e.target.value === '' ? null : Number(e.target.value) })} />
                  )}
                  {c.operator === 'between' && <span className="ic-word">and</span>}
                  {(c.operator === 'between' || c.operator === 'at_most') && (
                    <input className="ic-num" type="number" aria-label="Maximum" placeholder="max" value={c.max ?? ''} onChange={(e) => update(c.id, { max: e.target.value === '' ? null : Number(e.target.value) })} />
                  )}
                  {c.kind === 'nice' && (
                    <label className="ic-word">+<input className="ic-num is-small" type="number" min={1} max={100} aria-label="Points" value={c.weight ?? 10} onChange={(e) => update(c.id, { weight: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })} /> points</label>
                  )}
                  {c.kind === 'must' && (
                    <label className="ic-word">if unknown
                      <select aria-label="If the lead has no value" value={c.ifUnknown ?? 'review'} onChange={(e) => update(c.id, { ifUnknown: e.target.value as IcpCriterion['ifUnknown'] })}>
                        <option value="review">ask me</option>
                        <option value="fail">not a fit</option>
                        <option value="pass">accept</option>
                      </select>
                    </label>
                  )}
                </div>
                <button type="button" className="lf-icon-btn ic-remove" onClick={() => remove(c.id)} aria-label={`Remove rule ${index + 1}`} title="Remove rule"><Trash2 size={14} /></button>
                {(problems[index] || stats || c.label) && (
                  <div className="ic-rule-meta">
                    {c.label && <span>{c.label}</span>}
                    {problems[index] && <span className="ic-error">{problems[index]}</span>}
                    {stats && (
                      <span className="ic-rule-stats">
                        {c.kind === 'nice' ? `${stats.matched} ${stats.matched === 1 ? 'lead matches' : 'leads match'}` : c.kind === 'exclude' ? `${stats.failed} ${stats.failed === 1 ? 'lead' : 'leads'} excluded` : `${stats.matched} pass · ${stats.failed} fail${stats.unknown ? ` · ${stats.unknown} no data` : ''}`}
                      </span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
          {!criteria.length && (
            <li className="ic-empty">No rules yet, so no lead is qualified or scored. Describe your customer above, or add rules by hand.</li>
          )}
        </ol>

        <footer className="ic-actions">
          <button type="button" className="btn btn-ghost" onClick={add}><Plus size={14} />Add rule</button>
          <span className="ic-spacer" />
          {dirty && <span className="ic-unsaved">Unsaved changes</span>}
          {dirty && configured && <button type="button" className="btn btn-secondary" onClick={discard} disabled={saving}>Discard</button>}
          <button type="button" className="btn btn-primary" onClick={save} disabled={!valid || saving || !criteria.length || !dirty}>
            {saving && <RefreshCw size={14} className="animate-spin" />}{saving ? 'Saving…' : 'Save rules'}
          </button>
        </footer>

        {configured && (
          <label className="ic-cutoff">
            Park leads scoring below
            <input key={cutoff} className="ic-num" type="number" min={0} max={100} defaultValue={cutoff} disabled={dirty} title={dirty ? 'Save the rules first' : undefined} onBlur={(event) => saveCutoff(event.target.value)} />
            <span>before research. They cost nothing more and are checked again every 14 days. 0 parks none.</span>
          </label>
        )}

        {message && (
          <div className={`lf-callout ${message.kind === 'success' ? 'tone-good' : 'tone-stop'}`} role="status" aria-live="polite">
            {message.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}<div><p>{message.text}</p></div>
          </div>
        )}
      </section>

      <aside className="lf-stage ic-impact" aria-live="polite" aria-labelledby="ic-impact-title">
        <header className="lf-stage-head">
          <div>
            <h3 id="ic-impact-title">Effect on your leads {previewing && <RefreshCw size={12} className="animate-spin" />}</h3>
            <p>{shownPreview ? `These rules applied to your ${shownPreview.total} leads${dirty ? ' (unsaved)' : ''}.` : !criteria.length ? 'Add a rule to see which leads it keeps.' : !valid ? 'Finish the highlighted rules to see their effect.' : 'Checking your leads…'}</p>
          </div>
        </header>
        {shownPreview && (
          <>
            <ul className="ic-counts">
              {([['QUALIFIED', 'Qualify', 'good'], ['FIT_REVIEW', 'Need your review', 'attention'], ['DISQUALIFIED', 'Not a fit', 'stop']] as const).map(([key, label, tone]) => {
                const n = shownPreview.counts[key];
                const pct = shownPreview.total ? (n / shownPreview.total) * 100 : 0;
                return (
                  <li key={key} className={`tone-${tone}`}>
                    <span className="ic-count-top"><span>{label}</span><strong>{n}</strong></span>
                    <span className="ic-bar"><span style={{ width: `${pct}%` }} /></span>
                  </li>
                );
              })}
            </ul>
            {shownPreview.changed > 0 && <p className="ic-changed">{shownPreview.changed} lead{shownPreview.changed === 1 ? '' : 's'} would get a different result than today, once re-run.</p>}
            {(['QUALIFIED', 'FIT_REVIEW', 'DISQUALIFIED'] as const).map((outcome) => shownPreview.examples[outcome].length > 0 && (
              <div key={outcome} className="ic-examples">
                <h4>{outcome === 'QUALIFIED' ? 'Qualify' : outcome === 'FIT_REVIEW' ? 'Need review' : 'Not a fit'}, for example</h4>
                <ul>
                  {shownPreview.examples[outcome].slice(0, 3).map((e) => (
                    <li key={e.leadId}><strong>{e.companyName}</strong>{e.reason && <small>{e.reason}</small>}</li>
                  ))}
                </ul>
              </div>
            ))}
          </>
        )}
      </aside>
    </div>
  );
}
