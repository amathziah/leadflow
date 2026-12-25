import { prisma } from '../../db/prisma.js';
import { statusAfterPipelineStage } from './leadStatus.js';
import { IcpService } from '../icp/icpService.js';
import { ReviewService } from '../outreach/reviewService.js';
import logger from '../../shared/logger.js';
import { BadRequestError } from '../../shared/errors.js';
import { OutcomeService } from '../outcomes/outcomeService.js';
import { STOP_SAMPLE_RATE } from './routing.js';
import { countryMatches, industryMatches, normalize, roleVerdict } from './icpMatchers.js';
import { ENRICHABLE_FIELDS, evaluateCriteria, fieldLabel, storedCriteria, type FitOutcome, type FitSubject } from './icpCriteria.js';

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

export interface FitCheck {
  passed: boolean;
  reason: string;
  value?: string | number | null;
  label?: string;
  kind?: string;
  state?: string;
  points?: number;
  field?: string;
  /** Set when the value is an estimate: what produced it. */
  estimatedBy?: string;
}

/** A lead's qualification, from custom criteria or the four fixed checks. */
export interface FitResult {
  outcome: FitOutcome;
  isQualified: boolean;
  /** `criteria`: the ICP's own rules; `none`: the ICP has no rules yet, so nothing was decided. */
  mode: 'criteria' | 'none';
  checks: Record<string, FitCheck>;
  reasons: string[];
  disqualificationReasons: string[];
  /** Why a person has to decide (must-have data missing). */
  reviewReasons: string[];
  missingFields: string[];
  /** True when every missing field is one enrichment can fill. */
  canEnrich: boolean;
  fitPoints: number;
  fitMax: number;
  /** Set when a person decided this lead's fit by hand. */
  override?: FitOverride;
}

export interface FitOverride {
  decision: 'QUALIFIED' | 'DISQUALIFIED';
  at: string;
  note?: string;
}

export const NO_RULES_REASON = 'Your ideal customer profile has no rules yet. Describe your customer in ICP Studio first.';

const readOverride = (metadata: unknown): FitOverride | undefined => {
  const o = (metadata as any)?.fitOverride;
  return o && (o.decision === 'QUALIFIED' || o.decision === 'DISQUALIFIED') ? o : undefined;
};

/** Enrichment sources that state a value rather than estimate it. */
export const IMPORTED_SOURCE = 'Imported data';
export const CONFIRMED_SOURCE = 'Confirmed by a person';
const KNOWN_SOURCES = new Set([IMPORTED_SOURCE, CONFIRMED_SOURCE]);

/** The title older imports wrote when a row had none; it says nothing about the person. */
const PLACEHOLDER_ROLE = 'Key Decision Maker';
const knownRole = (role: string | null | undefined) => (role && role !== PLACEHOLDER_ROLE ? role : null);

/** Company fields a person can correct from a fit review. */
const FIXABLE_FIELDS = new Set(['industry', 'country', 'employeeCount', 'fundingStage', 'technologies', 'city', 'role']);

export class QualificationService {
  /** Fields whose current value is an estimate, with what produced it, per company. */
  static async estimatedFields(companyIds: string[]): Promise<Map<string, Map<string, string>>> {
    const records = await prisma.enrichmentRecord.findMany({
      where: { companyId: { in: companyIds } },
      orderBy: { fetchedAt: 'asc' },
      select: { companyId: true, field: true, source: true },
    });
    const byCompany = new Map<string, Map<string, string>>();
    for (const r of records) {
      const fields = byCompany.get(r.companyId) ?? new Map<string, string>();
      // The newest record wins, so a value a person confirmed stops being an estimate.
      if (KNOWN_SOURCES.has(r.source)) fields.delete(r.field);
      else fields.set(r.field, r.source);
      byCompany.set(r.companyId, fields);
    }
    return byCompany;
  }

  /**
   * The original four fixed checks, kept as a pure function for the matching
   * evaluation suite (evals/qualificationEval.ts). Leads are no longer
   * qualified with it: `assess` applies the customer's own rules only.
   *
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
    const industryPassed = industryMatches(company.industry, icp.targetIndustries);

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
    const countryPassed = countryMatches(company.country, icp.targetCountries);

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
    const verdict = roleVerdict(lead.role, icp.targetRoles);
    const rolePassed = verdict.matched;
    const isSupportRole = verdict.support;
    const isFormerRole = verdict.former;
    const role = verdict.known ? 'known' : '';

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

  /** What the criteria evaluator knows about a lead and its company. */
  static subjectFor(lead: any): FitSubject {
    const company = lead.company ?? {};
    const custom = (lead.metadata as any)?.custom;
    return {
      industry: company.industry || lead.industry,
      country: company.country,
      role: knownRole(lead.role) || knownRole(lead.contactRole),
      employeeCount: company.employeeCount,
      fundingStage: company.fundingStage || lead.fundingStage,
      technologies: company.technologies?.length ? company.technologies : lead.technologies,
      city: company.city,
      companyName: company.name || lead.companyName,
      domain: company.domain,
      email: lead.email,
      custom: custom && typeof custom === 'object' ? custom : null,
    };
  }

  /** Qualifies a lead against an ICP without touching the database. */
  static assess(lead: any, icp: any, estimated?: ReadonlyMap<string, string>): FitResult {
    // Only the customer's own rules decide. Without rules nothing is guessed:
    // the lead waits for the ICP to be set up.
    const criteria = storedCriteria(icp.criteria);
    if (!criteria.length) {
      return {
        outcome: 'FIT_REVIEW',
        isQualified: false,
        mode: 'none',
        checks: {},
        reasons: [],
        disqualificationReasons: [],
        reviewReasons: [NO_RULES_REASON],
        missingFields: [],
        canEnrich: false,
        fitPoints: 0,
        fitMax: 0,
      };
    }
    const fit = evaluateCriteria(this.subjectFor(lead), criteria, estimated);
    let result: FitResult = {
      outcome: fit.outcome,
      isQualified: fit.outcome === 'QUALIFIED',
      mode: 'criteria',
      checks: Object.fromEntries(fit.results.map((r) => [r.id, { passed: r.passed, reason: r.reason, value: r.value, label: r.label, kind: r.kind, state: r.state, points: r.points, field: r.field, estimatedBy: r.estimatedBy }])),
      reasons: fit.reasons,
      disqualificationReasons: fit.disqualificationReasons,
      reviewReasons: fit.reviewReasons,
      missingFields: fit.missingFields,
      canEnrich: fit.missingFields.length > 0 && fit.missingFields.every((f) => ENRICHABLE_FIELDS.has(f)),
      fitPoints: fit.fitPoints,
      fitMax: fit.fitMax,
    };

    const override = readOverride(lead.metadata);
    if (override) {
      const note = `Decided by a person on ${new Date(override.at).toLocaleDateString('en-GB')}: ${override.decision === 'QUALIFIED' ? 'a fit' : 'not a fit'}${override.note ? ` (${override.note})` : ''}`;
      result = {
        ...result,
        outcome: override.decision,
        isQualified: override.decision === 'QUALIFIED',
        override,
        canEnrich: false,
        reasons: override.decision === 'QUALIFIED' ? [note, ...result.reasons] : result.reasons,
        disqualificationReasons: override.decision === 'DISQUALIFIED' ? [note, ...result.disqualificationReasons] : [],
        reviewReasons: [],
      };
    }
    return result;
  }

  private static async load(leadId: string, customIcpId?: string) {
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

    const estimated = (await this.estimatedFields([lead.company.id])).get(lead.company.id);
    return { lead: { ...lead, company: lead.company }, icp, result: this.assess(lead, icp, estimated) };
  }

  /**
   * Whether what was imported already rules this lead out, so nothing is spent
   * on enriching it. Missing values and estimates never stop a lead here.
   */
  static async excludedByImport(leadId: string): Promise<boolean> {
    const { result } = await this.load(leadId);
    if (result.override) return result.override.decision === 'DISQUALIFIED';
    return Object.values(result.checks).some((c) => c.state === 'failed' || c.state === 'excluded');
  }

  /**
   * Qualifies a lead in the database and updates statuses deterministically.
   */
  static async evaluateLead(leadId: string, customIcpId?: string) {
    const { lead, icp, result } = await this.load(leadId, customIcpId);
    const newStatus = result.outcome;
    const disqualificationReason =
      result.outcome === 'DISQUALIFIED' ? result.disqualificationReasons.join('; ')
      : result.outcome === 'FIT_REVIEW' ? `Needs fit review: ${result.reviewReasons.join('; ')}`
      : null;

    // Update Company status if it was in candidate state
    if (lead.company.status === 'CANDIDATE' && result.outcome !== 'FIT_REVIEW') {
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
      await ReviewService.supersedeOpenDrafts(lead.id, result.outcome === 'FIT_REVIEW' ? 'Lead needs a fit review' : `Lead disqualified: ${disqualificationReason}`);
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
          deltaDescription: `ICP qualification ${result.outcome === 'QUALIFIED' ? 'passed' : result.outcome === 'FIT_REVIEW' ? 'needs review' : 'failed'} against ${icp.name}.`,
          metadata: {
            icpId: icp.id,
            icpName: icp.name,
            rulesVersion: icp.rulesVersion,
            isQualified: result.isQualified,
            outcome: result.outcome,
            mode: result.mode,
            checks: result.checks,
            reasons: result.reasons,
            disqualificationReasons: result.disqualificationReasons,
            reviewReasons: result.reviewReasons,
            missingFields: result.missingFields,
            fitPoints: result.fitPoints,
            fitMax: result.fitMax,
            override: result.override ?? null,
          } as any,
        },
      });
    } catch (error: any) {
      logger.warn(`Could not persist qualification trace for lead ${lead.id}: ${error.message}`);
    }

    // A few stopped leads, picked at random, go to a person: the only way to
    // know how often the rules stop a lead they should not.
    if (result.outcome === 'DISQUALIFIED' && !result.override && lead.status !== 'DISQUALIFIED' && Math.random() < STOP_SAMPLE_RATE) {
      await prisma.stopCheck.create({ data: { leadId: lead.id, rulesVersion: icp.rulesVersion, reason: (disqualificationReason ?? '').slice(0, 500) } });
    }

    logger.info(`⚖️ Evaluated Lead ${lead.fullName} (${lead.companyName}): ${newStatus} (${result.mode}).`);
    return { lead: updatedLead, qualification: { ...result, rulesVersion: icp.rulesVersion } };
  }

  /**
   * Records a person's fit decision on a lead (typically one in FIT_REVIEW),
   * or clears it. Later runs follow the decision until it is cleared.
   */
  static async setFitDecision(leadId: string, decision: 'QUALIFIED' | 'DISQUALIFIED' | 'CLEAR', note?: string) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw new Error(`Lead not found: ${leadId}`);
    const metadata = { ...((lead.metadata as Record<string, unknown>) ?? {}) };
    if (decision === 'CLEAR') delete metadata.fitOverride;
    else metadata.fitOverride = { decision, at: new Date().toISOString(), ...(note ? { note: note.slice(0, 300) } : {}) };
    await prisma.lead.update({ where: { id: leadId }, data: { metadata: metadata as any } });
    if (decision !== 'CLEAR') await OutcomeService.record('FIT_FIXED', { leadId }, { decision, from: lead.status, note });
    return this.evaluateLead(leadId);
  }

  /**
   * Saves a person's correction (or confirmation) of one field, then applies
   * the rules again. The value now counts as known: the company keeps it, no
   * later enrichment replaces it, and a rule failing on it stops the lead.
   */
  static async fixField(leadId: string, field: unknown, rawValue: unknown) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, include: { company: true } });
    if (!lead?.company) throw new Error(`Lead not found: ${leadId}`);
    if (typeof field !== 'string' || !(FIXABLE_FIELDS.has(field) || field.startsWith('custom:'))) throw new BadRequestError('That field cannot be corrected here.');
    const text = String(Array.isArray(rawValue) ? rawValue.join(', ') : rawValue ?? '').trim().slice(0, 300);
    if (!text) throw new BadRequestError(`Enter a value for ${fieldLabel(field)}.`);

    let value: string | number | string[] = text;
    if (field === 'employeeCount') {
      value = Number(text.replace(/[,\s]/g, ''));
      if (!Number.isInteger(value) || value < 1) throw new BadRequestError('Employees must be a whole number.');
    }
    if (field === 'technologies') value = text.split(/[,;|]/).map((t) => t.trim()).filter(Boolean);

    const subject = this.subjectFor(lead);
    const custom = field.startsWith('custom:') ? field.slice(7) : null;
    const before = custom ? subject.custom?.[custom] ?? null : (subject as any)[field] ?? null;
    const source = (await this.estimatedFields([lead.company.id])).get(lead.company.id)?.get(field) ?? null;

    if (custom) {
      const metadata = (lead.metadata as Record<string, any>) ?? {};
      await prisma.lead.update({ where: { id: leadId }, data: { metadata: { ...metadata, custom: { ...(metadata.custom ?? {}), [custom]: text } } } });
    } else if (field === 'role') {
      await prisma.lead.update({ where: { id: leadId }, data: { role: text, contactRole: text } });
    } else {
      await prisma.company.update({ where: { id: lead.company.id }, data: { [field]: value } });
      if (field === 'industry' || field === 'fundingStage') await prisma.lead.updateMany({ where: { companyId: lead.company.id }, data: { [field]: text } });
      await prisma.enrichmentRecord.create({
        data: { companyId: lead.company.id, field, value: Array.isArray(value) ? value : { val: value }, source: CONFIRMED_SOURCE, confidence: 1 },
      });
    }
    await OutcomeService.record('FIT_FIXED', { leadId }, { field, from: before, to: value, estimatedBy: source, unchanged: JSON.stringify(before) === JSON.stringify(value) });
    return this.evaluateLead(leadId);
  }

  // --- Stopped leads, sampled for a person to check -------------------------

  static async openStopChecks(limit = 20) {
    return prisma.stopCheck.findMany({
      where: { verdict: null, lead: { status: 'DISQUALIFIED' } },
      include: { lead: { select: { id: true, companyName: true, fullName: true, role: true, website: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  /** Records whether a stop was right. A wrong stop also marks the lead as a fit. */
  static async answerStopCheck(id: string, right: boolean) {
    const { count } = await prisma.stopCheck.updateMany({ where: { id, verdict: null }, data: { verdict: right ? 'RIGHT' : 'WRONG', decidedAt: new Date() } });
    if (!count) throw new BadRequestError('That check was already answered.');
    const check = await prisma.stopCheck.findUniqueOrThrow({ where: { id }, include: { lead: { select: { id: true, companyId: true } } } });
    await OutcomeService.record('STOP_CHECKED', { leadId: check.leadId }, { right, reason: check.reason, rulesVersion: check.rulesVersion });
    if (!right) await this.setFitDecision(check.leadId, 'QUALIFIED', 'Found in a check of stopped leads');
    return check.lead;
  }
}
