/**
 * What happens to a lead after its score (pure). Below the ICP's cutoff it is
 * parked: no research, no draft, no cost. It goes back to stage 3 on a
 * schedule, because news changes and an old score does not.
 */
export const RECHECK_DAYS = 14;

/** Verified facts (quoted from a stored page, or added by a person with a source) a draft needs. */
export const MIN_DRAFT_FACTS = 1;

export const routeForScore = (score: number, cutoff: number): 'research' | 'park' => (cutoff > 0 && score < cutoff ? 'park' : 'research');

export const nextRecheck = (from: Date = new Date()) => new Date(from.getTime() + RECHECK_DAYS * 86400000);

/** Share of stopped leads a person is asked to check, to measure wrong stops. */
export const STOP_SAMPLE_RATE = 0.1;

/**
 * How old evidence may be before a score or a draft stops using it. A page is
 * trusted for 90 days after it was last fetched; news for 180 days after it
 * was published.
 */
export const EVIDENCE_MAX_AGE_DAYS = 90;
export const NEWS_MAX_AGE_DAYS = 180;

export const isFreshSignal = (s: { detectedAt: Date; evidenceDate: Date | null }, now: Date = new Date()): boolean => {
  const days = (d: Date) => (now.getTime() - d.getTime()) / 86400000;
  return days(s.detectedAt) <= EVIDENCE_MAX_AGE_DAYS && (!s.evidenceDate || days(s.evidenceDate) <= NEWS_MAX_AGE_DAYS);
};
