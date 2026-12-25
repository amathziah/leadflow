import fs from 'fs';
import path from 'path';

/**
 * The last accepted result of each model-based evaluation. A prompt or model
 * change bumps its version; `npm run evals:gate` then fails until that version
 * has been measured and is no worse than what it replaces.
 */
export interface Measurement {
  version: string;
  model: string;
  measuredAt: string;
  metrics: Record<string, number>;
}
export type Baseline = Record<string, Measurement>;

const BASELINE_PATH = path.join(process.cwd(), 'evals', 'baseline.json');

/** Rates that should go down; every other metric should go up. */
const LOWER_IS_BETTER = new Set(['falseSupported', 'fluffRate', 'placeholderRate', 'generationFailureRate']);
/** Model answers vary a little between runs; a smaller drop than this is not a regression. */
const TOLERANCE = 0.02;
/** No tolerance: letting one more false claim through is always worse. */
const STRICT = new Set(['falseSupported', 'placeholderRate']);

export const readBaseline = (): Baseline => JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));

/** What got worse, in words; empty when the new result may replace the old one. */
export const regressions = (before: Record<string, number>, after: Record<string, number>): string[] =>
  Object.entries(before).flatMap(([name, was]) => {
    const now = after[name];
    if (now === undefined) return [`${name} was not measured`];
    const worse = LOWER_IS_BETTER.has(name) ? now - was : was - now;
    return worse > (STRICT.has(name) ? 0 : TOLERANCE) + 1e-9 ? [`${name} went from ${was} to ${now}`] : [];
  });

/** Compares a new measurement with the accepted one, and accepts it if nothing got worse. */
export const submit = (name: string, next: Measurement): string[] => {
  const baseline = readBaseline();
  const worse = regressions(baseline[name]?.metrics ?? {}, next.metrics);
  if (!worse.length) fs.writeFileSync(BASELINE_PATH, `${JSON.stringify({ ...baseline, [name]: next }, null, 2)}\n`, 'utf8');
  return worse;
};

/** Versions in the code whose evaluation has not been accepted. */
export const unmeasured = (baseline: Baseline, current: Record<string, { version: string; model: string }>): string[] =>
  Object.entries(current).flatMap(([name, now]) => {
    const seen = baseline[name];
    return seen?.version === now.version && seen.model === now.model
      ? []
      : [`${name}: the code uses ${now.version} on ${now.model}, but the last accepted evaluation is ${seen ? `${seen.version} on ${seen.model}` : 'missing'}`];
  });
