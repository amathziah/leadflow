import { prisma } from '../../db/prisma.js';
import { statusAfterPipelineStage } from './leadStatus.js';
import { IcpService } from '../icp/icpService.js';
import { ReviewService } from '../outreach/reviewService.js';
import logger from '../../shared/logger.js';

export interface QualificationResult {
  isQualified: boolean;
  scoreAdjustment: number;
  checks: {
    industryMatch: { passed: boolean; value: string | null; reason: string };
    companySizeMatch: { passed: boolean; value: number | null; reason: string };
    countryMatch: { passed: boolean; value: string | null; reason: string };
    roleMatch: { passed: boolean; value: string | null; reason: string };
  };
  reasons: string[];
  disqualificationReasons: string[];
}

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
const normalize = (value: string): string => {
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
const containsPhrase = (haystack: string, phrase: string): boolean =>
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
const industryLabels = (value: string): string[] =>
  LABEL_SEPARATORS.reduce((parts, sep) => parts.flatMap((part) => part.split(sep)), [value])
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

export class QualificationService {
  /**
   * Deterministically qualifies a single Company & Lead against an ICP Profile.
   * STRICT RULE: Absolutely NO LLM is used here. 100% deterministic rules.
   *
   * Matching is token-aware rather than substring-based. An earlier version
   * used `String.includes` in both directions, which the evaluation suite
   * showed over-accepting adjacent verticals and support staff
   * (see `evals/datasets/qualification.ts`).
   *
   * Unknown values are treated asymmetrically, by risk:
   *   - unknown headcount -> provisionally accepted, pending enrichment
   *   - unknown country   -> rejected; sending into an unverified region is a
   *                          compliance risk, not a guess worth taking
   *   - unknown role      -> rejected; cannot confirm a decision maker
   */
  static qualify(
    company: {
      industry?: string | null;
      employeeCount?: number | null;
      country?: string | null;
    },
    lead: {
      role?: string | null;
      fullName?: string | null;
    },
    icp: {
      targetIndustries: string[];
      minEmployees: number;
      maxEmployees: number;
      targetCountries: string[];
      targetRoles: string[];
    }
  ): QualificationResult {
    const reasons: string[] = [];
    const disqualificationReasons: string[] = [];

    // 1. Industry Match
    const companyIndustry = normalize(company.industry || '');
    const labels = industryLabels(company.industry || '');
    const industryPassed =
      icp.targetIndustries.length === 0 ||
      (companyIndustry.length > 0 &&
        icp.targetIndustries.some((ti) => {
          const target = targetIndustry(ti);
          return labels.some((label) => matchesIndustryLabel(label, target));
        }));

    const industryCheck = {
      passed: industryPassed,
      value: company.industry || null,
      reason: industryPassed
        ? `Industry '${company.industry}' matches target criteria (${icp.targetIndustries.join(', ')})`
        : !companyIndustry
        ? `Industry is unknown; cannot confirm a match against (${icp.targetIndustries.join(', ')})`
        : `Industry '${company.industry}' does not match target industries (${icp.targetIndustries.join(', ')})`,
    };

    if (industryPassed) {
      reasons.push(industryCheck.reason);
    } else {
      disqualificationReasons.push(industryCheck.reason);
    }

    // 2. Company Size Match
    const size = company.employeeCount ?? null;
    let sizePassed = false;
    let sizeReason = '';

    if (size === null) {
      // Pending enrichment, don't disqualify immediately on size if unknown, but note it
      sizePassed = true;
      sizeReason = `Employee count unknown; provisionally accepted pending enrichment.`;
      reasons.push(sizeReason);
    } else if (size >= icp.minEmployees && size <= icp.maxEmployees) {
      sizePassed = true;
      sizeReason = `Employee count (${size}) falls within target bracket (${icp.minEmployees}–${icp.maxEmployees}).`;
      reasons.push(sizeReason);
    } else {
      sizePassed = false;
      sizeReason = `Employee count (${size}) outside target bracket (${icp.minEmployees}–${icp.maxEmployees}).`;
      disqualificationReasons.push(sizeReason);
    }

    const companySizeCheck = {
      passed: sizePassed,
      value: size,
      reason: sizeReason,
    };

    // 3. Country / Geography Match
    const country = (company.country || '').trim().toLowerCase();
    const normCompanyCountry = normalizeCountry(country);
    const countryPassed =
      icp.targetCountries.length === 0 ||
      (country.length > 0 &&
        icp.targetCountries.some((tc) => targetCountry(tc) === normCompanyCountry));

    const countryCheck = {
      passed: countryPassed,
      value: company.country || null,
      reason: countryPassed
        ? `Location '${company.country || 'Any'}' matches target countries (${icp.targetCountries.join(', ')})`
        : !country
        ? `Location is unknown; cannot confirm the account is in a target region (${icp.targetCountries.join(', ')})`
        : `Location '${company.country}' does not match target countries (${icp.targetCountries.join(', ')})`,
    };

    if (countryPassed) {
      reasons.push(countryCheck.reason);
    } else {
      disqualificationReasons.push(countryCheck.reason);
    }

    // 4. Role Match
    const role = canonicalRole(lead.role || '');
    const isSupportRole = NON_DECISION_MAKER_MARKERS.some((marker) => containsPhrase(role, marker));
    const isFormerRole = FORMER_ROLE_MARKERS.some((marker) => containsPhrase(role, marker));

    const rolePassed =
      icp.targetRoles.length === 0 ||
      (role.length > 0 &&
        !isSupportRole &&
        !isFormerRole &&
        icp.targetRoles.some((tr) => {
          const canonicalTarget = targetRole(tr);
          if (!canonicalTarget) return false;
          if (role === canonicalTarget) return true;
          if (containsPhrase(role, canonicalTarget)) return true;
          // Recognised equivalents, matched on whole words only.
          if (canonicalTarget.includes('cfo') && containsPhrase(role, 'chief financial officer')) return true;
          if (canonicalTarget.includes('ceo') && containsPhrase(role, 'chief executive officer')) return true;
          if (
            canonicalTarget.includes('founder') &&
            (containsPhrase(role, 'co founder') || containsPhrase(role, 'owner'))
          ) {
            return true;
          }
          return false;
        }));

    const roleCheck = {
      passed: rolePassed,
      value: lead.role || null,
      reason: rolePassed
        ? `Role '${lead.role}' aligns with target personas (${icp.targetRoles.join(', ')})`
        : !role
        ? `Role is unknown; cannot confirm this contact is a decision maker`
        : isFormerRole
        ? `Role '${lead.role}' describes a position the contact no longer holds`
        : isSupportRole
        ? `Role '${lead.role}' appears to support a decision maker rather than be one`
        : `Role '${lead.role}' is not in target decision-maker roles (${icp.targetRoles.join(', ')})`,
    };

    if (rolePassed) {
      reasons.push(roleCheck.reason);
    } else {
      disqualificationReasons.push(roleCheck.reason);
    }

    const isQualified = industryPassed && sizePassed && countryPassed && rolePassed;

    return {
      isQualified,
      scoreAdjustment: isQualified ? 25 : 0,
      checks: {
        industryMatch: industryCheck,
        companySizeMatch: companySizeCheck,
        countryMatch: countryCheck,
        roleMatch: roleCheck,
      },
      reasons,
      disqualificationReasons,
    };
  }

  /**
   * Qualifies a lead in the database and updates statuses deterministically.
   */
  static async evaluateLead(leadId: string, customIcpId?: string) {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: { company: true },
    });

    if (!lead || !lead.company) {
      throw new Error(`Lead or associated company not found for id ${leadId}`);
    }

    const icp = customIcpId
      ? await prisma.icpProfile.findUnique({ where: { id: customIcpId } })
      : await IcpService.getActiveIcp(lead.orgId || undefined);

    if (!icp) {
      throw new Error('No active ICP Profile configured.');
    }

    const result = this.qualify(
      {
        industry: lead.company.industry || lead.industry,
        employeeCount: lead.company.employeeCount,
        country: lead.company.country,
      },
      {
        role: lead.role || lead.contactRole,
        fullName: lead.fullName || lead.contactName,
      },
      icp
    );

    const newStatus = result.isQualified ? 'QUALIFIED' : 'DISQUALIFIED';
    const disqualificationReason = result.isQualified ? null : result.disqualificationReasons.join('; ');

    // Update Company status if it was in candidate state
    if (lead.company.status === 'CANDIDATE') {
      await prisma.company.update({
        where: { id: lead.company.id },
        data: {
          status: result.isQualified ? 'QUALIFIED' : 'DISQUALIFIED',
          disqualificationReason,
        },
      });
    }

    // A lead that no longer fits must not keep sendable drafts from earlier runs.
    if (!result.isQualified) {
      await ReviewService.supersedeOpenDrafts(lead.id, `Lead disqualified: ${disqualificationReason}`);
    }

    // Update Lead status
    const updatedLead = await prisma.lead.update({
      where: { id: lead.id },
      data: {
        status: statusAfterPipelineStage(lead.status, newStatus),
        disqualificationReason,
      },
    });

    try {
      await prisma.leadMemoryItem.create({
        data: {
          leadId: lead.id,
          companyId: lead.company.id,
          eventType: 'QUALIFICATION_EVALUATED',
          deltaDescription: `ICP qualification ${result.isQualified ? 'passed' : 'failed'} against ${icp.name}.`,
          metadata: {
            icpId: icp.id,
            icpName: icp.name,
            isQualified: result.isQualified,
            checks: result.checks,
            reasons: result.reasons,
            disqualificationReasons: result.disqualificationReasons,
          } as any,
        },
      });
    } catch (error: any) {
      logger.warn(`Could not persist qualification trace for lead ${lead.id}: ${error.message}`);
    }

    logger.info(`⚖️ Evaluated Lead ${lead.fullName} (${lead.companyName}): ${newStatus}. Passed checks: ${result.reasons.length}`);
    return { lead: updatedLead, qualification: result };
  }
}
