import { z } from 'zod';
import { prisma } from '../../db/prisma.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { BadRequestError } from '../../shared/errors.js';
import logger from '../../shared/logger.js';
import { criteriaSchema, evaluateCriteria, legacyCriteria, type Criterion, type FitOutcome } from '../leads/icpCriteria.js';
import { QualificationService } from '../leads/qualificationService.js';
import { buildCriteriaPrompt, parseDraftedCriteria, CRITERIA_PROMPT_VERSION } from './criteriaAssistant.js';
import { generate } from '../runtime/modelGateway.js';
import { MODELS, hasUsableGeminiKey } from '../research/llmClient.js';

const stringList = z.array(z.string().trim().min(1).max(120)).max(100);
const headcount = z.number().int().min(0);

/**
 * Only these fields can be set through the API. Anything else in the request
 * body (id, orgId, timestamps) is dropped rather than written to the row.
 */
const icpFields = {
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  targetIndustries: stringList,
  minEmployees: headcount,
  maxEmployees: headcount,
  targetCountries: stringList,
  targetRoles: stringList,
  requiredTechnologies: stringList.optional(),
  targetSignals: stringList.optional(),
  minScoreThreshold: z.number().int().min(0).max(100).optional(),
  /** Custom criteria; an empty list returns the ICP to the four fixed checks. */
  criteria: criteriaSchema.optional(),
};

const createIcpSchema = z
  .object(icpFields)
  .strip()
  .refine((v) => v.minEmployees <= v.maxEmployees, {
    message: 'minEmployees must not exceed maxEmployees',
    path: ['maxEmployees'],
  });

const updateIcpSchema = z
  .object(icpFields)
  .partial()
  .extend({ isActive: z.boolean().optional() })
  .strip();

export type CreateIcpInput = z.output<typeof createIcpSchema>;
export type UpdateIcpInput = z.output<typeof updateIcpSchema>;

const parseOrThrow = <T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T => {
  const result = schema.safeParse(input);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new BadRequestError(`Invalid ICP profile: ${detail}`);
  }
  return result.data;
};

export class IcpService {
  static async getActiveIcp(orgId?: string) {
    const context = await getOrCreateDefaultContext();
    const effectiveOrgId = orgId || context.organizationId;

    let icp = await prisma.icpProfile.findFirst({
      where: { orgId: effectiveOrgId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    });

    if (!icp) {
      icp = await prisma.icpProfile.findUnique({
        where: { id: context.icpProfileId },
      });
    }

    return icp;
  }

  static async listIcps(orgId?: string) {
    const context = await getOrCreateDefaultContext();
    const effectiveOrgId = orgId || context.organizationId;

    return prisma.icpProfile.findMany({
      where: { orgId: effectiveOrgId },
      orderBy: { createdAt: 'desc' },
    });
  }

  static async createIcp(rawInput: unknown, orgId?: string) {
    const input = parseOrThrow(createIcpSchema, rawInput);
    const context = await getOrCreateDefaultContext();
    const effectiveOrgId = orgId || context.organizationId;

    const icp = await prisma.icpProfile.create({
      data: {
        orgId: effectiveOrgId,
        name: input.name,
        description: input.description,
        targetIndustries: input.targetIndustries,
        minEmployees: input.minEmployees,
        maxEmployees: input.maxEmployees,
        targetCountries: input.targetCountries,
        targetRoles: input.targetRoles,
        requiredTechnologies: input.requiredTechnologies || [],
        targetSignals: input.targetSignals || [],
        minScoreThreshold: input.minScoreThreshold ?? 70,
        criteria: input.criteria ?? undefined,
        isActive: true,
      },
    });

    logger.info(`✅ Created ICP profile: ${icp.name}`);
    return icp;
  }

  static async updateIcp(id: string, rawInput: unknown) {
    const input = parseOrThrow(updateIcpSchema, rawInput);

    const existing = await prisma.icpProfile.findUnique({ where: { id } });
    if (!existing) throw new BadRequestError(`ICP profile not found: ${id}`);

    const min = input.minEmployees ?? existing.minEmployees;
    const max = input.maxEmployees ?? existing.maxEmployees;
    if (min > max) throw new BadRequestError('Invalid ICP profile: minEmployees must not exceed maxEmployees');

    const { criteria, ...rest } = input;
    const icp = await prisma.icpProfile.update({
      where: { id },
      data: { ...rest, ...(criteria !== undefined ? { criteria: criteria as any } : {}) },
    });

    logger.info(`🔄 Updated ICP profile: ${icp.name}`);
    return icp;
  }

  /** Extra CSV columns seen on this organisation's leads, usable as `custom:<name>` fields. */
  static async customFields(orgId?: string): Promise<string[]> {
    const context = await getOrCreateDefaultContext();
    const leads = await prisma.lead.findMany({
      where: { orgId: orgId || context.organizationId },
      select: { metadata: true },
      orderBy: { createdAt: 'desc' },
      take: 2000,
    });
    const names = new Map<string, string>();
    for (const lead of leads) {
      const custom = (lead.metadata as any)?.custom;
      if (custom && typeof custom === 'object') for (const key of Object.keys(custom)) if (!names.has(key.toLowerCase())) names.set(key.toLowerCase(), key);
    }
    return [...names.values()].sort();
  }

  /** The criteria an ICP applies: its own, or the four fixed checks written as criteria. */
  static effectiveCriteria(icp: any): { criteria: Criterion[]; custom: boolean } {
    const parsed = criteriaSchema.safeParse(icp?.criteria ?? []);
    const own = parsed.success ? parsed.data : [];
    return own.length ? { criteria: own, custom: true } : { criteria: legacyCriteria(icp), custom: false };
  }

  /**
   * Applies draft criteria to existing leads without changing anything, so a
   * person sees the effect before saving.
   */
  static async previewCriteria(rawCriteria: unknown, orgId?: string) {
    const parsed = criteriaSchema.safeParse(rawCriteria);
    if (!parsed.success) {
      throw new BadRequestError(`Invalid criteria: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    const criteria = parsed.data;
    const context = await getOrCreateDefaultContext();
    const leads = await prisma.lead.findMany({
      where: { orgId: orgId || context.organizationId },
      include: { company: true },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
    const counts: Record<FitOutcome, number> = { QUALIFIED: 0, FIT_REVIEW: 0, DISQUALIFIED: 0 };
    const examples: Record<FitOutcome, Array<{ leadId: string; companyName: string; contact: string; reason: string | null }>> = { QUALIFIED: [], FIT_REVIEW: [], DISQUALIFIED: [] };
    const perCriterion = new Map<string, { failed: number; unknown: number; matched: number }>();
    let changed = 0;
    for (const lead of leads) {
      const fit = evaluateCriteria(QualificationService.subjectFor(lead), criteria);
      counts[fit.outcome]++;
      const now = lead.status === 'DISQUALIFIED' ? 'DISQUALIFIED' : lead.status === 'FIT_REVIEW' ? 'FIT_REVIEW' : ['NEW', 'CANDIDATE'].includes(lead.status) ? null : 'QUALIFIED';
      if (now && now !== fit.outcome) changed++;
      if (examples[fit.outcome].length < 5) {
        examples[fit.outcome].push({
          leadId: lead.id,
          companyName: lead.company?.name || lead.companyName,
          contact: [lead.fullName, lead.role].filter(Boolean).join(' · '),
          reason: fit.disqualificationReasons[0] ?? fit.reviewReasons[0] ?? null,
        });
      }
      for (const r of fit.results) {
        const entry = perCriterion.get(r.id) ?? { failed: 0, unknown: 0, matched: 0 };
        if (r.state === 'failed' || r.state === 'excluded') entry.failed++;
        else if (r.state === 'unknown') entry.unknown++;
        else if (r.state === 'matched' || r.state === 'passed') entry.matched++;
        perCriterion.set(r.id, entry);
      }
    }
    return {
      total: leads.length,
      counts,
      /** Leads already qualified or disqualified whose outcome these criteria would change. */
      changed,
      examples,
      perCriterion: Object.fromEntries(perCriterion),
    };
  }

  /** Drafts criteria from a plain-English description for a person to review. Saves nothing. */
  static async draftCriteria(description: unknown, orgId?: string) {
    if (typeof description !== 'string' || description.trim().length < 10) {
      throw new BadRequestError('Describe your ideal customer in a sentence or two.');
    }
    if (!hasUsableGeminiKey()) {
      throw new BadRequestError('No model API key is configured, so criteria cannot be drafted automatically. Add them by hand below.');
    }
    const customFields = await this.customFields(orgId);
    const response = await generate(
      { purpose: 'icp-criteria', promptVersion: CRITERIA_PROMPT_VERSION, model: MODELS.fast, generationConfig: { temperature: 0, responseMimeType: 'application/json' } },
      buildCriteriaPrompt(description.trim(), customFields),
    );
    try {
      return { ...parseDraftedCriteria(response.text()), promptVersion: CRITERIA_PROMPT_VERSION };
    } catch {
      throw new BadRequestError('The model did not return usable criteria. Try rephrasing, or add them by hand.');
    }
  }
}
