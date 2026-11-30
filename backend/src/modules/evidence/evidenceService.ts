import crypto from 'crypto';
import { EvidenceSourceType } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { chunkText } from './chunker.js';
import { fetchPage } from './fetcher.js';
import { extractPage } from './htmlText.js';

/**
 * Evidence store (G2, piece 1): a company's own web pages, fetched, reduced to
 * readable text, chunked with exact offsets and searchable.
 *
 * Fetched text is untrusted data. It is stored and quoted with its URL; it is
 * never treated as instructions, and nothing here acts on what a page says.
 */

/** Pages most likely to hold evidence, best first. */
const PAGE_KEYWORDS: Array<[RegExp, EvidenceSourceType]> = [
  [/\b(press|newsroom|press-releases?)\b/i, EvidenceSourceType.PRESS_RELEASE],
  [/\b(news|blog|updates|announcements?)\b/i, EvidenceSourceType.NEWS],
  [/\b(about|company|who-we-are|leadership|team|investors?|customers?)\b/i, EvidenceSourceType.COMPANY_WEBSITE],
  [/\b(careers?|jobs|join-us|hiring|work-with-us)\b/i, EvidenceSourceType.JOB_POSTING],
];
const NON_HTML = /\.(pdf|jpe?g|png|gif|svg|webp|zip|mp4|mp3|docx?|xlsx?|pptx?)$/i;
/** Below this, a page is navigation only, or rendered by JavaScript we do not run. */
const MIN_TEXT_CHARS = 200;

export const sourceTypeFor = (url: string): EvidenceSourceType => {
  const path = new URL(url).pathname.replace(/[_/]+/g, ' ');
  return PAGE_KEYWORDS.find(([pattern]) => pattern.test(path))?.[1] ?? EvidenceSourceType.COMPANY_WEBSITE;
};

const sameSite = (a: URL, b: URL) => a.hostname.replace(/^www\./, '') === b.hostname.replace(/^www\./, '');

/** Pick up to `limit` same-site links worth fetching, by keyword priority. */
export const selectEvidenceLinks = (homeUrl: string, links: Array<{ url: string; text: string }>, limit: number) => {
  const home = new URL(homeUrl);
  const seen = new Set<string>([home.origin + home.pathname.replace(/\/$/, '')]);
  const scored: Array<{ url: string; category: number; depth: number }> = [];
  for (const link of links) {
    let url: URL;
    try {
      url = new URL(link.url);
    } catch {
      continue;
    }
    if (!sameSite(url, home) || NON_HTML.test(url.pathname)) continue;
    url.search = '';
    const key = url.origin + url.pathname.replace(/\/$/, '');
    if (seen.has(key)) continue;
    const haystack = `${url.pathname.replace(/[_/-]+/g, ' ')} ${link.text}`;
    const category = PAGE_KEYWORDS.findIndex(([pattern]) => pattern.test(haystack));
    if (category === -1) continue;
    seen.add(key);
    // Shallow pages first within a category: /about beats /blog/2019/some-post.
    scored.push({ url: url.toString(), category, depth: url.pathname.split('/').filter(Boolean).length });
  }
  // Take categories in turn (press, news, about, careers, then round again),
  // so ten newsroom articles cannot crowd out the About and Careers pages.
  const byCategory = PAGE_KEYWORDS.map((_, i) =>
    scored.filter((s) => s.category === i).sort((a, b) => a.depth - b.depth)
  );
  const picked: string[] = [];
  for (let round = 0; picked.length < limit && byCategory.some((list) => list.length > round); round++) {
    for (const list of byCategory) if (list[round] && picked.length < limit) picked.push(list[round].url);
  }
  return picked;
};

export interface CollectResult {
  companyId: string;
  startUrl: string;
  fetched: number;
  stored: number;
  unchanged: number;
  chunks: number;
  skipped: Array<{ url: string; reason: string }>;
}

export class EvidenceService {
  /** Fetch and store a company's homepage and its most relevant linked pages. */
  static async collectCompanyWebsite(companyId: string, maxPages = 8): Promise<CollectResult> {
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new Error(`Company not found: ${companyId}`);
    const startUrl = company.website || (company.domain ? `https://${company.domain}` : null);
    if (!startUrl) throw new Error(`Company ${company.name} has no website or domain to fetch`);

    const result: CollectResult = { companyId, startUrl, fetched: 0, stored: 0, unchanged: 0, chunks: 0, skipped: [] };
    const queue: string[] = [startUrl];
    const done = new Set<string>();

    while (queue.length > 0 && done.size < maxPages) {
      const url = queue.shift()!;
      if (done.has(url)) continue;
      done.add(url);
      try {
        const page = await fetchPage(url);
        result.fetched++;
        if (page.status >= 400) {
          result.skipped.push({ url, reason: `HTTP ${page.status}` });
          continue;
        }
        const extracted = extractPage(page.html, page.finalUrl);
        // Links come from the first page only: one level deep is enough for
        // about/news/careers, and keeps the crawl small and predictable.
        if (url === startUrl) queue.push(...selectEvidenceLinks(page.finalUrl, extracted.links, maxPages - 1));
        if (extracted.text.length < MIN_TEXT_CHARS) {
          result.skipped.push({ url: page.finalUrl, reason: `only ${extracted.text.length} characters of text (navigation only, or rendered by JavaScript)` });
          continue;
        }
        const outcome = await this.storeDocument(companyId, page.finalUrl, page.status, extracted);
        if (outcome.changed) {
          result.stored++;
          result.chunks += outcome.chunks;
        } else {
          result.unchanged++;
        }
      } catch (err: any) {
        result.skipped.push({ url, reason: String(err?.message || err).slice(0, 300) });
      }
    }

    // Labels depend only on the URL; keep earlier pages consistent with the
    // current rules even when this run did not re-fetch them.
    for (const doc of await prisma.evidenceDocument.findMany({ where: { companyId }, select: { id: true, url: true, sourceType: true } })) {
      const sourceType = sourceTypeFor(doc.url);
      if (sourceType !== doc.sourceType) await prisma.evidenceDocument.update({ where: { id: doc.id }, data: { sourceType } });
    }

    logger.info(`📚 Evidence for ${company.name}: ${result.stored} stored, ${result.unchanged} unchanged, ${result.skipped.length} skipped.`);
    return result;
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
