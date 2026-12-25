import { prisma } from '../../db/prisma.js';
import { IcpService } from '../icp/icpService.js';
import { QualificationService } from './qualificationService.js';
import { evaluateCriteria, type Criterion, type FitSubject } from './icpCriteria.js';
import { isFreshSignal } from './routing.js';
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
  /** How fit and signals share the points left after engagement; the defaults otherwise. */
  weights?: ScoreWeights;
}

export const SCORE_BUDGET = { fit: 65, signals: 25, engagement: 10 } as const;

/** Relative weight of fit and signals. Changed only when a person approves a suggestion (tuningService.ts). */
export interface ScoreWeights { fit: number; signals: number }
export const DEFAULT_WEIGHTS: ScoreWeights = { fit: SCORE_BUDGET.fit, signals: SCORE_BUDGET.signals };

export const weightsFrom = (settings: unknown): ScoreWeights => {
  const w = (settings as any)?.scoreWeights;
  return w && w.fit > 0 && w.signals >= 0 ? { fit: Number(w.fit), signals: Number(w.signals) } : DEFAULT_WEIGHTS;
};

/**
 * The points each part can earn; they always add up to 100. Before anyone has
 * been in touch, engagement cannot be earned, so its 10 points go to fit and
 * signals: a new lead can reach 100 and is not marked down for our silence.
 */
export const budgetFor = (conversationStage: string, weights: ScoreWeights = DEFAULT_WEIGHTS) => {
  const engagement = conversationStage === 'NEW_LEAD' ? 0 : SCORE_BUDGET.engagement;
  const [fit, signals] = allocate(100 - engagement, [weights.fit, weights.signals]);
  return { fit, signals, engagement };
};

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
   * v4: engagement counts only after first contact (budgetFor), evidence past
   * its age limit is ignored, and the fit/signals split can be tuned.
   * v3: the fit part is the customer's own ICP rules, not LeadFlow's.
   * v2 measured six fixed factors (industry 25, size 20, growth 20, tech 15,
   * role 10, engagement 10) against fixed ICP fields; v1 hardcoded its own
   * industries, headcount band and personas.
   */
  public static readonly FORMULA_VERSION = 'v4.0.0';

  /** Pure scoring function: no database access, so it can be tested directly. */
  static computeScore(input: ScoringInput): { breakdown: ScoreBreakdown; explanation: ScoreExplanationItem[]; totalScore: number } {
    const explanation: ScoreExplanationItem[] = [];
    const budget = budgetFor(input.lead.conversationStage, input.weights);

    // 1. Fit with the customer's rules. Must-haves share half the budget
    // when there are nice-to-haves too (all of it otherwise); nice-to-haves
    // share the rest by their weights. Exclusions only gate, so score nothing.
    const fit = evaluateCriteria(input.subject, input.criteria);
    const musts = fit.results.filter((r) => r.kind === 'must');
    const nices = fit.results.filter((r) => r.kind === 'nice');
    const mustBudget = !musts.length ? 0 : nices.length ? Math.round(budget.fit / 2) : budget.fit;
    const niceBudget = nices.length ? budget.fit - mustBudget : 0;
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
      explanation.push({ factor: 'Fit with your ideal customer', points: 0, max: budget.fit, reason: '+0 Your ICP has no rules to score against' });
    }

    // 2. Buying signals: evidence quoted from a stored page counts in
    // full; a signal from model memory counts half. One per type.
    const seen = new Set<string>();
    const counted: Array<{ headline: string; raw: number; verified: boolean }> = [];
    for (const signal of input.signals) {
      if (seen.has(signal.type)) continue;
      seen.add(signal.type);
      const base = SIGNAL_POINTS[signal.type] ?? 5;
      const verified = signal.verification === 'EVIDENCED';
      counted.push({ headline: signal.headline, raw: verified ? base : Math.floor(base / 2), verified });
    }
    // Strength adds up to at most 25, then scales to the points available.
    const strength = Math.min(SCORE_BUDGET.signals, counted.reduce((n, s) => n + s.raw, 0));
    const signals = Math.round((strength / SCORE_BUDGET.signals) * budget.signals);
    const shares = allocate(signals, counted.map((s) => s.raw));
    const signalReasons = counted.map((s, i) => `+${shares[i]} ${s.headline}${s.verified ? '' : ' (unverified)'}`);
    explanation.push({
      factor: 'Buying signals',
      points: signals,
      max: budget.signals,
      reason: signalReasons.length ? signalReasons.join('; ') : '+0 No buying signals detected',
    });

    // 3. Engagement: from the recorded conversation stage only, once there is one.
    const stage = ENGAGEMENT_POINTS[input.lead.conversationStage] ?? { points: 0, reason: `Stage ${input.lead.conversationStage}` };
    explanation.push({
      factor: 'Engagement', points: stage.points, max: budget.engagement,
      reason: budget.engagement ? `+${stage.points} ${stage.reason}` : 'Not counted until the lead has been contacted',
    });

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
        organization: { select: { settings: true } },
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
      signals: company.signals.filter((s) => isFreshSignal(s)).sort((a, b) =>
        Number(b.verification === 'EVIDENCED') - Number(a.verification === 'EVIDENCED') ||
        Number(Boolean(b.evidenceDate)) - Number(Boolean(a.evidenceDate)) ||
        (b.evidenceDate?.getTime() ?? 0) - (a.evidenceDate?.getTime() ?? 0) ||
        b.detectedAt.getTime() - a.detectedAt.getTime()),
      lead: { conversationStage: lead.conversationStage },
      weights: weightsFrom(lead.organization?.settings),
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
