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

export interface ExtractedPage {
  title: string | null;
  text: string;
  publishedAt: Date | null;
  /** Absolute http(s) links found in the page body, de-duplicated. */
  links: Array<{ url: string; text: string }>;
}

export const extractPage = (html: string, baseUrl: string): ExtractedPage => {
  const title =
    metaContent(html, ['og:title']) ??
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ? decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)![1]).trim() : null);

  const jsonLdDate = html.match(/"datePublished"\s*:\s*"([^"]+)"/)?.[1];
  const timeTag = html.match(/<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i)?.[1];
  const publishedAt =
    parseDate(metaContent(html, ['article:published_time', 'datepublished', 'date', 'pubdate', 'publish_date'])) ??
    parseDate(jsonLdDate) ??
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

  return { title: title || null, text, publishedAt, links: [...links].map(([url, linkText]) => ({ url, text: linkText })) };
};
