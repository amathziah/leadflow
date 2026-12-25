import { RejectionReason } from '@prisma/client';

/**
 * Review metrics (G1): how much a reviewer changed a generated draft, how long
 * the review took, and why drafts were rejected, grouped by the prompt and
 * model that produced them. Pure functions; the service layer stores and loads.
 */

/** Version of the drafting prompt in personalizationService.ts. Bump it when the prompt changes. */
// v2: signals marked VERIFIED (with source quote) or UNVERIFIED.
// v3: numbered facts; the email is returned as JSON sentences that cite them.
export const OUTREACH_PROMPT_VERSION = 'outreach-v5'; // v5: only confirmed facts, a 120-word limit, one rewrite after a failed check; v4: describes our offer only from the seller profile
/** The deterministic template used when the model call fails. */
export const FALLBACK_TEMPLATE_VERSION = 'fallback-template-v3'; // v3: quotes the saved offer instead of a generic claim

/** Edits to whitespace or line endings are not edits a reviewer made on purpose. */
const normalizeText = (value: string | null | undefined) =>
  (value ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

/**
 * Levenshtein distance over characters, two rows of memory. Inputs are capped:
 * a draft is a few hundred characters, and an unbounded pair could cost
 * O(n*m) time.
 */
export const levenshtein = (a: string, b: string, cap = 10000): number => {
  const s = a.slice(0, cap);
  const t = b.slice(0, cap);
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array<number>(t.length + 1);
  let curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    const si = s.charCodeAt(i - 1);
    for (let j = 1; j <= t.length; j++) {
      const cost = si === t.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[t.length];
};

export interface EditStats {
  editDistance: number;
  /** Share of the longer text that changed, 0 (none) to 1 (rewritten). */
  editRatio: number;
  edited: boolean;
}

/** Compare the generated draft with what the reviewer approved (subject and body together). */
export const editStats = (
  original: { subject: string | null; body: string },
  final: { subject: string | null; body: string }
): EditStats => {
  const before = `${normalizeText(original.subject)}\n\n${normalizeText(original.body)}`;
  const after = `${normalizeText(final.subject)}\n\n${normalizeText(final.body)}`;
  const editDistance = levenshtein(before, after);
  const longer = Math.max(before.length, after.length, 1);
  return { editDistance, editRatio: Number((editDistance / longer).toFixed(4)), edited: editDistance > 0 };
};

export const REJECTION_REASONS = Object.values(RejectionReason) as RejectionReason[];

/** Accepts a reason code; anything else is not a valid reason. */
export const parseRejectionReason = (value: unknown): RejectionReason | null =>
  typeof value === 'string' && (REJECTION_REASONS as string[]).includes(value) ? (value as RejectionReason) : null;

/** Nearest-rank percentile; null for no data. */
const percentile = (values: number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
};

const ratio = (n: number, d: number) => (d === 0 ? null : Number((n / d).toFixed(4)));

export interface DecidedDraft {
  state: string;
  generatedBy: string | null;
  model: string | null;
  promptVersion: string | null;
  edited: boolean | null;
  editRatio: number | null;
  reviewDurationMs: number | null;
  rejectionReason: RejectionReason | null;
}

export interface ReviewGroupReport {
  promptVersion: string;
  model: string;
  generatedBy: string;
  decided: number;
  approved: number;
  rejected: number;
  approvalRate: number | null;
  /** Approved with no edits, as a share of all decided drafts. */
  approvedUneditedRate: number | null;
  /** Share of approved drafts that a reviewer changed. */
  editRate: number | null;
  medianEditRatio: number | null;
  medianReviewMs: number | null;
  p90ReviewMs: number | null;
  /** Decisions with a measured review time (the draft was opened in the UI). */
  timedReviews: number;
  rejectionReasons: Partial<Record<RejectionReason, number>>;
}

/** Group decided drafts by prompt, model and provenance, and summarise each group. */
export const summarizeReviews = (drafts: DecidedDraft[]): ReviewGroupReport[] => {
  const groups = new Map<string, DecidedDraft[]>();
  for (const d of drafts) {
    const key = [d.promptVersion ?? 'untracked', d.model ?? 'none', d.generatedBy ?? 'unknown'].join('|');
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }

  return [...groups.entries()]
    .map(([key, items]) => {
      const [promptVersion, model, generatedBy] = key.split('|');
      const approved = items.filter((d) => d.state === 'APPROVED' || d.state === 'SENT');
      const rejected = items.filter((d) => d.state === 'REJECTED');
      const timed = items.map((d) => d.reviewDurationMs).filter((v): v is number => v !== null && v >= 0);
      const editRatios = approved.map((d) => d.editRatio).filter((v): v is number => v !== null);
      const reasons: Partial<Record<RejectionReason, number>> = {};
      for (const d of rejected) {
        const r = d.rejectionReason ?? 'OTHER';
        reasons[r] = (reasons[r] ?? 0) + 1;
      }
      return {
        promptVersion,
        model,
        generatedBy,
        decided: items.length,
        approved: approved.length,
        rejected: rejected.length,
        approvalRate: ratio(approved.length, items.length),
        approvedUneditedRate: ratio(approved.filter((d) => d.edited === false).length, items.length),
        editRate: ratio(approved.filter((d) => d.edited === true).length, approved.filter((d) => d.edited !== null).length),
        medianEditRatio: percentile(editRatios, 0.5),
        medianReviewMs: percentile(timed, 0.5),
        p90ReviewMs: percentile(timed, 0.9),
        timedReviews: timed.length,
        rejectionReasons: reasons,
      };
    })
    .sort((a, b) => b.decided - a.decided);
};
