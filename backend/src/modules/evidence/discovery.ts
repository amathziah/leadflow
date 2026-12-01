import { EvidenceSourceType } from '@prisma/client';
import { decodeEntities } from './htmlText.js';

/**
 * Page discovery (crawl step 1): the lists a site publishes about itself.
 *
 * Sitemaps and RSS/Atom feeds name a site's pages directly, often with dates,
 * so recent press releases are found without following links. Following the
 * homepage's links stays as the fallback. All parsing here is pure and
 * dependency-free; the XML is untrusted and only read, never evaluated.
 */

/** Pages most likely to hold evidence, best first. Shared with evidenceService. */
export const PAGE_KEYWORDS: Array<[RegExp, EvidenceSourceType]> = [
  [/\b(press|newsroom|press-releases?)\b/i, EvidenceSourceType.PRESS_RELEASE],
  [/\b(news|blog|updates|announcements?)\b/i, EvidenceSourceType.NEWS],
  [/\b(about|company|who-we-are|leadership|team|investors?|customers?)\b/i, EvidenceSourceType.COMPANY_WEBSITE],
  [/\b(careers?|jobs|join-us|hiring|work-with-us)\b/i, EvidenceSourceType.JOB_POSTING],
];
const NEWS_CATEGORY = 1;
/** Paths that never hold company news: legal, listings of authors or tags, search, account pages. */
const NOISE = /\/(legal|privacy|terms|cookies?|authors?|tags?|categor(y|ies)|search|login|sign-?(in|up)|help|support|docs|page\/\d+)(\/|$)/i;
const NON_HTML = /\.(pdf|jpe?g|png|gif|svg|webp|zip|mp4|mp3|docx?|xlsx?|pptx?|xml|gz|md|txt|json|csv)$/i;

export type DiscoveredVia = 'feed' | 'sitemap' | 'link';

export interface Candidate {
  url: string;
  /** Link text or item title, used for keyword matching. */
  text: string;
  /** When the sitemap or feed says the page last changed or was published. */
  lastmod: Date | null;
  via: DiscoveredVia;
}

export interface RankedCandidate extends Candidate {
  sourceType: EvidenceSourceType;
}

/** A date from a sitemap or feed; null when missing, unparseable or in the future. */
export const parseFeedDate = (value: string | null | undefined, now = new Date()): Date | null => {
  if (!value) return null;
  const d = new Date(value.trim());
  if (Number.isNaN(d.getTime()) || d.getTime() > now.getTime() + 86400000 || d.getFullYear() < 1995) return null;
  return d;
};

/** Text of an XML element's content: CDATA unwrapped, tags removed, entities decoded. */
const xmlText = (value: string | undefined) =>
  value === undefined
    ? undefined
    : decodeEntities(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')).trim();

const tag = (block: string, name: string) => xmlText(block.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i'))?.[1]);

const blocks = (xml: string, name: string) =>
  [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'gi'))].map((m) => m[1]);

export interface ParsedSitemap {
  /** A sitemap index lists other sitemaps; a urlset lists pages. */
  kind: 'index' | 'urlset' | 'unknown';
  entries: Array<{ url: string; lastmod: Date | null }>;
}

/**
 * Many sitemaps stamp every page with the build date. When most entries of a
 * file share one day, the dates say nothing about the pages; drop them so
 * they cannot outrank genuinely dated ones.
 */
export const dropUninformativeDates = (entries: ParsedSitemap['entries']): ParsedSitemap['entries'] => {
  const dated = entries.filter((e) => e.lastmod);
  if (dated.length < 10) return entries;
  const perDay = new Map<string, number>();
  for (const e of dated) {
    const day = e.lastmod!.toISOString().slice(0, 10);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  const [day, count] = [...perDay].sort((a, b) => b[1] - a[1])[0];
  if (count / dated.length <= 0.5) return entries;
  return entries.map((e) => (e.lastmod?.toISOString().slice(0, 10) === day ? { ...e, lastmod: null } : e));
};

export const parseSitemap = (xml: string, now = new Date()): ParsedSitemap => {
  const kind = /<(?:\w+:)?sitemapindex\b/i.test(xml) ? 'index' : /<(?:\w+:)?urlset\b/i.test(xml) ? 'urlset' : 'unknown';
  if (kind === 'unknown') return { kind, entries: [] };
  const entries = blocks(xml, kind === 'index' ? 'sitemap' : 'url').flatMap((b) => {
    const loc = tag(b, 'loc');
    if (!loc || !/^https?:\/\//i.test(loc)) return [];
    return [{ url: loc, lastmod: parseFeedDate(tag(b, 'lastmod'), now) }];
  });
  return { kind, entries };
};

/** Items of an RSS 2.0 or Atom feed. */
export const parseFeed = (xml: string, baseUrl: string, now = new Date()): Candidate[] => {
  const items: Candidate[] = [];
  const add = (href: string | undefined, title: string | undefined, date: string | undefined) => {
    if (!href) return;
    try {
      const url = new URL(href, baseUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      items.push({ url: url.toString(), text: title ?? '', lastmod: parseFeedDate(date, now), via: 'feed' });
    } catch {
      /* unparseable link */
    }
  };
  for (const item of blocks(xml, 'item')) {
    add(tag(item, 'link') || tag(item, 'guid'), tag(item, 'title'), tag(item, 'pubDate') ?? tag(item, 'date'));
  }
  for (const entry of blocks(xml, 'entry')) {
    const links = [...entry.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1]);
    const alternate = links.find((a) => !/\brel\s*=/i.test(a) || /\brel\s*=\s*["']alternate["']/i.test(a)) ?? links[0];
    const href = alternate?.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    add(href ? decodeEntities(href) : undefined, tag(entry, 'title'), tag(entry, 'published') ?? tag(entry, 'updated'));
  }
  return items;
};

/** RSS/Atom feeds a page advertises with <link rel="alternate">. */
export const feedLinksIn = (html: string, baseUrl: string): string[] => {
  const found = new Set<string>();
  for (const m of html.matchAll(/<link\b([^>]*)>/gi)) {
    const a = m[1];
    if (!/\brel\s*=\s*["']?alternate/i.test(a) || !/\btype\s*=\s*["']?application\/(rss|atom)\+xml/i.test(a)) continue;
    const href = a.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    try {
      found.add(new URL(decodeEntities(href), baseUrl).toString());
    } catch {
      /* unparseable href */
    }
  }
  return [...found];
};

/**
 * Order a sitemap index's children: sitemaps named for news, press, blog,
 * careers or company pages first, most recently changed first within that.
 */
export const rankChildSitemaps = (entries: ParsedSitemap['entries']) => {
  const relevant = /(news|press|blog|post|article|career|job|about|company|page)/i;
  return [...entries].sort(
    (a, b) =>
      Number(relevant.test(b.url)) - Number(relevant.test(a.url)) ||
      (b.lastmod?.getTime() ?? 0) - (a.lastmod?.getTime() ?? 0)
  );
};

/**
 * A leading locale segment ("/de/", "/en-gb/"), or null. Sites like
 * stripe.com list every page once per locale; these are one page.
 * Heuristic: any two-letter first segment, with an optional region.
 */
export const localeOf = (pathname: string): string | null =>
  pathname.match(/^\/([a-z]{2}(?:[-_][a-z]{2,4})?)(?=\/|$)/i)?.[1].toLowerCase() ?? null;
const withoutLocale = (pathname: string) => (localeOf(pathname) ? pathname.replace(/^\/[^/]+/, '') || '/' : pathname);

/**
 * Which PAGE_KEYWORDS category a page belongs to, or -1. A whole path
 * segment must match: "/press/…" or "/blog/…" anywhere, "/about" or
 * "/careers" as the first segment. Loose matching let "/investor-database"
 * and "/industries/media-…" in. Link text counts only when it is a short
 * navigation label ("About", "Newsroom"); feed items are news by default.
 */
export const categoryOf = (pathname: string, text: string, via: DiscoveredVia): number => {
  const segments = withoutLocale(pathname).toLowerCase().split('/').filter(Boolean);
  if (segments.some((s) => /^(press|newsroom|press-releases?|media-releases?)$/.test(s))) return 0;
  if (segments.some((s) => /^(news|blog|updates|announcements?|stories)$/.test(s))) return 1;
  if (/^(about(-us)?|company|who-we-are|leadership|team|investors?|customers?|our-story)$/.test(segments[0] ?? '')) return 2;
  if (/^(careers?|jobs|join-us|hiring|work-with-us)$/.test(segments[0] ?? '')) return 3;
  const label = text.trim();
  if (via === 'link' && label && label.split(/\s+/).length <= 3) {
    const byLabel = PAGE_KEYWORDS.findIndex(([pattern]) => pattern.test(label));
    if (byLabel !== -1) return byLabel;
  }
  return via === 'feed' ? NEWS_CATEGORY : -1;
};

const sameSite = (a: URL, b: URL) => a.hostname.replace(/^www\./, '') === b.hostname.replace(/^www\./, '');

/**
 * Choose up to `limit` same-site pages worth fetching, from every source.
 * Category by keyword (press, news, about, careers); feed items count as news
 * when their URL says nothing. Within a category: most recently changed first,
 * then shallowest. Categories take turns, so ten press releases cannot crowd
 * out the About and Careers pages.
 */
export const rankCandidates = (homeUrl: string, candidates: Candidate[], limit: number): RankedCandidate[] => {
  const home = new URL(homeUrl);
  const homeLocale = localeOf(home.pathname);
  const host = (u: URL) => u.hostname.replace(/^www\./, '');
  const keyOf = (u: URL) => `${host(u)}${withoutLocale(u.pathname).replace(/\/$/, '')}`;
  const viaOrder: Record<DiscoveredVia, number> = { feed: 0, sitemap: 1, link: 2 };
  // Preferred copy of a page: the homepage's locale, then no locale, then
  // any other; then feeds over sitemaps over links.
  const preference = (u: URL, via: DiscoveredVia) => {
    const locale = localeOf(u.pathname);
    return (locale === homeLocale ? 0 : locale === null ? 1 : 2) * 10 + viaOrder[via];
  };
  const groups = new Map<string, { best: Candidate & { u: URL }; rank: number; lastmod: Date | null }>();
  for (const c of candidates) {
    let url: URL;
    try {
      url = new URL(c.url);
    } catch {
      continue;
    }
    if (!sameSite(url, home) || NON_HTML.test(url.pathname) || NOISE.test(withoutLocale(url.pathname))) continue;
    url.search = '';
    url.hash = '';
    const key = keyOf(url);
    if (key === keyOf(home)) continue;
    const rank = preference(url, c.via);
    const g = groups.get(key);
    // The newest date any copy carries (a link has none; the sitemap does).
    const lastmod = [g?.lastmod, c.lastmod].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    if (!g || rank < g.rank) groups.set(key, { best: { ...c, u: url, text: c.text || g?.best.text || '' }, rank, lastmod });
    else groups.set(key, { ...g, lastmod, best: { ...g.best, text: g.best.text || c.text } });
  }

  const scored: Array<RankedCandidate & { category: number; depth: number }> = [];
  for (const { best, lastmod } of groups.values()) {
    const url = best.u;
    const category = categoryOf(url.pathname, best.text, best.via);
    if (category === -1) continue;
    scored.push({
      url: url.toString(), text: best.text, via: best.via, lastmod,
      sourceType: PAGE_KEYWORDS[category][1], category, depth: withoutLocale(url.pathname).split('/').filter(Boolean).length,
    });
  }
  const byCategory = PAGE_KEYWORDS.map((_, i) =>
    scored
      .filter((s) => s.category === i)
      .sort((a, b) => (b.lastmod?.getTime() ?? 0) - (a.lastmod?.getTime() ?? 0) || a.depth - b.depth)
  );
  const picked: RankedCandidate[] = [];
  for (let round = 0; picked.length < limit && byCategory.some((list) => list.length > round); round++) {
    for (const list of byCategory) {
      if (list[round] && picked.length < limit) {
        const { category: _c, depth: _d, ...rest } = list[round];
        picked.push(rest);
      }
    }
  }
  return picked;
};

/** How long until a page should be fetched again. */
export const recrawlAfterMs = (sourceType: EvidenceSourceType, lastmod: Date | null, failures: number, now = new Date()) => {
  const day = 86400000;
  // A dated article older than a month rarely changes; listings and fresh posts do.
  const base =
    lastmod && now.getTime() - lastmod.getTime() > 30 * day
      ? 30 * day
      : sourceType === EvidenceSourceType.PRESS_RELEASE || sourceType === EvidenceSourceType.NEWS
        ? 1 * day
        : sourceType === EvidenceSourceType.JOB_POSTING
          ? 7 * day
          : 30 * day;
  return Math.min(30 * day, base * 2 ** Math.min(failures, 5));
};

/**
 * The URL to store a page under: its canonical URL when that is trustworthy,
 * else the URL it was fetched from. Copies of one page (tracking parameters,
 * trailing slashes, locale mirrors that point home) become one document.
 * Trusted only on the same host, and never when an inner page names the
 * homepage, a common misconfiguration that would merge every page into one.
 */
export const acceptCanonical = (fetchedUrl: string, canonical: string | null): string => {
  if (!canonical) return fetchedUrl;
  try {
    const from = new URL(fetchedUrl);
    const to = new URL(canonical);
    if (to.protocol !== 'http:' && to.protocol !== 'https:') return fetchedUrl;
    if (to.host.replace(/^www\./, '') !== from.host.replace(/^www\./, '')) return fetchedUrl;
    const isHome = (u: URL) => u.pathname === '/' || u.pathname === '';
    if (isHome(to) && !isHome(from)) return fetchedUrl;
    to.hash = '';
    return to.toString();
  } catch {
    return fetchedUrl;
  }
};

/** schema.org types that say what kind of page this is. */
const STRUCTURED_SOURCE: Record<string, EvidenceSourceType> = {
  JobPosting: EvidenceSourceType.JOB_POSTING,
  PressRelease: EvidenceSourceType.PRESS_RELEASE,
  NewsArticle: EvidenceSourceType.NEWS,
  BlogPosting: EvidenceSourceType.NEWS,
  Article: EvidenceSourceType.NEWS,
  Report: EvidenceSourceType.NEWS,
  TechArticle: EvidenceSourceType.NEWS,
};

/**
 * A page's label: from its URL section ("/press/", "/blog/", "/careers"),
 * which sites keep deliberately; where the URL names no section, from the
 * page's JSON-LD type. A JobPosting is a job posting wherever it lives.
 */
export const sourceTypeOf = (url: string, structuredType?: string | null): EvidenceSourceType => {
  if (structuredType === 'JobPosting') return EvidenceSourceType.JOB_POSTING;
  const path = new URL(url).pathname.replace(/[_/]+/g, ' ');
  const byUrl = PAGE_KEYWORDS.find(([pattern]) => pattern.test(path))?.[1];
  return byUrl ?? (structuredType ? STRUCTURED_SOURCE[structuredType] : undefined) ?? EvidenceSourceType.COMPANY_WEBSITE;
};

/**
 * Stored pages the sitemaps no longer list, to re-check. Only meaningful when
 * every sitemap file was read in full: a page missing from a file we cut or
 * never opened is not missing. Dropping out of a sitemap does not prove a
 * page is gone (sitemaps rotate), so these are fetched again, not removed.
 */
export const droppedFromSitemap = <T extends { url: string; discoveredVia: string; documentUrl: string | null }>(
  targets: T[],
  listed: Set<string>,
  sitemapsComplete: boolean
): T[] => (sitemapsComplete ? targets.filter((t) => t.discoveredVia === 'sitemap' && t.documentUrl && !listed.has(t.url)) : []);
