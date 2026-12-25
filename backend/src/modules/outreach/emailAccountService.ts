import { lookup } from 'node:dns/promises';
import type { EmailAccount } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import { AppError, BadRequestError } from '../../shared/errors.js';
import { decryptSecret, encryptSecret } from '../../shared/secretBox.js';
import { isPrivateAddress } from '../evidence/urlSafety.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { emailService, type Sender } from './emailService.js';
import { verifyInbox, type InboxLogin } from '../inbox/imapClient.js';

/**
 * The mailboxes LeadFlow can send from. Each is connected in the UI with its
 * own SMTP sign-in, so a message really comes from the address it shows; there
 * is no way to send as an address nobody has signed in to.
 *
 * The SMTP_* variables, when set, act as one more sender with the id `env`.
 */

export const ENV_SENDER_ID = 'env';

/** What the UI sees. Never includes the password, encrypted or not. */
export interface EmailAccountView {
  id: string;
  email: string;
  fromName: string | null;
  host: string;
  port: number;
  isDefault: boolean;
  /** False for the server's own sender, which is changed in backend/.env. */
  editable: boolean;
  dailyLimit: number;
  /** Whether replies and bounces are read from this mailbox, and how the last read went. */
  inbox: { host: string | null; port: number | null; checkedAt: Date | null; error: string | null };
}

const addressSchema = z.string().trim().max(254).email();

/** One plain address. Rejects lists and `Name <address>`. */
export const parseAddress = (value: unknown): string => {
  const parsed = addressSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestError('Enter one valid email address.');
  return parsed.data;
};

const inputSchema = z.object({
  email: addressSchema.transform((v) => v.toLowerCase()),
  fromName: z.string().trim().max(100).regex(/^[^\r\n]*$/).optional(),
  host: z.string().trim().toLowerCase().max(253).regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/),
  // Mail submission ports only, so this cannot be used to probe other services.
  port: z.coerce.number().refine((p) => [25, 465, 587, 1025, 2465, 2525, 2587].includes(p)),
  username: z.string().trim().max(254).optional(),
  password: z.string().min(1).max(1000),
  dailyLimit: z.coerce.number().int().min(1).max(2000).default(50),
  /** Empty: replies are not read from this mailbox. */
  imapHost: z.string().trim().toLowerCase().max(253).regex(/^([a-z0-9]([a-z0-9.-]*[a-z0-9])?)?$/).optional(),
  imapPort: z.coerce.number().refine((p) => [993, 143, 1143, 1993].includes(p)).default(993),
});

const FIELD_ERRORS: Record<string, string> = {
  email: 'Enter a valid email address.',
  fromName: 'The sender name must be one line of at most 100 characters.',
  host: 'Enter the mail server as a host name, for example smtp.example.com.',
  port: 'Use a mail submission port: 465, 587, 2465, 2525, 2587, 25 or 1025.',
  username: 'The username is too long.',
  password: 'Enter the password or app password.',
  dailyLimit: 'The daily limit must be a whole number from 1 to 2,000.',
  imapHost: 'Enter the inbox server as a host name, for example imap.example.com, or leave it empty.',
  imapPort: 'Use an IMAP port: 993, 143, 1143 or 1993.',
};

/** Validates a connection request and fills in what can be derived. */
export const parseAccountInput = (raw: unknown) => {
  const parsed = inputSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new BadRequestError(FIELD_ERRORS[String(parsed.error.errors[0].path[0])] ?? 'Check the email settings.');
  }
  const v = parsed.data;
  return {
    email: v.email,
    fromName: v.fromName || null,
    host: v.host,
    port: v.port,
    username: v.username || v.email,
    dailyLimit: v.dailyLimit,
    imapHost: v.imapHost || null,
    imapPort: v.imapHost ? v.imapPort : null,
    // Google shows app passwords in groups of four; the spaces are not part of them.
    password: v.host === 'smtp.gmail.com' ? v.password.replace(/\s/g, '') : v.password,
  };
};

const isLocalHost = (host: string) => host === 'localhost' || host === '127.0.0.1';

const senderFor = (a: { email: string; fromName: string | null; host: string; port: number; username: string; password: string; dailyLimit: number }): Sender => ({
  host: a.host,
  port: a.port,
  secure: a.port === 465 || a.port === 2465,
  requireTLS: !isLocalHost(a.host),
  username: a.username,
  password: a.password,
  from: { name: a.fromName ?? '', address: a.email },
  dailyLimit: a.dailyLimit,
});

/** How to sign in to a mailbox's inbox: the same username and password as for sending. */
export const inboxFor = (a: { imapHost: string; imapPort: number | null; username: string }, password: string): InboxLogin => ({
  host: a.imapHost,
  port: a.imapPort ?? 993,
  secure: a.imapPort !== 143 && a.imapPort !== 1143,
  username: a.username,
  password,
  allowInsecure: isLocalHost(a.imapHost),
});

/** The sender described by SMTP_*, or null when it is not fully set. */
const envSender = (): Sender | null => {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASSWORD || !env.SMTP_FROM) return null;
  const named = env.SMTP_FROM.match(/^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/);
  return {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE || env.SMTP_PORT === 465,
    requireTLS: false, // as before: the operator chose this server
    username: env.SMTP_USER,
    password: env.SMTP_PASSWORD,
    dailyLimit: env.EMAIL_DAILY_LIMIT,
    from: named ? { name: named[1], address: named[2].trim() } : { name: '', address: env.SMTP_FROM.trim() },
  };
};

const encryptionKey = (): string => {
  if (!env.EMAIL_ENCRYPTION_KEY) {
    throw new AppError(
      'Mailboxes cannot be connected yet: set EMAIL_ENCRYPTION_KEY in backend/.env (openssl rand -base64 32) and restart the backend.',
      503
    );
  }
  return env.EMAIL_ENCRYPTION_KEY;
};

/** In production a user-entered host must not reach the server's own network. */
const assertAllowedHost = async (host: string) => {
  if (env.NODE_ENV !== 'production') return;
  const addresses = await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) throw new BadRequestError(`Mail server ${host} was not found.`);
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new BadRequestError(`${host} is not a public mail server.`);
  }
};

const toView = (a: EmailAccount): EmailAccountView => ({
  id: a.id,
  email: a.email,
  fromName: a.fromName,
  host: a.host,
  port: a.port,
  isDefault: a.isDefault,
  editable: true,
  dailyLimit: a.dailyLimit,
  inbox: { host: a.imapHost, port: a.imapPort, checkedAt: a.inboxCheckedAt, error: a.inboxError },
});

export class EmailAccountService {
  /** Mailboxes whose inbox is read, with the sign-in for each. Unreadable passwords are reported, not thrown. */
  static async inboxes(): Promise<Array<{ account: EmailAccount; login: InboxLogin | null }>> {
    const rows = (await this.rows()).filter((r) => r.imapHost);
    return rows.map((account) => {
      try {
        return { account, login: inboxFor({ ...account, imapHost: account.imapHost! }, decryptSecret(account.passwordEnc, encryptionKey())) };
      } catch {
        return { account, login: null };
      }
    });
  }

  static async setDailyLimit(id: string, raw: unknown): Promise<void> {
    const limit = inputSchema.shape.dailyLimit.safeParse(raw);
    if (raw === undefined || raw === null || raw === '' || !limit.success) throw new BadRequestError(FIELD_ERRORS.dailyLimit);
    await this.require(id);
    await prisma.emailAccount.update({ where: { id }, data: { dailyLimit: limit.data } });
  }

  private static async rows(): Promise<EmailAccount[]> {
    const { organizationId } = await getOrCreateDefaultContext();
    return prisma.emailAccount.findMany({ where: { orgId: organizationId }, orderBy: { createdAt: 'asc' } });
  }

  static async list(): Promise<EmailAccountView[]> {
    const views = (await this.rows()).map(toView);
    const shared = envSender();
    if (shared) {
      views.push({
        id: ENV_SENDER_ID,
        email: shared.from.address,
        fromName: shared.from.name || null,
        host: shared.host,
        port: shared.port,
        isDefault: !views.some((v) => v.isDefault),
        editable: false,
        dailyLimit: shared.dailyLimit,
        inbox: { host: null, port: null, checkedAt: null, error: null },
      });
    }
    return views;
  }

  /** Whether anything can be sent, for GET /config/status. */
  static async status() {
    const views = await this.list().catch(() => []);
    const active = views.find((v) => v.isDefault);
    return {
      configured: Boolean(active),
      host: active?.host ?? null,
      port: active?.port ?? env.SMTP_PORT,
      from: active?.email ?? null,
    };
  }

  /** The chosen mailbox, or the default one. Never swaps in another when the choice is missing. */
  static async resolveSender(accountId?: string): Promise<Sender> {
    if (accountId !== ENV_SENDER_ID) {
      const rows = await this.rows();
      const row = accountId ? rows.find((r) => r.id === accountId) : rows.find((r) => r.isDefault);
      if (row) {
        const key = encryptionKey();
        try {
          return senderFor({ ...row, password: decryptSecret(row.passwordEnc, key) });
        } catch {
          throw new BadRequestError(`The saved password for ${row.email} cannot be read with the current EMAIL_ENCRYPTION_KEY. Connect the mailbox again.`);
        }
      }
      if (accountId) throw new BadRequestError('That sending mailbox is no longer connected. Choose another.');
    }
    const shared = envSender();
    if (!shared) throw new BadRequestError('No mailbox is connected. Add one on the Email accounts page.');
    return shared;
  }

  /** Signs in first, and saves only if that works. The same address again replaces its settings. */
  static async connect(raw: unknown): Promise<EmailAccountView> {
    const { password, ...account } = parseAccountInput(raw);
    const key = encryptionKey();
    await assertAllowedHost(account.host);
    if (account.imapHost) await assertAllowedHost(account.imapHost);
    try {
      await emailService.verify(senderFor({ ...account, password }));
      if (account.imapHost) await verifyInbox(inboxFor({ ...account, imapHost: account.imapHost }, password));
    } catch (err: any) {
      throw new BadRequestError(err.message);
    }

    const { organizationId: orgId } = await getOrCreateDefaultContext();
    const data = { ...account, passwordEnc: encryptSecret(password, key), inboxError: null };
    const hasDefault = await prisma.emailAccount.count({ where: { orgId, isDefault: true } });
    const saved = await prisma.emailAccount.upsert({
      where: { orgId_email: { orgId, email: account.email } },
      create: { ...data, orgId, isDefault: hasDefault === 0 },
      update: data,
    });
    return toView(saved);
  }

  static async setDefault(id: string): Promise<void> {
    const { organizationId: orgId } = await getOrCreateDefaultContext();
    await this.require(id);
    await prisma.$transaction([
      prisma.emailAccount.updateMany({ where: { orgId }, data: { isDefault: false } }),
      prisma.emailAccount.update({ where: { id }, data: { isDefault: true } }),
    ]);
  }

  static async remove(id: string): Promise<void> {
    const row = await this.require(id);
    await prisma.emailAccount.delete({ where: { id } });
    const next = (await this.rows())[0];
    if (row.isDefault && next) await this.setDefault(next.id);
  }

  static async sendTest(id: string, to: unknown): Promise<void> {
    const recipient = parseAddress(to);
    const sender = await this.resolveSender(id);
    try {
      await emailService.send(sender, {
        to: recipient,
        subject: 'LeadFlow test email',
        body: `This is a test from LeadFlow.\n\nEmail from ${sender.from.address} is working.`,
      });
    } catch (err: any) {
      throw new BadRequestError(err.message);
    }
  }

  private static async require(id: string): Promise<EmailAccount> {
    const row = (await this.rows()).find((r) => r.id === id);
    if (!row) throw new AppError('That mailbox is not connected.', 404);
    return row;
  }
}
