import { z } from 'zod';
import { prisma } from '../../db/prisma.js';
import { AppError, BadRequestError } from '../../shared/errors.js';
import { ReviewService } from '../outreach/reviewService.js';
import { nextRecheck } from './routing.js';

/** What a person, or the router, can do with a lead between stages: park it, or add a fact. */

const factSchema = z.object({
  text: z.string().trim().min(5).max(500),
  sourceUrl: z.string().trim().max(1000).url().refine((u) => /^https?:\/\//i.test(u)),
});

export class LeadActionsService {
  private static async require(leadId: string) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw new AppError('Lead not found.', 404);
    return lead;
  }

  /** Sets a lead aside: no research, no draft, no cost, and stage 3 again on `recheckAt`. */
  static async park(leadId: string, reason: string) {
    const lead = await this.require(leadId);
    if (['OUTREACH_SENT', 'RESPONDED', 'CONVERTED', 'LOST'].includes(lead.status)) throw new BadRequestError('This lead has already been contacted.');
    const recheckAt = nextRecheck();
    await ReviewService.supersedeOpenDrafts(leadId, reason);
    await prisma.lead.update({ where: { id: leadId }, data: { status: 'PARKED', recheckAt } });
    if (lead.companyId) {
      await prisma.leadMemoryItem.create({
        data: { leadId, companyId: lead.companyId, eventType: 'LEAD_PARKED', deltaDescription: `Parked: ${reason}. Checked again on ${recheckAt.toISOString().slice(0, 10)}.`, metadata: { reason, recheckAt } },
      });
    }
    return { recheckAt };
  }

  /** A fact a draft may cite. The source is required: without one, nobody can check it later. */
  static async addFact(leadId: string, raw: unknown) {
    await this.require(leadId);
    const parsed = factSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new BadRequestError(parsed.error.issues[0].path[0] === 'sourceUrl' ? 'Add the web address (https://…) where this can be checked.' : 'Write the fact in one sentence (5 to 500 characters).');
    }
    return prisma.leadFact.create({ data: { leadId, ...parsed.data } });
  }

  static async removeFact(leadId: string, factId: string) {
    const { count } = await prisma.leadFact.deleteMany({ where: { id: factId, leadId } });
    if (!count) throw new AppError('That fact was not found.', 404);
  }
}
