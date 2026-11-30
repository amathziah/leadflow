import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LeadStatus } from '@prisma/client';
import { LEAD_STATUS_GROUPS, LEAD_STATUS_FILTERS, resolveStatusFilter, statusAfterPipelineStage } from '../../src/modules/leads/leadStatus.js';

const allStatuses = Object.values(LeadStatus);

test('every lead status belongs to exactly one lifecycle group', () => {
  for (const status of allStatuses) {
    const groups = Object.entries(LEAD_STATUS_GROUPS)
      .filter(([, members]) => (members as readonly string[]).includes(status))
      .map(([name]) => name);
    assert.equal(groups.length, 1, `${status} is in ${groups.length} groups: ${groups.join(', ') || 'none'}`);
  }
});

test('"passed qualification" covers every status a qualified lead can reach', () => {
  // The pipeline sets these after QUALIFIED: drafted, approved, sent, replied, lost.
  for (const status of ['QUALIFIED', 'OUTREACH_PENDING_APPROVAL', 'OUTREACH_READY', 'OUTREACH_SENT', 'RESPONDED', 'LOST'] as const) {
    assert.ok(LEAD_STATUS_FILTERS.PASSED_QUALIFICATION.includes(status), status);
  }
  for (const status of ['NEW', 'CANDIDATE', 'DISQUALIFIED'] as const) {
    assert.ok(!LEAD_STATUS_FILTERS.PASSED_QUALIFICATION.includes(status), status);
  }
});

test('a lead that replied "not interested" still counts as contacted', () => {
  assert.ok(LEAD_STATUS_FILTERS.CONTACTED.includes('LOST'));
});

test('status filters resolve names, single statuses and ALL; reject unknown values', () => {
  assert.equal(resolveStatusFilter(undefined), null);
  assert.equal(resolveStatusFilter('ALL'), null);
  assert.deepEqual(resolveStatusFilter('OUTREACH_SENT'), ['OUTREACH_SENT']);
  assert.deepEqual(resolveStatusFilter('PASSED_QUALIFICATION'), LEAD_STATUS_FILTERS.PASSED_QUALIFICATION);
  assert.equal(resolveStatusFilter('qualified'), undefined);
  assert.equal(resolveStatusFilter(['QUALIFIED']), undefined);
});

test('re-running pipeline stages never moves a contacted lead backwards', () => {
  for (const contacted of LEAD_STATUS_GROUPS.CONTACTED) {
    for (const proposed of ['QUALIFIED', 'DISQUALIFIED', 'OUTREACH_PENDING_APPROVAL', 'OUTREACH_READY'] as const) {
      assert.equal(statusAfterPipelineStage(contacted, proposed), contacted, `${contacted} -> ${proposed}`);
    }
  }
});

test('stages still move leads forward before contact', () => {
  assert.equal(statusAfterPipelineStage('CANDIDATE', 'QUALIFIED'), 'QUALIFIED');
  assert.equal(statusAfterPipelineStage('QUALIFIED', 'OUTREACH_PENDING_APPROVAL'), 'OUTREACH_PENDING_APPROVAL');
  assert.equal(statusAfterPipelineStage('OUTREACH_PENDING_APPROVAL', 'OUTREACH_READY'), 'OUTREACH_READY');
  // Re-qualifying under a changed ICP can still disqualify a lead not yet contacted.
  assert.equal(statusAfterPipelineStage('OUTREACH_PENDING_APPROVAL', 'DISQUALIFIED'), 'DISQUALIFIED');
});
