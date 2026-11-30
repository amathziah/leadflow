import type { QualificationCase } from './qualification.js';

/**
 * Extended ground truth for deterministic ICP qualification.
 *
 * The baseline suite in `qualification.ts` is frozen: it is the dataset the
 * published 20-case / 5-adversarial result refers to, so it must keep meaning
 * the same thing. New cases go here instead.
 *
 * Same ICP (`EVAL_ICP`), same labelling rule: each label is what a careful
 * reviewer would decide for that ICP, written before running the engine.
 * Cases are grouped by the axis they stress. Ids starting with `adv-` are
 * adversarial: inputs built to trip a plausible but wrong matching rule.
 */

const company = (
  industry: string | null,
  employeeCount: number | null = 200,
  country: string | null = 'United States'
) => ({ industry, employeeCount, country });

const lead = (role: string | null, fullName = 'Test Contact') => ({ role, fullName });

export const EXTENDED_QUALIFICATION_CASES: QualificationCase[] = [
  // --- Industry: real-world label variants that are the same vertical --------
  {
    id: 'ext-ind-case-insensitive',
    rationale: 'Casing must not matter: "Fintech" is FinTech.',
    company: company('Fintech'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-linkedin-computer-software',
    rationale: '"Computer Software" is the classic LinkedIn industry label for software companies.',
    company: company('Computer Software'),
    lead: lead('CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-software-development',
    rationale: '"Software Development" is a software company, not a different vertical.',
    company: company('Software Development'),
    lead: lead('CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-enterprise-software',
    rationale: '"Enterprise" names a market segment, not a vertical.',
    company: company('Enterprise Software'),
    lead: lead('VP Sales'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-b2b-software',
    rationale: '"B2B Software" adds only a delivery qualifier.',
    company: company('B2B Software'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-financial-technology',
    rationale: '"Financial Technology" is the spelled-out form of FinTech.',
    company: company('Financial Technology'),
    lead: lead('VP Finance'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-multi-label-comma',
    rationale: 'A comma-separated label list qualifies when any one label is a target vertical.',
    company: company('Payments, FinTech'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-multi-label-ampersand',
    rationale: '"Insurance & FinTech" lists two verticals; FinTech is a target.',
    company: company('Insurance & FinTech'),
    lead: lead('CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-cloud-infra-services',
    rationale: '"Cloud Infrastructure Services" adds only a generic delivery word.',
    company: company('Cloud Infrastructure Services'),
    lead: lead('CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-extra-whitespace',
    rationale: 'Leading, trailing and repeated spaces are formatting, not meaning.',
    company: company('  B2B   SaaS  '),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-ind-nbsp',
    rationale: 'A non-breaking space (common in pasted CSVs) is still a space.',
    company: company('B2B SaaS'),
    lead: lead('CFO'),
    expectedQualified: true,
  },

  // --- Industry: adversarial near-misses ------------------------------------
  {
    id: 'adv-ind-healthcare-saas',
    rationale: '"Healthcare SaaS" is the healthcare vertical delivered as SaaS, like "Agriculture Software".',
    company: company('Healthcare SaaS'),
    lead: lead('CFO'),
    expectedQualified: false,
  },
  {
    id: 'adv-ind-bare-infrastructure',
    rationale:
      '"Infrastructure" alone usually means civil infrastructure; a narrower-label rule ' +
      'that accepts any subset of "Cloud Infrastructure" would over-accept it.',
    company: company('Infrastructure'),
    lead: lead('CFO'),
    expectedQualified: false,
  },
  {
    id: 'adv-ind-bare-b2b',
    rationale: '"B2B" alone names a sales motion, not an industry; it is a subset of "B2B SaaS" tokens.',
    company: company('B2B'),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'adv-ind-software-consulting',
    rationale: 'A consultancy that builds software is a services firm, not a software company.',
    company: company('Software Consulting'),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'adv-ind-software-reseller',
    rationale: 'Reselling software is distribution, not the software vertical.',
    company: company('Software Reseller'),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'adv-ind-insurtech',
    rationale: '"InsurTech" shares the "-tech" suffix with FinTech but is not a target.',
    company: company('InsurTech'),
    lead: lead('CFO'),
    expectedQualified: false,
  },
  {
    id: 'ext-ind-it-services',
    rationale: 'IT services is a different business model from software products.',
    company: company('Information Technology & Services'),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'ext-ind-hardware',
    rationale: 'Out-of-scope industry.',
    company: company('Computer Hardware'),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'ext-ind-null',
    rationale: 'Unknown industry cannot be confirmed as a target vertical.',
    company: company(null),
    lead: lead('CFO'),
    expectedQualified: false,
  },

  // --- Company size: invalid data --------------------------------------------
  {
    id: 'ext-size-zero',
    rationale: 'Zero employees is below the floor.',
    company: company('B2B SaaS', 0),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'ext-size-negative',
    rationale: 'A negative headcount is corrupt data, never a match.',
    company: company('B2B SaaS', -5),
    lead: lead('CEO'),
    expectedQualified: false,
  },
  {
    id: 'ext-size-mid',
    rationale: 'Comfortably inside the bracket.',
    company: company('Software', 500, 'Australia'),
    lead: lead('CEO'),
    expectedQualified: true,
  },

  // --- Country: aliases that are the same place ------------------------------
  {
    id: 'ext-cty-us-dotted',
    rationale: '"U.S." is the United States.',
    company: company('B2B SaaS', 200, 'U.S.'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-usa-dotted',
    rationale: '"U.S.A." is the United States.',
    company: company('B2B SaaS', 200, 'U.S.A.'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-us-full-name',
    rationale: '"United States of America" is the United States.',
    company: company('B2B SaaS', 200, 'United States of America'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-au-iso',
    rationale: '"AU" is the ISO code for Australia, a target country.',
    company: company('B2B SaaS', 200, 'AU'),
    lead: lead('CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-gb-iso',
    rationale: '"GB" is the ISO code for the United Kingdom.',
    company: company('B2B SaaS', 200, 'GB'),
    lead: lead('CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-scotland',
    rationale: 'Scotland is part of the United Kingdom.',
    company: company('FinTech', 200, 'Scotland'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-wales',
    rationale: 'Wales is part of the United Kingdom.',
    company: company('FinTech', 200, 'Wales'),
    lead: lead('CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-cty-trailing-space',
    rationale: 'Trailing whitespace is formatting.',
    company: company('Software', 200, 'Canada '),
    lead: lead('CEO'),
    expectedQualified: true,
  },

  // --- Country: adversarial near-misses ---------------------------------------
  {
    id: 'adv-cty-ireland',
    rationale: 'The Republic of Ireland is not in the United Kingdom; "Ireland" must not alias to UK.',
    company: company('B2B SaaS', 200, 'Ireland'),
    lead: lead('CFO'),
    expectedQualified: false,
  },
  {
    id: 'adv-cty-new-zealand',
    rationale: 'New Zealand is a neighbour of Australia, not Australia.',
    company: company('B2B SaaS', 200, 'New Zealand'),
    lead: lead('CFO'),
    expectedQualified: false,
  },
  {
    id: 'ext-cty-india',
    rationale: 'India is not a target country for this ICP.',
    company: company('B2B SaaS', 200, 'India'),
    lead: lead('CFO'),
    expectedQualified: false,
  },
  {
    id: 'ext-cty-null',
    rationale: 'Unknown country is a compliance risk, not a match.',
    company: company('B2B SaaS', 200, null),
    lead: lead('CFO'),
    expectedQualified: false,
  },

  // --- Role: real-world title variants of target personas ---------------------
  {
    id: 'ext-role-co-founder-hyphen',
    rationale: '"Co-Founder" is a founder.',
    company: company('B2B SaaS'),
    lead: lead('Co-Founder'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-cofounder-and-ceo',
    rationale: 'Compound title containing a target persona.',
    company: company('B2B SaaS'),
    lead: lead('Co-founder & CEO'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-vice-president-finance',
    rationale: '"Vice President of Finance" is the VP Finance persona spelled out.',
    company: company('FinTech'),
    lead: lead('Vice President of Finance'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-vp-of-sales',
    rationale: '"VP of Sales" is VP Sales.',
    company: company('B2B SaaS'),
    lead: lead('VP of Sales'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-vice-president-comma-sales',
    rationale: '"Vice President, Sales" is VP Sales.',
    company: company('B2B SaaS'),
    lead: lead('Vice President, Sales'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-svp-finance',
    rationale: 'A Senior VP of Finance is at least as senior as the VP Finance persona.',
    company: company('FinTech'),
    lead: lead('SVP Finance'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-senior-vice-president-sales',
    rationale: 'Spelled-out senior VP title.',
    company: company('Software'),
    lead: lead('Senior Vice President of Sales'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-interim-cfo',
    rationale: 'An interim CFO currently holds the role and signs off spend.',
    company: company('B2B SaaS'),
    lead: lead('Interim CFO'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-acting-parenthetical',
    rationale: 'A parenthetical qualifier does not change the persona.',
    company: company('B2B SaaS'),
    lead: lead('VP Sales (Acting)'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-cfo-slash-coo',
    rationale: 'Dual-hat title containing a target persona.',
    company: company('B2B SaaS'),
    lead: lead('CFO/COO'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-vp-finance-and-ops',
    rationale: '"VP Finance & Operations" is still the VP Finance persona.',
    company: company('FinTech'),
    lead: lead('VP Finance & Operations'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-head-of-growth-marketing',
    rationale: 'A Head of Growth Marketing owns growth.',
    company: company('B2B SaaS'),
    lead: lead('Head of Growth Marketing'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-owner',
    rationale: 'The owner of the business is treated as its founder.',
    company: company('Software', 80),
    lead: lead('Owner'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-lowercase',
    rationale: 'Casing must not matter.',
    company: company('B2B SaaS'),
    lead: lead('ceo'),
    expectedQualified: true,
  },
  {
    id: 'ext-role-chief-financial-officer-abbr',
    rationale: 'Long form with the abbreviation in parentheses.',
    company: company('B2B SaaS'),
    lead: lead('Chief Financial Officer (CFO)'),
    expectedQualified: true,
  },

  // --- Role: adversarial near-misses -----------------------------------------
  {
    id: 'adv-role-international-contains-intern',
    rationale:
      '"International" contains the substring "intern"; a substring blocklist would ' +
      'wrongly reject a VP of Sales.',
    company: company('B2B SaaS'),
    lead: lead('VP Sales, International'),
    expectedQualified: true,
  },
  {
    id: 'adv-role-former-cfo',
    rationale: 'A former CFO no longer holds the role.',
    company: company('B2B SaaS'),
    lead: lead('Former CFO'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-ex-ceo',
    rationale: '"Ex-CEO" no longer holds the role.',
    company: company('B2B SaaS'),
    lead: lead('Ex-CEO'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-retired-cfo',
    rationale: 'A retired CFO no longer holds the role.',
    company: company('B2B SaaS'),
    lead: lead('Retired CFO'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-advisor-to-ceo',
    rationale: '"Advisor to the CEO" contains "CEO" but advises rather than decides.',
    company: company('B2B SaaS'),
    lead: lead('Advisor to the CEO'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-assistant-to-cfo',
    rationale: '"Assistant to the CFO" supports the decision maker.',
    company: company('B2B SaaS'),
    lead: lead('Assistant to the CFO'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-chief-of-staff',
    rationale: '"Chief of Staff to the CEO" supports the decision maker.',
    company: company('B2B SaaS'),
    lead: lead('Chief of Staff to the CEO'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-product-owner',
    rationale: '"Product Owner" is a Scrum role; it must not match the owner-as-founder rule.',
    company: company('B2B SaaS'),
    lead: lead('Product Owner'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-founding-engineer',
    rationale: '"Founding Engineer" is an early employee, not a founder.',
    company: company('B2B SaaS'),
    lead: lead('Founding Engineer'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-founders-associate',
    rationale: '"Founder\'s Associate" works for a founder; the possessive must not read as "founder".',
    company: company('B2B SaaS'),
    lead: lead("Founder's Associate"),
    expectedQualified: false,
  },
  {
    id: 'adv-role-avp-finance',
    rationale: 'An Assistant Vice President (AVP) is a mid-level title, not the VP Finance persona.',
    company: company('FinTech'),
    lead: lead('Assistant Vice President, Finance'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-cfo-office-coordinator',
    rationale: 'A coordinator in the CFO office is support staff.',
    company: company('B2B SaaS'),
    lead: lead('CFO Office Coordinator'),
    expectedQualified: false,
  },
  {
    id: 'adv-role-growth-hacker',
    rationale: 'Shares the word "growth" with Head of Growth but is an individual contributor.',
    company: company('B2B SaaS'),
    lead: lead('Growth Hacker'),
    expectedQualified: false,
  },
  {
    id: 'ext-role-vp-engineering',
    rationale: 'A VP, but not of a target function.',
    company: company('B2B SaaS'),
    lead: lead('VP Engineering'),
    expectedQualified: false,
  },
  {
    id: 'ext-role-finance-manager',
    rationale: 'Finance, but not at decision-maker level.',
    company: company('FinTech'),
    lead: lead('Finance Manager'),
    expectedQualified: false,
  },
  {
    id: 'ext-role-board-member',
    rationale: 'Board members are not the buyer persona.',
    company: company('B2B SaaS'),
    lead: lead('Board Member'),
    expectedQualified: false,
  },

  // --- Multiple axes ----------------------------------------------------------
  {
    id: 'ext-multi-all-unknown',
    rationale: 'Nothing is known; nothing can be confirmed.',
    company: { industry: null, employeeCount: null, country: null },
    lead: lead(null),
    expectedQualified: false,
  },
  {
    id: 'ext-multi-alias-everything',
    rationale: 'Every axis uses a non-canonical but equivalent form.',
    company: company('Computer Software', 75, 'U.S.A.'),
    lead: lead('Vice President of Sales'),
    expectedQualified: true,
  },
  {
    id: 'adv-multi-fits-but-former',
    rationale: 'A perfect company with a former decision maker is still not a lead.',
    company: company('FinTech', 300, 'United Kingdom'),
    lead: lead('Ex-CFO'),
    expectedQualified: false,
  },
];
