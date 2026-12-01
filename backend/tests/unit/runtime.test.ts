import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { costOf, priceFor, type PriceEntry } from '../../src/modules/runtime/modelPrices.js';
import { summarizeCalls, versionsOf } from '../../src/modules/runtime/stepJournal.js';

const usage = (u: Partial<Parameters<typeof costOf>[0]>) => ({ inputTokens: 0, outputTokens: 0, thoughtsTokens: 0, cachedTokens: 0, searchQueries: 0, ...u });

test('cost: thinking tokens bill as output, cached input at its own rate, searches per 1,000', () => {
  const price = priceFor('gemini-3.8-flash', new Date('2026-12-02T00:00:00Z'))!;
  assert.equal(price.input, 0.75);
  // 1M input, of which 200k cached; 100k visible output + 300k thinking; 10 searches.
  const cost = costOf(usage({ inputTokens: 1_000_000, cachedTokens: 200_000, outputTokens: 100_000, thoughtsTokens: 300_000, searchQueries: 10 }), price)!;
  const expected = (800_000 * 0.75 + 200_000 * 0.075 + 400_000 * 3.75) / 1e6 + 10 * 14 / 1000;
  assert.ok(Math.abs(cost - expected) < 1e-9, `${cost} vs ${expected}`);
});

test('prices change on their date; unknown models stay uncosted, never guessed', () => {
  assert.equal(priceFor('gemini-3.8-flash', new Date('2026-12-31T23:00:00Z'))!.input, 0.75);
  assert.equal(priceFor('gemini-3.8-flash', new Date('2027-01-01T00:00:00Z'))!.input, 1.5);
  assert.equal(priceFor('some-future-model'), null);
  assert.equal(costOf(usage({ inputTokens: 100 }), null), null);
  const table: PriceEntry[] = [{ model: 'gemini-9*', from: '2026-01-01', input: 1, output: 2, source: 'test' }];
  assert.equal(priceFor('gemini-9-pro', new Date(), table)!.output, 2);
});

test('stage usage and versions summarise its model calls; one unpriced call makes the cost unknown', () => {
  const calls = [
    { purpose: 'draft', promptVersion: 'outreach-v3', model: 'gemini-3.8-flash', ok: true, inputTokens: 1000, outputTokens: 300, costUsd: 0.002 },
    { purpose: 'verifier', promptVersion: 'verifier-v1', model: 'gemini-3.8-flash', ok: true, inputTokens: 800, outputTokens: 100, costUsd: 0.001 },
  ];
  assert.deepEqual(summarizeCalls(calls), { modelCalls: 2, failedCalls: 0, inputTokens: 1800, outputTokens: 400, costUsd: 0.003, uncostedCalls: 0 });
  assert.deepEqual(versionsOf(calls), { prompts: { draft: 'outreach-v3', verifier: 'verifier-v1' }, models: ['gemini-3.8-flash'] });
  const withUnpriced = summarizeCalls([...calls, { ...calls[0], model: 'unknown', costUsd: null }]);
  assert.equal(withUnpriced.costUsd, null);
  assert.equal(withUnpriced.uncostedCalls, 1);
});

test('every model call goes through the gateway (costed, traced, budgeted)', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.ts$/.test(entry.name) && !file.endsWith(path.join('runtime', 'modelGateway.ts'))) {
        if (/\.generateContent\(/.test(fs.readFileSync(file, 'utf8'))) offenders.push(file);
      }
    }
  };
  walk(path.join(process.cwd(), 'src'));
  walk(path.join(process.cwd(), 'evals'));
  assert.deepEqual(offenders, [], 'call generate() from runtime/modelGateway.ts instead');
});
