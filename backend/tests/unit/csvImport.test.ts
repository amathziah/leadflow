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

test('CSV import reads files as spreadsheets save them', () => {
  // Byte order mark, semicolons, Windows line endings, a line break in a cell.
  const [a, b, ...rest] = DiscoveryService.parseCsv('\uFEFFCompany;Domain;City;Notes\r\n"Acme; Inc";acme.com;Berlin;"met at\r\nthe ""big"" fair"\r\n;;;\r\nBolt;bolt.eu;;\r\n');
  assert.equal(rest.length, 0);
  assert.equal(a.name, 'Acme; Inc');
  assert.equal(a.city, 'Berlin');
  assert.deepEqual(a.custom, { Notes: 'met at\r\nthe "big" fair' });
  assert.equal(b.name, 'Bolt');
});

test('CSV columns that mention the company or contact keep their own meaning', () => {
  const [row] = DiscoveryService.parseCsv('Company Name,Company Size,Company Website,Contact Name,Contact Email,Company Description\nAcme,120,acme.com,Ann Lee,ann@acme.com,Makes boxes');
  assert.equal(row.name, 'Acme');
  assert.equal(row.employeeCount, 120);
  assert.equal(row.domain, 'acme.com');
  assert.equal(row.contactName, 'Ann Lee');
  assert.equal(row.email, 'ann@acme.com');
  assert.deepEqual(row.custom, { 'Company Description': 'Makes boxes' });
});
