import { prisma } from '../../db/prisma.js';
import { IcpService } from '../icp/icpService.js';
import { QualificationService } from './qualificationService.js';
import { evaluateCriteria, type Criterion, type FitSubject } from './icpCriteria.js';
import logger from '../../shared/logger.js';

export interface ScoreExplanationItem {
  factor: string;
  points: number;
  max: number;
  reason: string;
}

/** v3: fit with the customer's own rules, buying signals, engagement. */
export interface ScoreBreakdown {
  fit: number;
  signals: number;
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
  /** What is known about the lead and its company. */
  subject: FitSubject;
  /** The customer's own ICP rules. */
  criteria: Criterion[];
  signals: Array<{ type: string; headline: string; verification?: string | null }>;
  lead: { conversationStage: string };
}

export const SCORE_BUDGET = { fit: 65, signals: 25, engagement: 10 } as const;

const SIGNAL_POINTS: Record<string, number> = {
  FUNDING_ROUND: 10,
  HIRING_GROWTH: 10,
  GEO_EXPANSION: 5,
  LEADERSHIP_CHANGE: 5,
  TECH_ADOPTION: 5,
  MARKET_MOVE: 5,
};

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

/** Splits a whole-number budget by weight so the parts add up exactly (largest remainder). */
export const allocate = (budget: number, weights: number[]): number[] => {
  const total = weights.reduce((a, b) => a + b, 0);
  if (!total) return weights.map(() => 0);
  const raw = weights.map((w) => (budget * w) / total);
  const out = raw.map(Math.floor);
  let left = budget - out.reduce((a, b) => a + b, 0);
  raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]).forEach(([, i]) => {
    if (left > 0) { out[i]++; left--; }
  });
  return out;
};

export class ScoringService {
  /**
   * v3: the fit part is the customer's own ICP rules, not LeadFlow's.
   * v2 measured six fixed factors (industry 25, size 20, growth 20, tech 15,
   * role 10, engagement 10) against fixed ICP fields; v1 hardcoded its own
   * industries, headcount band and personas.
   */
  public static readonly FORMULA_VERSION = 'v3.0.0';

  /** Pure scoring function: no database access, so it can be tested directly. */
  static computeScore(input: ScoringInput): { breakdown: ScoreBreakdown; explanation: ScoreExplanationItem[]; totalScore: number } {
    const explanation: ScoreExplanationItem[] = [];

    // 1. Fit with the customer's rules (65). Must-haves share half the budget
    // when there are nice-to-haves too (all of it otherwise); nice-to-haves
    // share the rest by their weights. Exclusions only gate, so score nothing.
    const fit = evaluateCriteria(input.subject, input.criteria);
    const musts = fit.results.filter((r) => r.kind === 'must');
    const nices = fit.results.filter((r) => r.kind === 'nice');
    const mustBudget = !musts.length ? 0 : nices.length ? Math.round(SCORE_BUDGET.fit / 2) : SCORE_BUDGET.fit;
    const niceBudget = nices.length ? SCORE_BUDGET.fit - mustBudget : 0;
    const mustShares = allocate(mustBudget, musts.map(() => 1));
    const niceWeights = nices.map((r) => input.criteria.find((c) => c.id === r.id)?.weight ?? 10);
    const niceShares = allocate(niceBudget, niceWeights);
    let fitPoints = 0;
    musts.forEach((r, i) => {
      // A must-have accepted without data earns nothing: the fit is unconfirmed.
      const earned = r.state === 'passed' && r.value !== null ? mustShares[i] : 0;
      fitPoints += earned;
      explanation.push({ factor: r.label, points: earned, max: mustShares[i], reason: `+${earned} ${r.reason}` });
    });
    nices.forEach((r, i) => {
      const earned = r.state === 'matched' ? niceShares[i] : 0;
      fitPoints += earned;
      explanation.push({ factor: r.label, points: earned, max: niceShares[i], reason: `+${earned} ${r.reason.replace(/^\+\d+: /, '')}` });
    });
    if (!musts.length && !nices.length) {
      explanation.push({ factor: 'Fit with your ideal customer', points: 0, max: SCORE_BUDGET.fit, reason: '+0 Your ICP has no rules to score against' });
    }

    // 2. Buying signals (25): evidence quoted from a stored page counts in
    // full; a signal from model memory counts half. One per type.
    const seen = new Set<string>();
    const signalReasons: string[] = [];
    let signals = 0;
    for (const signal of input.signals) {
      if (seen.has(signal.type)) continue;
      seen.add(signal.type);
      const base = SIGNAL_POINTS[signal.type] ?? 5;
      const verified = signal.verification === 'EVIDENCED';
      const points = verified ? base : Math.floor(base / 2);
      signals += points;
      signalReasons.push(`+${points} ${signal.headline}${verified ? '' : ' (unverified)'}`);
    }
    signals = Math.min(SCORE_BUDGET.signals, signals);
    explanation.push({
      factor: 'Buying signals',
      points: signals,
      max: SCORE_BUDGET.signals,
      reason: signalReasons.length ? signalReasons.join('; ') : '+0 No buying signals detected',
    });

    // 3. Engagement (10): from the recorded conversation stage only.
    const stage = ENGAGEMENT_POINTS[input.lead.conversationStage] ?? { points: 0, reason: `Stage ${input.lead.conversationStage}` };
    explanation.push({ factor: 'Engagement', points: stage.points, max: SCORE_BUDGET.engagement, reason: `+${stage.points} ${stage.reason}` });

    const breakdown: ScoreBreakdown = { fit: fitPoints, signals, engagement: stage.points };
    const totalScore = Math.min(100, fitPoints + signals + stage.points);
    return { breakdown, explanation, totalScore };
  }

  /**
   * Calculates and persists the explainable score for a Lead & Company.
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
      subject: QualificationService.subjectFor(lead),
      criteria: IcpService.rulesOf(icp),
      // One signal counts per type: make it the best one. A signal quoted
      // from a stored page before one from model memory; then one whose
      // source is dated, newest first.
      signals: [...company.signals].sort((a, b) =>
        Number(b.verification === 'EVIDENCED') - Number(a.verification === 'EVIDENCED') ||
        Number(Boolean(b.evidenceDate)) - Number(Boolean(a.evidenceDate)) ||
        (b.evidenceDate?.getTime() ?? 0) - (a.evidenceDate?.getTime() ?? 0) ||
        b.detectedAt.getTime() - a.detectedAt.getTime()),
      lead: { conversationStage: lead.conversationStage },
    });

    const previousScore = lead.leadScore;
    const scoreDelta = previousScore !== null ? totalScore - previousScore : null;

    let changeReason: string | undefined;
    if (scoreDelta !== null && scoreDelta !== 0) {
      changeReason = `Score ${scoreDelta > 0 ? 'increased' : 'decreased'} from ${previousScore} to ${totalScore}`;
      const drivers = this.describeChanges(lead.scores[0], explanation);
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
        fitScore: breakdown.fit,
        // The v2 factor columns stay for older rows; v3 records fit in
        // `fitScore` and leaves them at zero.
        industryFitScore: 0,
        sizeFitScore: 0,
        techFitScore: 0,
        roleFitScore: 0,
        growthFitScore: breakdown.signals,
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
    previous: { explanation: unknown; formulaVersion: string } | undefined,
    current: ScoreExplanationItem[]
  ): string {
    if (!previous) return '';
    if (previous.formulaVersion !== this.FORMULA_VERSION) return `formula changed ${previous.formulaVersion} → ${this.FORMULA_VERSION}`;
    const before = new Map((Array.isArray(previous.explanation) ? previous.explanation as ScoreExplanationItem[] : []).map((e) => [e.factor, e.points]));
    return current
      .filter((e) => (before.get(e.factor) ?? 0) !== e.points)
      .map((e) => `${e.factor} ${e.points > (before.get(e.factor) ?? 0) ? '+' : ''}${e.points - (before.get(e.factor) ?? 0)}`)
      .join(', ');
  }
}
