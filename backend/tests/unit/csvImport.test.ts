import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiscoveryService } from '../../src/modules/companies/discoveryService.js';

test('CSV import keeps funding stage, tech stack and unknown columns for ICP criteria', () => {
  const [row] = DiscoveryService.parseCsv(
    'Company,Website,Industry,Employees,Funding Stage,Tech Stack,Plan,Annual Revenue\n' +
    'Acme,acme.com,FinTech,120,Series B,"Stripe; NetSuite",Enterprise,"$2,000,000"',
  );
  assert.equal(row.fundingStage, 'Series B');
  assert.deepEqual(row.technologies, ['Stripe', 'NetSuite']);
  assert.deepEqual(row.custom, { Plan: 'Enterprise', 'Annual Revenue': '$2,000,000' });
});
