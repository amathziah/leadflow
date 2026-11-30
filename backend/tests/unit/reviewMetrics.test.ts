import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editStats, levenshtein, parseRejectionReason, summarizeReviews, type DecidedDraft } from '../../src/modules/outreach/reviewMetrics.js';

test('levenshtein counts single-character edits', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('same', 'same'), 0);
});

test('an approved draft with no changes is unedited', () => {
  const s = editStats({ subject: 'Hi', body: 'Body text' }, { subject: 'Hi', body: 'Body text' });
  assert.deepEqual(s, { editDistance: 0, editRatio: 0, edited: false });
});

test('whitespace and line-ending changes are not edits', () => {
  const s = editStats({ subject: 'Hi', body: 'Line one\r\nLine two  ' }, { subject: 'Hi ', body: 'Line one\nLine two' });
  assert.equal(s.edited, false);
});

test('a real change is measured relative to the longer text', () => {
  const s = editStats({ subject: 'Hello', body: 'We help finance teams.' }, { subject: 'Hello', body: 'We help sales teams.' });
  assert.equal(s.edited, true);
  assert.ok(s.editRatio > 0 && s.editRatio < 0.5, String(s.editRatio));
});

test('a full rewrite approaches an edit ratio of 1', () => {
  const s = editStats({ subject: null, body: 'aaaaaaaaaa' }, { subject: null, body: 'zzzzzzzzzz' });
  assert.ok(s.editRatio > 0.8);
});

test('rejection reasons are a fixed set', () => {
  assert.equal(parseRejectionReason('FACTUALLY_WRONG'), 'FACTUALLY_WRONG');
  assert.equal(parseRejectionReason('factually wrong'), null);
  assert.equal(parseRejectionReason(undefined), null);
});

const draft = (over: Partial<DecidedDraft>): DecidedDraft => ({
  state: 'APPROVED', generatedBy: 'llm', model: 'm1', promptVersion: 'outreach-v1',
  edited: false, editRatio: 0, reviewDurationMs: 10000, rejectionReason: null, ...over,
});

test('summaries are grouped per prompt and model version', () => {
  const report = summarizeReviews([
    draft({}),
    draft({ edited: true, editRatio: 0.2, reviewDurationMs: 30000 }),
    draft({ state: 'REJECTED', edited: null, editRatio: null, rejectionReason: 'UNSUPPORTED_CLAIM', reviewDurationMs: 20000 }),
    draft({ promptVersion: 'fallback-template-v1', model: null, generatedBy: 'fallback' }),
  ]);
  assert.equal(report.length, 2);
  const v1 = report.find((g) => g.promptVersion === 'outreach-v1')!;
  assert.equal(v1.decided, 3);
  assert.equal(v1.approvalRate, 0.6667);
  assert.equal(v1.approvedUneditedRate, 0.3333);
  assert.equal(v1.editRate, 0.5);
  assert.equal(v1.medianReviewMs, 20000);
  assert.deepEqual(v1.rejectionReasons, { UNSUPPORTED_CLAIM: 1 });
  const fb = report.find((g) => g.generatedBy === 'fallback')!;
  assert.equal(fb.model, 'none');
});

test('decisions with no review clock are not counted as timed', () => {
  const [g] = summarizeReviews([draft({ reviewDurationMs: null }), draft({ reviewDurationMs: 5000 })]);
  assert.equal(g.timedReviews, 1);
  assert.equal(g.medianReviewMs, 5000);
});
