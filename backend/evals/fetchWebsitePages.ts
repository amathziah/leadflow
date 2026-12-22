/**
 * Fetch the website set's homepages once, for the industry model comparison.
 *
 * Reads data/website-eval-companies.json (ml/industry-classifier/make_split.py),
 * fetches each homepage with the evidence fetcher (robots.txt, address checks,
 * size and time limits all apply), and writes the extracted title, description
 * and text to data/website-eval-pages.json. Every model and Gemini are then
 * scored on exactly the same page text.
 *
 *   npm run evals:industry:fetch        (from backend/; needs network, no key)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fetchPage } from '../src/modules/evidence/fetcher.js';
import { extractPage } from '../src/modules/evidence/htmlText.js';

const ROOT = new URL('../../', import.meta.url);
const COMPANIES = new URL('data/website-eval-companies.json', ROOT);
const OUT = new URL('data/website-eval-pages.json', ROOT);
/** Different hosts, so a few at once is still one request per host at a time. */
const CONCURRENCY = 6;
const KEEP_CHARS = 4000;

interface Company { name: string; domain: string; industry: string }
interface Page extends Company {
  ok: boolean;
  url?: string;
  error?: string;
  title?: string | null;
  description?: string | null;
  text?: string;
}

const fetchOne = async (c: Company): Promise<Page> => {
  try {
    const page = await fetchPage(`https://${c.domain}`);
    if (page.status >= 400) return { ...c, ok: false, error: `HTTP ${page.status}` };
    const x = extractPage(page.html, page.finalUrl);
    if (!x.text.trim() && !x.description) return { ...c, ok: false, error: 'no text without JavaScript' };
    return { ...c, ok: true, url: page.finalUrl, title: x.title, description: x.description, text: x.text.slice(0, KEEP_CHARS) };
  } catch (error) {
    return { ...c, ok: false, error: (error as Error).message.slice(0, 160) };
  }
};

const main = async () => {
  const companies = JSON.parse(readFileSync(COMPANIES, 'utf8')) as Company[];
  const results: Page[] = new Array(companies.length);
  let next = 0;
  let done = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < companies.length) {
      const i = next++;
      results[i] = await fetchOne(companies[i]);
      if (++done % 25 === 0) console.log(`${done}/${companies.length}`);
    }
  }));
  writeFileSync(OUT, JSON.stringify(results, null, 1));
  const ok = results.filter((r) => r.ok).length;
  const reasons = new Map<string, number>();
  for (const r of results.filter((x) => !x.ok)) {
    const key = (r.error ?? '').replace(/https?:\/\/\S+/g, '<url>').slice(0, 50);
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  console.log(`${ok}/${results.length} homepages usable -> ${OUT.pathname}`);
  for (const [why, n] of [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${n} × ${why}`);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
