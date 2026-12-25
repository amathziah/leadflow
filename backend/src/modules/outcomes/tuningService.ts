import { z } from 'zod';
import { prisma } from '../../db/prisma.js';
import { BadRequestError } from '../../shared/errors.js';
import { IcpService } from '../icp/icpService.js';
import { weightsFrom, type ScoreExplanationItem } from '../leads/scoringService.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { OutcomeService } from './outcomeService.js';
import { suggestTuning, type TuningRow } from './tuning.js';

const rate = (part: number, whole: number) => ({ part, whole, rate: whole > 0 ? part / whole : null });

const applySchema = z.object({
  weights: z.object({ fit: z.number().int().min(10).max(90), signals: z.number().int().min(0).max(80) }).optional(),
  cutoff: z.number().int().min(0).max(100).optional(),
}).refine((v) => v.weights || v.cutoff !== undefined);

export class TuningService {
  /** Quality figures over the last `days` days, and a suggestion when there is enough to go on. */
  static async report(days = 90) {
    const { organizationId: orgId } = await getOrCreateDefaultContext();
    const since = new Date(Date.now() - days * 86400000);
    const [org, icp, decided, events, checks, cost, sent] = await Promise.all([
      prisma.organization.findUniqueOrThrow({ where: { id: orgId } }),
      IcpService.getActiveIcp(orgId),
      prisma.outreachMessage.findMany({ where: { decidedAt: { gte: since }, lead: { orgId } }, select: { state: true, edited: true, rejectionReason: true } }),
      prisma.outcomeEvent.findMany({ where: { createdAt: { gte: since }, lead: { orgId }, kind: { in: ['REPLY', 'BOUNCE', 'MEETING', 'FIT_FIXED'] } }, orderBy: { createdAt: 'asc' } }),
      prisma.stopCheck.findMany({ where: { decidedAt: { gte: since }, lead: { orgId } }, select: { verdict: true } }),
      prisma.$queryRaw<Array<{ cost: number | null; leads: bigint; unpriced: bigint }>>`
        SELECT sum("costUsd") AS cost, count(DISTINCT "leadId") AS leads, count(*) FILTER (WHERE ok AND "costUsd" IS NULL) AS unpriced
        FROM model_calls WHERE "leadId" IS NOT NULL AND "createdAt" >= ${since}`,
      prisma.lead.findMany({
        where: { orgId, outreachMessages: { some: { state: 'SENT', sentAt: { gte: since } } } },
        select: {
          id: true,
          outreachMessages: { where: { state: 'SENT' }, orderBy: { sentAt: 'asc' }, take: 1, select: { sentAt: true } },
          scores: { orderBy: { scoredAt: 'desc' }, select: { explanation: true, scoredAt: true } },
        },
      }),
    ]);

    const detail = (e: (typeof events)[number]) => (e.detail ?? {}) as Record<string, any>;
    // The latest reading of each reply counts: a person may have corrected it.
    const intentOf = new Map(events.filter((e) => e.kind === 'REPLY').map((e) => [String(detail(e).responseId ?? e.id), { leadId: e.leadId, intent: detail(e).intent as string }]));
    // Only leads that were emailed: a reply logged for anyone else is not a reply to our outreach.
    const emailed = new Set<string | null>(sent.map((l) => l.id));
    const replies = [...intentOf.values()].filter((r) => emailed.has(r.leadId));
    const won = new Set([
      ...replies.filter((r) => r.intent === 'INTERESTED').map((r) => r.leadId),
      ...events.filter((e) => e.kind === 'MEETING').map((e) => e.leadId),
    ]);

    const rows: TuningRow[] = sent.flatMap((lead) => {
      const sentAt = lead.outreachMessages[0]?.sentAt;
      // The score as it was when the email went out, before replies changed it.
      const score = lead.scores.find((s) => sentAt && s.scoredAt <= sentAt);
      const items = Array.isArray(score?.explanation) ? (score!.explanation as unknown as ScoreExplanationItem[]) : [];
      const share = (list: ScoreExplanationItem[]) => {
        const max = list.reduce((n, i) => n + i.max, 0);
        return max > 0 ? list.reduce((n, i) => n + i.points, 0) / max : 0;
      };
      if (!items.length) return [];
      return [{
        fit: share(items.filter((i) => i.factor !== 'Buying signals' && i.factor !== 'Engagement')),
        signals: share(items.filter((i) => i.factor === 'Buying signals')),
        won: won.has(lead.id),
      }];
    });

    const fixes = events.filter((e) => e.kind === 'FIT_FIXED').map(detail).filter((d) => typeof d.estimatedBy === 'string');
    const accuracy = (match: (source: string) => boolean) => {
      const checked = fixes.filter((d) => match(d.estimatedBy));
      return rate(checked.filter((d) => d.unchanged === true).length, checked.length);
    };
    const count = (kind: string) => new Set(events.filter((e) => e.kind === kind && emailed.has(e.leadId)).map((e) => e.leadId)).size;
    const costRow = cost[0];

    return {
      windowDays: days,
      quality: {
        falseClaims: rate(decided.filter((d) => d.rejectionReason === 'FACTUALLY_WRONG' || d.rejectionReason === 'UNSUPPORTED_CLAIM').length, decided.length),
        wrongStops: rate(checks.filter((c) => c.verdict === 'WRONG').length, checks.length),
        edited: rate(decided.filter((d) => d.state !== 'REJECTED' && d.edited).length, decided.filter((d) => d.state !== 'REJECTED').length),
        rejected: rate(decided.filter((d) => d.state === 'REJECTED').length, decided.length),
        replied: rate(new Set(replies.map((r) => r.leadId)).size, sent.length),
        interested: rate(new Set(replies.filter((r) => r.intent === 'INTERESTED').map((r) => r.leadId)).size, sent.length),
        bounced: rate(count('BOUNCE'), sent.length),
        meetings: count('MEETING'),
        // Measured on this customer's own leads, whenever a person checks an estimated value.
        classifierIndustry: accuracy((s) => s.startsWith('Industry classifier')),
        modelEstimates: accuracy((s) => s.startsWith('Model estimate')),
        costPerLeadUsd: costRow && Number(costRow.leads) > 0 && costRow.cost !== null ? costRow.cost / Number(costRow.leads) : null,
        unpricedCalls: Number(costRow?.unpriced ?? 0),
      },
      current: { weights: weightsFrom(org.settings), cutoff: icp?.parkBelowScore ?? 0 },
      suggestion: suggestTuning(rows, { weights: weightsFrom(org.settings), cutoff: icp?.parkBelowScore ?? 0 }),
    };
  }

  /** Applies weights or a cutoff a person approved. Takes effect as leads are next scored. */
  static async apply(raw: unknown) {
    const parsed = applySchema.safeParse(raw ?? {});
    if (!parsed.success) throw new BadRequestError('Send weights {fit, signals} or a cutoff from 0 to 100.');
    const { organizationId: orgId } = await getOrCreateDefaultContext();
    const { weights, cutoff } = parsed.data;
    const [org, icp] = await Promise.all([prisma.organization.findUniqueOrThrow({ where: { id: orgId } }), IcpService.getActiveIcp(orgId)]);
    if (weights) {
      await prisma.organization.update({ where: { id: orgId }, data: { settings: { ...((org.settings as Record<string, any>) ?? {}), scoreWeights: weights } } });
    }
    if (cutoff !== undefined && icp) await prisma.icpProfile.update({ where: { id: icp.id }, data: { parkBelowScore: cutoff } });
    await OutcomeService.record('TUNED', {}, {
      from: { weights: weightsFrom(org.settings), cutoff: icp?.parkBelowScore }, to: { weights, cutoff },
    });
  }
}
