import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EvidenceSourceType } from '@prisma/client';
import { canonicalOf, extractPage, structuredDataOf } from '../../src/modules/evidence/htmlText.js';
import { acceptCanonical, droppedFromSitemap, sourceTypeOf } from '../../src/modules/evidence/discovery.js';

const ld = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;

test('JSON-LD: the page\'s own item, from @graph, with its dates and headline', () => {
  const html = ld({ '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebSite', name: 'Acme' },
    { '@type': 'NewsArticle', headline: 'Acme opens a London office', datePublished: '2026-10-05T09:00:00Z', dateModified: '2026-10-06T09:00:00Z' },
  ] });
  const s = structuredDataOf(html, 'https://acme.test/news/london');
  assert.equal(s?.type, 'NewsArticle');
  assert.equal(s?.headline, 'Acme opens a London office');
  assert.equal(s?.datePublished?.toISOString(), '2026-10-05T09:00:00.000Z');
  assert.equal(s?.dateModified?.toISOString(), '2026-10-06T09:00:00.000Z');
  assert.equal(extractPage(`<html><head>${html}</head><body></body></html>`, 'https://acme.test/news/london').publishedAt?.toISOString(), '2026-10-05T09:00:00.000Z');
});

test('JSON-LD: an index page does not take the date of the first article it lists', () => {
  const index = ld({ '@type': 'CollectionPage', name: 'Blog', mainEntity: { '@type': 'ItemList', itemListElement: [
    { '@type': 'BlogPosting', headline: 'Old post', datePublished: '2021-01-01' },
  ] } });
  assert.equal(structuredDataOf(index, 'https://acme.test/blog'), null);
  assert.equal(extractPage(index, 'https://acme.test/blog').publishedAt, null);
  // An item that names another page is about that page.
  const other = ld({ '@type': 'BlogPosting', mainEntityOfPage: 'https://acme.test/blog/other', datePublished: '2022-02-02' });
  assert.equal(structuredDataOf(other, 'https://acme.test/blog/this'), null);
  assert.equal(structuredDataOf(other, 'https://acme.test/blog/other/')?.type, 'BlogPosting');
});

test('JSON-LD: malformed blocks are ignored, type arrays and job postings read', () => {
  const html = '<script type="application/ld+json">{ not json </script>' + ld([{ '@type': ['JobPosting'], title: 'Staff Engineer', datePosted: '2026-11-01' }]);
  const s = structuredDataOf(html, 'https://acme.test/jobs/1');
  assert.equal(s?.type, 'JobPosting');
  assert.equal(s?.headline, 'Staff Engineer');
});

test('canonical URL: read from link rel, trusted only on the same site and never pointing an inner page home', () => {
  const html = '<link rel="alternate" href="/de/x"><link rel="canonical" href="/press/launch">';
  assert.equal(canonicalOf(html, 'https://www.acme.test/press/launch?utm_source=x'), 'https://www.acme.test/press/launch');
  assert.equal(acceptCanonical('https://www.acme.test/press/launch?utm_source=x', 'https://www.acme.test/press/launch'), 'https://www.acme.test/press/launch');
  assert.equal(acceptCanonical('https://acme.test/a', 'https://www.acme.test/a'), 'https://www.acme.test/a');
  assert.equal(acceptCanonical('https://acme.test/a', 'https://evil.test/a'), 'https://acme.test/a');
  assert.equal(acceptCanonical('https://acme.test/about', 'https://acme.test/'), 'https://acme.test/about');
  assert.equal(acceptCanonical('https://acme.test/a', null), 'https://acme.test/a');
});

test('labels: the URL section first, the JSON-LD type where the URL names none', () => {
  assert.equal(sourceTypeOf('https://acme.test/company/roles/42', 'JobPosting'), EvidenceSourceType.JOB_POSTING);
  assert.equal(sourceTypeOf('https://acme.test/2026/10/london-office', 'NewsArticle'), EvidenceSourceType.NEWS);
  assert.equal(sourceTypeOf('https://acme.test/about', 'Article'), EvidenceSourceType.COMPANY_WEBSITE);
  assert.equal(sourceTypeOf('https://acme.test/press/launch', 'BlogPosting'), EvidenceSourceType.PRESS_RELEASE);
  assert.equal(sourceTypeOf('https://acme.test/x', null), EvidenceSourceType.COMPANY_WEBSITE);
});

test('pages dropped from the sitemap are re-checked only when every sitemap was read', () => {
  const targets = [
    { url: 'https://acme.test/news/a', discoveredVia: 'sitemap', documentUrl: 'https://acme.test/news/a' },
    { url: 'https://acme.test/news/b', discoveredVia: 'sitemap', documentUrl: 'https://acme.test/news/b' },
    { url: 'https://acme.test/news/c', discoveredVia: 'feed', documentUrl: 'https://acme.test/news/c' }, // feeds rotate
    { url: 'https://acme.test/news/d', discoveredVia: 'sitemap', documentUrl: null }, // nothing stored
  ];
  const listed = new Set(['https://acme.test/news/a']);
  assert.deepEqual(droppedFromSitemap(targets, listed, true).map((t) => t.url), ['https://acme.test/news/b']);
  assert.deepEqual(droppedFromSitemap(targets, listed, false), []);
});
