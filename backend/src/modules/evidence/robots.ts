/**
 * Minimal robots.txt support: groups by user agent, Allow/Disallow with `*`
 * and `$`, longest match wins, Allow wins ties (RFC 9309). A missing or
 * unreadable robots.txt means everything is allowed; a server error (5xx)
 * means nothing is, until it can be read.
 */

interface Rule {
  allow: boolean;
  pattern: string;
}

export interface RobotsRules {
  /** Rules for the most specific group that matched our agent. */
  rules: Rule[];
  /** Seconds between requests, when the site asks for one. */
  crawlDelay: number | null;
  disallowAll?: boolean;
  /** Sitemap URLs the file lists; these apply to every agent. */
  sitemaps?: string[];
}

export const ALLOW_ALL: RobotsRules = { rules: [], crawlDelay: null };
export const DISALLOW_ALL: RobotsRules = { rules: [], crawlDelay: null, disallowAll: true };

export const parseRobots = (content: string, agent: string): RobotsRules => {
  const product = agent.toLowerCase().split('/')[0];
  type Group = { agents: string[]; rules: Rule[]; crawlDelay: number | null };
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  const sitemaps: string[] = [];

  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'sitemap') {
      // Not part of any group (RFC 9309 §2.3.5).
      if (/^https?:\/\//i.test(value) && !sitemaps.includes(value)) sitemaps.push(value);
      continue;
    }
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === 'allow' || key === 'disallow') {
      // "Disallow:" with no path allows everything; skip it.
      if (value) current.rules.push({ allow: key === 'allow', pattern: value });
    } else if (key === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
    }
  }

  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && product.includes(a)));
  const chosen = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'));
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelay: chosen.map((g) => g.crawlDelay).find((d) => d !== null) ?? null,
    sitemaps,
  };
};

const patternToRegex = (pattern: string) => {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
};

export const isAllowed = (robots: RobotsRules, pathAndQuery: string): boolean => {
  if (robots.disallowAll) return false;
  let best: Rule | null = null;
  for (const rule of robots.rules) {
    if (!patternToRegex(rule.pattern).test(pathAndQuery)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
};
