import { z } from 'zod';
import { prisma } from '../../db/prisma.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { BadRequestError } from '../../shared/errors.js';
import logger from '../../shared/logger.js';

/**
 * What the sending company actually offers.
 *
 * Without this, the outreach prompt only said "copywriter for LeadFlow AI",
 * so the model invented a different product and set of benefits for every
 * email. Facts about the prospect were traceable; claims about our own offer
 * were not. The profile is the only source the writer may use to describe the
 * offer, and when it is missing the writer is told not to describe one.
 *
 * Stored under `organizations.settings.sellerProfile`, so no migration is needed.
 */
const line = z.string().trim().min(1).max(300);

export const sellerProfileSchema = z
  .object({
    companyName: z.string().trim().min(1, 'Company name is required').max(120),
    offer: z.string().trim().min(10, 'Describe what you sell in at least 10 characters').max(1500),
    valueProps: z.array(line).max(8).default([]),
    proofPoints: z.array(line).max(8).default([]),
    senderName: z.string().trim().max(120).optional().or(z.literal('')),
  })
  .strip();

export type SellerProfile = z.infer<typeof sellerProfileSchema>;

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export class SellerProfileService {
  /** The saved profile, or null when none has been configured (or it is invalid). */
  static async get(): Promise<SellerProfile | null> {
    const { organizationId } = await getOrCreateDefaultContext();
    const org = await prisma.organization.findUnique({ where: { id: organizationId } });
    const parsed = sellerProfileSchema.safeParse(asObject(org?.settings).sellerProfile);
    return parsed.success ? parsed.data : null;
  }

  static async update(rawInput: unknown): Promise<SellerProfile> {
    const result = sellerProfileSchema.safeParse(rawInput);
    if (!result.success) {
      const detail = result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      throw new BadRequestError(`Invalid seller profile: ${detail}`);
    }

    const { organizationId } = await getOrCreateDefaultContext();
    const org = await prisma.organization.findUnique({ where: { id: organizationId } });
    const settings = { ...asObject(org?.settings), sellerProfile: result.data };
    await prisma.organization.update({ where: { id: organizationId }, data: { settings: settings as any } });

    logger.info(`🏷️ Updated seller profile for ${result.data.companyName}`);
    return result.data;
  }

  /**
   * The prompt section describing the offer. When no profile exists the model
   * is told not to describe any product, rather than being left to invent one.
   */
  static promptBlock(profile: SellerProfile | null): string {
    if (!profile) {
      return `OUR OFFER: not configured.
Do NOT name or describe any product, service, company capability, customer or result of ours.
Write only about the prospect's situation and ask whether a short conversation would be useful.`;
    }
    const list = (items: string[]) => (items.length ? items.map((v) => `- ${v}`).join('\n') : '- (none provided)');
    return `OUR OFFER (the ONLY source you may use to describe what we sell):
Company: ${profile.companyName}
What we sell: ${profile.offer}
Value propositions:
${list(profile.valueProps)}
Proof points (customers, results) you may cite:
${list(profile.proofPoints)}
Do not add capabilities, customers, metrics or results that are not listed above.`;
  }
}
