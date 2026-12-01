import crypto from 'crypto';
import { CrawlStatus, EvidenceSourceType } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { chunkText } from './chunker.js';
import { extractPage } from './htmlText.js';
import { dropUninformativeDates, feedLinksIn, PAGE_KEYWORDS, parseFeed, parseSitemap, rankCandidates, rankChildSitemaps, recrawlAfterMs, type Candidate } from './discovery.js';
import { fetchPage, RateLimitedError, robotsForUrl, type FetchedPage } from './fetcher.js';
import { renderPage, RenderUnavailableError } from './renderer.js';
import { env } from '../../config/env.js';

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

export const sourceTypeFor = (url: string): EvidenceSourceType => {
  const path = new URL(url).pathname.replace(/[_/]+/g, ' ');
  return PAGE_KEYWORDS.find(([pattern]) => pattern.test(path))?.[1] ?? EvidenceSourceType.COMPANY_WEBSITE;
};

/** Pick up to `limit` same-site links worth fetching, by keyword priority (homepage links only). */
export const selectEvidenceLinks = (homeUrl: string, links: Array<{ url: string; text: string }>, limit: number) =>
  rankCandidates(homeUrl, links.filter((l) => !NON_HTML.test(l.url)).map((l) => ({ ...l, lastmod: null, via: 'link' as const })), limit).map((c) => c.url);

export interface CollectResult {
  companyId: string;
  startUrl: string;
  /** Where candidate pages came from this run. */
  discovered: { sitemap: number; feed: number; link: number; sitemapFiles: number; feeds: number; truncatedFiles: number };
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
  /** Pages run in a browser because they had too little text without JavaScript. */
  rendered: { tried: number; helped: number; unavailable?: string };
  skipped: Array<{ url: string; reason: string }>;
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
      discovered: { sitemap: 0, feed: 0, link: 0, sitemapFiles: 0, feeds: 0, truncatedFiles: 0 },
      targets: 0, due: 0, fetched: 0, stored: 0, unchanged: 0, notModified: 0, bytes: 0, chunks: 0,
      rendered: { tried: 0, helped: 0 }, skipped: [],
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
    candidates.push(...(await this.readSitemaps(homeUrl, result)));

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

    for (const target of due.slice(0, Math.max(0, maxPages - 1))) {
      if (result.rateLimited) break;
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
          continue;
        }
        if (page.status === 404 || page.status === 410) {
          await this.finishTarget(target, CrawlStatus.GONE, `HTTP ${page.status}`);
          result.skipped.push({ url: target.url, reason: `HTTP ${page.status}` });
          continue;
        }
        if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
        const { extracted, rendered, tried } = await this.readPage(page, result);
        const status = await this.storeFetched(companyId, page.finalUrl, page.status, extracted, result, tried);
        await this.finishTarget(target, status, null, {
          etag: page.etag, lastModified: page.lastModified,
          documentUrl: status === CrawlStatus.SKIPPED ? null : page.finalUrl,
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
          continue;
        }
        await this.finishTarget(target, CrawlStatus.FAILED, reason);
      }
    }

    // Labels depend only on the URL; keep earlier pages consistent with the
    // current rules even when this run did not re-fetch them.
    for (const doc of await prisma.evidenceDocument.findMany({ where: { companyId }, select: { id: true, url: true, sourceType: true } })) {
      const sourceType = sourceTypeFor(doc.url);
      if (sourceType !== doc.sourceType) await prisma.evidenceDocument.update({ where: { id: doc.id }, data: { sourceType } });
    }

    logger.info(
      `📚 Evidence for ${company.name}: ${result.discovered.sitemap} from sitemaps, ${result.discovered.feed} from feeds, ` +
        `${result.targets} targets (${result.due} due); ${result.stored} stored, ${result.unchanged} unchanged ` +
        `(${result.notModified} not modified), ${result.skipped.length} skipped, ${(result.bytes / 1024).toFixed(0)} KB` +
        (result.rendered.tried ? `; rendered ${result.rendered.helped}/${result.rendered.tried} in a browser` : '') +
        (result.rateLimited ? `; paused by the site until ${result.rateLimited.until}` : '') + '.'
    );
    return result;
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
      const out = await renderPage(page.finalUrl, page.html);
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
  ): Promise<CrawlStatus> {
    if (extracted.text.length < MIN_TEXT_CHARS) {
      const why = renderTried ? 'navigation only, even with its scripts run' : 'navigation only, or rendered by JavaScript we did not run';
      result.skipped.push({ url, reason: `only ${extracted.text.length} characters of text (${why})` });
      return CrawlStatus.SKIPPED;
    }
    const outcome = await this.storeDocument(companyId, url, httpStatus, extracted);
    if (outcome.changed) {
      result.stored++;
      result.chunks += outcome.chunks;
      return CrawlStatus.STORED;
    }
    result.unchanged++;
    return CrawlStatus.UNCHANGED;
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
        if (doc.truncated) result.discovered.truncatedFiles++;
        const parsed = parseSitemap(doc.html);
        if (parsed.kind === 'index') {
          // Relevant children first, ahead of sitemaps robots.txt listed later.
          queue = [...rankChildSitemaps(parsed.entries).map((e) => e.url), ...queue];
        } else {
          const entries = dropUninformativeDates(parsed.entries).slice(0, MAX_SITEMAP_ENTRIES - found.length);
          found.push(...entries.map((e) => ({ url: e.url, text: '', lastmod: e.lastmod, via: 'sitemap' as const })));
        }
      } catch (err: any) {
        result.skipped.push({ url, reason: `sitemap: ${String(err?.message || err).slice(0, 200)}` });
      }
    }
    result.discovered.sitemap = found.length;
    return found;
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
    page: { title: string | null; text: string; publishedAt: Date | null }
  ): Promise<{ changed: boolean; chunks: number; documentId: string }> {
    const contentHash = crypto.createHash('sha256').update(page.text).digest('hex');
    const existing = await prisma.evidenceDocument.findUnique({ where: { companyId_url: { companyId, url } } });
    if (existing && existing.contentHash === contentHash) {
      await prisma.evidenceDocument.update({
        where: { id: existing.id },
        data: { fetchedAt: new Date(), httpStatus, sourceType: sourceTypeFor(url), title: page.title },
      });
      return { changed: false, chunks: 0, documentId: existing.id };
    }

    const chunks = chunkText(page.text);
    const data = {
      title: page.title,
      sourceType: sourceTypeFor(url),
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
   * Full-text search over a company's evidence, best match first. Words are
   * OR-ed, so a chunk matching some of the query still ranks.
   */
  static async search(companyId: string, query: string, limit = 8) {
    const terms = [...new Set((query.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []).slice(0, 20))];
    if (terms.length === 0) return [];
    const tsquery = terms.join(' | ');
    return prisma.$queryRaw<
      Array<{ chunkId: string; text: string; charStart: number; charEnd: number; documentId: string; url: string; title: string | null; sourceType: string; publishedAt: Date | null; fetchedAt: Date; rank: number }>
    >`
      SELECT c.id AS "chunkId", c.text, c."charStart", c."charEnd", d.id AS "documentId", d.url, d.title,
             d."sourceType"::text AS "sourceType", d."publishedAt", d."fetchedAt",
             ts_rank_cd(to_tsvector('english', c.text), q) AS rank
      FROM evidence_chunks c
      JOIN evidence_documents d ON d.id = c."documentId",
           to_tsquery('english', ${tsquery}) AS q
      WHERE c."companyId" = ${companyId} AND to_tsvector('english', c.text) @@ q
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
      select: { id: true, url: true, title: true, sourceType: true, publishedAt: true, fetchedAt: true, httpStatus: true, _count: { select: { chunks: true } } },
      orderBy: { fetchedAt: 'desc' },
    });
  }
}
