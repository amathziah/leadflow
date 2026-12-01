import { env } from '../../config/env.js';
import { withSpan } from '../../shared/telemetry.js';
import { assertPublicUrl, UnsafeUrlError } from './urlSafety.js';
import { ALLOW_ALL, DISALLOW_ALL, isAllowed, parseRobots, type RobotsRules } from './robots.js';

/**
 * Polite, bounded HTTP fetching for evidence pages.
 *
 * - Identifies itself (EVIDENCE_USER_AGENT) and honours robots.txt.
 * - At most one request per host per second, longer if robots.txt asks
 *   (capped at 10 s).
 * - Every URL and every redirect hop must resolve to a public address
 *   (urlSafety.ts). Known gap: DNS could change between that check and the
 *   connection (rebinding); acceptable for this use, noted in the docs.
 * - Time limit, size limit, HTML only.
 * - Conditional requests: send back a page's ETag / Last-Modified and accept
 *   304 Not Modified, so an unchanged page costs no download.
 * - Backs off when a site says so: on 429 or 503, waits as long as
 *   Retry-After asks (a short wait is honoured in place; a long one stops
 *   requests to that host until it passes) and slows that host down.
 */

export const USER_AGENT = env.EVIDENCE_USER_AGENT || 'LeadFlowEvidenceBot/1.0';
const TIMEOUT_MS = 10000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MIN_HOST_INTERVAL_MS = 1000;
const MAX_CRAWL_DELAY_MS = 10000;

export class FetchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FetchRefusedError';
  }
}

const ACCEPT_HTML = 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5';
const robotsCache = new Map<string, { rules: RobotsRules; expires: number }>();
const nextAllowedAt = new Map<string, number>();
/** Hosts that asked us to slow down: a longer interval, and no requests before `until`. */
const hostPenalty = new Map<string, { intervalMs: number; until: number }>();
/** A Retry-After up to this long is waited out in place; longer ones stop requests to the host. */
const MAX_INLINE_WAIT_MS = 10000;
/** Longest Retry-After honoured; a site asking for days is treated as asking for this. */
const MAX_RETRY_AFTER_MS = 6 * 3600 * 1000;

export class RateLimitedError extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

/**
 * Retry-After as milliseconds from now: either delay-seconds or an HTTP date
 * (RFC 9110 §10.2.3). Null when absent or unreadable.
 */
export const parseRetryAfter = (value: string | null, now = Date.now()): number | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(MAX_RETRY_AFTER_MS, Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - now));
};

/** Record that a host pushed back: double its interval (to the cap) and pause it. */
const penalise = (host: string, waitMs: number) => {
  const current = hostPenalty.get(host);
  const intervalMs = Math.min(MAX_CRAWL_DELAY_MS, Math.max(MIN_HOST_INTERVAL_MS, current?.intervalMs ?? MIN_HOST_INTERVAL_MS) * 2);
  hostPenalty.set(host, { intervalMs, until: Math.max(current?.until ?? 0, Date.now() + waitMs) });
};

/** Wait for this host's turn. */
const throttle = async (host: string, crawlDelaySeconds: number | null) => {
  const penalty = hostPenalty.get(host);
  if (penalty && penalty.until - Date.now() > MAX_INLINE_WAIT_MS) {
    throw new RateLimitedError(`${host} asked us to wait; paused until ${new Date(penalty.until).toISOString()}`, penalty.until - Date.now());
  }
  const interval = Math.max(MIN_HOST_INTERVAL_MS, penalty?.intervalMs ?? 0, Math.min(MAX_CRAWL_DELAY_MS, (crawlDelaySeconds ?? 0) * 1000));
  const now = Date.now();
  const at = Math.max(now, nextAllowedAt.get(host) ?? 0, penalty?.until ?? 0);
  nextAllowedAt.set(host, at + interval);
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
};

/** One request, no redirect following, body read up to MAX_BYTES. */
const rawGet = async (
  url: URL,
  accept = ACCEPT_HTML,
  limit: { maxBytes: number; truncate: boolean } = { maxBytes: MAX_BYTES, truncate: false },
  extraHeaders: Record<string, string> = {}
) => {
  const response = await fetch(url, {
    redirect: 'manual',
    headers: { 'User-Agent': USER_AGENT, Accept: accept, ...extraHeaders },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let body = '';
  let truncated = false;
  if (response.body && !(response.status >= 300 && response.status < 400)) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit.maxBytes) {
        await reader.cancel();
        if (!limit.truncate) throw new FetchRefusedError(`${url} is larger than ${limit.maxBytes / 1024 / 1024} MB`);
        // Keep what fits; the caller parses only complete entries.
        body += decoder.decode(value.subarray(0, value.byteLength - (bytes - limit.maxBytes)), { stream: true });
        truncated = true;
        break;
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  }
  return { response, body, truncated };
};

const robotsFor = async (origin: URL): Promise<RobotsRules> => {
  const key = origin.origin;
  const cached = robotsCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.rules;
  let rules: RobotsRules;
  try {
    const robotsUrl = await assertPublicUrl(`${origin.origin}/robots.txt`);
    await throttle(origin.host, null);
    const { response, body } = await rawGet(robotsUrl);
    if (response.status >= 500) rules = DISALLOW_ALL; // server trouble: do not crawl yet
    else if (response.status >= 400 || response.status >= 300) rules = ALLOW_ALL; // none, or moved: treat as none
    else rules = parseRobots(body, USER_AGENT);
  } catch (err) {
    if (err instanceof UnsafeUrlError) throw err;
    rules = ALLOW_ALL; // unreachable robots.txt: RFC 9309 treats it as no rules
  }
  robotsCache.set(key, { rules, expires: Date.now() + 3600 * 1000 });
  return rules;
};

export interface FetchedPage {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  html: string;
  /** The body was longer than the limit and was cut (sitemaps and feeds only). */
  truncated: boolean;
  /** 304: the page has not changed since the validators sent; `html` is empty. */
  notModified: boolean;
  /** Validators to send next time. */
  etag: string | null;
  lastModified: string | null;
  /** Bytes of body received. */
  bytes: number;
}

/** What we last saw of a page, for a conditional request. */
export interface Validators {
  etag?: string | null;
  lastModified?: string | null;
}

/** The robots.txt rules for a URL's site (cached); includes the sitemaps it lists. */
export const robotsForUrl = async (rawUrl: string): Promise<RobotsRules> => robotsFor(await assertPublicUrl(rawUrl));

const ACCEPT = {
  html: { header: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5', type: /text\/html|application\/xhtml\+xml/i, label: 'an HTML page', maxBytes: MAX_BYTES, truncate: false },
  // Sitemaps and RSS/Atom feeds.
  // Sitemaps may be up to 50 MB; the first 10 MB are read and the rest ignored.
  xml: { header: 'application/xml,text/xml,application/rss+xml,application/atom+xml;q=0.9', type: /xml|rss|atom/i, label: 'an XML document', maxBytes: 10 * 1024 * 1024, truncate: true },
};

/**
 * Fetch a page politely and safely, following up to MAX_REDIRECTS checked
 * redirects. `accept: 'xml'` is for sitemaps and feeds.
 */
const fetchPageUntraced = async (
  rawUrl: string,
  options: { accept?: keyof typeof ACCEPT; validators?: Validators } = {}
): Promise<FetchedPage> => {
  const accept = ACCEPT[options.accept ?? 'html'];
  let url = await assertPublicUrl(rawUrl);
  let waitedInPlace = false;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const robots = await robotsFor(url);
    if (!isAllowed(robots, url.pathname + url.search)) {
      throw new FetchRefusedError(`robots.txt disallows ${url}`);
    }
    await throttle(url.host, robots.crawlDelay);
    // Validators belong to the URL they came from; not sent after a redirect.
    const conditional: Record<string, string> = {};
    if (hop === 0 && options.validators?.etag) conditional['If-None-Match'] = options.validators.etag;
    if (hop === 0 && options.validators?.lastModified) conditional['If-Modified-Since'] = options.validators.lastModified;
    const { response, body, truncated } = await rawGet(url, accept.header, accept, conditional);
    const meta = {
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
      bytes: Buffer.byteLength(body),
    };

    if (response.status === 304) {
      return { requestedUrl: rawUrl, finalUrl: url.toString(), status: 304, contentType: '', html: '', truncated: false, notModified: true, ...meta,
        etag: meta.etag ?? options.validators?.etag ?? null, lastModified: meta.lastModified ?? options.validators?.lastModified ?? null };
    }

    if (response.status === 429 || response.status === 503) {
      const waitMs = parseRetryAfter(response.headers.get('retry-after')) ?? 60000;
      penalise(url.host, waitMs);
      if (waitMs <= MAX_INLINE_WAIT_MS && !waitedInPlace) {
        // A short pause the site asked for: wait it out and try once more.
        waitedInPlace = true;
        hop--;
        continue;
      }
      throw new RateLimitedError(`${url} answered ${response.status}; asked to wait ${Math.round(waitMs / 1000)} s`, waitMs);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new FetchRefusedError(`${url} redirected without a location`);
      url = await assertPublicUrl(new URL(location, url).toString());
      continue;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (response.ok && !accept.type.test(contentType)) {
      throw new FetchRefusedError(`${url} is not ${accept.label} (${contentType || 'no content type'})`);
    }
    return { requestedUrl: rawUrl, finalUrl: url.toString(), status: response.status, contentType, html: body, truncated, notModified: false, ...meta };
  }
  throw new FetchRefusedError(`${rawUrl} redirected more than ${MAX_REDIRECTS} times`);
};

/**
 * Fetch a page politely and safely (see fetchPageUntraced), inside an
 * `execute_tool web.fetch` span.
 */
export const fetchPage = (rawUrl: string, options: { accept?: keyof typeof ACCEPT; validators?: Validators } = {}): Promise<FetchedPage> => {
  let host = '';
  try {
    host = new URL(rawUrl).host;
  } catch {
    /* reported by the fetch itself */
  }
  return withSpan('execute_tool', 'web.fetch', { 'gen_ai.tool.name': 'web.fetch', 'server.address': host, 'leadflow.accept': options.accept ?? 'html' }, async (span) => {
    const page = await fetchPageUntraced(rawUrl, options);
    span.setAttributes({ 'http.response.status_code': page.status, 'leadflow.bytes': page.bytes, 'leadflow.not_modified': page.notModified });
    return page;
  });
};
