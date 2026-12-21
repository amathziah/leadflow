/**
 * Readable text from an HTML page, with its title, publish date and links.
 *
 * Deliberately small and dependency-free: it does not run scripts or build a
 * DOM, so a hostile page cannot execute anything here. Pages that render all
 * of their content with JavaScript yield little text; that is reported, not
 * worked around. Fetched text is untrusted data and is only ever stored and
 * quoted, never followed as instructions.
 */

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™',
};

export const decodeEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });

/** Elements whose content is never page text. */
const DROP_ELEMENTS = ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'canvas', 'head'];
/** Page furniture: repeated on every page and rarely evidence. */
const CHROME_ELEMENTS = ['nav', 'footer', 'header', 'aside', 'form'];
/** Elements that end a line of text. */
const BLOCK_TAGS =
  'p|div|section|article|main|li|ul|ol|tr|table|h[1-6]|br|hr|blockquote|pre|dd|dt|figcaption|address';

const stripElements = (html: string, tags: string[]) =>
  tags.reduce((acc, tag) => acc.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' '), html);

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '') : null;
};

/** The first meta tag whose property or name matches, e.g. article:published_time. */
const metaContent = (html: string, keys: string[]): string | null => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = (attr(tag, 'property') ?? attr(tag, 'name') ?? attr(tag, 'itemprop') ?? '').toLowerCase();
    if (keys.includes(key)) {
      const content = attr(tag, 'content');
      if (content) return content.trim();
    }
  }
  return null;
};

const parseDate = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const d = new Date(value);
  // Reject nonsense and dates in the future (beyond a day of clock skew).
  return Number.isNaN(d.getTime()) || d.getTime() > Date.now() + 86400000 || d.getFullYear() < 1995 ? null : d;
};

/** What the page says about itself in JSON-LD (schema.org), for its main item. */
export interface StructuredData {
  /** schema.org type of the page's main item, e.g. NewsArticle, BlogPosting, JobPosting. */
  type: string;
  headline: string | null;
  datePublished: Date | null;
  dateModified: Date | null;
}

/** Item types that describe a page's own content, most specific first. */
const MAIN_TYPES = ['JobPosting', 'NewsArticle', 'PressRelease', 'BlogPosting', 'Report', 'TechArticle', 'Article', 'AboutPage', 'WebPage'];

const typesOf = (node: any): string[] => (Array.isArray(node?.['@type']) ? node['@type'] : [node?.['@type']]).filter((t: unknown): t is string => typeof t === 'string');

/**
 * The page's main JSON-LD item. Blocks are parsed, `@graph` and arrays are
 * flattened one level, and nested items (an index page's list of articles)
 * are not considered: their dates belong to other pages. An item whose `url`
 * or `mainEntityOfPage` names another page is skipped for the same reason.
 */
export const structuredDataOf = (html: string, pageUrl: string): StructuredData | null => {
  const nodes: any[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (Array.isArray(item?.['@graph'])) nodes.push(...item['@graph']);
        else nodes.push(item);
      }
    } catch {
      /* malformed block: ignored */
    }
  }
  const samePage = (value: unknown) => {
    const ref = typeof value === 'string' ? value : typeof (value as any)?.['@id'] === 'string' ? (value as any)['@id'] : null;
    if (!ref) return true;
    try {
      const a = new URL(ref, pageUrl);
      const b = new URL(pageUrl);
      return a.host === b.host && a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '');
    } catch {
      return true;
    }
  };
  for (const type of MAIN_TYPES) {
    const node = nodes.find((n) => n && typeof n === 'object' && typesOf(n).includes(type) && samePage(n.url) && samePage(n.mainEntityOfPage));
    if (!node) continue;
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? decodeEntities(v.trim()).slice(0, 300) : null);
    return {
      type,
      headline: text(node.headline) ?? text(node.title) ?? text(node.name),
      datePublished: parseDate(typeof node.datePublished === 'string' ? node.datePublished : null),
      dateModified: parseDate(typeof node.dateModified === 'string' ? node.dateModified : null),
    };
  }
  return null;
};

/** `<link rel="canonical">`, as an absolute URL, or null. */
export const canonicalOf = (html: string, pageUrl: string): string | null => {
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const href = attr(tag, 'href');
    if (!rel.includes('canonical') || !href) continue;
    try {
      const url = new URL(href.trim(), pageUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      url.hash = '';
      return url.toString();
    } catch {
      return null;
    }
  }
  return null;
};

export interface ExtractedPage {
  title: string | null;
  /** The page's own one-line summary (meta or og:description), when it has one. */
  description: string | null;
  text: string;
  publishedAt: Date | null;
  /** The page's main JSON-LD item, when it has one. */
  structured: StructuredData | null;
  /** The URL the page names as its canonical address, unvalidated. */
  canonicalUrl: string | null;
  /** Absolute http(s) links found in the page body, de-duplicated. */
  links: Array<{ url: string; text: string }>;
}

export const extractPage = (html: string, baseUrl: string): ExtractedPage => {
  const title =
    metaContent(html, ['og:title']) ??
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ? decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)![1]).trim() : null);

  // The page's own JSON-LD item, not the first "datePublished" in the HTML:
  // on an index page that belongs to the first article listed.
  const structured = structuredDataOf(html, baseUrl);
  const timeTag = html.match(/<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i)?.[1];
  const publishedAt =
    parseDate(metaContent(html, ['article:published_time', 'datepublished', 'date', 'pubdate', 'publish_date'])) ??
    structured?.datePublished ??
    parseDate(timeTag);

  let body = html.replace(/<!--[\s\S]*?-->/g, ' ');
  body = stripElements(body, DROP_ELEMENTS);

  // Links are taken before page chrome is removed: navigation menus are where
  // "About", "News" and "Careers" pages are linked from.
  const links = new Map<string, string>();
  for (const m of body.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = attr(m[1], 'href');
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) continue;
    try {
      const url = new URL(href, baseUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      url.hash = '';
      const text = decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (!links.has(url.toString())) links.set(url.toString(), text);
    } catch {
      /* unparseable href */
    }
  }

  body = stripElements(body, CHROME_ELEMENTS);
  body = body
    .replace(new RegExp(`<\\/?(${BLOCK_TAGS})\\b[^>]*>`, 'gi'), '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(body)
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  const description = metaContent(html, ['description', 'og:description']);
  return { title: title || null, description: description ? decodeEntities(description).trim() || null : null, text, publishedAt, structured, canonicalUrl: canonicalOf(html, baseUrl), links: [...links].map(([url, linkText]) => ({ url, text: linkText })) };
};
