import { test } from 'node:test';
import assert from 'node:assert/strict';
import { industryMatches } from '../../src/modules/leads/icpMatchers.js';
import { ICP_LABELS, industryText } from '../../src/modules/companies/industryFromWebsite.js';

test('an "Industry - Sub-industry" label matches a rule for either part', () => {
  assert.equal(industryMatches('B2B - Recruiting and Talent', ['B2B']), true);
  assert.equal(industryMatches('B2B - Recruiting and Talent', ['Recruiting']), true);
  assert.equal(industryMatches('Fintech - Payments', ['FinTech']), true);
  assert.equal(industryMatches('B2B -> Infrastructure', ['B2B']), true);
  assert.equal(industryMatches('Healthcare – Diagnostics', ['Healthcare']), true);
});

test('the sub-industry does not turn into a different industry', () => {
  assert.equal(industryMatches('Healthcare - Healthcare IT', ['FinTech']), false);
  assert.equal(industryMatches('Consumer - Gaming', ['B2B']), false);
  assert.equal(industryMatches('Fintech - Insurance', ['Healthcare']), false);
});

test('an unspaced hyphen is part of the word, not a separator', () => {
  assert.equal(industryMatches('E-commerce', ['Commerce']), false);
  assert.equal(industryMatches('E-commerce', ['E-commerce']), true);
});

test('the classifier\'s "B2B" is stored as "B2B SaaS", which SaaS and B2B rules match', () => {
  const label = ICP_LABELS.B2B;
  assert.equal(industryMatches(label, ['SaaS']), true);
  assert.equal(industryMatches(label, ['B2B']), true);
  assert.equal(industryMatches(label, ['B2B SaaS']), true);
  assert.equal(industryMatches(label, ['FinTech']), false);
  assert.equal(industryMatches('Fintech', ['SaaS', 'FinTech']), true);
});

test('the classifier reads the title, the description and the start of the page', () => {
  const text = industryText({ title: 'Acme', description: 'Payroll for startups', text: 'x'.repeat(5000) });
  assert.ok(text.startsWith('Acme. Payroll for startups. '));
  assert.equal(text.length, 'Acme. Payroll for startups. '.length + 1500);
});
