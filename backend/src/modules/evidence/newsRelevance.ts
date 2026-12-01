/**
 * Is a news article about this company? (crawl step 5, pure.)
 *
 * Search by name returns pages that merely contain the word: "Ramp", "Mercury",
 * "Plaid" and "Notion" are ordinary words, and a planet, a wheelchair ramp or
 * a tartan would otherwise become evidence. An article counts only when it
 * names the company's domain, or names the company (capitalised, as a whole
 * word) at least twice with at least one of those mentions next to words
 * that place it as a business. The signal model and the claim verifier
 * check again later; this keeps obvious noise out of the store.
 */

const BUSINESS_CONTEXT = [
  'startup', 'company', 'firm', 'fintech', 'platform', 'software', 'app', 'founder', 'co-founder', 'ceo', 'cfo', 'cto',
  'raised', 'raises', 'funding', 'series', 'valuation', 'valued', 'investors?', 'acquired', 'acquires', 'acquisition',
  'launched', 'launches', 'announced', 'announces', 'customers?', 'revenue', 'employees', 'hiring', 'layoffs?',
  'partnership', 'partners', 'inc\\.?', 'corp\\.?', 'ltd\\.?', 'spokesperson', 'said in a statement', 'chief',
];
const CONTEXT = new RegExp(`\\b(${BUSINESS_CONTEXT.join('|')})\\b`, 'i');
/** How far either side of a mention context words are looked for. */
const WINDOW = 120;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The bare registrable-looking domain, e.g. "www.ramp.com" -> "ramp.com". */
export const bareDomain = (domainOrUrl: string | null | undefined): string | null => {
  if (!domainOrUrl) return null;
  try {
    const host = domainOrUrl.includes('://') ? new URL(domainOrUrl).hostname : domainOrUrl.split('/')[0];
    return host.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
};

/** The company's name as stored, and without a legal or generic suffix ("Acme Technologies" -> "Acme"). */
export const nameVariants = (name: string): string[] => {
  const trimmed = name.trim();
  const short = trimmed.replace(/[,.]?\s+(Inc\.?|Corp\.?|Corporation|Ltd\.?|LLC|GmbH|Technologies|Labs|Systems|Software|AI|HQ)$/i, '').trim();
  return [...new Set([trimmed, short].filter((n) => n.length >= 2))];
};

export interface RelevanceVerdict {
  relevant: boolean;
  reason: string;
}

export const isAboutCompany = (
  article: { text: string; title?: string | null; url: string },
  company: { name: string; domain?: string | null }
): RelevanceVerdict => {
  const text = `${article.title ?? ''}\n${article.text}`;
  const domain = bareDomain(company.domain);
  // The article's own site: the company's pages, crawled separately.
  if (domain && bareDomain(article.url)?.endsWith(domain)) return { relevant: false, reason: 'the company\'s own site' };
  if (domain && new RegExp(`\\b${escape(domain)}\\b`, 'i').test(text)) return { relevant: true, reason: `names ${domain}` };

  for (const name of nameVariants(company.name)) {
    // Case-sensitive whole word: "Ramp", not "ramp" or "Ramped".
    const mention = new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, 'g');
    const hits = [...text.matchAll(mention)];
    if (hits.length < 2) continue;
    const inContext = hits.some((m) => CONTEXT.test(text.slice(Math.max(0, m.index! - WINDOW), m.index! + name.length + WINDOW)));
    if (inContext) return { relevant: true, reason: `names ${name} ${hits.length} times, as a business` };
    return { relevant: false, reason: `names ${name} ${hits.length} times, never as a business` };
  }
  return { relevant: false, reason: `does not name ${company.name} at least twice` };
};
