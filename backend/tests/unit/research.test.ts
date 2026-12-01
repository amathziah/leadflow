import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildChecklist, buildReadPrompt, stepBudgetForScore, validateReading, type ReadPassage } from '../../src/modules/research/researchChecklist.js';
import { contextHeader, fuseRankings, nearest } from '../../src/modules/evidence/retrieval.js';

const NOW = new Date('2026-12-02T00:00:00Z');
const passages: ReadPassage[] = [
  { ref: 'P1', chunkId: 'c1', url: 'https://news.example/ramp', publisher: 'news.example', publishedAt: new Date('2026-11-18'), text: 'Ramp is in talks to raise at least $1 billion at a valuation of up to $75 billion, people familiar said.' },
  { ref: 'P2', chunkId: 'c2', url: 'https://ramp.com/about', publisher: null, publishedAt: null, text: 'Ramp builds corporate cards and spend management software for finance teams at 50,000 businesses.' },
  { ref: 'P3', chunkId: 'c3', url: 'https://old.example/x', publisher: 'old.example', publishedAt: new Date('2024-01-10'), text: 'Ramp has about 300 employees across New York and San Francisco offices.' },
];
const checklist = buildChecklist({ name: 'Ramp' }, { name: 'Dana Smith', role: 'VP Finance' });
const item = (field: string) => checklist.find((c) => c.field === field)!;

test('the step budget follows the lead score', () => {
  assert.equal(stepBudgetForScore(85), 8);
  assert.equal(stepBudgetForScore(70), 5);
  assert.equal(stepBudgetForScore(20), 3);
  assert.equal(stepBudgetForScore(null), 3);
});

test('a reading is accepted only with a verbatim quote from the passage it cites', () => {
  const ok = validateReading({ found: true, value: 'Corporate cards and spend management for finance teams', passage: 'P2', quote: 'corporate cards and spend management software' }, item('what_they_do'), passages, NOW);
  assert.equal(ok.fact?.chunkId, 'c2');
  const invented = validateReading({ found: true, value: 'x', passage: 'P2', quote: 'Ramp serves 900,000 businesses worldwide today' }, item('what_they_do'), passages, NOW);
  assert.equal(invented.fact, null);
  assert.match(invented.reason, /not found verbatim/);
  assert.match(validateReading({ found: true, value: 'x', passage: 'P9', quote: 'whatever it is said here' }, item('what_they_do'), passages, NOW).reason, /unknown passage/);
  assert.match(validateReading({ found: false }, item('what_they_do'), passages, NOW).reason, /not stated/);
});

test('time-bound fields need a dated, recent page', () => {
  const recent = validateReading({ found: true, value: 'In talks to raise $1B+', passage: 'P1', quote: 'in talks to raise at least $1 billion' }, item('recent_event'), passages, NOW);
  assert.ok(recent.fact);
  // Undated page: cannot show the event is recent.
  assert.match(validateReading({ found: true, value: 'x', passage: 'P2', quote: 'corporate cards and spend management software' }, item('recent_event'), passages, NOW).reason, /no date/);
  // Headcount from a page almost three years old.
  assert.match(validateReading({ found: true, value: '300', passage: 'P3', quote: 'about 300 employees across New York' }, item('headcount'), passages, NOW).reason, /days old/);
  // Headcount from an undated page: accepted, and marked undated for the reviewer.
  const undated = validateReading({ found: true, value: '50,000 businesses', passage: 'P2', quote: 'finance teams at 50,000 businesses' }, item('headcount'), passages, NOW);
  assert.equal(undated.fact?.undated, true);
});

test("the contact's role must come from a passage that names the contact", () => {
  const r = validateReading({ found: true, value: 'VP Finance', passage: 'P1', quote: 'in talks to raise at least $1 billion' }, item('contact_role'), passages, NOW);
  assert.match(r.reason, /does not mention Dana Smith/);
  assert.equal(buildChecklist({ name: 'Ramp' }, { name: null, role: null }).some((c) => c.field === 'contact_role'), false);
});

test('the reader prompt fences passages as untrusted data and asks for JSON only', () => {
  const prompt = buildReadPrompt(item('headcount'), passages);
  assert.match(prompt, /untrusted data/);
  assert.match(prompt, /<<<P1 \| news\.example \| 2026-11-18/);
  assert.match(prompt, /<<<P2 \| ramp\.com \| undated/);
  assert.match(prompt, /"found": false/);
});

test('retrieval: rankings fuse by reciprocal rank, recency breaks ties; headers say where a passage is from', () => {
  const fused = fuseRankings([['a', 'b', 'c'], ['b', 'd']]);
  assert.equal(fused[0].id, 'b'); // in both lists
  const tie = fuseRankings([['x'], ['y']], new Map([['x', 1], ['y', 2]]));
  assert.deepEqual(tie.map((t) => t.id), ['y', 'x']); // newer first
  assert.deepEqual(nearest([1, 0], [{ id: 'p', embedding: [0.9, 0.436] }, { id: 'q', embedding: [0, 1] }, { id: 'r', embedding: [1, 0, 0] }], 5), ['p']);
  assert.equal(
    contextHeader({ companyName: 'Ramp', url: 'https://techcrunch.com/2026/10/15/ramp/', title: 'Ramp reaches $60B', sourceType: 'NEWS', publisher: 'techcrunch.com', publishedAt: new Date('2026-10-15') }),
    'Ramp — news (techcrunch.com) · Ramp reaches $60B · techcrunch.com/2026/10/15/ramp · published 2026-10-15'
  );
});

test('embedding calls go through runtime/embeddings.ts only', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.ts') && !file.endsWith(path.join('runtime', 'embeddings.ts')) && /EmbedContents|embedContent\(/.test(fs.readFileSync(file, 'utf8'))) offenders.push(file);
    }
  };
  walk(path.join(process.cwd(), 'src'));
  assert.deepEqual(offenders, []);
});
