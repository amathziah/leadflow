import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedLinksIn, parseFeed, parseFeedDate, parseSitemap, rankCandidates, rankChildSitemaps, recrawlAfterMs, type Candidate } from '../../src/modules/evidence/discovery.js';
import { parseRobots } from '../../src/modules/evidence/robots.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const DAY = 86400000;

test('robots.txt sitemaps are collected outside any group', () => {
  const robots = parseRobots('Sitemap: https://acme.test/sitemap.xml\nUser-agent: *\nDisallow: /admin\nSitemap: https://acme.test/news-sitemap.xml\nSitemap: /relative.xml', 'LeadFlowEvidenceBot/1.0');
  assert.deepEqual(robots.sitemaps, ['https://acme.test/sitemap.xml', 'https://acme.test/news-sitemap.xml']);
});

test('sitemap urlset: locations and dates, entities and CDATA decoded', () => {
  const xml = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://acme.test/press/series-b?a=1&amp;b=2</loc><lastmod>2026-11-20</lastmod></url>
    <url><loc><![CDATA[https://acme.test/about]]></loc></url>
    <url><loc>javascript:alert(1)</loc></url>
    <url><loc>https://acme.test/future</loc><lastmod>2031-01-01</lastmod></url>
  </urlset>`;
  const parsed = parseSitemap(xml, NOW);
  assert.equal(parsed.kind, 'urlset');
  assert.deepEqual(parsed.entries.map((e) => e.url), ['https://acme.test/press/series-b?a=1&b=2', 'https://acme.test/about', 'https://acme.test/future']);
  assert.equal(parsed.entries[0].lastmod?.toISOString().slice(0, 10), '2026-11-20');
  assert.equal(parsed.entries[2].lastmod, null, 'future dates are not trusted');
});

test('sitemap index: children ranked relevant first, then newest', () => {
  const parsed = parseSitemap(`<sitemapindex>
    <sitemap><loc>https://acme.test/sitemap-products.xml</loc><lastmod>2026-11-29</lastmod></sitemap>
    <sitemap><loc>https://acme.test/sitemap-news-2024.xml</loc><lastmod>2024-12-31</lastmod></sitemap>
    <sitemap><loc>https://acme.test/sitemap-news-2026.xml</loc><lastmod>2026-11-28</lastmod></sitemap>
  </sitemapindex>`, NOW);
  assert.equal(parsed.kind, 'index');
  assert.deepEqual(rankChildSitemaps(parsed.entries).map((e) => e.url), [
    'https://acme.test/sitemap-news-2026.xml', 'https://acme.test/sitemap-news-2024.xml', 'https://acme.test/sitemap-products.xml',
  ]);
  assert.equal(parseSitemap('<html>not a sitemap</html>').kind, 'unknown');
});

test('RSS and Atom items, with titles and dates; relative links resolved', () => {
  const rss = `<rss><channel><title>Acme</title><item><title><![CDATA[Acme raises $45M]]></title><link>https://acme.test/2026/funding</link><pubDate>Tue, 24 Nov 2026 09:00:00 GMT</pubDate></item></channel></rss>`;
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Hiring in Lisbon</title><link rel="self" href="/api/1"/><link rel="alternate" href="/posts/lisbon"/><updated>2026-11-01T00:00:00Z</updated></entry></feed>`;
  const items = [...parseFeed(rss, 'https://acme.test/feed', NOW), ...parseFeed(atom, 'https://acme.test/feed.atom', NOW)];
  assert.deepEqual(items.map((i) => [i.url, i.text, i.lastmod?.toISOString().slice(0, 10)]), [
    ['https://acme.test/2026/funding', 'Acme raises $45M', '2026-11-24'],
    ['https://acme.test/posts/lisbon', 'Hiring in Lisbon', '2026-11-01'],
  ]);
});

test('feeds advertised in the page head are found', () => {
  const html = `<head><link rel="alternate" type="application/rss+xml" href="/feed.xml"><link rel="alternate" type="application/atom+xml" href="https://acme.test/atom"><link rel="stylesheet" href="/x.css"></head>`;
  assert.deepEqual(feedLinksIn(html, 'https://acme.test/'), ['https://acme.test/feed.xml', 'https://acme.test/atom']);
});

test('ranking: same-site only, newest first in a category, feed items count as news, duplicates keep the dated copy', () => {
  const c = (url: string, via: Candidate['via'], lastmod?: string, text = ''): Candidate => ({ url, text, via, lastmod: lastmod ? new Date(lastmod) : null });
  const ranked = rankCandidates('https://acme.test/', [
    c('https://acme.test/press/old', 'sitemap', '2024-01-01'),
    c('https://acme.test/press/new', 'sitemap', '2026-11-20'),
    c('https://www.acme.test/press/new', 'link'),
    c('https://acme.test/2026/funding', 'feed', '2026-11-24', 'Acme raises $45M'),
    c('https://acme.test/about', 'link'),
    c('https://acme.test/pricing', 'sitemap', '2026-11-29'),
    c('https://other.test/press/x', 'sitemap', '2026-11-29'),
    c('https://acme.test/press/kit.pdf', 'sitemap', '2026-11-29'),
  ], 10);
  assert.deepEqual(ranked.map((r) => [r.url, r.sourceType, r.via]), [
    ['https://acme.test/press/new', 'PRESS_RELEASE', 'sitemap'],
    ['https://acme.test/2026/funding', 'NEWS', 'feed'],
    ['https://acme.test/about', 'COMPANY_WEBSITE', 'link'],
    ['https://acme.test/press/old', 'PRESS_RELEASE', 'sitemap'],
  ]);
});

test('recrawl: news daily, careers weekly, old articles monthly, failures back off', () => {
  assert.equal(recrawlAfterMs('NEWS', new Date('2026-11-25'), 0, NOW), DAY);
  assert.equal(recrawlAfterMs('JOB_POSTING', null, 0, NOW), 7 * DAY);
  assert.equal(recrawlAfterMs('PRESS_RELEASE', new Date('2025-01-01'), 0, NOW), 30 * DAY);
  assert.equal(recrawlAfterMs('NEWS', null, 2, NOW), 4 * DAY);
  assert.equal(recrawlAfterMs('NEWS', null, 10, NOW), 30 * DAY);
  assert.equal(parseFeedDate('not a date'), null);
});

test('locale copies of a page are one page: the homepage locale wins, with the newest date', async () => {
  const { localeOf } = await import('../../src/modules/evidence/discovery.js');
  assert.equal(localeOf('/en-gb/newsroom'), 'en-gb');
  assert.equal(localeOf('/in'), 'in');
  assert.equal(localeOf('/newsroom/x'), null);
  assert.equal(localeOf('/2026/x'), null);
  const ranked = rankCandidates('https://stripe.test/in', [
    { url: 'https://stripe.test/de/newsroom/news/launch', text: '', via: 'sitemap', lastmod: new Date('2026-11-24') },
    { url: 'https://stripe.test/newsroom/news/launch', text: '', via: 'sitemap', lastmod: new Date('2026-11-20') },
    { url: 'https://stripe.test/in/newsroom/news/launch', text: 'Launch', via: 'link', lastmod: null },
    { url: 'https://stripe.test/fr', text: 'Français', via: 'link', lastmod: null },
  ], 10);
  assert.deepEqual(ranked.map((r) => [r.url, r.lastmod?.toISOString().slice(0, 10), r.text]), [
    ['https://stripe.test/in/newsroom/news/launch', '2026-11-24', 'Launch'],
  ]);
});

test('noise paths are dropped, and build-date stamps are not treated as page dates', async () => {
  const { dropUninformativeDates } = await import('../../src/modules/evidence/discovery.js');
  const ranked = rankCandidates('https://acme.test/', ['legal/investor-terms', 'blog/authors/sam', 'blog/search', 'blog/tag/fintech', 'en-gb/privacy', 'blog/series-b'].map((p) => ({
    url: `https://acme.test/${p}`, text: '', via: 'sitemap' as const, lastmod: null,
  })), 10);
  assert.deepEqual(ranked.map((r) => r.url), ['https://acme.test/blog/series-b']);

  const build = new Date('2026-11-30');
  const entries = [
    ...Array.from({ length: 12 }, (_, i) => ({ url: `https://acme.test/p${i}`, lastmod: build })),
    { url: 'https://acme.test/blog/a', lastmod: new Date('2026-11-02') },
  ];
  const cleaned = dropUninformativeDates(entries);
  assert.equal(cleaned.filter((e) => e.lastmod).length, 1);
  const varied = Array.from({ length: 12 }, (_, i) => ({ url: `https://acme.test/b${i}`, lastmod: new Date(Date.UTC(2026, 10, i + 1)) }));
  assert.deepEqual(dropUninformativeDates(varied), varied);
});

test('categories need a whole path segment, or a short navigation label', async () => {
  const { categoryOf } = await import('../../src/modules/evidence/discovery.js');
  assert.equal(categoryOf('/investor-database/jane', '', 'sitemap'), -1);
  assert.equal(categoryOf('/industries/media-entertainment', '', 'sitemap'), -1);
  assert.equal(categoryOf('/payroll', 'Payroll built for your company', 'link'), -1);
  assert.equal(categoryOf('/de/newsroom/news/launch', '', 'sitemap'), 0);
  assert.equal(categoryOf('/blog/vendor-fraud', '', 'sitemap'), 1);
  assert.equal(categoryOf('/en-gb/about', '', 'sitemap'), 2);
  assert.equal(categoryOf('/jobs', '', 'sitemap'), 3);
  assert.equal(categoryOf('/our-team-page', 'Careers', 'link'), 3);
  assert.equal(categoryOf('/2026/funding', 'Acme raises', 'feed'), 1);
});
