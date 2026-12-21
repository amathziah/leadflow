import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { loadIndustryClassifier, tokenize } from '../../src/modules/companies/industryClassifier.js';

const PARITY = new URL('../../models/industry-parity.json', import.meta.url);
const classifier = loadIndustryClassifier();
const skip = !classifier || !existsSync(PARITY)
  ? 'no trained model: run python3 ml/industry-classifier/train.py from the repo root'
  : false;

test('tokenize matches scikit-learn: lower-cased runs of 2+ word characters', () => {
  assert.deepEqual(tokenize('B2B-ready APIs, à la Zürich: a 24/7 café_bar'), [
    'b2b', 'ready', 'apis', 'la', 'zürich', '24', 'café_bar',
  ]);
});

test('gives the same probabilities as the Python model it was exported from', { skip }, () => {
  const cases = JSON.parse(readFileSync(PARITY, 'utf8')) as Array<{ text: string; probabilities: Record<string, number> }>;
  assert.ok(cases.length >= 40);
  for (const { text, probabilities } of cases) {
    const got = classifier!.predict(text).probabilities;
    for (const [cls, p] of Object.entries(probabilities)) {
      // Weights are exported to 6 significant digits.
      assert.ok(Math.abs(got[cls] - p) < 1e-4, `${cls}: ${got[cls]} vs ${p} for "${text.slice(0, 60)}"`);
    }
  }
});

test('answers unknown for empty or uninformative text', { skip }, () => {
  assert.equal(classifier!.predict('').industry, null);
  assert.equal(classifier!.predict('the and of').industry, null);
});

test('recognises clearly described companies', { skip }, () => {
  assert.equal(classifier!.predict('Corporate cards and expense management for finance teams; payments and banking APIs').best, 'Fintech');
  assert.equal(classifier!.predict('Clinical trial software for hospitals and patients; diagnostics for physicians').best, 'Healthcare');
});
