import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QualificationService, NO_RULES_REASON } from '../../src/modules/leads/qualificationService.js';
import { ScoringService, allocate, SCORE_BUDGET } from '../../src/modules/leads/scoringService.js';
import { legacyMigrationFor } from '../../src/modules/icp/icpService.js';
import type { Criterion } from '../../src/modules/leads/icpCriteria.js';

const lead = (company: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ role: 'CFO', company, ...extra });

test('with no rules, nothing is qualified against built-in targets: the lead waits for the ICP', () => {
  const fit = QualificationService.assess(lead({ industry: 'FinTech', country: 'United States', employeeCount: 200 }), { criteria: [] });
  assert.equal(fit.outcome, 'FIT_REVIEW');
  assert.equal(fit.mode, 'none');
  assert.deepEqual(fit.reviewReasons, [NO_RULES_REASON]);
  // Legacy columns on the ICP are ignored: only rules decide.
  const legacyOnly = QualificationService.assess(lead({ industry: 'FinTech' }), { criteria: null, targetIndustries: ['FinTech'], targetCountries: [], targetRoles: [], minEmployees: 0, maxEmployees: 10 });
  assert.equal(legacyOnly.outcome, 'FIT_REVIEW');
});

test('the customer\'s rules decide, whatever the domain (here: a dental-clinic seller)', () => {
  const rules: Criterion[] = [
    { id: 'i', field: 'industry', operator: 'any_of', values: ['Dental clinics'], kind: 'must', ifUnknown: 'review' },
    { id: 'c', field: 'city', operator: 'any_of', values: ['Bengaluru', 'Chennai'], kind: 'must', ifUnknown: 'review' },
  ];
  assert.equal(QualificationService.assess(lead({ industry: 'Dental clinics', city: 'Chennai' }), { criteria: rules }).outcome, 'QUALIFIED');
  assert.equal(QualificationService.assess(lead({ industry: 'FinTech', city: 'Chennai' }), { criteria: rules }).outcome, 'DISQUALIFIED');
});

test('budget allocation is exact', () => {
  assert.deepEqual(allocate(65, [1, 1, 1]), [22, 22, 21]);
  assert.equal(allocate(33, [10, 20, 7]).reduce((a, b) => a + b, 0), 33);
  assert.deepEqual(allocate(10, []), []);
});

const rules: Criterion[] = [
  { id: 'industry', label: 'Dental clinics', field: 'industry', operator: 'any_of', values: ['Dental clinics'], kind: 'must', ifUnknown: 'review' },
  { id: 'size', label: '5+ staff', field: 'employeeCount', operator: 'at_least', min: 5, kind: 'must', ifUnknown: 'pass' },
  { id: 'chain', label: 'Chain', field: 'custom:Locations', operator: 'at_least', min: 3, kind: 'nice', weight: 30, ifUnknown: 'review' },
  { id: 'xray', label: 'Digital X-ray', field: 'technologies', operator: 'any_of', values: ['Digital X-ray'], kind: 'nice', weight: 10, ifUnknown: 'review' },
];

test('score: fit is split across the customer\'s rules and every point names its rule', () => {
  const { totalScore, breakdown, explanation } = ScoringService.computeScore({
    subject: { industry: 'Dental clinics', employeeCount: 12, custom: { Locations: '4' }, technologies: [] },
    criteria: rules,
    signals: [{ type: 'HIRING_GROWTH', headline: 'Hiring 3 dentists', verification: 'EVIDENCED' }, { type: 'FUNDING_ROUND', headline: 'Raised a loan', verification: 'UNVERIFIED' }],
    lead: { conversationStage: 'NEW_LEAD' },
  });
  const max = explanation.reduce((n, e) => n + e.max, 0);
  assert.equal(max, 100, 'the parts add up to 100');
  // Must-haves share 33 (17 + 16); nice-to-haves share 32 by weight 30:10 (24 + 8).
  assert.deepEqual(explanation.slice(0, 4).map((e) => [e.factor, e.points, e.max]), [['Dental clinics', 17, 17], ['5+ staff', 16, 16], ['Chain', 24, 24], ['Digital X-ray', 0, 8]]);
  assert.equal(breakdown.fit, 57);
  assert.equal(breakdown.signals, 15, 'verified hiring 10 + unverified funding 5');
  assert.equal(totalScore, 72);
});

test('score: a must-have accepted without data earns nothing; no rules means no fit points', () => {
  const { explanation } = ScoringService.computeScore({ subject: { industry: 'Dental clinics' }, criteria: rules.slice(0, 2), signals: [], lead: { conversationStage: 'NEW_LEAD' } });
  assert.deepEqual(explanation.slice(0, 2).map((e) => e.points), [33, 0]);
  const none = ScoringService.computeScore({ subject: {}, criteria: [], signals: [], lead: { conversationStage: 'NEW_LEAD' } });
  assert.equal(none.breakdown.fit, 0);
  assert.equal(none.explanation[0].max, SCORE_BUDGET.fit);
});

test('migration: LeadFlow\'s old seeded targets are cleared; a person\'s own targets are kept as rules', () => {
  const seeded = {
    targetIndustries: ['B2B SaaS', 'Software', 'FinTech', 'Cloud Infrastructure'],
    targetCountries: ['US', 'United States', 'UK', 'United Kingdom', 'Canada', 'Australia'],
    targetRoles: ['CFO', 'VP Finance', 'CEO', 'Founder', 'VP Sales', 'Head of Growth'],
    requiredTechnologies: [], minEmployees: 50, maxEmployees: 1000,
  };
  assert.deepEqual(legacyMigrationFor(seeded), { untouchedSeed: true, criteria: [] });
  const edited = legacyMigrationFor({ ...seeded, targetIndustries: ['Logistics'] });
  assert.equal(edited.untouchedSeed, false);
  assert.equal(edited.criteria.length, 4);
  assert.deepEqual(edited.criteria[0].values, ['Logistics']);
  assert.deepEqual(legacyMigrationFor({ ...seeded, targetIndustries: [], targetCountries: [], targetRoles: [] }).criteria, []);
});
