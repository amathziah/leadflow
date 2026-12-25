import type { ScoreWeights } from '../leads/scoringService.js';

/**
 * Suggests score weights and a parking cutoff from what happened to the leads
 * that were emailed (pure). It only suggests; a person approves. Below the
 * minimum numbers it says how many more are needed: a reply rate over a
 * handful of emails is noise.
 */
export interface TuningRow {
  /** Share of the fit points earned, 0 to 1, when the lead was scored. */
  fit: number;
  /** Share of the signal points earned, 0 to 1. */
  signals: number;
  /** Replied with interest, or a meeting was booked. */
  won: boolean;
}

export const MIN_SENT = 30;
export const MIN_WON = 5;
/** How much better new weights must separate won from lost leads to be worth suggesting. */
const MIN_GAIN = 0.03;
const MAX_CUTOFF = 60;

export interface TuningSuggestion {
  sent: number;
  won: number;
  /** Set when there is not enough to go on. */
  waitingFor: string | null;
  weights: { current: ScoreWeights; proposed: ScoreWeights; currentAuc: number; proposedAuc: number } | null;
  cutoff: { current: number; proposed: number; wouldSkip: number } | null;
}

const scoreOf = (r: TuningRow, w: ScoreWeights) => (100 * (r.fit * w.fit + r.signals * w.signals)) / (w.fit + w.signals);

/** Chance that a won lead outscores one that was not; 0.5 is a coin toss. */
export const auc = (rows: TuningRow[], w: ScoreWeights): number => {
  const won = rows.filter((r) => r.won).map((r) => scoreOf(r, w));
  const lost = rows.filter((r) => !r.won).map((r) => scoreOf(r, w));
  if (!won.length || !lost.length) return 0.5;
  let wins = 0;
  for (const a of won) for (const b of lost) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (won.length * lost.length);
};

export const suggestTuning = (rows: TuningRow[], current: { weights: ScoreWeights; cutoff: number }): TuningSuggestion => {
  const won = rows.filter((r) => r.won).length;
  const base = { sent: rows.length, won };
  if (rows.length < MIN_SENT || won < MIN_WON) {
    return { ...base, waitingFor: `At least ${MIN_SENT} contacted leads and ${MIN_WON} interested replies are needed; so far ${rows.length} and ${won}.`, weights: null, cutoff: null };
  }
  const currentAuc = auc(rows, current.weights);
  let best = { weights: current.weights, auc: currentAuc };
  for (let fit = 45; fit <= 80; fit += 5) {
    const weights = { fit, signals: 90 - fit };
    const value = auc(rows, weights);
    if (value > best.auc) best = { weights, auc: value };
  }
  const change = best.auc - currentAuc >= MIN_GAIN;
  const weights = change ? best.weights : current.weights;

  // The highest cutoff that would not have parked a single won lead. Leads
  // below today's cutoff were never emailed, so this can only suggest raising it.
  const lowestWon = Math.min(...rows.filter((r) => r.won).map((r) => scoreOf(r, weights)));
  const cutoff = Math.min(MAX_CUTOFF, Math.floor(lowestWon / 5) * 5);
  const wouldSkip = rows.filter((r) => scoreOf(r, weights) < cutoff).length;
  return {
    ...base,
    waitingFor: null,
    weights: change ? { current: current.weights, proposed: best.weights, currentAuc, proposedAuc: best.auc } : null,
    cutoff: cutoff > current.cutoff && wouldSkip > 0 ? { current: current.cutoff, proposed: cutoff, wouldSkip } : null,
  };
};
