import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bareDomain, isAboutCompany, nameVariants } from '../../src/modules/evidence/newsRelevance.js';
import { buildNewsPrompt, gdeltProvider, gdeltQuery, NewsSearchUnavailableError, parseGdeltDate, resetGdeltPacing, resolveGroundingLink } from '../../src/modules/evidence/newsSearch.js';

const ramp = { name: 'Ramp', domain: 'ramp.com' };
const article = (text: string, url = 'https://news.example/story') => ({ text, title: null, url });

test('an article about the company counts', () => {
  const v = isAboutCompany(article('Ramp, the corporate card startup, raised $500 million. Ramp said the funding values it at $22 billion.'), ramp);
  assert.ok(v.relevant, v.reason);
  assert.ok(isAboutCompany(article('Finance teams are moving spend to ramp.com this year.'), ramp).relevant);
});

test('a common word is not the company', () => {
  // Lower case, inside other words, or capitalised but never as a business.
  assert.equal(isAboutCompany(article('The ramp was steep. They ramped up output. Wheelchair ramp rules changed.'), ramp).relevant, false);
  const planet = { name: 'Mercury', domain: 'mercury.com' };
  const v = isAboutCompany(article('Mercury is the closest planet to the Sun. Mercury has no moons and a thin atmosphere.'), planet);
  assert.equal(v.relevant, false);
  assert.match(v.reason, /never as a business/);
  // One passing mention is not an article about the company.
  assert.equal(isAboutCompany(article('Startups like Ramp raised funding this year, among many others.'), ramp).relevant, false);
});

test('the company\'s own site is not news, and suffixes are dropped from names', () => {
  assert.equal(isAboutCompany(article('Ramp raised funding. Ramp announced...', 'https://ramp.com/blog/x'), ramp).relevant, false);
  assert.deepEqual(nameVariants('FinScale Technologies'), ['FinScale Technologies', 'FinScale']);
  assert.equal(bareDomain('https://www.Ramp.com/x'), 'ramp.com');
  assert.equal(bareDomain('www.brex.com'), 'brex.com');
});

test('GDELT dates and queries', () => {
  assert.equal(parseGdeltDate('20261130T120500Z')?.toISOString(), '2026-11-30T12:05:00.000Z');
  assert.equal(parseGdeltDate('nonsense'), null);
  assert.equal(gdeltQuery('Ramp "x"', 'ramp.com'), '"Ramp x" sourcelang:english -domainis:ramp.com');
});

test('GDELT client: parses articles, drops private URLs, reports rate limits', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ articles: [
      { url: 'https://8.8.8.8/story', title: 'Ramp raises', seendate: '20261120T080000Z', domain: 'news.example' },
      { url: 'http://127.0.0.1/admin', title: 'internal', seendate: '20261120T080000Z', domain: 'x' },
    ] }), { status: 200 })) as typeof fetch;
    resetGdeltPacing();
    const hits = await gdeltProvider.search({ companyName: 'Ramp', domain: 'ramp.com', days: 30, limit: 10 });
    assert.deepEqual(hits.map((h) => h.url), ['https://8.8.8.8/story']);
    assert.equal(hits[0].seenAt?.toISOString(), '2026-11-20T08:00:00.000Z');

    globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch;
    resetGdeltPacing();
    assert.deepEqual(await gdeltProvider.search({ companyName: 'Nobody', domain: null, days: 30, limit: 10 }), []);

    resetGdeltPacing();
    globalThis.fetch = (async () => new Response('Please limit requests to one every 5 seconds', { status: 429 })) as typeof fetch;
    await assert.rejects(gdeltProvider.search({ companyName: 'Ramp', domain: null, days: 30, limit: 10 }), NewsSearchUnavailableError);
  } finally {
    globalThis.fetch = real;
  }
});

test('grounding links: Google redirects are resolved and checked like any URL', async () => {
  const real = globalThis.fetch;
  try {
    let target = 'https://8.8.8.8/2026/ramp-raises';
    globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: target } })) as typeof fetch;
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ';
    assert.equal(await resolveGroundingLink(redirect), 'https://8.8.8.8/2026/ramp-raises');
    // A redirect to an internal address is dropped, not followed.
    target = 'http://169.254.169.254/latest/meta-data/';
    assert.equal(await resolveGroundingLink(redirect), null);
    // Not a redirect: checked directly.
    assert.equal(await resolveGroundingLink('http://127.0.0.1/admin'), null);
    assert.equal(await resolveGroundingLink('not a url'), null);
  } finally {
    globalThis.fetch = real;
  }
});

test('the news prompt asks for coverage of this company, not its own site', () => {
  const prompt = buildNewsPrompt('Ramp', 'ramp.com', 90);
  assert.match(prompt, /last 90 days/);
  assert.match(prompt, /not pages on ramp\.com/);
  assert.match(prompt, /not another organisation with a similar name/);
});
