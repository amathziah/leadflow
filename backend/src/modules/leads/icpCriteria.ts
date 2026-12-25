import { z } from 'zod';
import { containsPhrase, countryMatches, industryMatches, normalize, roleVerdict } from './icpMatchers.js';

/**
 * Custom ICP criteria: each business decides what makes a good customer.
 *
 * The fixed qualifier asks the same four questions of every lead (industry,
 * size, country, role) and fails a lead on any of them. Real ICPs differ: one
 * seller needs "uses Shopify", another excludes existing customers, another
 * only cares about a column in their own CSV. Here an ICP is a list of
 * criteria (data, not code) that this pure function applies the same way to
 * every lead. A model may help a person *write* the criteria; it never
 * decides whether a lead fits.
 */

/** Fields a criterion can test. `custom:<column>` reads a column from the imported CSV. */
export const STANDARD_FIELDS = [
  'industry', 'country', 'role', 'employeeCount', 'fundingStage', 'technologies', 'city', 'companyName', 'domain', 'email',
] as const;
export type StandardField = (typeof STANDARD_FIELDS)[number];

export const FIELD_LABELS: Record<StandardField, string> = {
  industry: 'Industry',
  country: 'Country',
  role: 'Contact role',
  employeeCount: 'Employees',
  fundingStage: 'Funding stage',
  technologies: 'Technologies',
  city: 'City',
  companyName: 'Company name',
  domain: 'Website domain',
  email: 'Contact email',
};

/** Fields the enrichment stage can fill in when they are missing. */
export const ENRICHABLE_FIELDS: ReadonlySet<string> = new Set(['industry', 'country', 'employeeCount', 'fundingStage', 'technologies', 'city']);

const NUMERIC_FIELDS: ReadonlySet<string> = new Set(['employeeCount']);
const LIST_FIELDS: ReadonlySet<string> = new Set(['technologies']);

export const OPERATORS = ['any_of', 'all_of', 'between', 'at_least', 'at_most', 'is_known'] as const;
export type Operator = (typeof OPERATORS)[number];

export const KINDS = ['must', 'nice', 'exclude'] as const;
export type CriterionKind = (typeof KINDS)[number];

const fieldSchema = z.string().trim().refine(
  (f) => (STANDARD_FIELDS as readonly string[]).includes(f) || /^custom:[\w .-]{1,60}$/.test(f),
  { message: 'unknown field' },
);

export const criterionSchema = z
  .object({
    id: z.string().trim().min(1).max(40),
    label: z.string().trim().max(200).optional(),
    field: fieldSchema,
    operator: z.enum(OPERATORS),
    values: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
    min: z.number().finite().nullable().optional(),
    max: z.number().finite().nullable().optional(),
    kind: z.enum(KINDS),
    /** Points a nice-to-have adds when it matches. */
    weight: z.number().int().min(1).max(100).optional(),
    /** What a must-have does when the lead has no value for the field. */
    ifUnknown: z.enum(['review', 'fail', 'pass']).default('review'),
  })
  .strip()
  .superRefine((c, ctx) => {
    if ((c.operator === 'any_of' || c.operator === 'all_of') && !c.values?.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${c.operator} needs at least one value`, path: ['values'] });
    }
    if (c.operator === 'between' && (c.min == null || c.max == null || c.min > c.max)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'between needs min ≤ max', path: ['min'] });
    }
    if (c.operator === 'at_least' && c.min == null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at_least needs min', path: ['min'] });
    if (c.operator === 'at_most' && c.max == null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at_most needs max', path: ['max'] });
  });

export type Criterion = z.infer<typeof criterionSchema>;
export const criteriaSchema = z.array(criterionSchema).max(50);

/** What the evaluator knows about one lead. */
export interface FitSubject {
  industry?: string | null;
  country?: string | null;
  role?: string | null;
  employeeCount?: number | null;
  fundingStage?: string | null;
  technologies?: string[] | null;
  city?: string | null;
  companyName?: string | null;
  domain?: string | null;
  email?: string | null;
  /** Extra CSV columns, by their original header. */
  custom?: Record<string, string> | null;
}

export type FitOutcome = 'QUALIFIED' | 'FIT_REVIEW' | 'DISQUALIFIED';
/** `uncertain`: the rule failed, but on an estimated value, so a person looks. */
export type CriterionState = 'passed' | 'failed' | 'unknown' | 'uncertain' | 'excluded' | 'matched' | 'not_matched';

export interface CriterionResult {
  id: string;
  label: string;
  kind: CriterionKind;
  field: string;
  state: CriterionState;
  /** True unless the criterion rules the lead out or leaves it undecided. */
  passed: boolean;
  value: string | null;
  reason: string;
  points?: number;
  /** Where an estimated value came from; absent when it was imported or confirmed. */
  estimatedBy?: string;
}

export interface FitEvaluation {
  outcome: FitOutcome;
  results: CriterionResult[];
  /** Points from matched nice-to-haves, out of `fitMax`. */
  fitPoints: number;
  fitMax: number;
  /** Fields a must-have needed but the lead lacks. */
  missingFields: string[];
  reasons: string[];
  disqualificationReasons: string[];
  reviewReasons: string[];
}

export const fieldLabel = (field: string) =>
  field.startsWith('custom:') ? field.slice(7) : FIELD_LABELS[field as StandardField] ?? field;

const listText = (values: string[] = []) => values.join(', ');

/** A readable sentence for a criterion, used when it has no label of its own. */
export const describeCriterion = (c: Criterion): string => {
  const name = fieldLabel(c.field);
  const prefix = c.kind === 'exclude' ? 'Exclude if ' : '';
  switch (c.operator) {
    case 'any_of': return `${prefix}${name} is ${c.values!.length > 1 ? 'one of ' : ''}${listText(c.values)}`;
    case 'all_of': return `${prefix}${name} includes all of ${listText(c.values)}`;
    case 'between': return `${prefix}${name} between ${c.min} and ${c.max}`;
    case 'at_least': return `${prefix}${name} at least ${c.min}`;
    case 'at_most': return `${prefix}${name} at most ${c.max}`;
    case 'is_known': return `${prefix}${name} is known`;
  }
};

const rawValue = (subject: FitSubject, field: string): string | number | string[] | null => {
  if (field.startsWith('custom:')) {
    const key = field.slice(7).toLowerCase();
    const entry = Object.entries(subject.custom ?? {}).find(([k]) => k.toLowerCase() === key);
    return entry?.[1]?.trim() ? entry[1].trim() : null;
  }
  const value = subject[field as StandardField];
  if (Array.isArray(value)) return value.filter((v) => v && v.trim()).length ? value.filter((v) => v && v.trim()) : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return normalize(value) ? value.trim() : null;
  return null;
};

const asNumber = (value: string | number | string[]): number | null => {
  if (typeof value === 'number') return value;
  if (Array.isArray(value)) return null;
  const n = Number(value.replace(/[,\s$€£]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** Whether a known value meets the criterion's condition. */
const meets = (c: Criterion, field: string, value: string | number | string[]): boolean => {
  if (c.operator === 'is_known') return true;
  if (c.operator === 'between' || c.operator === 'at_least' || c.operator === 'at_most') {
    const n = asNumber(value);
    if (n === null) return false;
    if (c.min != null && n < c.min) return false;
    if (c.max != null && n > c.max) return false;
    return true;
  }
  const targets = c.values ?? [];
  if (field === 'industry') return c.operator === 'all_of' ? targets.every((t) => industryMatches(String(value), [t])) : industryMatches(String(value), targets);
  if (field === 'country') return countryMatches(String(value), targets);
  if (field === 'role') return roleVerdict(String(value), targets).matched;
  // Lists (technologies) and free text: whole-phrase, case-insensitive matching.
  const items = (Array.isArray(value) ? value : [String(value)]).map(normalize);
  const hit = (target: string) => {
    const t = normalize(target);
    return items.some((item) => item === t || containsPhrase(item, t));
  };
  return c.operator === 'all_of' ? targets.every(hit) : targets.some(hit);
};

const shown = (value: string | number | string[]) => (Array.isArray(value) ? value.join(', ') : String(value));

/**
 * Applies criteria to one lead. Pure and deterministic: no model, no database.
 *
 * `estimated` names the fields whose value was inferred (by the enrichment
 * model or the classifier) and by what. A rule that fails on imported data
 * stops the lead; one that fails on an estimate only asks a person to look,
 * because the estimate may be what is wrong.
 */
export const evaluateCriteria = (subject: FitSubject, criteria: Criterion[], estimated: ReadonlyMap<string, string> = new Map()): FitEvaluation => {
  const results: CriterionResult[] = [];
  const reasons: string[] = [];
  const disqualificationReasons: string[] = [];
  const reviewReasons: string[] = [];
  const missing = new Set<string>();
  let fitPoints = 0;
  let fitMax = 0;

  for (const c of criteria) {
    const label = c.label?.trim() || describeCriterion(c);
    const name = fieldLabel(c.field);
    const value = rawValue(subject, c.field);
    const estimatedBy = estimated.get(c.field);
    const base = { id: c.id, label, kind: c.kind, field: c.field, value: value === null ? null : shown(value), ...(value !== null && estimatedBy ? { estimatedBy } : {}) };

    if (c.kind === 'nice') {
      const weight = c.weight ?? 10;
      fitMax += weight;
      const hit = value !== null && meets(c, c.field, value);
      if (hit) fitPoints += weight;
      results.push({
        ...base, state: hit ? 'matched' : 'not_matched', passed: true, points: hit ? weight : 0,
        reason: hit ? `+${weight}: ${name} '${shown(value!)}' matches` : value === null ? `${name} unknown; no points` : `${name} '${shown(value)}' does not match; no points`,
      });
      continue;
    }

    if (c.kind === 'exclude') {
      const hit = value !== null && meets(c, c.field, value);
      if (hit && estimatedBy) {
        const doubt = `${name} '${shown(value!)}' would exclude this lead (${label}), but that value is unconfirmed (${estimatedBy})`;
        results.push({ ...base, state: 'uncertain', passed: false, reason: doubt });
        reviewReasons.push(doubt);
        continue;
      }
      const reason = hit ? `Excluded: ${name} '${shown(value!)}' (${label})` : value === null ? `${name} unknown; exclusion not triggered` : `${name} '${shown(value)}' is not excluded`;
      results.push({ ...base, state: hit ? 'excluded' : 'passed', passed: !hit, reason });
      (hit ? disqualificationReasons : reasons).push(reason);
      continue;
    }

    // Must-have.
    if (value === null) {
      const reason = c.ifUnknown === 'pass'
        ? `${name} unknown; accepted for now (${label})`
        : `${name} is unknown; cannot confirm: ${label}`;
      results.push({ ...base, state: c.ifUnknown === 'pass' ? 'passed' : 'unknown', passed: c.ifUnknown === 'pass', reason });
      if (c.ifUnknown === 'pass') reasons.push(reason);
      else if (c.ifUnknown === 'fail') disqualificationReasons.push(reason);
      else { reviewReasons.push(reason); missing.add(c.field); }
      continue;
    }
    const ok = meets(c, c.field, value);
    let reason = ok ? `${name} '${shown(value)}' meets: ${label}` : `${name} '${shown(value)}' does not meet: ${label}`;
    if (!ok && c.field === 'role') {
      const v = roleVerdict(String(value), c.values ?? []);
      if (v.former) reason = `Role '${shown(value)}' describes a position the contact no longer holds`;
      else if (v.support) reason = `Role '${shown(value)}' appears to support a decision maker rather than be one`;
    }
    if (!ok && estimatedBy) {
      const doubt = `${reason}, but that value is unconfirmed (${estimatedBy})`;
      results.push({ ...base, state: 'uncertain', passed: false, reason: doubt });
      reviewReasons.push(doubt);
      continue;
    }
    results.push({ ...base, state: ok ? 'passed' : 'failed', passed: ok, reason });
    (ok ? reasons : disqualificationReasons).push(reason);
  }

  const outcome: FitOutcome = disqualificationReasons.length ? 'DISQUALIFIED' : reviewReasons.length ? 'FIT_REVIEW' : 'QUALIFIED';
  return { outcome, results, fitPoints, fitMax, missingFields: [...missing], reasons, disqualificationReasons, reviewReasons };
};

/**
 * The fixed four checks written as criteria, with the same rules for unknown
 * values: unknown headcount passes pending enrichment; unknown industry,
 * country or role fails. A test proves this matches the fixed qualifier on
 * every evaluation case.
 */
export const legacyCriteria = (icp: {
  targetIndustries: string[]; minEmployees: number; maxEmployees: number; targetCountries: string[]; targetRoles: string[];
}): Criterion[] => {
  const out: Criterion[] = [];
  if (icp.targetIndustries.length) out.push({ id: 'industry', field: 'industry', operator: 'any_of', values: icp.targetIndustries, kind: 'must', ifUnknown: 'fail' });
  out.push({ id: 'size', field: 'employeeCount', operator: 'between', min: icp.minEmployees, max: icp.maxEmployees, kind: 'must', ifUnknown: 'pass' });
  if (icp.targetCountries.length) out.push({ id: 'country', field: 'country', operator: 'any_of', values: icp.targetCountries, kind: 'must', ifUnknown: 'fail' });
  if (icp.targetRoles.length) out.push({ id: 'role', field: 'role', operator: 'any_of', values: icp.targetRoles, kind: 'must', ifUnknown: 'fail' });
  return out;
};

/** Parses stored criteria, dropping anything invalid rather than failing the pipeline. */
export const storedCriteria = (value: unknown): Criterion[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = criterionSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
};
