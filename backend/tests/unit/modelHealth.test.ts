import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelHealthService, type RecentProvenance, type StartupCheck } from '../../src/modules/health/modelHealthService.js';

const ok: StartupCheck = { status: 'ok', model: 'm' };
const recent = (sample: number, fallbacks: number): RecentProvenance => ({
  sample,
  fallbacks,
  fallbackRate: sample === 0 ? null : fallbacks / sample,
  windowSize: 50,
  windowHours: 24,
  latestFallbackReasons: fallbacks ? ['[404 Not Found] model retired'] : [],
});
const reasons = (configured: boolean, startup: StartupCheck, r: RecentProvenance) =>
  ModelHealthService.alertReasons(configured, startup, r);

test('no alert when the model is healthy', () => {
  assert.deepEqual(reasons(true, ok, recent(50, 2)), []);
});

test('alerts when the fallback share passes 20%', () => {
  const r = reasons(true, ok, recent(20, 5));
  assert.equal(r.length, 1);
  assert.match(r[0], /5 of the last 20 .*25%/);
  assert.match(r[0], /model retired/);
});

test('exactly 20% does not alert; the threshold is "above"', () => {
  assert.deepEqual(reasons(true, ok, recent(10, 2)), []);
});

test('too few results to judge: no rate alert', () => {
  assert.deepEqual(reasons(true, ok, recent(4, 4)), []);
});

test('a failed startup call alerts even before any lead is processed', () => {
  const failed: StartupCheck = { status: 'failed', model: 'gemini-2.0-flash', error: '404 Not Found' };
  const r = reasons(true, failed, recent(0, 0));
  assert.equal(r.length, 1);
  assert.match(r[0], /gemini-2\.0-flash.*404/);
});

test('no key configured is a configuration state, not an outage', () => {
  const notConfigured: StartupCheck = { status: 'not_configured', model: 'm' };
  assert.deepEqual(reasons(false, notConfigured, recent(30, 30)), []);
});

test('fallbacks from before a key was set stop counting once one is configured', () => {
  const rows = [
    { generated_by: 'fallback', reason: 'GEMINI_API_KEY is not set (or is still the placeholder).' },
    { generated_by: 'fallback', reason: '[404 Not Found] model retired' },
    { generated_by: 'llm', reason: null },
  ];
  assert.equal(ModelHealthService.countableResults(rows, true).length, 2);
  // Without a key every result counts (and no alert is raised; see above).
  assert.equal(ModelHealthService.countableResults(rows, false).length, 3);
});
