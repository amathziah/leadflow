import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPage, parseRetryAfter, RateLimitedError } from '../../src/modules/evidence/fetcher.js';

/**
 * fetchPage against a scripted network: global fetch is replaced, so no
 * request leaves the machine. Hosts are public IP literals (never contacted),
 * one per test, so host throttling in one test does not slow another.
 */
type Reply = { status: number; headers?: Record<string, string>; body?: string };
const script = (routes: (url: URL, headers: Record<string, string>) => Reply) => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    seen.push({ url: url.toString(), headers });
    const r = url.pathname === '/robots.txt' ? { status: 404 } : routes(url, headers);
    return new Response(r.status === 304 ? null : r.body ?? '', { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return seen;
};
const HTML = { 'content-type': 'text/html; charset=utf-8' };

test('Retry-After: seconds or an HTTP date, capped; unreadable is null', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  assert.equal(parseRetryAfter('120', now), 120000);
  assert.equal(parseRetryAfter('Tue, 01 Dec 2026 00:00:30 GMT', now), 30000);
  assert.equal(parseRetryAfter('Mon, 30 Nov 2026 00:00:00 GMT', now), 0);
  assert.equal(parseRetryAfter('999999', now), 6 * 3600 * 1000);
  assert.equal(parseRetryAfter('soon', now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

test('validators are sent back, and a 304 returns no body but keeps them', async () => {
  const seen = script((_url, headers) =>
    headers['if-none-match'] === '"v1"'
      ? { status: 304, headers: { etag: '"v1"' } }
      : { status: 200, headers: { ...HTML, etag: '"v1"', 'last-modified': 'Mon, 30 Nov 2026 10:00:00 GMT' }, body: '<p>hello</p>' });
  const first = await fetchPage('http://8.8.4.1/about');
  assert.equal(first.notModified, false);
  assert.equal(first.etag, '"v1"');
  assert.equal(first.lastModified, 'Mon, 30 Nov 2026 10:00:00 GMT');
  assert.ok(first.bytes > 0);

  const again = await fetchPage('http://8.8.4.1/about', { validators: { etag: first.etag, lastModified: first.lastModified } });
  assert.equal(again.notModified, true);
  assert.equal(again.status, 304);
  assert.equal(again.html, '');
  assert.equal(again.bytes, 0);
  assert.equal(again.lastModified, 'Mon, 30 Nov 2026 10:00:00 GMT', 'validators carried over when the 304 omits one');
  const sent = seen.filter((s) => s.url.endsWith('/about')).at(-1)!.headers;
  assert.equal(sent['if-none-match'], '"v1"');
  assert.equal(sent['if-modified-since'], 'Mon, 30 Nov 2026 10:00:00 GMT');
});

test('a short 429 is waited out once and retried', async () => {
  let calls = 0;
  script(() => (++calls === 1 ? { status: 429, headers: { 'retry-after': '1' } } : { status: 200, headers: HTML, body: '<p>ok</p>' }));
  const started = Date.now();
  const page = await fetchPage('http://8.8.4.2/news');
  assert.equal(page.status, 200);
  assert.equal(calls, 2);
  assert.ok(Date.now() - started >= 950, 'waited for Retry-After');
});

test('a long 503 stops the request and pauses the host without contacting it again', async () => {
  let calls = 0;
  script(() => (++calls, { status: 503, headers: { 'retry-after': '120' } }));
  await assert.rejects(fetchPage('http://8.8.4.3/press'), (err: unknown) => err instanceof RateLimitedError && err.retryAfterMs === 120000);
  const before = calls;
  await assert.rejects(fetchPage('http://8.8.4.3/about'), RateLimitedError);
  assert.equal(calls, before, 'paused host is not contacted');
});
