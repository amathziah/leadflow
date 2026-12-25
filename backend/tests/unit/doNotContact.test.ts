import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatesFor, normalizeEntry } from '../../src/modules/outreach/doNotContactService.js';

test('an entry is an address or a domain, however it was typed', () => {
  assert.equal(normalizeEntry(' Ann@Acme.com '), 'ann@acme.com');
  assert.equal(normalizeEntry('https://www.Acme.com/about?x=1'), 'acme.com');
  assert.equal(normalizeEntry('@acme.co.uk'), 'acme.co.uk');
  for (const bad of ['', 'acme', 'ann@', 'a b@acme.com', null, 7]) assert.equal(normalizeEntry(bad), null, String(bad));
});

test('an address is blocked by itself, its untagged form, its domain and parent domains', () => {
  assert.deepEqual(candidatesFor('Ann+news@mail.acme.com'), ['ann+news@mail.acme.com', 'ann@mail.acme.com', 'mail.acme.com', 'acme.com']);
  assert.deepEqual(candidatesFor('acme.com'), ['acme.com']);
  assert.ok(!candidatesFor('ann@notacme.com').includes('acme.com'), 'a similar domain is not a match');
});
