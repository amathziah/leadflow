import type { EmailAccount } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { EmailAccountService } from '../outreach/emailAccountService.js';
import { DoNotContactService } from '../outreach/doNotContactService.js';
import { OutcomeService } from '../outcomes/outcomeService.js';
import { ResponseAnalysisService } from '../replies/responseAnalysisService.js';
import { readNewMail, type InboxLogin } from './imapClient.js';
import { parseMail, type InboundMail } from './mailParsing.js';

/**
 * Turns new mail into replies and bounces. Only mail that answers an email
 * LeadFlow sent is kept: everything else in the inbox is private, so it is
 * neither stored nor logged.
 */

export type MailOutcome = 'reply' | 'bounce' | 'automatic' | 'unrelated' | 'duplicate';

const sentTo = (address: string, orgId: string) =>
  prisma.outreachMessage.findFirst({
    where: {
      state: 'SENT',
      OR: [{ sentTo: { equals: address, mode: 'insensitive' } }, { sentTo: null, lead: { email: { equals: address, mode: 'insensitive' } } }],
      lead: { orgId },
    },
    include: { lead: true },
    orderBy: { sentAt: 'desc' },
  });

export class InboxService {
  static async processMail(mail: InboundMail, account: Pick<EmailAccount, 'orgId' | 'email'>): Promise<MailOutcome> {
    if (mail.from === account.email) return 'unrelated'; // our own copy
    const orgId = account.orgId;
    const message =
      (mail.answers.length
        ? await prisma.outreachMessage.findFirst({ where: { providerMessageId: { in: mail.answers }, lead: { orgId } }, include: { lead: true } })
        : null) ??
      // Some mail programs drop the thread headers: fall back to the address.
      (mail.bounce?.recipient ? await sentTo(mail.bounce.recipient, orgId) : !mail.bounce && mail.from ? await sentTo(mail.from, orgId) : null);
    if (!message) return 'unrelated';

    if (mail.bounce) {
      await this.recordBounce(message, mail.bounce);
      return 'bounce';
    }
    if (mail.automatic) return 'automatic';
    if (mail.messageId && (await prisma.inboundResponse.count({ where: { externalId: mail.messageId } })) > 0) return 'duplicate';
    await ResponseAnalysisService.processInboundResponse(message.leadId, mail.text || mail.subject || '(empty reply)', message.id, message.channel, {
      externalId: mail.messageId, from: mail.from, subject: mail.subject,
    });
    return 'reply';
  }

  private static async recordBounce(message: { id: string; leadId: string; sentTo: string | null; lead: { email: string | null; orgId: string | null; companyId: string | null } }, bounce: NonNullable<InboundMail['bounce']>) {
    const address = message.sentTo ?? message.lead.email;
    if (bounce.hard && address) {
      await DoNotContactService.add(address, 'HARD_BOUNCE', { note: bounce.reason, leadId: message.leadId, orgId: message.lead.orgId });
      await prisma.lead.update({ where: { id: message.leadId }, data: { status: 'LOST', conversationStage: 'UNRESPONSIVE', disqualificationReason: `The email address does not exist: ${bounce.reason}` } });
    }
    if (message.lead.companyId) {
      await prisma.leadMemoryItem.create({
        data: {
          leadId: message.leadId, companyId: message.lead.companyId, eventType: 'EMAIL_BOUNCED',
          deltaDescription: bounce.hard ? `The email bounced: the address does not exist. ${bounce.reason}` : `The email was not delivered: ${bounce.reason}`,
          metadata: { messageId: message.id, hard: bounce.hard },
        },
      });
    }
    await OutcomeService.record('BOUNCE', { leadId: message.leadId, messageId: message.id }, { hard: bounce.hard, reason: bounce.reason });
  }

  /** Reads one inbox from where the last read stopped. */
  static async readInbox(account: EmailAccount, login: InboxLogin) {
    const { uidValidity, messages, lastUid } = await readNewMail(login, { uidValidity: account.inboxUidValidity, lastUid: account.inboxLastUid });
    const counts: Record<MailOutcome, number> = { reply: 0, bounce: 0, automatic: 0, unrelated: 0, duplicate: 0 };
    for (const { uid, source } of messages) {
      let mail: InboundMail | null = null;
      try {
        mail = await parseMail(source);
      } catch (err: any) {
        // One unreadable email must not stop the ones behind it.
        logger.warn(`Skipped an unreadable email in ${account.email}: ${err?.message || err}`);
      }
      if (mail) counts[await this.processMail(mail, account)]++;
      // After each message, so a failure resumes at the one that failed.
      await prisma.emailAccount.update({ where: { id: account.id }, data: { inboxUidValidity: uidValidity, inboxLastUid: uid } });
    }
    await prisma.emailAccount.update({ where: { id: account.id }, data: { inboxUidValidity: uidValidity, inboxLastUid: lastUid, inboxCheckedAt: new Date(), inboxError: null } });
    if (counts.reply + counts.bounce > 0) logger.info(`📬 ${account.email}: ${counts.reply} repl${counts.reply === 1 ? 'y' : 'ies'}, ${counts.bounce} bounce(s)`);
    return counts;
  }

  private static reading: Promise<void> | null = null;

  /** Reads every connected inbox. Runs one at a time; a call during a read waits for it. */
  static async readAll(): Promise<void> {
    this.reading ??= (async () => {
      for (const { account, login } of await EmailAccountService.inboxes()) {
        try {
          if (!login) throw new Error('The saved password cannot be read. Connect the mailbox again.');
          await this.readInbox(account, login);
        } catch (err: any) {
          const inboxError = String(err?.message || err).slice(0, 300);
          logger.warn(`Inbox ${account.email} was not read: ${inboxError}`);
          await prisma.emailAccount.update({ where: { id: account.id }, data: { inboxError } }).catch(() => {});
        }
      }
    })().finally(() => { this.reading = null; });
    return this.reading;
  }
}
