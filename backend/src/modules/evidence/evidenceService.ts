import crypto from 'crypto';
import { CrawlStatus, EvidenceSourceType, type CrawlTarget } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { chunkText } from './chunker.js';
import { extractPage, type StructuredData } from './htmlText.js';
import { acceptCanonical, droppedFromSitemap, dropUninformativeDates, feedLinksIn, parseFeed, parseSitemap, rankCandidates, rankChildSitemaps, recrawlAfterMs, sourceTypeOf, type Candidate } from './discovery.js';
import { fetchPage, RateLimitedError, robotsForUrl, type FetchedPage } from './fetcher.js';
import { renderPage, RenderUnavailableError } from './renderer.js';
import { newsProvider, NewsSearchUnavailableError } from './newsSearch.js';
import { bareDomain, isAboutCompany } from './newsRelevance.js';
import { env } from '../../config/env.js';
import { withSpan } from '../../shared/telemetry.js';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { embed, EMBEDDING_MODEL } from '../runtime/embeddings.js';
import { contextHeader, fuseRankings, nearest } from './retrieval.js';

/**
 * Evidence store (G2, piece 1): a company's own web pages, fetched, reduced to
 * readable text, chunked with exact offsets and searchable.
 *
 * Fetched text is untrusted data. It is stored and quoted with its URL; it is
 * never treated as instructions, and nothing here acts on what a page says.
 */

const NON_HTML = /\.(pdf|jpe?g|png|gif|svg|webp|zip|mp4|mp3|docx?|xlsx?|pptx?)$/i;
/** Below this, a page is navigation only, or rendered by JavaScript we do not run. */
const MIN_TEXT_CHARS = 200;
/** Discovery budget per run: sitemap files (index and children) and feeds read. */
const MAX_SITEMAP_FILES = 4;
const MAX_FEEDS = 2;
/** Pages kept as crawl targets per run; the best `maxPages - 1` that are due get fetched. */
const MAX_TARGETS = 40;
/** Sitemap entries considered; huge sitemaps are cut, not refused. */
const MAX_SITEMAP_ENTRIES = 50000;
/** Pages rendered in a browser per run: slow (seconds each), so few. */
const MAX_RENDERS = 3;
/** Stored pages that dropped out of the sitemap, re-checked per run. */
const MAX_RECHECKS = 3;
/** News search: how far back, how many hits to consider, how many new articles to fetch per run. */
const NEWS_DAYS = 90;
const NEWS_HITS = 25;
const MAX_NEWS_FETCHES = 5;
/** A company's news is searched at most this often (searches can cost money). */
const NEWS_REFRESH_DAYS = 3;

/** A page's label, from its URL section, else its JSON-LD type (discovery.ts). */
export const sourceTypeFor = (url: string, structuredType?: string | null): EvidenceSourceType => sourceTypeOf(url, structuredType);

/** Pick up to `limit` same-site links worth fetching, by keyword priority (homepage links only). */
export const selectEvidenceLinks = (homeUrl: string, links: Array<{ url: string; text: string }>, limit: number) =>
  rankCandidates(homeUrl, links.filter((l) => !NON_HTML.test(l.url)).map((l) => ({ ...l, lastmod: null, via: 'link' as const })), limit).map((c) => c.url);

export interface CollectResult {
  companyId: string;
  startUrl: string;
  /** Where candidate pages came from this run. */
  discovered: {
    sitemap: number; feed: number; link: number; sitemapFiles: number; feeds: number; truncatedFiles: number;
    /** Every sitemap file was read in full, so a page they omit is really not listed. */
    sitemapsComplete: boolean;
  };
  /** Pages kept as crawl targets, and how many of them were due. */
  targets: number;
  due: number;
  fetched: number;
  stored: number;
  unchanged: number;
  /** Of `unchanged`: answered 304 Not Modified, so nothing was downloaded. */
  notModified: number;
  /** Body bytes downloaded this run, pages and discovery files together. */
  bytes: number;
  /** Set when the site asked us to wait (429/503); the rest of the run was skipped. */
  rateLimited?: { until: string; reason: string };
  chunks: number;
  /** Stored pages no longer in the sitemaps, fetched again to see if they still exist. */
  rechecked: number;
  /** Stored pages found gone (404/410) this run: kept for existing citations, out of search. */
  retired: number;
  /** Pages run in a browser because they had too little text without JavaScript. */
  rendered: { tried: number; helped: number; unavailable?: string };
  skipped: Array<{ url: string; reason: string }>;
}

export interface NewsResult {
  companyId: string;
  provider: string;
  /** Articles the provider proposed, and how many were already known. */
  hits: number;
  known: number;
  fetched: number;
  stored: number;
  unchanged: number;
  /** Fetched but not about this company (a common word, a namesake). */
  offTopic: number;
  chunks: number;
  skipped: Array<{ url: string; reason: string }>;
  /** Set when the provider could not be asked (off, unreachable, rate-limited). */
  unavailable?: string;
}

export class EvidenceService {
  /**
   * Crawl a company's own site. The homepage is always fetched. Candidate
   * pages come from its RSS/Atom feeds, its sitemaps (from robots.txt, else
   * /sitemap.xml) and its links; the best are kept as crawl targets, and the
   * ones that are due are fetched, best first, up to `maxPages` in all.
   */
  static async collectCompanyWebsite(companyId: string, maxPages = 8): Promise<CollectResult> {
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new Error(`Company not found: ${companyId}`);
    const startUrl = company.website || (company.domain ? `https://${company.domain}` : null);
    if (!startUrl) throw new Error(`Company ${company.name} has no website or domain to fetch`);

    const result: CollectResult = {
      companyId, startUrl,
      discovered: { sitemap: 0, feed: 0, link: 0, sitemapFiles: 0, feeds: 0, truncatedFiles: 0, sitemapsComplete: false },
      targets: 0, due: 0, fetched: 0, stored: 0, unchanged: 0, notModified: 0, bytes: 0, chunks: 0,
      rechecked: 0, retired: 0, rendered: { tried: 0, helped: 0 }, skipped: [],
    };

    // 1. The homepage: stored like any page, and the source of links and feeds.
    let homeUrl = startUrl;
    const candidates: Candidate[] = [];
    try {
      const page = await fetchPage(startUrl);
      result.fetched++;
      result.bytes += page.bytes;
      homeUrl = page.finalUrl;
      if (page.status >= 400) {
        result.skipped.push({ url: startUrl, reason: `HTTP ${page.status}` });
      } else {
        const { extracted, tried } = await this.readPage(page, result);
        candidates.push(...extracted.links.map((l) => ({ ...l, lastmod: null, via: 'link' as const })));
        result.discovered.link = extracted.links.length;
        for (const feed of feedLinksIn(page.html, page.finalUrl).slice(0, MAX_FEEDS)) {
          candidates.push(...(await this.readFeed(feed, result)));
        }
        await this.storeFetched(companyId, page.finalUrl, page.status, extracted, result, tried);
        // The homepage is always fetched in full: its links and feeds drive discovery.
        await this.recordTarget(companyId, page.finalUrl, 'home', EvidenceSourceType.COMPANY_WEBSITE, null,
          extracted.text.length < MIN_TEXT_CHARS ? CrawlStatus.SKIPPED : CrawlStatus.STORED);
      }
    } catch (err: any) {
      result.skipped.push({ url: startUrl, reason: String(err?.message || err).slice(0, 300) });
    }

    // 2. Sitemaps: from robots.txt, else the conventional location.
    const fromSitemaps = await this.readSitemaps(homeUrl, result);
    candidates.push(...fromSitemaps);

    // 3. Rank everything found; keep the best as crawl targets.
    const ranked = rankCandidates(homeUrl, candidates, MAX_TARGETS);
    await prisma.crawlTarget.updateMany({ where: { companyId, discoveredVia: { not: 'home' } }, data: { priority: 1000 } });
    for (const [priority, c] of ranked.entries()) {
      await prisma.crawlTarget.upsert({
        where: { companyId_url: { companyId, url: c.url } },
        create: { companyId, url: c.url, discoveredVia: c.via, sourceType: c.sourceType, lastmod: c.lastmod, priority },
        update: { discoveredVia: c.via, sourceType: c.sourceType, lastmod: c.lastmod, priority },
      });
    }
    result.targets = ranked.length;

    // 4. Fetch the targets that are due: never fetched, past their next
    //    crawl time, or changed since (by the sitemap's or feed's date).
    const now = new Date();
    const due = (await prisma.crawlTarget.findMany({
      where: { companyId, status: { not: CrawlStatus.GONE }, discoveredVia: { not: 'home' }, priority: { lt: 1000 } },
      orderBy: { priority: 'asc' },
    })).filter((t) => !t.nextCrawlAt || t.nextCrawlAt <= now || (t.lastmod && t.lastFetchedAt && t.lastmod > t.lastFetchedAt));
    result.due = due.length;

    const fetchedIds = new Set<string>();
    for (const target of due.slice(0, Math.max(0, maxPages - 1))) {
      if (result.rateLimited) break;
      fetchedIds.add(target.id);
      await this.fetchTarget(companyId, target, result);
    }

    // 5. Stored pages the sitemaps stopped listing: fetched again when due,
    //    a few per run. A 404 or 410 retires the stored copy; a page that is
    //    still there stays.
    const listed = new Set(fromSitemaps.map((c) => c.url));
    const stored = await prisma.crawlTarget.findMany({
      where: { companyId, status: { in: [CrawlStatus.STORED, CrawlStatus.UNCHANGED] }, priority: { gte: 1000 } },
    });
    const recheck = droppedFromSitemap(stored, listed, result.discovered.sitemapsComplete)
      .filter((t) => !fetchedIds.has(t.id) && (!t.nextCrawlAt || t.nextCrawlAt <= now))
      .slice(0, MAX_RECHECKS);
    for (const target of recheck) {
      if (result.rateLimited) break;
      result.rechecked++;
      await this.fetchTarget(companyId, target, result);
    }

    // Labels depend only on the URL and the stored JSON-LD type; keep earlier
    // pages consistent with the current rules even when not re-fetched.
    for (const doc of await prisma.evidenceDocument.findMany({ where: { companyId, publisher: null }, select: { id: true, url: true, sourceType: true, structuredType: true } })) {
      const sourceType = sourceTypeFor(doc.url, doc.structuredType);
      if (sourceType !== doc.sourceType) await prisma.evidenceDocument.update({ where: { id: doc.id }, data: { sourceType } });
    }

    logger.info(
      `📚 Evidence for ${company.name}: ${result.discovered.sitemap} from sitemaps, ${result.discovered.feed} from feeds, ` +
        `${result.targets} targets (${result.due} due); ${result.stored} stored, ${result.unchanged} unchanged ` +
        `(${result.notModified} not modified), ${result.skipped.length} skipped, ${(result.bytes / 1024).toFixed(0)} KB` +
        (result.rechecked ? `; ${result.rechecked} dropped from the sitemap re-checked` : '') +
        (result.retired ? `; ${result.retired} gone, retired` : '') +
        (result.rendered.tried ? `; rendered ${result.rendered.helped}/${result.rendered.tried} in a browser` : '') +
        (result.rateLimited ? `; paused by the site until ${result.rateLimited.until}` : '') + '.'
    );
    return result;
  }

  /** Fetch one crawl target and record the outcome; never throws. */
  private static async fetchTarget(companyId: string, target: CrawlTarget, result: CollectResult) {
    // Validators only when the last fetch stored the page's text. Not after
    // a failure, and not for a page skipped for too little text: a 304
    // would keep it from ever being rendered. A page whose text comes from
    // JavaScript can change while its HTML does not, so it is never
    // revalidated either.
    const revalidate = !target.rendered && (target.status === CrawlStatus.STORED || target.status === CrawlStatus.UNCHANGED);
    try {
      const page = await fetchPage(target.url, { validators: revalidate ? { etag: target.etag, lastModified: target.lastModified } : undefined });
      result.fetched++;
      result.bytes += page.bytes;
      if (page.notModified) {
        result.unchanged++;
        result.notModified++;
        // Unchanged: the stored copy is current as of now.
        if (target.documentUrl) {
          await prisma.evidenceDocument.updateMany({ where: { companyId, url: target.documentUrl }, data: { fetchedAt: new Date() } });
        }
        await this.finishTarget(target, target.status === CrawlStatus.SKIPPED ? CrawlStatus.SKIPPED : CrawlStatus.UNCHANGED, null, {
          etag: page.etag, lastModified: page.lastModified,
        });
        return;
      }
      if (page.status === 404 || page.status === 410) {
        result.retired += await this.retire(companyId, [target.url, target.documentUrl], `HTTP ${page.status} on ${new Date().toISOString().slice(0, 10)}`);
        await this.finishTarget(target, CrawlStatus.GONE, `HTTP ${page.status}`);
        result.skipped.push({ url: target.url, reason: `HTTP ${page.status}` });
        return;
      }
      if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
      const { extracted, rendered, tried } = await this.readPage(page, result);
      const { status, url } = await this.storeFetched(companyId, page.finalUrl, page.status, extracted, result, tried);
      await this.finishTarget(target, status, null, {
        etag: page.etag, lastModified: page.lastModified,
        documentUrl: status === CrawlStatus.SKIPPED ? null : url,
        rendered,
      });
    } catch (err: any) {
      const reason = String(err?.message || err).slice(0, 300);
      result.skipped.push({ url: target.url, reason });
      if (err instanceof RateLimitedError) {
        // The site asked us to wait: stop for this run, and do not count it
        // against the page; it is due again once the wait is over.
        const until = new Date(Date.now() + err.retryAfterMs);
        result.rateLimited = { until: until.toISOString(), reason };
        await prisma.crawlTarget.update({ where: { id: target.id }, data: { nextCrawlAt: until, lastError: reason } });
        return;
      }
      await this.finishTarget(target, CrawlStatus.FAILED, reason);
    }
  }

  /**
   * Mark stored copies of a page as gone. They stay (signals that quote them
   * keep their source) but leave search, so nothing new is drawn from them.
   */
  private static async retire(companyId: string, urls: Array<string | null>, reason: string): Promise<number> {
    const list = [...new Set(urls.filter((u): u is string => Boolean(u)))];
    if (list.length === 0) return 0;
    const { count } = await prisma.evidenceDocument.updateMany({
      where: { companyId, url: { in: list }, retiredAt: null },
      data: { retiredAt: new Date(), retiredReason: reason },
    });
    return count;
  }

  /**
   * A fetched page's text. When the HTML alone has too little, the page is
   * run in a headless browser (renderer.ts) and the result used if it has
   * more text. `rendered` says which one was used.
   */
  private static async readPage(page: FetchedPage, result: CollectResult): Promise<{ extracted: ReturnType<typeof extractPage>; rendered: boolean; tried: boolean }> {
    const extracted = extractPage(page.html, page.finalUrl);
    if (extracted.text.length >= MIN_TEXT_CHARS || !env.EVIDENCE_RENDER_JS || result.rendered.unavailable || result.rendered.tried >= MAX_RENDERS) {
      return { extracted, rendered: false, tried: false };
    }
    result.rendered.tried++;
    try {
      const out = await withSpan('execute_tool', 'web.render', { 'gen_ai.tool.name': 'web.render' }, () => renderPage(page.finalUrl, page.html));
      result.bytes += out.bytes;
      const after = extractPage(out.html, page.finalUrl);
      if (after.text.length > extracted.text.length) {
        result.rendered.helped++;
        // The date and links can be in either version.
        return { extracted: { ...after, publishedAt: after.publishedAt ?? extracted.publishedAt, links: [...extracted.links, ...after.links] }, rendered: true, tried: true };
      }
    } catch (err: any) {
      const reason = String(err?.message || err).split('\n')[0].slice(0, 200);
      // No browser here (not installed, cannot launch): stop trying this run.
      if (err instanceof RenderUnavailableError) result.rendered.unavailable = reason;
      else result.skipped.push({ url: page.finalUrl, reason: `render: ${reason}` });
    }
    return { extracted, rendered: false, tried: true };
  }

  /** Store a fetched page if it has enough text; returns the target status. */
  private static async storeFetched(
    companyId: string, url: string, httpStatus: number,
    extracted: ReturnType<typeof extractPage>, result: CollectResult, renderTried = false
  ): Promise<{ status: CrawlStatus; url: string }> {
    // Stored under the page's canonical URL when that is trustworthy, so
    // copies of one page (tracking parameters, mirrors) are one document.
    url = acceptCanonical(url, extracted.canonicalUrl);
    if (extracted.text.length < MIN_TEXT_CHARS) {
      const why = renderTried ? 'navigation only, even with its scripts run' : 'navigation only, or rendered by JavaScript we did not run';
      result.skipped.push({ url, reason: `only ${extracted.text.length} characters of text (${why})` });
      return { status: CrawlStatus.SKIPPED, url };
    }
    const outcome = await this.storeDocument(companyId, url, httpStatus, extracted);
    if (outcome.changed) {
      result.stored++;
      result.chunks += outcome.chunks;
      return { status: CrawlStatus.STORED, url };
    }
    result.unchanged++;
    return { status: CrawlStatus.UNCHANGED, url };
  }

  /** Record a fetch outcome and schedule the next one. */
  private static async finishTarget(
    target: { id: string; sourceType: EvidenceSourceType; lastmod: Date | null; failures: number },
    status: CrawlStatus, error: string | null,
    seen: { etag?: string | null; lastModified?: string | null; documentUrl?: string | null; rendered?: boolean } = {}
  ) {
    const failures = status === CrawlStatus.FAILED ? target.failures + 1 : 0;
    const now = new Date();
    await prisma.crawlTarget.update({
      where: { id: target.id },
      data: {
        status,
        failures,
        lastError: error,
        lastFetchedAt: now,
        nextCrawlAt: status === CrawlStatus.GONE ? null : new Date(now.getTime() + recrawlAfterMs(target.sourceType, target.lastmod, failures, now)),
        // A failed fetch keeps the last validators; anything else replaces them.
        ...(status === CrawlStatus.FAILED ? {} : { etag: seen.etag ?? null, lastModified: seen.lastModified ?? null }),
        ...(seen.documentUrl !== undefined ? { documentUrl: seen.documentUrl } : {}),
        ...(seen.rendered !== undefined ? { rendered: seen.rendered } : {}),
        ...(status === CrawlStatus.GONE ? { etag: null, lastModified: null } : {}),
      },
    });
  }

  private static async recordTarget(companyId: string, url: string, via: string, sourceType: EvidenceSourceType, lastmod: Date | null, status: CrawlStatus) {
    const now = new Date();
    const data = { discoveredVia: via, sourceType, lastmod, status, priority: 0, lastFetchedAt: now, failures: 0, lastError: null,
      nextCrawlAt: new Date(now.getTime() + recrawlAfterMs(sourceType, lastmod, 0, now)) };
    await prisma.crawlTarget.upsert({ where: { companyId_url: { companyId, url } }, create: { companyId, url, ...data }, update: data });
  }

  /** Items of one RSS/Atom feed; failures are recorded, never thrown. */
  private static async readFeed(feedUrl: string, result: CollectResult): Promise<Candidate[]> {
    try {
      const feed = await fetchPage(feedUrl, { accept: 'xml' });
      if (feed.status >= 400) throw new Error(`HTTP ${feed.status}`);
      result.discovered.feeds++;
      result.bytes += feed.bytes;
      if (feed.truncated) result.discovered.truncatedFiles++;
      const items = parseFeed(feed.html, feed.finalUrl);
      result.discovered.feed += items.length;
      return items;
    } catch (err: any) {
      result.skipped.push({ url: feedUrl, reason: `feed: ${String(err?.message || err).slice(0, 200)}` });
      return [];
    }
  }

  /**
   * Pages listed in the site's sitemaps. A sitemap index is followed to its
   * most relevant children, within MAX_SITEMAP_FILES files in all.
   */
  private static async readSitemaps(homeUrl: string, result: CollectResult): Promise<Candidate[]> {
    let queue: string[];
    try {
      const robots = await robotsForUrl(homeUrl);
      queue = robots.sitemaps?.length ? [...robots.sitemaps] : [new URL('/sitemap.xml', homeUrl).toString()];
    } catch {
      return [];
    }
    const found: Candidate[] = [];
    const read = new Set<string>();
    // Complete only if every file was read, whole, without error or cut.
    let complete = true;
    while (queue.length > 0 && read.size < MAX_SITEMAP_FILES && found.length < MAX_SITEMAP_ENTRIES) {
      const url = queue.shift()!;
      if (read.has(url)) continue;
      read.add(url);
      try {
        if (/\.gz$/i.test(new URL(url).pathname)) throw new Error('compressed sitemaps are not read');
        const doc = await fetchPage(url, { accept: 'xml' });
        if (doc.status >= 400) throw new Error(`HTTP ${doc.status}`);
        result.discovered.sitemapFiles++;
        result.bytes += doc.bytes;
        if (doc.truncated) {
          result.discovered.truncatedFiles++;
          complete = false;
        }
        const parsed = parseSitemap(doc.html);
        if (parsed.kind === 'unknown') complete = false;
        if (parsed.kind === 'index') {
          // Relevant children first, ahead of sitemaps robots.txt listed later.
          queue = [...rankChildSitemaps(parsed.entries).map((e) => e.url), ...queue];
        } else {
          const all = dropUninformativeDates(parsed.entries);
          const entries = all.slice(0, MAX_SITEMAP_ENTRIES - found.length);
          if (entries.length < all.length) complete = false;
          found.push(...entries.map((e) => ({ url: e.url, text: '', lastmod: e.lastmod, via: 'sitemap' as const })));
        }
      } catch (err: any) {
        result.skipped.push({ url, reason: `sitemap: ${String(err?.message || err).slice(0, 200)}` });
        complete = false;
      }
    }
    // Files left unread (over the budget) leave pages we never saw.
    if ([...queue].some((u) => !read.has(u))) complete = false;
    result.discovered.sitemapsComplete = complete && found.length > 0;
    result.discovered.sitemap = found.length;
    return found;
  }

  /**
   * News about the company beyond its own site (crawl step 5). A provider
   * proposes article URLs; each new one is fetched like any page (robots.txt,
   * address checks, limits), kept only if it is about this company
   * (newsRelevance.ts), and stored as NEWS with its publisher. Articles
   * already stored or already rejected are not fetched again.
   */
  static async collectCompanyNews(companyId: string, maxFetches = MAX_NEWS_FETCHES, options: { force?: boolean } = {}): Promise<NewsResult> {
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new Error(`Company not found: ${companyId}`);
    const provider = newsProvider();
    const result: NewsResult = { companyId, provider: provider?.name ?? 'none', hits: 0, known: 0, fetched: 0, stored: 0, unchanged: 0, offTopic: 0, chunks: 0, skipped: [] };
    if (!provider) return { ...result, unavailable: 'news search is turned off (NEWS_SEARCH_PROVIDER=none)' };
    if (!options.force && company.newsCheckedAt && Date.now() - company.newsCheckedAt.getTime() < NEWS_REFRESH_DAYS * 86400000) {
      return { ...result, unavailable: `searched ${company.newsCheckedAt.toISOString().slice(0, 10)}; next search after ${NEWS_REFRESH_DAYS} days` };
    }

    const domain = bareDomain(company.domain ?? company.website);
    let hits;
    try {
      hits = await withSpan('execute_tool', 'news.search', { 'gen_ai.tool.name': 'news.search', 'leadflow.provider': provider.name }, async (span) => {
        const found = await provider.search({ companyName: company.name, domain, days: NEWS_DAYS, limit: NEWS_HITS });
        span.setAttribute('leadflow.hits', found.length);
        return found;
      });
    } catch (err: any) {
      if (err instanceof NewsSearchUnavailableError) return { ...result, unavailable: err.message };
      throw err;
    }
    result.hits = hits.length;
    await prisma.company.update({ where: { id: companyId }, data: { newsCheckedAt: new Date() } });
    const seen = new Set((await prisma.crawlTarget.findMany({ where: { companyId, url: { in: hits.map((h) => h.url) } }, select: { url: true } })).map((t) => t.url));
    const fresh = hits.filter((h) => !seen.has(h.url) && !(domain && bareDomain(h.url)?.endsWith(domain)));
    result.known = hits.length - fresh.length;

    await this.storeExternalArticles(company, domain, fresh.slice(0, maxFetches), result);
    logger.info(`📰 News for ${company.name} via ${provider.name}: ${result.hits} hits, ${result.known} known, ${result.stored} stored, ${result.offTopic} off topic, ${result.skipped.length} skipped.`);
    return result;
  }

  /**
   * Fetch third-party articles proposed by a search, keep the ones about this
   * company (newsRelevance.ts) and store them as NEWS with their publisher.
   * Shared by news collection and the research worker's web search.
   */
  static async storeExternalArticles(
    company: { id: string; name: string },
    domain: string | null,
    hits: Array<{ url: string; seenAt: Date | null; publisher: string }>,
    result: Pick<NewsResult, 'fetched' | 'stored' | 'unchanged' | 'offTopic' | 'chunks' | 'skipped'>
  ): Promise<string[]> {
    const companyId = company.id;
    const storedUrls: string[] = [];
    const scratch = { rendered: { tried: MAX_RENDERS, helped: 0 } } as CollectResult; // no browser rendering for news
    for (const hit of hits) {
      const record = (status: CrawlStatus, error: string | null, documentUrl: string | null = null) =>
        prisma.crawlTarget.upsert({
          where: { companyId_url: { companyId, url: hit.url } },
          create: { companyId, url: hit.url, discoveredVia: 'news', sourceType: EvidenceSourceType.NEWS, lastmod: hit.seenAt, status, lastError: error, lastFetchedAt: new Date(), documentUrl },
          update: { status, lastError: error, lastFetchedAt: new Date(), documentUrl },
        });
      try {
        const page = await fetchPage(hit.url);
        result.fetched++;
        if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
        const { extracted } = await this.readPage(page, scratch);
        if (extracted.text.length < MIN_TEXT_CHARS) {
          result.skipped.push({ url: hit.url, reason: `only ${extracted.text.length} characters of text (paywall or script-rendered)` });
          await record(CrawlStatus.SKIPPED, 'too little text');
          continue;
        }
        const verdict = isAboutCompany({ text: extracted.text, title: extracted.title, url: page.finalUrl }, { name: company.name, domain });
        if (!verdict.relevant) {
          result.offTopic++;
          result.skipped.push({ url: hit.url, reason: `not about ${company.name}: ${verdict.reason}` });
          await record(CrawlStatus.SKIPPED, `off topic: ${verdict.reason}`);
          continue;
        }
        const url = acceptCanonical(page.finalUrl, extracted.canonicalUrl);
        const outcome = await this.storeDocument(companyId, url, page.status,
          { ...extracted, publishedAt: extracted.publishedAt ?? hit.seenAt },
          { publisher: bareDomain(url) ?? hit.publisher });
        if (outcome.changed) {
          result.stored++;
          result.chunks += outcome.chunks;
        } else result.unchanged++;
        storedUrls.push(url);
        await record(outcome.changed ? CrawlStatus.STORED : CrawlStatus.UNCHANGED, null, url);
      } catch (err: any) {
        const reason = String(err?.message || err).slice(0, 300);
        result.skipped.push({ url: hit.url, reason });
        await record(CrawlStatus.FAILED, reason);
        if (err instanceof RateLimitedError) continue; // that outlet only
      }
    }
    return storedUrls;
  }

  /** Crawl targets for a company, best first. */
  static async listTargets(companyId: string) {
    return prisma.crawlTarget.findMany({ where: { companyId }, orderBy: [{ priority: 'asc' }, { discoveredAt: 'asc' }] });
  }

  /** Insert or refresh one page; re-chunk only when its text changed. */
  static async storeDocument(
    companyId: string,
    url: string,
    httpStatus: number,
    page: { title: string | null; text: string; publishedAt: Date | null; structured?: StructuredData | null },
    /** Third-party news: the outlet, and the label to keep (not derived from the URL). */
    news?: { publisher: string }
  ): Promise<{ changed: boolean; chunks: number; documentId: string }> {
    const structuredType = page.structured?.type ?? null;
    const sourceType = news ? EvidenceSourceType.NEWS : sourceTypeFor(url, structuredType);
    // A page that answers again is no longer gone.
    const current = { retiredAt: null, retiredReason: null, structuredType, modifiedAt: page.structured?.dateModified ?? null };
    const contentHash = crypto.createHash('sha256').update(page.text).digest('hex');
    const existing = await prisma.evidenceDocument.findUnique({ where: { companyId_url: { companyId, url } } });
    if (existing && existing.contentHash === contentHash) {
      await prisma.evidenceDocument.update({
        where: { id: existing.id },
        data: { fetchedAt: new Date(), httpStatus, sourceType, publisher: news?.publisher ?? null, title: page.title, publishedAt: page.publishedAt, ...current },
      });
      return { changed: false, chunks: 0, documentId: existing.id };
    }

    const chunks = chunkText(page.text);
    const data = {
      title: page.title,
      sourceType,
      publisher: news?.publisher ?? null,
      ...current,
      text: page.text,
      contentHash,
      publishedAt: page.publishedAt,
      fetchedAt: new Date(),
      httpStatus,
    };
    const documentId = await prisma.$transaction(async (tx) => {
      const doc = existing
        ? await tx.evidenceDocument.update({ where: { id: existing.id }, data })
        : await tx.evidenceDocument.create({ data: { companyId, url, ...data } });
      await tx.evidenceChunk.deleteMany({ where: { documentId: doc.id } });
      await tx.evidenceChunk.createMany({
        data: chunks.map((c) => ({ documentId: doc.id, companyId, ordinal: c.ordinal, text: c.text, charStart: c.charStart, charEnd: c.charEnd })),
      });
      return doc.id;
    });
    return { changed: true, chunks: chunks.length, documentId };
  }

  /**
   * Embed a company's live passages that have no vector yet, each with its
   * context header (retrieval.ts). At most `limit` per call, so a large store
   * is indexed over several runs. Returns how many were embedded.
   */
  static async indexChunks(companyId: string, limit = 400): Promise<number> {
    const pending = await prisma.evidenceChunk.findMany({
      where: { companyId, embeddedAt: null, document: { retiredAt: null } },
      select: {
        id: true, text: true,
        document: { select: { url: true, title: true, sourceType: true, publisher: true, publishedAt: true, company: { select: { name: true } } } },
      },
      orderBy: { document: { fetchedAt: 'desc' } },
      take: limit,
    });
    if (pending.length === 0) return 0;
    const headers = pending.map((c) => contextHeader({ ...c.document, companyName: c.document.company.name }));
    const vectors = await embed('embedding.index', pending.map((c, i) => `${headers[i]}\n\n${c.text}`), 'document');
    const now = new Date();
    await prisma.$transaction(pending.map((c, i) => prisma.evidenceChunk.update({
      where: { id: c.id },
      data: { contextHeader: headers[i], embedding: vectors[i], embeddingModel: EMBEDDING_MODEL, embeddedAt: now },
    })));
    return pending.length;
  }

  /**
   * Hybrid retrieval over a company's live passages for several topics at
   * once: keyword ranking (Postgres full text, on `keywords`) and semantic
   * ranking (embeddings, on `meaning`), fused per topic with reciprocal rank
   * fusion. One embedding call covers all topics. If embeddings are
   * unavailable, falls back to keyword ranking and says so; inside the queued
   * pipeline an outage defers the run instead.
   */
  static async hybridSearch(companyId: string, topics: Array<{ keywords: string; meaning: string }>, perTopic = 3) {
    let mode: 'hybrid' | 'keyword' = 'hybrid';
    let note: string | undefined;
    let queryVectors: number[][] = [];
    let passages: Array<{ id: string; embedding: number[] }> = [];
    try {
      await this.indexChunks(companyId);
      queryVectors = await embed('embedding.query', topics.map((t) => t.meaning), 'query');
      passages = await prisma.evidenceChunk.findMany({
        where: { companyId, embeddedAt: { not: null }, document: { retiredAt: null } },
        select: { id: true, embedding: true },
      });
    } catch (err: any) {
      throwIfDependencyDown(err, 'Embedding model');
      mode = 'keyword';
      note = `semantic search unavailable (${String(err?.message || err).slice(0, 120)}); keyword ranking only`;
    }

    const keywordHits = await Promise.all(topics.map((t) => this.search(companyId, t.keywords, 20)));
    const recency = new Map<string, number>();
    for (const hit of keywordHits.flat()) recency.set(hit.chunkId, hit.publishedAt?.getTime() ?? 0);

    const chosen = new Map<string, { score: number; topic: number }>();
    topics.forEach((_, i) => {
      const rankings = [keywordHits[i].map((h) => h.chunkId)];
      if (mode === 'hybrid') rankings.push(nearest(queryVectors[i], passages, 20));
      for (const { id, score } of fuseRankings(rankings, recency).slice(0, perTopic)) {
        const seen = chosen.get(id);
        if (!seen || score > seen.score) chosen.set(id, { score, topic: i });
      }
    });

    const rows = await prisma.evidenceChunk.findMany({
      where: { id: { in: [...chosen.keys()] } },
      select: {
        id: true, text: true, charStart: true, charEnd: true,
        document: { select: { id: true, url: true, title: true, sourceType: true, publisher: true, publishedAt: true, fetchedAt: true } },
      },
    });
    const hits = rows.map((r) => ({
      chunkId: r.id, text: r.text, charStart: r.charStart, charEnd: r.charEnd,
      documentId: r.document.id, url: r.document.url, title: r.document.title, sourceType: r.document.sourceType as string,
      publisher: r.document.publisher, publishedAt: r.document.publishedAt, fetchedAt: r.document.fetchedAt,
      rank: chosen.get(r.id)!.score, topic: chosen.get(r.id)!.topic,
    }));
    return { mode, note, hits, embeddedPassages: passages.length };
  }

  /**
   * Full-text search over a company's evidence, best match first. Words are
   * OR-ed, so a chunk matching some of the query still ranks.
   */
  static async search(companyId: string, query: string, limit = 8) {
    const terms = [...new Set((query.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []).slice(0, 20))];
    if (terms.length === 0) return [];
    const tsquery = terms.join(' | ');
    return prisma.$queryRaw<
      Array<{ chunkId: string; text: string; charStart: number; charEnd: number; documentId: string; url: string; title: string | null; sourceType: string; publisher: string | null; publishedAt: Date | null; fetchedAt: Date; rank: number }>
    >`
      SELECT c.id AS "chunkId", c.text, c."charStart", c."charEnd", d.id AS "documentId", d.url, d.title,
             d."sourceType"::text AS "sourceType", d.publisher, d."publishedAt", d."fetchedAt",
             ts_rank_cd(to_tsvector('english', c.text), q) AS rank
      FROM evidence_chunks c
      JOIN evidence_documents d ON d.id = c."documentId",
           to_tsquery('english', ${tsquery}) AS q
      WHERE c."companyId" = ${companyId} AND d."retiredAt" IS NULL AND to_tsvector('english', c.text) @@ q
      ORDER BY rank DESC
      LIMIT ${Math.min(Math.max(limit, 1), 50)}`;
  }

  /**
   * Share of signals that quote a stored page (G2 target: >= 80%), overall
   * and for signals detected in the last `days` days, plus store size.
   */
  static async coverage(days = 30) {
    const since = new Date(Date.now() - days * 86400000);
    const count = async (where: object) => {
      const rows = await prisma.companySignal.groupBy({ by: ['verification'], where, _count: { id: true } });
      const evidenced = rows.find((r) => r.verification === 'EVIDENCED')?._count.id ?? 0;
      const total = rows.reduce((n, r) => n + r._count.id, 0);
      return { total, evidenced, unverified: total - evidenced, evidencedShare: total === 0 ? null : Number((evidenced / total).toFixed(4)) };
    };
    const [allTime, recent, documents, companiesWithEvidence] = await Promise.all([
      count({}),
      count({ detectedAt: { gte: since } }),
      prisma.evidenceDocument.count(),
      prisma.evidenceDocument.groupBy({ by: ['companyId'] }).then((r) => r.length),
    ]);
    return { target: 0.8, windowDays: days, allTime, recent, documents, companiesWithEvidence };
  }

  static async listDocuments(companyId: string) {
    return prisma.evidenceDocument.findMany({
      where: { companyId },
      select: { id: true, url: true, title: true, sourceType: true, structuredType: true, publisher: true, publishedAt: true, modifiedAt: true, fetchedAt: true, httpStatus: true, retiredAt: true, retiredReason: true, _count: { select: { chunks: true } } },
      orderBy: { fetchedAt: 'desc' },
    });
  }
}
