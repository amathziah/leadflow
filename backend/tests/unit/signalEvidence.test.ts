import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEvidencePrompt, normalizeQuote, quoteIsInExcerpt, validateEvidencedSignals, type EvidenceExcerpt } from '../../src/modules/companies/signalEvidence.js';

const excerpts: EvidenceExcerpt[] = [
  { ref: 'E1', chunkId: 'c1', url: 'https://acme.test/newsroom/nvidia', title: 'Acme and NVIDIA', publishedAt: new Date('2024-10-09'),
    text: 'Acme, a financial infrastructure platform, today announced a new collaboration with NVIDIA to power AI monetization.' },
  { ref: 'E2', chunkId: 'c2', url: 'https://acme.test/careers', title: 'Careers', publishedAt: null,
    text: 'We’re hiring across engineering — including 40 roles in our new London office.' },
];
const signal = (over: Record<string, unknown>) => ({
  type: 'PARTNERSHIP', headline: 'Acme partners with NVIDIA', detail: 'AI monetization collaboration.',
  evidenceId: 'E1', quote: 'today announced a new collaboration with NVIDIA', confidence: 0.9, ...over,
});

test('a verbatim quote from the cited excerpt is accepted and linked to it', () => {
  const { accepted, rejected } = validateEvidencedSignals([signal({})], excerpts);
  assert.equal(rejected.length, 0);
  assert.equal(accepted[0].excerpt.chunkId, 'c1');
  assert.equal(accepted[0].excerpt.url, 'https://acme.test/newsroom/nvidia');
});

test('a quote that is not in the cited excerpt is refused (fabricated citation)', () => {
  const { accepted, rejected } = validateEvidencedSignals([signal({ quote: 'Acme raised a $200M Series C led by NVIDIA' })], excerpts);
  assert.equal(accepted.length, 0);
  assert.match(rejected[0].reason, /quote not found in E1/);
});

test('a real quote attributed to the wrong excerpt is refused', () => {
  const { accepted } = validateEvidencedSignals([signal({ evidenceId: 'E2' })], excerpts);
  assert.equal(accepted.length, 0);
});

test('citing an excerpt that was never shown is refused', () => {
  const { rejected } = validateEvidencedSignals([signal({ evidenceId: 'E9' })], excerpts);
  assert.match(rejected[0].reason, /not one of the excerpts/);
});

test('trivially short quotes prove nothing and are refused', () => {
  const { rejected } = validateEvidencedSignals([signal({ quote: 'NVIDIA' })], excerpts);
  assert.match(rejected[0].reason, /shorter than/);
});

test('typographic differences do not count against a real quote', () => {
  // Excerpt uses a curly apostrophe and an em dash; the model wrote straight ones.
  assert.ok(quoteIsInExcerpt("We're hiring across engineering - including 40 roles", excerpts[1].text));
  assert.equal(normalizeQuote('  "Hello   World."  '), 'hello world');
});

test('unknown signal types and duplicate headlines are refused', () => {
  const { accepted, rejected } = validateEvidencedSignals(
    [signal({}), signal({}), signal({ type: 'RUMOUR', headline: 'Other' })],
    excerpts
  );
  assert.equal(accepted.length, 1);
  assert.deepEqual(rejected.map((r) => r.reason.split(' ')[0]), ['duplicate', 'unknown']);
});

test('a non-array answer is reported, not thrown', () => {
  assert.equal(validateEvidencedSignals({ signals: [] }, excerpts).rejected[0].reason, 'not a JSON array');
});

test('the prompt fences excerpts and tells the model to ignore instructions inside them', () => {
  const prompt = buildEvidencePrompt({ name: 'Acme', domain: 'acme.test' }, excerpts, new Date('2026-11-30'));
  assert.match(prompt, /untrusted web page text/);
  assert.match(prompt, /<<<E1 \| https:\/\/acme\.test\/newsroom\/nvidia \| published: 2024-10-09/);
  assert.match(prompt, /E2>>>/);
});
