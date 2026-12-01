import { chromium, type Browser, type Route } from 'playwright';
import logger from '../../shared/logger.js';
import { isAllowed } from './robots.js';
import { robotsForUrl, USER_AGENT } from './fetcher.js';
import { assertPublicUrl } from './urlSafety.js';

/**
 * Renders a page whose text only appears once its JavaScript runs (crawl
 * step 3). Used only after a plain fetch found too little text.
 *
 * - Its own headless Chromium, never the CDP connection to a real browser,
 *   and a fresh context per page: no cookies, storage or sign-ins.
 * - The page's HTML is the one fetchPage already downloaded (robots.txt,
 *   address checks, size limit and redirects done there); the browser does
 *   not fetch the document itself.
 * - The browser may fetch only scripts and data (XHR, fetch, preloads).
 *   Images, fonts, styles, media, frames and navigations are refused.
 * - Every request it makes is checked like a fetch: http(s), a public
 *   address, robots.txt for the page's own host. Redirects are followed by
 *   this code, not the browser, so every hop gets the same check.
 * - Bounded: requests, bytes and time per page.
 * - The rendered HTML is untrusted data, handled exactly like fetched HTML.
 */

const MAX_REQUESTS = 60;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const NAVIGATION_TIMEOUT_MS = 15000;
const SETTLE_TIMEOUT_MS = 5000;
const IDLE_CLOSE_MS = 30000;
const MAX_REDIRECTS = 5;

/**
 * Request types the browser may make while rendering: code and data.
 * 'other' covers preloads (`<link rel=preload as=fetch>`) that apps read
 * their start-up data from.
 */
const ALLOWED_TYPES = new Set(['script', 'xhr', 'fetch', 'other']);

export type RequestDecision = { action: 'main' } | { action: 'check' } | { action: 'abort'; reason: string };

/**
 * What to do with one request the page makes. Pure; the network checks
 * (address, robots.txt) follow for 'check'.
 */
export const decideRequest = (
  req: { url: string; resourceType: string; isNavigation: boolean },
  state: { mainServed: boolean; mainUrl: string; requests: number; bytes: number }
): RequestDecision => {
  if (req.isNavigation) {
    // The first navigation is the page itself, served from what fetchPage got.
    if (!state.mainServed && req.url === state.mainUrl) return { action: 'main' };
    return { action: 'abort', reason: 'navigation or frame' };
  }
  let protocol: string;
  try {
    protocol = new URL(req.url).protocol;
  } catch {
    return { action: 'abort', reason: 'unparseable URL' };
  }
  if (protocol !== 'http:' && protocol !== 'https:') return { action: 'abort', reason: `${protocol} URL` };
  if (!ALLOWED_TYPES.has(req.resourceType)) return { action: 'abort', reason: `${req.resourceType} not needed for text` };
  if (state.requests >= MAX_REQUESTS) return { action: 'abort', reason: `more than ${MAX_REQUESTS} requests` };
  if (state.bytes >= MAX_TOTAL_BYTES) return { action: 'abort', reason: `more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB` };
  return { action: 'check' };
};

let browser: Browser | null = null;
let launching: Promise<Browser> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let inUse = 0;

const getBrowser = async (): Promise<Browser> => {
  if (browser?.isConnected()) return browser;
  launching ??= chromium.launch({ headless: true }).then((b) => {
    browser = b;
    launching = null;
    return b;
  }, (err) => {
    launching = null;
    throw err;
  });
  return launching;
};

/** Close the browser once nothing has used it for a while. */
const scheduleClose = () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (inUse === 0) void closeRenderer();
  }, IDLE_CLOSE_MS);
  idleTimer.unref();
};

export const closeRenderer = async () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const b = browser;
  browser = null;
  await b?.close().catch(() => {});
};

export class RenderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenderUnavailableError';
  }
}

export interface RenderedPage {
  html: string;
  /** Requests the page made that were allowed, and refused (with reasons, de-duplicated). */
  requests: number;
  blocked: Array<{ url: string; reason: string }>;
  /** Body bytes the browser downloaded for scripts and data. */
  bytes: number;
  ms: number;
}

/**
 * Run a page's scripts and return the resulting HTML. `url` is the page's
 * final URL and `html` the body fetchPage returned for it.
 */
export const renderPage = async (url: string, html: string): Promise<RenderedPage> => {
  const started = Date.now();
  let b: Browser;
  try {
    b = await getBrowser();
  } catch (err: any) {
    throw new RenderUnavailableError(`browser unavailable: ${String(err?.message || err).split('\n')[0].slice(0, 200)}`);
  }
  inUse++;
  const pageHost = new URL(url).host;
  const state = { mainServed: false, mainUrl: url, requests: 0, bytes: 0 };
  const blocked = new Map<string, string>();
  const context = await b.newContext({
    userAgent: USER_AGENT,
    javaScriptEnabled: true,
    serviceWorkers: 'block',
    acceptDownloads: false,
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);

    const refuse = async (route: Route, reqUrl: string, reason: string) => {
      if (!blocked.has(reqUrl)) blocked.set(reqUrl, reason);
      await route.abort('blockedbyclient').catch(() => {});
    };

    await context.route('**/*', async (route) => {
      const request = route.request();
      const decision = decideRequest(
        { url: request.url(), resourceType: request.resourceType(), isNavigation: request.isNavigationRequest() },
        state
      );
      if (decision.action === 'main') {
        state.mainServed = true;
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
        return;
      }
      if (decision.action === 'abort') return refuse(route, request.url(), decision.reason);
      try {
        // Redirects are followed here, each hop checked. A 3xx is never
        // handed to the browser: Playwright does not route the hop the
        // browser would then request, so it would skip these checks.
        let hopUrl = request.url();
        for (let hop = 0; ; hop++) {
          if (hop > MAX_REDIRECTS) return refuse(route, request.url(), `more than ${MAX_REDIRECTS} redirects`);
          const target = await assertPublicUrl(hopUrl);
          if (target.host === pageHost) {
            const robots = await robotsForUrl(target.toString());
            if (!isAllowed(robots, target.pathname + target.search)) return refuse(route, hopUrl, 'robots.txt disallows');
          }
          if (state.requests >= MAX_REQUESTS) return refuse(route, hopUrl, `more than ${MAX_REQUESTS} requests`);
          state.requests++;
          const response = await route.fetch({ url: hopUrl, maxRedirects: 0, timeout: NAVIGATION_TIMEOUT_MS });
          const location = response.headers()['location'];
          if (response.status() >= 300 && response.status() < 400 && location) {
            await response.dispose().catch(() => {});
            hopUrl = new URL(location, hopUrl).toString();
            continue;
          }
          const body = await response.body();
          state.bytes += body.byteLength;
          if (state.bytes > MAX_TOTAL_BYTES) return refuse(route, hopUrl, `more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);
          await route.fulfill({ status: response.status(), headers: response.headers(), body });
          return;
        }
      } catch (err: any) {
        await refuse(route, request.url(), String(err?.message || err).split('\n')[0].slice(0, 160));
      }
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    // Let data requests finish; a page that never goes quiet is read as it is.
    await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
    const rendered = await page.content();
    return {
      html: rendered,
      requests: state.requests,
      blocked: [...blocked].map(([u, reason]) => ({ url: u, reason })),
      bytes: state.bytes,
      ms: Date.now() - started,
    };
  } finally {
    await context.close().catch(() => {});
    inUse--;
    scheduleClose();
    logger.debug?.(`Rendered ${url}: ${state.requests} requests, ${blocked.size} refused, ${Date.now() - started} ms`);
  }
};
