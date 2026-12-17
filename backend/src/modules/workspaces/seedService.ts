import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';

export interface DefaultContext {
  organizationId: string;
  userId: string;
  icpProfileId: string;
}

let cachedContext: DefaultContext | null = null;

/**
 * Ensures a minimal production context exists for single-tenant deployments.
 * The org/user/ICP are created from environment variables or sensible defaults —
 * no demo or fake data is ever seeded.
 *
 * For multi-tenant setups, this should be replaced by a proper auth/onboarding flow.
 */
export async function getOrCreateDefaultContext(): Promise<DefaultContext> {
  if (cachedContext) {
    return cachedContext;
  }

  const orgName = process.env.DEFAULT_ORG_NAME || 'LeadFlow Organization';
  const orgDomain = process.env.DEFAULT_ORG_DOMAIN || 'leadflow.ai';
  const userEmail = process.env.DEFAULT_USER_EMAIL || 'admin@leadflow.ai';
  const userName = process.env.DEFAULT_USER_NAME || 'Admin User';

  // 1. Get or create Organization
  let org = await prisma.organization.findFirst({
    where: { domain: orgDomain },
  });

  if (!org) {
    org = await prisma.organization.create({
      data: {
        name: orgName,
        domain: orgDomain,
        plan: 'ENTERPRISE',
        // Model choice comes from GEMINI_FAST_MODEL / GEMINI_DEEP_MODEL, not here.
        settings: {
          scoringThreshold: 70,
          currency: 'USD',
        },
      },
    });
    logger.info(`🏢 Created organization: ${org.name} (${org.id})`);
  }

  // 2. Get or create Admin User
  let user = await prisma.user.findFirst({
    where: { orgId: org.id },
  });

  if (!user) {
    user = await prisma.user.create({
      data: {
        orgId: org.id,
        email: userEmail,
        name: userName,
        role: 'SALES_MANAGER',
      },
    });
    logger.info(`👤 Created admin user: ${user.name} (${user.id})`);
  }

  // 3. Get or create a default ICP Profile if none exists
  let icp = await prisma.icpProfile.findFirst({
    where: { orgId: org.id, isActive: true },
  });

  if (!icp) {
    // No built-in targets: every business defines its own ideal customer in
    // ICP Studio. Until it has rules, leads are imported but not qualified.
    icp = await prisma.icpProfile.create({
      data: {
        orgId: org.id,
        name: 'Ideal customer profile',
        description: null,
        targetIndustries: [],
        minEmployees: 0,
        maxEmployees: 0,
        targetCountries: [],
        targetRoles: [],
        requiredTechnologies: [],
        targetSignals: [],
        criteria: [],
        isActive: true,
      },
    });
    logger.info(`🎯 Created default ICP profile: ${icp.name} (${icp.id})`);
  }

  cachedContext = {
    organizationId: org.id,
    userId: user.id,
    icpProfileId: icp.id,
  };

  return cachedContext;
}
