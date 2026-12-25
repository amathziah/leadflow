import { DoNotContactReason, OutreachState, type DoNotContact } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { AppError, BadRequestError } from '../../shared/errors.js';
import logger from '../../shared/logger.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';

/**
 * Addresses and domains nobody may email: opt-outs, hard bounces, existing
 * customers, and anything added by hand. Checked at import and again on the
 * final recipient just before every send. There is no override: to email a
 * listed address, a person must first take it off the list.
 */

export class DoNotContactError extends AppError {
  constructor(address: string, entry: Pick<DoNotContact, 'value' | 'reason'>) {
    super(`${address} is on the do-not-contact list (${REASON_TEXT[entry.reason]}${entry.value.includes('@') ? '' : `, whole domain ${entry.value}`}). It cannot be emailed.`, 409);
  }
}

export const REASON_TEXT: Record<DoNotContactReason, string> = {
  UNSUBSCRIBED: 'asked not to be contacted',
  HARD_BOUNCE: 'the address does not exist',
  CUSTOMER: 'existing customer',
  MANUAL: 'added by hand',
};

/** Shared mail providers: listing one would block everybody who uses it. */
const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com']);

const EMAIL = /^[^\s@,<>"]+@([a-z0-9-]+\.)+[a-z0-9-]{2,}$/;
const DOMAIN = /^([a-z0-9-]+\.)+[a-z0-9-]{2,}$/;

/** "Ann@Acme.com" → "ann@acme.com"; "https://www.acme.com/x" or "@acme.com" → "acme.com"; null if neither. */
export const normalizeEntry = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (EMAIL.test(value)) return value;
  const domain = value.replace(/^@/, '').replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
  return DOMAIN.test(domain) ? domain : null;
};

/** The entries that would block an address: itself, its domain, and parent domains (mail.acme.com → acme.com). */
export const candidatesFor = (address: string): string[] => {
  const value = address.trim().toLowerCase();
  const at = value.lastIndexOf('@');
  const labels = value.slice(at + 1).split('.');
  const domains = labels.map((_, i) => labels.slice(i).join('.')).filter((d) => d.includes('.'));
  // ann+news@acme.com reaches the same person as ann@acme.com.
  const plain = at > 0 ? `${value.slice(0, at).split('+')[0]}${value.slice(at)}` : value;
  return at < 0 ? domains : [...new Set([value, plain, ...domains])];
};

export class DoNotContactService {
  private static async org(orgId?: string | null) {
    return orgId || (await getOrCreateDefaultContext()).organizationId;
  }

  static async list(orgId?: string) {
    return prisma.doNotContact.findMany({ where: { orgId: await this.org(orgId) }, orderBy: { createdAt: 'desc' }, take: 5000 });
  }

  /** The entry that blocks this address (or bare domain), or null. */
  static async find(address: string, orgId?: string | null): Promise<DoNotContact | null> {
    const values = candidatesFor(address);
    if (!values.length) return null;
    return prisma.doNotContact.findFirst({ where: { orgId: await this.org(orgId), value: { in: values } } });
  }

  static async assertAllowed(address: string, orgId?: string | null) {
    const entry = await this.find(address, orgId);
    if (entry) throw new DoNotContactError(address, entry);
  }

  /** Adds one address or domain, and retires unsent drafts to it. Adding it again keeps the first reason. */
  static async add(raw: unknown, reason: DoNotContactReason, options: { note?: string; leadId?: string; orgId?: string | null } = {}) {
    const value = normalizeEntry(raw);
    if (!value) throw new BadRequestError('Enter an email address (ann@acme.com) or a domain (acme.com).');
    if (PUBLIC_DOMAINS.has(value)) throw new BadRequestError(`${value} is a shared mail provider: listing it would block everyone who uses it. Add the full address instead.`);
    const orgId = await this.org(options.orgId);
    const entry = await prisma.doNotContact.upsert({
      where: { orgId_value: { orgId, value } },
      create: { orgId, value, reason, note: options.note?.trim().slice(0, 300) || null, leadId: options.leadId ?? null },
      update: {},
    });
    const retired = await this.retireDrafts(orgId, value);
    logger.info(`⛔ Do-not-contact: ${value.includes('@') ? 'address' : 'domain'} added (${reason})${retired ? `; ${retired} open draft(s) retired` : ''}`);
    return entry;
  }

  /** Many at once (one per line, or separated by commas); reports the ones it could not read. */
  static async addMany(text: unknown, reason: DoNotContactReason, note?: string) {
    const items = String(text ?? '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    if (!items.length) throw new BadRequestError('Enter at least one email address or domain.');
    if (items.length > 5000) throw new BadRequestError('Add at most 5,000 at a time.');
    const rejected: Array<{ value: string; error: string }> = [];
    let added = 0;
    for (const item of items) {
      try {
        await this.add(item, reason, { note });
        added++;
      } catch (err: any) {
        if (!(err instanceof BadRequestError)) throw err;
        rejected.push({ value: item, error: err.message });
      }
    }
    return { added, rejected };
  }

  static async remove(id: string) {
    const { count } = await prisma.doNotContact.deleteMany({ where: { id, orgId: await this.org() } });
    if (!count) throw new AppError('That entry is not on the list.', 404);
  }

  private static async retireDrafts(orgId: string, value: string) {
    const { count } = await prisma.outreachMessage.updateMany({
      where: {
        sentAt: null,
        state: { in: [OutreachState.DRAFT, OutreachState.REVIEW, OutreachState.APPROVED] },
        lead: { orgId, email: value.includes('@') ? { equals: value, mode: 'insensitive' } : { endsWith: `@${value}`, mode: 'insensitive' } },
      },
      data: { state: OutreachState.SUPERSEDED, reviewerNotes: 'The contact is on the do-not-contact list.' },
    });
    return count;
  }
}
