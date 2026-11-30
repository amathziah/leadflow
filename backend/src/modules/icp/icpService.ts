import { z } from 'zod';
import { prisma } from '../../db/prisma.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { BadRequestError } from '../../shared/errors.js';
import logger from '../../shared/logger.js';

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

export type CreateIcpInput = z.infer<typeof createIcpSchema>;
export type UpdateIcpInput = z.infer<typeof updateIcpSchema>;

const parseOrThrow = <T>(schema: z.ZodType<T>, input: unknown): T => {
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
        isActive: true,
      },
    });

    logger.info(`✅ Created ICP profile: ${icp.name}`);
    return icp;
  }

  static async updateIcp(id: string, rawInput: unknown) {
    const input: UpdateIcpInput = parseOrThrow(updateIcpSchema, rawInput);

    const existing = await prisma.icpProfile.findUnique({ where: { id } });
    if (!existing) throw new BadRequestError(`ICP profile not found: ${id}`);

    const min = input.minEmployees ?? existing.minEmployees;
    const max = input.maxEmployees ?? existing.maxEmployees;
    if (min > max) throw new BadRequestError('Invalid ICP profile: minEmployees must not exceed maxEmployees');

    const icp = await prisma.icpProfile.update({
      where: { id },
      data: input,
    });

    logger.info(`🔄 Updated ICP profile: ${icp.name}`);
    return icp;
  }
}
