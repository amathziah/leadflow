import { prisma } from '../../db/prisma.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import logger from '../../shared/logger.js';
import { DoNotContactService } from '../outreach/doNotContactService.js';

export interface RawCompanyInput {
  name: string;
  domain: string;
  website?: string;
  industry?: string;
  employeeCount?: number;
  country?: string;
  city?: string;
  role?: string;
  contactName?: string;
  fullName?: string;
  email?: string;
  linkedinUrl?: string;
  fundingStage?: string;
  technologies?: string[];
  /** Columns the importer has no field for, by their original header; usable as `custom:<header>` ICP criteria. */
  custom?: Record<string, string>;
  source?: string;
}

export interface IngestionResult {
  totalReceived: number;
  newCompaniesCreated: number;
  newLeadsCreated: number;
  duplicatesSkipped: number;
  invalidEntries: number;
  /** Rows dropped because the address or its domain is on the do-not-contact list. */
  doNotContactSkipped: number;
  errors: string[];
  /** New leads only, each with its company at the same position. */
  createdCompanyIds: string[];
  createdLeadIds: string[];
}

export class DiscoveryService {
  /**
   * Normalizes a raw web domain or URL into a clean base domain (e.g. "https://www.stripe.com/pricing" -> "stripe.com")
   */
  static cleanDomain(raw: string): string {
    if (!raw) return '';
    let cleaned = raw.trim().toLowerCase();
    cleaned = cleaned.replace(/^https?:\/\//i, '');
    cleaned = cleaned.replace(/^www\./i, '');
    cleaned = cleaned.split('/')[0].split('?')[0].split('#')[0];
    return cleaned;
  }

  /**
   * Ingest an array of candidate companies from CSV, API, or Search
   * Marks new companies as CANDIDATE and creates CANDIDATE leads.
   */
  static async ingestCompanies(
    items: RawCompanyInput[],
    source: 'CSV_UPLOAD' | 'API_IMPORT' | 'SEARCH_IMPORT' = 'API_IMPORT',
    orgId?: string
  ): Promise<IngestionResult> {
    const context = await getOrCreateDefaultContext();
    const effectiveOrgId = orgId || context.organizationId;

    const result: IngestionResult = {
      totalReceived: items.length,
      newCompaniesCreated: 0,
      newLeadsCreated: 0,
      duplicatesSkipped: 0,
      invalidEntries: 0,
      doNotContactSkipped: 0,
      errors: [],
      createdCompanyIds: [],
      createdLeadIds: [],
    };

    for (const item of items) {
      try {
        const domain = this.cleanDomain(item.domain || item.website || '');
        if (!domain || !domain.includes('.')) {
          result.invalidEntries++;
          result.errors.push(`Invalid domain for company '${item.name || 'Unknown'}': '${item.domain}'`);
          continue;
        }

        // Never import someone who must not be contacted: by address when the
        // row has one, by the company's own domain either way.
        if ((item.email && (await DoNotContactService.find(item.email, effectiveOrgId))) || (await DoNotContactService.find(domain, effectiveOrgId))) {
          result.doNotContactSkipped++;
          continue;
        }

        const companyName = (item.name || domain.split('.')[0]).trim();

        // 1. Check if company already exists in organization
        let company = await prisma.company.findUnique({
          where: {
            orgId_domain: {
              orgId: effectiveOrgId,
              domain: domain,
            },
          },
        });

        if (!company) {
          company = await prisma.company.create({
            data: {
              orgId: effectiveOrgId,
              domain: domain,
              name: companyName,
              website: item.website || `https://${domain}`,
              industry: item.industry || null,
              employeeCount: item.employeeCount ? Number(item.employeeCount) : null,
              country: item.country || null,
              city: item.city || null,
              fundingStage: item.fundingStage || null,
              technologies: item.technologies ?? [],
              status: 'CANDIDATE', // Crucial rule: starts as CANDIDATE
              metadata: {
                discoverySource: source,
                discoveredAt: new Date().toISOString(),
              },
            },
          });
          result.newCompaniesCreated++;

          // Record audit log
          await prisma.auditLog.create({
            data: {
              orgId: effectiveOrgId,
              userId: context.userId,
              action: 'COMPANY_DISCOVERED',
              entityType: 'COMPANY',
              entityId: company.id,
              metadata: { domain, source, companyName },
            },
          });
        }

        // 2. Create Candidate Lead if contact/role is present, or a company representative lead
        const leadContactName = item.contactName || item.fullName || (item.role ? `${item.role} @ ${companyName}` : `Lead @ ${companyName}`);
        // An unknown title stays unknown: rules on it ask a person instead of passing on a guess.
        const leadRole = item.role || null;

        /**
         * Match an existing contact before creating one.
         *
         * Companies were already de-duplicated by domain, but leads were not:
         * re-importing the same CSV produced a fresh copy of every contact, so
         * the pipeline filled with triplicates and each one generated its own
         * outreach draft. Email is the identity when present (it is what we
         * actually send to); otherwise fall back to the contact name within
         * the same company.
         */
        const existingLead = await prisma.lead.findFirst({
          where: {
            companyId: company.id,
            ...(item.email
              ? { email: { equals: item.email, mode: 'insensitive' as const } }
              : { fullName: leadContactName }),
          },
        });

        if (existingLead) {
          // Refresh fields that may have improved since the first import,
          // without resetting pipeline progress (status, score, assignment).
          await prisma.lead.update({
            where: { id: existingLead.id },
            data: {
              ...(leadRole ? { role: leadRole, contactRole: leadRole } : {}),
              website: company.website,
              industry: company.industry,
              linkedinUrl: item.linkedinUrl || existingLead.linkedinUrl,
              ...(item.custom ? { metadata: { ...((existingLead.metadata as Record<string, unknown>) ?? {}), custom: { ...(((existingLead.metadata as any)?.custom) ?? {}), ...item.custom } } } : {}),
            },
          });
          result.duplicatesSkipped++;
        } else {
          const lead = await prisma.lead.create({
            data: {
              orgId: effectiveOrgId,
              companyId: company.id,
              companyName: company.name,
              fullName: leadContactName,
              contactName: leadContactName,
              email: item.email || null,
              role: leadRole,
              contactRole: leadRole,
              website: company.website,
              industry: company.industry,
              linkedinUrl: item.linkedinUrl || null,
              status: 'CANDIDATE', // Crucial rule: Candidate Lead, not Qualified Lead!
              assignedUserId: context.userId,
              metadata: {
                discoverySource: source,
                companyDomain: domain,
                ...(item.custom ? { custom: item.custom } : {}),
              },
            },
          });

          result.newLeadsCreated++;
          result.createdLeadIds.push(lead.id);
          result.createdCompanyIds.push(company.id);
        }
      } catch (err: any) {
        result.errors.push(`Error importing ${item.name || item.domain}: ${err.message}`);
        logger.error(`Error in ingestCompanies for ${item.domain}:`, err);
      }
    }

    logger.info(`📥 Ingestion complete (${source}): ${result.newCompaniesCreated} new companies, ${result.newLeadsCreated} candidate leads.`);
    return result;
  }

  /**
   * Parse CSV content string into structured RawCompanyInput records
   */
  static parseCsv(csvContent: string): RawCompanyInput[] {
    const [first, ...body] = this.splitCsv(csvContent);
    if (!first || body.length === 0) return [];

    // Parse header
    const rawHeaders = first.map((h) => h.trim());
    const headers = rawHeaders.map((h) => h.toLowerCase().replace(/[\s_-]+/g, ''));
    const rows: RawCompanyInput[] = [];

    for (const values of body) {
      const record: any = {};
      headers.forEach((header, index) => {
        const val = values[index]?.trim() || '';
        if (!val) return;

        if (header.includes('funding') || header === 'stage') {
          record.fundingStage = val;
        } else if (header.includes('technolog') || header.includes('techstack') || header === 'tech' || header === 'stack') {
          record.technologies = val.split(/[;,|]/).map((t: string) => t.trim()).filter(Boolean);
        // Specific columns first: "Contact Email" is an address, not a name,
        // and "Company Size" is not the company.
        } else if (header.includes('email')) {
          record.email = val;
        } else if (header.includes('linkedin')) {
          if (!record.linkedinUrl || !header.includes('company')) record.linkedinUrl = val;
        } else if (header.includes('domain') || header.includes('website') || header === 'url') {
          record.domain = val;
          record.website = val.startsWith('http') ? val : `https://${val}`;
        } else if (header.includes('industry') || header.includes('sector') || header.includes('vertical')) {
          record.industry = val;
        } else if (header.includes('employee') || header.includes('size') || header.includes('headcount')) {
          const num = parseInt(val.replace(/[^0-9]/g, ''), 10);
          if (!isNaN(num)) record.employeeCount = num;
        } else if (header.includes('country') || header.includes('geo') || header.includes('region')) {
          record.country = val;
        } else if (header.includes('city') || header.includes('location')) {
          record.city = val;
        } else if (header.includes('role') || header.includes('title') || header.includes('position')) {
          record.role = val;
        } else if (/^(company|companyname|name|organi[sz]ation|organi[sz]ationname|account|accountname)$/.test(header) || header.endsWith('company')) {
          record.name = val;
        } else if (header.includes('contact') || header.includes('person') || (header.includes('name') && !header.includes('company'))) {
          if (!record.contactName) record.contactName = val;
        } else if (rawHeaders[index]) {
          (record.custom ??= {})[rawHeaders[index].slice(0, 60)] = val.slice(0, 500);
        }
      });

      if (record.name || record.domain) {
        rows.push({
          name: record.name || record.domain || 'Unnamed Company',
          domain: record.domain || record.website || '',
          website: record.website,
          industry: record.industry,
          employeeCount: record.employeeCount,
          country: record.country,
          city: record.city,
          role: record.role,
          contactName: record.contactName,
          email: record.email,
          linkedinUrl: record.linkedinUrl,
          fundingStage: record.fundingStage,
          technologies: record.technologies,
          custom: record.custom,
        });
      }
    }

    return rows;
  }

  /**
   * Splits a CSV file into rows of cells. A quoted cell may hold commas and
   * line breaks. Spreadsheets in some countries save with semicolons or tabs,
   * so the separator is whichever the header row uses most.
   */
  private static splitCsv(content: string): string[][] {
    const text = content.replace(/^\uFEFF/, '').trimStart();
    const header = text.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, '');
    const separator = [',', ';', '\t'].reduce((best, c) => (header.split(c).length > header.split(best).length ? c : best));

    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    const endRow = () => {
      row.push(cell);
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
      cell = '';
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && !cell.trim()) { cell = ''; quoted = true; }
      else if (c === separator) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') endRow();
      else cell += c;
    }
    endRow();
    return rows;
  }
}
