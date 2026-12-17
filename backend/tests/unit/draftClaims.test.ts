import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assembleDraft, buildDraftPrompt, buildFacts, citationCoverage, fallbackDraft } from '../../src/modules/outreach/draftClaims.js';

const facts = buildFacts({
  company: { name: 'Acme', industry: 'FinTech', employeeCount: 300, country: 'United Kingdom' },
  contactRole: 'CFO',
  signals: [
    { id: 's1', type: 'PARTNERSHIP', headline: 'Acme partners with NVIDIA', detail: null, verification: 'EVIDENCED',
      sourceUrl: 'https://acme.test/news', evidenceChunkId: 'c1', evidenceQuote: 'announced a collaboration with NVIDIA', evidenceDate: new Date('2026-11-01') },
    { id: 's2', type: 'FUNDING_ROUND', headline: 'Acme raised a Series C', detail: 'Reported $100M.', verification: 'UNVERIFIED',
      sourceUrl: null, evidenceChunkId: null, evidenceQuote: null, evidenceDate: null },
  ],
  dossier: { summary: 'x', painPoints: ['reconciliation at scale', 'audit readiness'] },
});

test('facts are numbered, verified signals first, with kinds and sources', () => {
  assert.deepEqual(facts.map((f) => [f.id, f.kind]), [
    ['F1', 'evidence'], ['F2', 'unverified_signal'], ['F3', 'record'], ['F4', 'record'], ['F5', 'record'], ['F6', 'record'], ['F7', 'inference'],
  ]);
  assert.equal(facts[0].sourceUrl, 'https://acme.test/news');
  assert.match(facts[0].text, /Source says: "announced a collaboration with NVIDIA"/);
});

test('the prompt labels each fact so hypotheses are never stated as facts', () => {
  const prompt = buildDraftPrompt({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts });
  assert.match(prompt, /F1 \[VERIFIED: quoted from the company website\] \(2026-11-01\)/);
  assert.match(prompt, /F7 \[HYPOTHESIS: from research, not a fact; never state as fact\]/);
});

const model = {
  subject: 'Acme and NVIDIA',
  paragraphs: [
    [{ text: 'Hi Sam,', kind: 'greeting', factIds: [] }],
    [
      { text: 'Congratulations on the  NVIDIA collaboration.', kind: 'claim', factIds: ['F1'] },
      { text: 'Your peers at Globex already use us.', kind: 'claim', factIds: [] },
      { text: 'Scaling finance ops is hard.', kind: 'claim', factIds: ['F99', 'F6'] },
    ],
    [{ text: 'Open to 15 minutes next week?', kind: 'cta', factIds: [] }],
  ],
};

test('sentence offsets point exactly into the assembled body', () => {
  const d = assembleDraft(model, facts);
  assert.equal(d.body, 'Hi Sam,\n\nCongratulations on the NVIDIA collaboration. Your peers at Globex already use us. Scaling finance ops is hard.\n\nOpen to 15 minutes next week?');
  for (const s of d.sentences) assert.equal(d.body.slice(s.start, s.end), s.text);
});

test('claims without citations are flagged; invented citations are removed and reported', () => {
  const d = assembleDraft(model, facts);
  const peers = d.sentences.find((s) => s.text.startsWith('Your peers'))!;
  assert.equal(peers.uncited, true);
  const ops = d.sentences.find((s) => s.text.startsWith('Scaling'))!;
  assert.deepEqual(ops.factIds, ['F6']);
  assert.deepEqual(d.problems, ['citation F99 does not exist; removed']);
  assert.equal(d.sentences.find((s) => s.kind === 'cta')!.uncited, false);
  assert.equal(citationCoverage(d.sentences), 0.6667);
});

test('unusable model output throws so the caller falls back', () => {
  assert.throws(() => assembleDraft({ subject: 'x' }, facts), /no paragraphs/);
  assert.throws(() => assembleDraft({ paragraphs: [[{ text: 'a', kind: 'claim' }]] }, facts), /no subject/);
});

test('the fallback template cites what it uses and prefers verified facts', () => {
  const d = fallbackDraft({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts });
  const claim = d.sentences.find((s) => s.kind === 'claim')!;
  assert.deepEqual(claim.factIds, ['F1']);
  assert.match(claim.text, /^I saw that acme partners with NVIDIA\.$/);
  assert.equal(citationCoverage(d.sentences), 1);
  for (const s of d.sentences) assert.equal(d.body.slice(s.start, s.end), s.text);
});

test('without facts the fallback makes no claim it cannot cite', () => {
  const d = fallbackDraft({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts: [] });
  assert.ok(d.sentences.filter((s) => s.kind === 'claim').every((s) => s.uncited === (s.factIds.length === 0)));
  assert.match(d.subject, /quick question/);
});

test('with a seller profile the prompt writes for that seller and confines offer sentences to it', () => {
  const offerBlock = 'OUR OFFER (the ONLY source you may use to describe what we sell):\nCompany: Ledgerly\nWhat we sell: Month-end close automation';
  const prompt = buildDraftPrompt({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts, sellerName: 'Ledgerly', offerBlock });
  assert.match(prompt, /writing on behalf of Ledgerly/);
  assert.ok(prompt.includes(offerBlock));
  assert.doesNotMatch(prompt, /LeadFlow/);
});

test('without a seller profile the prompt forbids describing any offer', () => {
  const prompt = buildDraftPrompt({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts });
  assert.doesNotMatch(prompt, /writing on behalf of/);
  assert.match(prompt, /OUR OFFER: not configured/);
  assert.match(prompt, /Do NOT name or describe any product/);
});

test('the fallback quotes the saved offer as an uncited offer sentence, and invents none without one', () => {
  const seller = { companyName: 'Ledgerly', offer: 'We automate month-end close for finance teams.' };
  const withOffer = fallbackDraft({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts, seller });
  const offer = withOffer.sentences.filter((s) => s.kind === 'offer');
  assert.equal(offer.length, 1);
  assert.equal(offer[0].text, 'Ledgerly: We automate month-end close for finance teams.');
  assert.deepEqual(offer[0].factIds, []);
  for (const s of withOffer.sentences) assert.equal(withOffer.body.slice(s.start, s.end), s.text);

  const without = fallbackDraft({ contactName: 'Sam', contactRole: 'CFO', companyName: 'Acme', facts });
  assert.equal(without.sentences.filter((s) => s.kind === 'offer').length, 0);
  assert.doesNotMatch(without.body, /move faster with less overhead/);
});
