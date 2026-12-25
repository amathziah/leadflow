import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCriteria, type Criterion } from '../../src/modules/leads/icpCriteria.js';
import { isFreshSignal, routeForScore } from '../../src/modules/leads/routing.js';
import { quotaVerdict } from '../../src/modules/evidence/newsSearch.js';
import { auc, suggestTuning, type TuningRow } from '../../src/modules/outcomes/tuning.js';
import { estimateCost, reserveBudget } from '../../src/modules/runtime/modelGateway.js';

const rules: Criterion[] = [
  { id: 'i', field: 'industry', operator: 'any_of', values: ['Logistics'], kind: 'must', ifUnknown: 'review' },
  { id: 'x', field: 'country', operator: 'any_of', values: ['Germany'], kind: 'exclude', ifUnknown: 'review' },
];

test('failing on imported data stops a lead; failing on an estimate asks a person, and says why', () => {
  const lead = { industry: 'Retail', country: 'France' };
  assert.equal(evaluateCriteria(lead, rules).outcome, 'DISQUALIFIED');
  const guessed = evaluateCriteria(lead, rules, new Map([['industry', 'Industry classifier (https://x.example)']]));
  assert.equal(guessed.outcome, 'FIT_REVIEW');
  assert.equal(guessed.results[0].state, 'uncertain');
  assert.match(guessed.reviewReasons[0], /Retail.*Industry classifier/);
  // One solid failure still stops it, whatever else is uncertain.
  assert.equal(evaluateCriteria({ ...lead, country: 'Germany' }, rules, new Map([['industry', 'x']])).outcome, 'DISQUALIFIED');
  // An exclusion on an estimate does not stop it; a passing estimate passes.
  assert.equal(evaluateCriteria({ industry: 'Logistics', country: 'Germany' }, rules, new Map([['country', 'x']])).outcome, 'FIT_REVIEW');
  assert.equal(evaluateCriteria({ industry: 'Logistics', country: 'France' }, rules, new Map([['industry', 'x']])).outcome, 'QUALIFIED');
});

test('below the cutoff a lead is parked; a cutoff of 0 parks nobody', () => {
  assert.deepEqual([routeForScore(39, 40), routeForScore(40, 40), routeForScore(0, 0)], ['park', 'research', 'research']);
});

test('old evidence expires: pages by when they were read, news by when it was published', () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000);
  assert.equal(isFreshSignal({ detectedAt: ago(5), evidenceDate: null }), true);
  assert.equal(isFreshSignal({ detectedAt: ago(100), evidenceDate: null }), false);
  assert.equal(isFreshSignal({ detectedAt: ago(5), evidenceDate: ago(200) }), false);
});

test('when searches run low, the best-scoring leads get the rest', () => {
  assert.equal(quotaVerdict(50, 100, null), 'ok');
  assert.equal(quotaVerdict(85, 100, 50), 'kept-for-best');
  assert.equal(quotaVerdict(85, 100, 75), 'ok');
  assert.equal(quotaVerdict(100, 100, 99), 'spent');
});

test('budget: outside a job nothing is reserved, and an unpriced model still has an estimate', async () => {
  (await reserveBudget('draft', 1e9))();
  assert.ok(estimateCost('some-new-model', 'x'.repeat(4000)) > estimateCost('gemini-3.8-flash', 'x'.repeat(4000)));
});

test('tuning waits for enough outcomes, then suggests only what separates won leads', () => {
  const current = { weights: { fit: 65, signals: 25 }, cutoff: 40 };
  const few = suggestTuning([{ fit: 1, signals: 1, won: true }], current);
  assert.match(few.waitingFor!, /At least 30/);
  assert.equal(few.weights, null);
  // Won leads have strong signals; fit says nothing.
  const rows: TuningRow[] = Array.from({ length: 40 }, (_, i) => ({ fit: (i * 7 % 10) / 10, signals: i < 10 ? 0.9 : 0.3, won: i < 10 }));
  const s = suggestTuning(rows, current);
  assert.ok(s.weights && s.weights.proposed.signals > 25);
  assert.ok(auc(rows, s.weights.proposed) > auc(rows, current.weights));
  // No lead that was won would have been parked by the proposed cutoff.
  if (s.cutoff) for (const r of rows.filter((x) => x.won)) assert.ok((100 * (r.fit * s.weights!.proposed.fit + r.signals * s.weights!.proposed.signals)) / 90 >= s.cutoff.proposed);
});
