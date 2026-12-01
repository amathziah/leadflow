import { prisma } from '../../db/prisma.js';
import { IcpService } from '../icp/icpService.js';
import { QualificationService } from './qualificationService.js';
import logger from '../../shared/logger.js';

export interface ScoreExplanationItem {
  factor: string;
  points: number;
  max: number;
  reason: string;
}

export interface ScoreBreakdown {
  industryFit: number;
  companySize: number;
  growthSignals: number;
  technologyFit: number;
  roleFit: number;
  engagement: number;
}

export interface ScoreCalculationResult {
  totalScore: number;
  breakdown: ScoreBreakdown;
  explanation: ScoreExplanationItem[];
  formulaVersion: string;
  timestamp: string;
  previousScore: number | null;
  scoreDelta: number | null;
  changeReason?: string;
}

export interface ScoringInput {
  company: {
    industry: string | null;
    employeeCount: number | null;
    country: string | null;
    technologies: string[];
    fundingStage: string | null;
  };
  signals: Array<{ type: string; headline: string }>;
  lead: { role: string | null; conversationStage: string };
  icp: {
    targetIndustries: string[];
    minEmployees: number;
    maxEmployees: number;
    targetCountries: string[];
    targetRoles: string[];
    requiredTechnologies: string[];
  };
}

const FACTOR = {
  industry: 'Industry Fit (25%)',
  size: 'Company Size (20%)',
  growth: 'Growth Signals (20%)',
  tech: 'Technology Fit (15%)',
  role: 'Role Fit (10%)',
  engagement: 'Engagement / Timing (10%)',
} as const;

/** Titles that carry budget influence even when they are not a named ICP persona. */
const SENIOR_TITLE = /\b(chief|vp|vice president|head|director|president|partner|controller)\b/i;

const ENGAGEMENT_POINTS: Record<string, { points: number; reason: string }> = {
  MEETING_BOOKED: { points: 10, reason: 'Meeting booked' },
  MEETING_REQUESTED: { points: 10, reason: 'Prospect asked for a meeting' },
  ENGAGED: { points: 8, reason: 'Prospect is in an active conversation' },
  CONNECTED: { points: 6, reason: 'Prospect has connected' },
  OBJECTION_HANDLING: { points: 4, reason: 'Prospect replied with an objection or question' },
  CLOSED_CONVERTED: { points: 10, reason: 'Converted' },
  UNRESPONSIVE: { points: 0, reason: 'Prospect declined or stopped responding' },
  NEW_LEAD: { points: 0, reason: 'No engagement recorded yet' },
};

const lc = (s: string) => s.trim().toLowerCase();

export class ScoringService {
  /**
   * v2: every factor is measured against the active ICP and recorded data.
   * v1 hardcoded its own industries, headcount band and personas, and gave
   * baseline points with fixed explanations regardless of the evidence.
   */
  public static readonly FORMULA_VERSION = 'v2.0.0';

  /** Pure scoring function: no database access, so it can be tested directly. */
  static computeScore(input: ScoringInput): { breakdown: ScoreBreakdown; explanation: ScoreExplanationItem[]; totalScore: number } {
    const { company, signals, lead, icp } = input;
    const explanation: ScoreExplanationItem[] = [];
    const push = (factor: string, points: number, max: number, reason: string) => {
      explanation.push({ factor, points, max, reason: `+${points} ${reason}` });
      return points;
    };

    const qualification = QualificationService.qualify(
      { industry: company.industry, employeeCount: company.employeeCount, country: company.country },
      { role: lead.role },
      icp
    );

    // 1. Industry Fit (25)
    let industry: number;
    if (icp.targetIndustries.length === 0) {
      industry = push(FACTOR.industry, 25, 25, 'ICP has no industry restriction');
    } else if (!company.industry) {
      industry = push(FACTOR.industry, 0, 25, 'Industry unknown');
    } else if (qualification.checks.industryMatch.passed) {
      industry = push(FACTOR.industry, 25, 25, `'${company.industry}' matches the ICP's target industries`);
    } else {
      industry = push(FACTOR.industry, 0, 25, `'${company.industry}' is not a target industry`);
    }

    // 2. Company Size (20)
    let size: number;
    const count = company.employeeCount;
    if (count === null || count === undefined) {
      size = push(FACTOR.size, 0, 20, 'Headcount unknown');
    } else if (count >= icp.minEmployees && count <= icp.maxEmployees) {
      size = push(FACTOR.size, 20, 20, `${count} employees, within the ICP range ${icp.minEmployees}–${icp.maxEmployees}`);
    } else {
      size = push(FACTOR.size, 0, 20, `${count} employees, outside the ICP range ${icp.minEmployees}–${icp.maxEmployees}`);
    }

    // 3. Growth Signals (20) — reasons quote the evidence that earned the points.
    const funding = signals.find((s) => s.type === 'FUNDING_ROUND');
    const hiring = signals.find((s) => s.type === 'HIRING_GROWTH');
    const expansion = signals.find((s) => s.type === 'GEO_EXPANSION');
    let growth = 0;
    const growthReasons: string[] = [];
    if (funding) {
      growth += 10;
      growthReasons.push(`+10 Funding signal: ${funding.headline}`);
    } else if (company.fundingStage) {
      growth += 5;
      growthReasons.push(`+5 Funding stage on record: ${company.fundingStage}`);
    }
    if (hiring) {
      growth += 10;
      growthReasons.push(`+10 Hiring signal: ${hiring.headline}`);
    }
    if (expansion && growth < 20) {
      const add = Math.min(5, 20 - growth);
      growth += add;
      growthReasons.push(`+${add} Expansion signal: ${expansion.headline}`);
    }
    growth = Math.min(20, growth);
    explanation.push({
      factor: FACTOR.growth,
      points: growth,
      max: 20,
      reason: growthReasons.length > 0 ? growthReasons.join('; ') : '+0 No growth signals detected',
    });

    // 4. Technology Fit (15)
    let tech: number;
    const required = icp.requiredTechnologies.filter((t) => t.trim());
    if (required.length === 0) {
      tech = push(FACTOR.tech, 15, 15, 'ICP has no required technologies');
    } else if (company.technologies.length === 0) {
      tech = push(FACTOR.tech, 0, 15, 'Technology stack unknown');
    } else {
      const stack = company.technologies.map(lc);
      const matched = required.filter((r) => stack.some((t) => t === lc(r) || t.split(/[\s/,.-]+/).includes(lc(r))));
      tech = Math.round((matched.length / required.length) * 15);
      push(
        FACTOR.tech,
        tech,
        15,
        matched.length > 0
          ? `Uses ${matched.length} of ${required.length} required technologies: ${matched.join(', ')}`
          : `Uses none of the required technologies (${required.join(', ')})`
      );
    }

    // 5. Role Fit (10)
    let role: number;
    if (!lead.role) {
      role = push(FACTOR.role, 0, 10, 'Role unknown');
    } else if (icp.targetRoles.length > 0 && qualification.checks.roleMatch.passed) {
      role = push(FACTOR.role, 10, 10, `'${lead.role}' is a target persona`);
    } else if (icp.targetRoles.length === 0) {
      role = push(FACTOR.role, 10, 10, 'ICP has no role restriction');
    } else if (SENIOR_TITLE.test(lead.role) && !/assistant|support|coordinator/i.test(lead.role)) {
      role = push(FACTOR.role, 5, 10, `'${lead.role}' is senior but not a target persona`);
    } else {
      role = push(FACTOR.role, 0, 10, `'${lead.role}' is not a target persona`);
    }

    // 6. Engagement (10) — from the recorded conversation stage only.
    const stage = ENGAGEMENT_POINTS[lead.conversationStage] ?? { points: 0, reason: `Stage ${lead.conversationStage}` };
    const engagement = push(FACTOR.engagement, stage.points, 10, stage.reason);

    const breakdown: ScoreBreakdown = {
      industryFit: industry,
      companySize: size,
      growthSignals: growth,
      technologyFit: tech,
      roleFit: role,
      engagement,
    };
    const totalScore = Math.min(100, Object.values(breakdown).reduce((a, b) => a + b, 0));
    return { breakdown, explanation, totalScore };
  }

  /**
   * Calculates and persists the multi-factor explainable score for a Lead & Company
   */
  static async scoreLead(leadId: string): Promise<ScoreCalculationResult> {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        company: { include: { signals: true } },
        scores: { orderBy: { scoredAt: 'desc' }, take: 1 },
      },
    });

    if (!lead || !lead.company) {
      throw new Error(`Lead or associated company not found: ${leadId}`);
    }

    const company = lead.company;
    const icp = await IcpService.getActiveIcp(lead.orgId || undefined);
    if (!icp) throw new Error('No active ICP Profile configured.');

    const { breakdown, explanation, totalScore } = this.computeScore({
      company: {
        industry: company.industry || lead.industry,
        employeeCount: company.employeeCount,
        country: company.country,
        technologies: company.technologies,
        fundingStage: company.fundingStage,
      },
      // Each growth factor uses the first signal of its type: make that the
      // best one. A signal quoted from a stored page before one from model
      // memory; then one whose source is dated, newest first. Detection time
      // says when we looked, not when it happened, so undated signals go last.
      signals: [...company.signals].sort((a, b) =>
        Number(b.verification === 'EVIDENCED') - Number(a.verification === 'EVIDENCED') ||
        Number(Boolean(b.evidenceDate)) - Number(Boolean(a.evidenceDate)) ||
        (b.evidenceDate?.getTime() ?? 0) - (a.evidenceDate?.getTime() ?? 0) ||
        b.detectedAt.getTime() - a.detectedAt.getTime()),
      lead: { role: lead.role || lead.contactRole, conversationStage: lead.conversationStage },
      icp,
    });

    const previousScore = lead.leadScore;
    const scoreDelta = previousScore !== null ? totalScore - previousScore : null;

    let changeReason: string | undefined;
    if (scoreDelta !== null && scoreDelta !== 0) {
      changeReason = `Score ${scoreDelta > 0 ? 'increased' : 'decreased'} from ${previousScore} to ${totalScore}`;
      const drivers = this.describeChanges(lead.scores[0], breakdown);
      changeReason += drivers ? `: ${drivers}.` : '.';

      await prisma.leadMemoryItem.create({
        data: {
          leadId: lead.id,
          companyId: company.id,
          eventType: 'SCORE_CHANGE',
          deltaDescription: changeReason,
          previousScore,
          newScore: totalScore,
          metadata: { breakdown: explanation as any, formulaVersion: this.FORMULA_VERSION },
        },
      });
      logger.info(`📈 Lead Memory: Score change detected for ${lead.fullName} (${company.name}): ${previousScore} -> ${totalScore}`);
    }

    await prisma.leadScore.create({
      data: {
        leadId: lead.id,
        companyId: company.id,
        totalScore,
        industryFitScore: breakdown.industryFit,
        sizeFitScore: breakdown.companySize,
        growthFitScore: breakdown.growthSignals,
        techFitScore: breakdown.technologyFit,
        roleFitScore: breakdown.roleFit,
        engagementScore: breakdown.engagement,
        formulaVersion: this.FORMULA_VERSION,
        explanation: explanation as any,
      },
    });

    await prisma.lead.update({
      where: { id: lead.id },
      data: { leadScore: totalScore },
    });

    logger.info(`🎯 Lead Scored: ${lead.fullName} (${company.name}) Total: ${totalScore}/100 [Version ${this.FORMULA_VERSION}]`);

    return {
      totalScore,
      breakdown,
      explanation,
      formulaVersion: this.FORMULA_VERSION,
      timestamp: new Date().toISOString(),
      previousScore,
      scoreDelta,
      changeReason,
    };
  }

  /** Lists the factors that moved since the last stored score. */
  private static describeChanges(
    previous: {
      industryFitScore: number;
      sizeFitScore: number;
      growthFitScore: number;
      techFitScore: number;
      roleFitScore: number;
      engagementScore: number;
      formulaVersion: string;
    } | undefined,
    current: ScoreBreakdown
  ): string {
    if (!previous) return '';
    const pairs: Array<[string, number, number]> = [
      ['industry fit', previous.industryFitScore, current.industryFit],
      ['company size', previous.sizeFitScore, current.companySize],
      ['growth signals', previous.growthFitScore, current.growthSignals],
      ['technology fit', previous.techFitScore, current.technologyFit],
      ['role fit', previous.roleFitScore, current.roleFit],
      ['engagement', previous.engagementScore, current.engagement],
    ];
    const changes = pairs
      .filter(([, before, after]) => before !== after)
      .map(([name, before, after]) => `${name} ${after > before ? '+' : ''}${after - before}`);
    const versionNote =
      previous.formulaVersion !== this.FORMULA_VERSION
        ? ` (formula changed ${previous.formulaVersion} → ${this.FORMULA_VERSION})`
        : '';
    return changes.length > 0 ? `${changes.join(', ')}${versionNote}` : versionNote.trim();
  }
}
