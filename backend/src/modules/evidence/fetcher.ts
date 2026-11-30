import { env } from '../../config/env.js';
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

const robotsCache = new Map<string, { rules: RobotsRules; expires: number }>();
const nextAllowedAt = new Map<string, number>();

/** Wait for this host's turn. */
const throttle = async (host: string, crawlDelaySeconds: number | null) => {
  const interval = Math.max(MIN_HOST_INTERVAL_MS, Math.min(MAX_CRAWL_DELAY_MS, (crawlDelaySeconds ?? 0) * 1000));
  const now = Date.now();
  const at = Math.max(now, nextAllowedAt.get(host) ?? 0);
  nextAllowedAt.set(host, at + interval);
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
};

/** One request, no redirect following, body read up to MAX_BYTES. */
const rawGet = async (url: URL) => {
  const response = await fetch(url, {
    redirect: 'manual',
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let body = '';
  if (response.body && !(response.status >= 300 && response.status < 400)) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        throw new FetchRefusedError(`${url} is larger than ${MAX_BYTES / 1024 / 1024} MB`);
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  }
  return { response, body };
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
}

/** Fetch an HTML page politely and safely, following up to MAX_REDIRECTS checked redirects. */
export const fetchPage = async (rawUrl: string): Promise<FetchedPage> => {
  let url = await assertPublicUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const robots = await robotsFor(url);
    if (!isAllowed(robots, url.pathname + url.search)) {
      throw new FetchRefusedError(`robots.txt disallows ${url}`);
    }
    await throttle(url.host, robots.crawlDelay);
    const { response, body } = await rawGet(url);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new FetchRefusedError(`${url} redirected without a location`);
      url = await assertPublicUrl(new URL(location, url).toString());
      continue;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (response.ok && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      throw new FetchRefusedError(`${url} is not an HTML page (${contentType || 'no content type'})`);
    }
    return { requestedUrl: rawUrl, finalUrl: url.toString(), status: response.status, contentType, html: body };
  }
  throw new FetchRefusedError(`${rawUrl} redirected more than ${MAX_REDIRECTS} times`);
};
