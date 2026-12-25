/**
 * Lead lifecycle groups, mirrored from `backend/src/modules/leads/leadStatus.ts`
 * (the backend test checks every status is grouped exactly once).
 *
 * A lead is `QUALIFIED` only for the seconds before its draft is written, so
 * "qualified" here means *passed qualification*, whatever happened next.
 */
export const PASSED_QUALIFICATION = [
  'QUALIFIED',
  'RESEARCHING',
  'PARKED',
  'NEEDS_FACTS',
  'OUTREACH_PENDING_APPROVAL',
  'OUTREACH_READY',
  'OUTREACH_SENT',
  'RESPONDED',
  'CONVERTED',
  'LOST',
];

/** Drafted or approved, not yet sent. */
export const AWAITING_SEND = ['OUTREACH_PENDING_APPROVAL', 'OUTREACH_READY'];

/** Contacted, including leads who later replied or declined. */
export const CONTACTED = ['OUTREACH_SENT', 'RESPONDED', 'CONVERTED', 'LOST'];

/**
 * How a status reads in the UI. The tone colours its dot:
 * `attention` waits on a person, `stop` ended the pipeline, `good` is a
 * positive outcome, `active` is moving along, `neutral` has not started.
 */
export type StatusTone = 'neutral' | 'active' | 'attention' | 'good' | 'stop';

const STATUS_META: Record<string, { label: string; tone: StatusTone }> = {
  CANDIDATE: { label: 'Candidate', tone: 'neutral' },
  QUALIFIED: { label: 'Qualified', tone: 'active' },
  RESEARCHING: { label: 'Researching', tone: 'active' },
  PARKED: { label: 'Parked', tone: 'neutral' },
  NEEDS_FACTS: { label: 'Needs a fact', tone: 'attention' },
  OUTREACH_PENDING_APPROVAL: { label: 'Draft to review', tone: 'attention' },
  OUTREACH_READY: { label: 'Approved, not sent', tone: 'active' },
  OUTREACH_SENT: { label: 'Outreach sent', tone: 'active' },
  RESPONDED: { label: 'Responded', tone: 'good' },
  CONVERTED: { label: 'Converted', tone: 'good' },
  LOST: { label: 'Closed', tone: 'neutral' },
  FIT_REVIEW: { label: 'Needs fit review', tone: 'attention' },
  DISQUALIFIED: { label: 'Not a fit', tone: 'stop' },
};

export const statusMeta = (status: string) =>
  STATUS_META[status] ?? { label: status.replace(/_/g, ' ').toLowerCase(), tone: 'neutral' as StatusTone };

/**
 * The list's status filters. `statuses` mirrors the backend's filter of the
 * same value, so the list can filter and count without another request.
 */
export const STATUS_FILTERS: ReadonlyArray<{ value: string; label: string; statuses: readonly string[] | null }> = [
  { value: 'ALL', label: 'All', statuses: null },
  { value: 'FIT_REVIEW', label: 'Needs fit review', statuses: ['FIT_REVIEW'] },
  { value: 'NEEDS_FACTS', label: 'Needs a fact', statuses: ['NEEDS_FACTS'] },
  { value: 'OUTREACH_PENDING_APPROVAL', label: 'Draft to review', statuses: ['OUTREACH_PENDING_APPROVAL'] },
  { value: 'CANDIDATE', label: 'Candidate', statuses: ['CANDIDATE'] },
  { value: 'PASSED_QUALIFICATION', label: 'Qualified', statuses: PASSED_QUALIFICATION },
  { value: 'OUTREACH_READY', label: 'Approved', statuses: ['OUTREACH_READY'] },
  { value: 'CONTACTED', label: 'Contacted', statuses: CONTACTED },
  { value: 'RESPONDED', label: 'Responded', statuses: ['RESPONDED'] },
  { value: 'PARKED', label: 'Parked', statuses: ['PARKED'] },
  { value: 'DISQUALIFIED', label: 'Not a fit', statuses: ['DISQUALIFIED'] },
];

export const matchesFilter = (status: string, filter: string) => {
  const statuses = STATUS_FILTERS.find((f) => f.value === filter)?.statuses;
  return !statuses || statuses.includes(status);
};
