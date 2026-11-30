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
