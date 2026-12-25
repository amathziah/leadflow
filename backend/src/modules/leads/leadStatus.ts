import type { LeadStatus } from '@prisma/client';

/**
 * Where a lead is in its lifecycle, grouped by what a person asks about.
 *
 * Statuses move on quickly: a lead is `QUALIFIED` only for the seconds between
 * qualification and its draft being written. Counting or filtering on one
 * status therefore under-reports; "qualified" means *passed qualification*,
 * whatever has happened since. Every status belongs to exactly one group
 * (enforced by `tests/unit/leadStatus.test.ts`), so a new status cannot
 * silently drop out of the dashboard counts.
 *
 * The frontend mirrors these lists in `frontend/src/features/leads/leadStatus.ts`.
 */
export const LEAD_STATUS_GROUPS = {
  /** Imported, not yet qualified. */
  NOT_YET_QUALIFIED: ['NEW', 'CANDIDATE'],
  /** Failed deterministic qualification; the pipeline stopped. */
  DISQUALIFIED: ['DISQUALIFIED'],
  /** A rule lacks data after enrichment, or failed on an estimated value; a person decides. */
  NEEDS_FIT_REVIEW: ['FIT_REVIEW'],
  /** Passed qualification and has not been contacted yet. */
  QUALIFIED_IN_PROGRESS: ['QUALIFIED', 'RESEARCHING', 'OUTREACH_PENDING_APPROVAL', 'OUTREACH_READY'],
  /** Passed qualification, but the score is below the cutoff; re-checked on a schedule. */
  PARKED: ['PARKED'],
  /** Passed qualification, but too few confirmed facts to write a draft from. */
  NEEDS_FACTS: ['NEEDS_FACTS'],
  /** Passed qualification and was contacted. */
  CONTACTED: ['OUTREACH_SENT', 'RESPONDED', 'CONVERTED', 'LOST'],
  /** Statuses from the retired workflow engine; no current code sets them. */
  LEGACY: ['SCAVENGER_RUNNING', 'AI_ANALYZING'],
} as const satisfies Record<string, readonly LeadStatus[]>;

export type LeadStatusGroup = keyof typeof LEAD_STATUS_GROUPS;

/** Filters the API accepts that span several statuses. */
export const LEAD_STATUS_FILTERS: Record<string, readonly LeadStatus[]> = {
  /** Every lead that passed qualification, contacted or not. */
  PASSED_QUALIFICATION: [...LEAD_STATUS_GROUPS.QUALIFIED_IN_PROGRESS, ...LEAD_STATUS_GROUPS.PARKED, ...LEAD_STATUS_GROUPS.NEEDS_FACTS, ...LEAD_STATUS_GROUPS.CONTACTED],
  /** Drafted or approved, waiting to be sent. */
  AWAITING_SEND: ['OUTREACH_PENDING_APPROVAL', 'OUTREACH_READY'],
  CONTACTED: LEAD_STATUS_GROUPS.CONTACTED,
};

/**
 * Resolves a `status` query value to the statuses it covers: a filter name
 * (`PASSED_QUALIFICATION`), a single status (`OUTREACH_SENT`), or `null` for
 * `ALL`/empty. Unknown values return `undefined` so the caller can reject them.
 */
export const resolveStatusFilter = (value: unknown): readonly LeadStatus[] | null | undefined => {
  if (value === undefined || value === null || value === '' || value === 'ALL') return null;
  if (typeof value !== 'string') return undefined;
  if (value in LEAD_STATUS_FILTERS) return LEAD_STATUS_FILTERS[value];
  const all = Object.values(LEAD_STATUS_GROUPS).flat() as LeadStatus[];
  return all.includes(value as LeadStatus) ? [value as LeadStatus] : undefined;
};

/**
 * The status a pipeline stage may write, given the lead's current status.
 *
 * Contact cannot be undone: once a lead has been emailed (or has replied),
 * re-running qualification or drafting must not move it back to `QUALIFIED`
 * or `OUTREACH_PENDING_APPROVAL`. Doing so hid real replies and sends from
 * every status-based count. Replies themselves move a contacted lead between
 * contacted statuses and do not go through this guard.
 */
export const statusAfterPipelineStage = (current: LeadStatus, proposed: LeadStatus): LeadStatus =>
  (LEAD_STATUS_GROUPS.CONTACTED as readonly LeadStatus[]).includes(current) ? current : proposed;
