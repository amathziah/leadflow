/**
 * Pure matching rules for ICP qualification: industries, countries and roles.
 * Shared by the fixed four-check qualifier and the custom criteria evaluator,
 * so both apply exactly the same matching.
 */

/**
 * Tokens that describe *how* something is delivered rather than *what market*
 * it serves. When a company's industry is a target industry plus only these,
 * it is still the same vertical ("FinTech SaaS" is FinTech). Anything else
 * left over is a real qualifier that changes the vertical
 * ("Agriculture Software" is agriculture, not software).
 */
const GENERIC_INDUSTRY_TOKENS = new Set([
  'saas', 'software', 'platform', 'platforms', 'solutions', 'services', 'technologies',
  'technology', 'tech', 'systems', 'tools', 'products', 'company', 'inc', 'ltd', 'llc',
  'corp', 'corporation', 'group', 'co', 'and', 'the', 'b2b', 'cloud', 'digital', 'online',
  // "Computer Software" (LinkedIn's label), "Software Development",
  // "Enterprise Software": segment or activity words, not verticals.
  'computer', 'development', 'enterprise',
]);

/**
 * Target tokens a company label may omit and still be the same vertical.
 * "SaaS" is "B2B SaaS" without its segment word. Without this restriction any
 * subset of a target qualifies, so bare "Infrastructure" (usually civil works)
 * matched "Cloud Infrastructure" and bare "B2B" matched "B2B SaaS".
 */
const OMITTABLE_TARGET_TOKENS = new Set(['b2b', 'enterprise']);

/** Spelled-out industry names mapped to the form ICPs use. */
const INDUSTRY_SYNONYMS: Array<[string, string]> = [['financial technology', 'fintech']];

/**
 * Title phrases that mark someone who supports or advises a decision maker
 * rather than being one. Matched as whole phrases: a substring test rejected
 * "VP Sales, International" because "international" contains "intern".
 * Applied after `canonicalRole`, so "of"/"the" are already gone.
 */
const NON_DECISION_MAKER_MARKERS = [
  'assistant', 'intern', 'trainee', 'apprentice', 'coordinator', 'receptionist',
  'secretary', 'chief staff to', 'reports to', 'deputy to', 'support', 'associate',
  'advisor', 'adviser', 'product owner', 'process owner', 'account owner',
];

/** Title phrases that mark someone who no longer holds the role. */
const FORMER_ROLE_MARKERS = ['former', 'ex', 'retired', 'previously', 'past'];

/** Countries written in different ways, mapped to one key per country. */
const COUNTRY_ALIASES: Record<string, string> = {
  us: 'us', usa: 'us', 'united states': 'us', 'united states of america': 'us', america: 'us',
  uk: 'uk', gb: 'uk', 'united kingdom': 'uk', 'great britain': 'uk', britain: 'uk',
  england: 'uk', scotland: 'uk', wales: 'uk', 'northern ireland': 'uk',
  ca: 'canada', canada: 'canada',
  au: 'australia', aus: 'australia', australia: 'australia',
  in: 'india', ind: 'india', india: 'india',
};

/**
 * Lower-case, treat punctuation as a word break, collapse whitespace
 * (including non-breaking spaces). Apostrophes are kept on purpose: splitting
 * "Founder's Associate" would leave the word "founder" standing alone.
 */
const WORD_BREAKS = new Set('.,/&()[]-–—;:|+'.split(''));
export const normalize = (value: string): string => {
  // A character loop rather than a regex: this runs on every field of every
  // lead, and a regex's first-use compilation was the largest single cost of
  // a cold \`qualify\` call.
  let out = '';
  let pendingSpace = false;
  const lower = value.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    if (WORD_BREAKS.has(ch) || ch.trim() === '') {
      pendingSpace = out.length > 0;
    } else {
      if (pendingSpace) out += ' ';
      out += ch;
      pendingSpace = false;
    }
  }
  return out;
};

const tokenize = (value: string): string[] => normalize(value).split(' ').filter(Boolean);

/**
 * Whole-phrase, word-boundary containment — never a bare substring test.
 * Both arguments are already normalized (lower case, single spaces), so a
 * space-padded `includes` is the same test as a `\b`-style regex without
 * compiling one: regex compilation dominated the cost of `qualify`'s first
 * call, which the eval suite times.
 */
export const containsPhrase = (haystack: string, phrase: string): boolean =>
  ` ${haystack} `.includes(` ${phrase} `);

const replacePhrase = (haystack: string, phrase: string, replacement: string): string =>
  containsPhrase(haystack, phrase)
    ? ` ${haystack} `.split(` ${phrase} `).join(` ${replacement} `).trim()
    : haystack;

const ROLE_ABBREVIATIONS: Array<[string, string]> = [
  ['vice president', 'vp'],
  ['svp', 'senior vp'],
  ['evp', 'executive vp'],
  ['avp', 'assistant vp'],
];

const canonicalIndustry = (value: string): string =>
  INDUSTRY_SYNONYMS.reduce((acc, [from, to]) => replacePhrase(acc, from, to), normalize(value));

/**
 * A field such as "Payments, FinTech" or "Insurance & FinTech" lists several
 * verticals. Each is matched on its own; the company qualifies if any one is a
 * target. "Agriculture Software" has no separator and stays a single label.
 */
const LABEL_SEPARATORS = [',', ';', '|', '/', '&'];
/**
 * "Fintech - Payments" and "B2B -> Recruiting" (directory exports such as YC's)
 * are an industry and its sub-industry: the company is in both, so each is
 * its own label and a rule for "B2B" or for "Recruiting" matches. Only a
 * spaced dash counts, so "E-commerce" and "Real-time" stay whole.
 */
const HIERARCHY_SEPARATORS = ['->', '→', ' - ', ' – ', ' — '];
const industryLabels = (value: string): string[] =>
  [...HIERARCHY_SEPARATORS, ...LABEL_SEPARATORS].reduce((parts, sep) => parts.flatMap((part) => part.split(sep)), [value])
    .flatMap((part) => ` ${normalize(part)} `.split(' and '))
    .map(canonicalIndustry)
    .filter(Boolean);

/**
 * Canonical form for titles, applied to both the lead's title and the ICP's
 * target roles so they compare like for like: "Vice President of Finance",
 * "VP, Finance" and "VP Finance" all become "vp finance".
 */
const canonicalRole = (value: string): string => {
  const role = ROLE_ABBREVIATIONS.reduce((acc, [from, to]) => replacePhrase(acc, from, to), normalize(value));
  return role
    .split(' ')
    .filter((t) => t !== 'of' && t !== 'the')
    .join(' ');
};

const matchesIndustryLabel = (label: string, target: string): boolean => {
  if (!target || !label) return false;
  if (label === target) return true;
  const targetTokens = new Set(tokenize(target));
  const labelTokens = tokenize(label);

  // Narrower label than the target ("SaaS" vs "B2B SaaS"): every word the
  // company gives is in the target, and the target words it leaves out are
  // only segment words.
  if (labelTokens.every((t) => targetTokens.has(t))) {
    const labelSet = new Set(labelTokens);
    return [...targetTokens].filter((t) => !labelSet.has(t)).every((t) => OMITTABLE_TARGET_TOKENS.has(t));
  }

  // Wider label: the target must appear as a whole phrase, and whatever
  // remains may only be generic delivery words — otherwise it is a different
  // vertical ("Agriculture Software" is agriculture).
  if (!containsPhrase(label, target)) return false;
  return labelTokens.filter((t) => !targetTokens.has(t)).every((t) => GENERIC_INDUSTRY_TOKENS.has(t));
};

const normalizeCountry = (value: string): string => {
  // Dots are dropped rather than turned into spaces, so "U.S.A." becomes "usa".
  const key = normalize(value.split('.').join(''));
  return COUNTRY_ALIASES[key] ?? key;
};

/**
 * ICP targets are the same handful of strings on every call, so their
 * canonical forms are computed once per distinct string.
 */
const memo = (fn: (value: string) => string) => {
  const cache = new Map<string, string>();
  return (value: string): string => {
    let result = cache.get(value);
    if (result === undefined) {
      result = fn(value);
      cache.set(value, result);
    }
    return result;
  };
};
const targetIndustry = memo(canonicalIndustry);
const targetRole = memo(canonicalRole);
const targetCountry = memo(normalizeCountry);


/** Whether a company's industry label matches any target (empty targets match anything). */
export const industryMatches = (industry: string | null | undefined, targets: string[]): boolean => {
  if (targets.length === 0) return true;
  if (normalize(industry || '').length === 0) return false;
  const labels = industryLabels(industry || '');
  return targets.some((ti) => {
    const target = targetIndustry(ti);
    return labels.some((label) => matchesIndustryLabel(label, target));
  });
};

/** Whether a country matches any target, with aliases (US, USA, United States). */
export const countryMatches = (country: string | null | undefined, targets: string[]): boolean => {
  if (targets.length === 0) return true;
  const value = (country || '').trim().toLowerCase();
  if (!value) return false;
  const key = normalizeCountry(value);
  return targets.some((tc) => targetCountry(tc) === key);
};

export interface RoleVerdict {
  matched: boolean;
  known: boolean;
  /** Supports or advises a decision maker rather than being one. */
  support: boolean;
  /** Describes a position the contact no longer holds. */
  former: boolean;
}

/** How a job title compares with the target roles. */
export const roleVerdict = (title: string | null | undefined, targets: string[]): RoleVerdict => {
  const role = canonicalRole(title || '');
  const support = NON_DECISION_MAKER_MARKERS.some((marker) => containsPhrase(role, marker));
  const former = FORMER_ROLE_MARKERS.some((marker) => containsPhrase(role, marker));
  const known = role.length > 0;
  if (targets.length === 0) return { matched: true, known, support, former };
  const matched = known && !support && !former && targets.some((tr) => {
    const canonicalTarget = targetRole(tr);
    if (!canonicalTarget) return false;
    if (role === canonicalTarget) return true;
    if (containsPhrase(role, canonicalTarget)) return true;
    // Recognised equivalents, matched on whole words only.
    if (canonicalTarget.includes('cfo') && containsPhrase(role, 'chief financial officer')) return true;
    if (canonicalTarget.includes('ceo') && containsPhrase(role, 'chief executive officer')) return true;
    if (canonicalTarget.includes('founder') && (containsPhrase(role, 'co founder') || containsPhrase(role, 'owner'))) return true;
    return false;
  });
  return { matched, known, support, former };
};
