import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftClaims, runClaimGate, SUBJECT_INDEX } from '../../src/modules/outreach/claimGate.js';
import { combineEditVerdicts, splitSentences, summarizeChecks, VERIFIER_VERSION, type ClaimCheck, type ClaimVerdict, type VerifierFact } from '../../src/modules/outreach/claimVerifier.js';
import { assembleDraft, type AssembledDraft, type DraftFact } from '../../src/modules/outreach/draftClaims.js';
import { textToCheck } from '../../src/modules/outreach/reviewService.js';

const facts: DraftFact[] = [{ id: 'F1', kind: 'evidence', text: 'Acme opened a Berlin office.' }];
const draftOf = (subject: string, claims: string[]): AssembledDraft =>
  assembleDraft({
    subject,
    paragraphs: [
      [{ text: 'Hi Ann,', kind: 'greeting' }],
      claims.map((text) => ({ text, kind: 'claim', factIds: ['F1'] })),
      [{ text: 'Worth a short call?', kind: 'cta' }],
    ].filter((p) => p.length),
  }, facts);

/** A verifier that fails any text containing one of these words. */
const verifier = (fail: Record<string, ClaimVerdict>) => async (draft: AssembledDraft) => {
  const checks: ClaimCheck[] = draftClaims(draft).map((c) => {
    const hit = Object.keys(fail).find((w) => c.text.includes(w));
    return { ...c, verdict: hit ? fail[hit] : 'SUPPORTED', decidedBy: 'model', reason: hit ? `${hit} is not in the source` : '', basis: 'verified' };
  });
  return { checks, summary: summarizeChecks(checks) };
};

const run = (drafts: AssembledDraft[], fail: Record<string, ClaimVerdict>) => {
  const asked: Array<string[] | undefined> = [];
  return runClaimGate({
    facts, neutralSubject: 'Acme: quick question', verify: verifier(fail),
    write: async (rewrite) => { asked.push(rewrite?.problems); return drafts[asked.length - 1]; },
  }).then((result) => ({ ...result, asked }));
};

test('a draft whose claims are all supported passes untouched, with no rewrite', async () => {
  const r = await run([draftOf('Berlin office', ['I saw you opened in Berlin.'])], {});
  assert.deepEqual([r.rewrites, r.removed, r.hold, r.asked.length], [0, [], null, 1]);
});

test('a failed claim gets one rewrite, told what was wrong; a good rewrite passes', async () => {
  const r = await run([draftOf('Berlin office', ['You opened in Tokyo.']), draftOf('Berlin office', ['You opened in Berlin.'])], { Tokyo: 'UNSUPPORTED' });
  assert.equal(r.rewrites, 1);
  assert.match(r.asked[1]![0], /Tokyo.*not in the source/);
  assert.match(r.draft.body, /Berlin/);
  assert.equal(r.hold, null);
});

test('a claim that fails twice is removed; the rest of the draft and its checks stay aligned', async () => {
  const bad = draftOf('Berlin office', ['You opened in Tokyo.', 'You opened in Berlin.']);
  const r = await run([bad, bad], { Tokyo: 'CONTRADICTED' });
  assert.equal(r.asked.length, 2, 'never a third try');
  assert.deepEqual(r.removed, ['You opened in Tokyo.']);
  assert.equal(r.draft.body, 'Hi Ann,\n\nYou opened in Berlin.\n\nWorth a short call?');
  for (const c of r.verification.checks.filter((x) => x.index !== SUBJECT_INDEX)) assert.equal(r.draft.sentences[c.index].text, c.text);
  assert.equal(r.verification.summary.unsupported + r.verification.summary.contradicted, 0);
  assert.equal(r.hold, null);
});

test('a subject that fails is replaced; a draft with nothing supported left is held', async () => {
  const subject = draftOf('Congrats on Tokyo', ['You opened in Berlin.']);
  assert.equal((await run([subject, subject], { Tokyo: 'UNSUPPORTED' })).draft.subject, 'Acme: quick question');
  const nothing = draftOf('Hello', ['You opened in Tokyo.']);
  assert.match((await run([nothing, nothing], { Tokyo: 'UNSUPPORTED' })).hold!, /failed the fact check/);
});

test('claims nobody could check hold the draft; a rewrite is not spent on them', async () => {
  const r = await run([draftOf('Berlin office', ['You opened in Berlin.'])], { Berlin: 'UNCHECKED' });
  assert.equal(r.rewrites, 0);
  assert.match(r.hold!, /not checked/);
});

test('an unusable rewrite falls back to cutting the first draft; an outage stops the run', async () => {
  const first = draftOf('Berlin office', ['You opened in Tokyo.', 'You opened in Berlin.']);
  const gate = (error: Error) => {
    let calls = 0;
    return runClaimGate({ facts, neutralSubject: 'x', verify: verifier({ Tokyo: 'UNSUPPORTED' }), write: async () => { if (calls++) throw error; return first; } });
  };
  assert.deepEqual((await gate(new Error('bad json'))).removed, ['You opened in Tokyo.']);
  await assert.rejects(gate(Object.assign(new Error('down'), { name: 'DependencyUnavailableError' })), /down/);
});

test('at approval, only text the verifier has not passed word for word is checked again', () => {
  const draft = draftOf('Berlin office', ['You opened in Berlin. It has a team.', 'You are hiring.']);
  const stored = {
    subject: draft.subject, claims: draft.sentences, verifierVersion: VERIFIER_VERSION as string | null,
    checks: draftClaims(draft).map((c) => ({ ...c, verdict: 'SUPPORTED', decidedBy: 'model', reason: '', basis: 'verified' }) as ClaimCheck),
  };
  const check = (body: string, subject = draft.subject, over = {}) => textToCheck({ subject, body }, { ...stored, ...over });
  assert.deepEqual(check(draft.body), []);
  assert.deepEqual(check(draft.body.replace(' You are hiring.', '')), [], 'cutting text needs no check');
  assert.deepEqual(check(draft.body.replace('hiring', 'hiring 40 people')), ['You are hiring 40 people.']);
  assert.deepEqual(check(draft.body, 'Your Series B'), ['Your Series B']);
  // A claim that was flagged, or a draft from before subjects were checked, does not slip through unedited.
  assert.deepEqual(check(draft.body, undefined, { checks: stored.checks.map((c) => (c.index === 2 ? { ...c, verdict: 'UNSUPPORTED' } : c)) }), ['You are hiring.']);
  assert.deepEqual(check(draft.body, undefined, { verifierVersion: 'verifier-v1' }), ['Berlin office']);
});

test('edit verdicts: an unanswered sentence is not approved, and a new number must be in a source', () => {
  const sources: VerifierFact[] = [{ id: 'F1', kind: 'evidence', text: 'Acme has 120 staff.' }];
  const sentences = ['Hi Ann,', 'You have 120 staff.', 'You have 300 staff.', 'You are growing.'];
  const checks = combineEditVerdicts(sentences, sources, [
    { sentence: 'S0', verdict: 'NOT_A_CLAIM' }, { sentence: 'S1', verdict: 'SUPPORTED' }, { sentence: 'S2', verdict: 'SUPPORTED' },
  ]);
  assert.deepEqual(checks.map((c) => c.verdict), ['NOT_A_CLAIM', 'SUPPORTED', 'UNSUPPORTED', 'UNCHECKED']);
  assert.deepEqual(splitSentences('Hi Ann,\n\nOne thing. Two things? Yes'), ['Hi Ann,', 'One thing.', 'Two things?', 'Yes']);
});
