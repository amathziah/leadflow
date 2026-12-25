import { prisma } from '../../db/prisma.js';
import { statusAfterPipelineStage } from '../leads/leadStatus.js';
import { OutreachState, RejectionReason } from '@prisma/client';
import { editStats, summarizeReviews } from './reviewMetrics.js';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { emailService, OPT_OUT_LINE, SendUnclearError } from './emailService.js';
import { EmailAccountService, parseAddress } from './emailAccountService.js';
import { DoNotContactService } from './doNotContactService.js';
import { resolveVerifierFacts, verifyEdits } from './claimVerifierService.js';
import { splitSentences, VERIFIER_VERSION, type ClaimCheck, type EditCheck } from './claimVerifier.js';
import { SUBJECT_INDEX } from './claimGate.js';
import type { DraftFact, DraftSentence } from './draftClaims.js';
import { OutcomeService } from '../outcomes/outcomeService.js';
import { AppError, BadRequestError, DetailedError } from '../../shared/errors.js';
import logger from '../../shared/logger.js';

/** Sending takes seconds; a claim older than this means the server stopped part-way. */
const SEND_GRACE_MS = 3 * 60 * 1000;

const same = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Which parts of the final text still need checking: every sentence that is
 * not, word for word, one the verifier already passed (or one that made no
 * claim). Pure, so what can skip the check is easy to see and test.
 */
export const textToCheck = (
  final: { subject: string | null; body: string },
  draft: { subject: string | null; claims: DraftSentence[]; checks: ClaimCheck[]; verifierVersion: string | null }
): string[] => {
  const verdicts = new Map(draft.checks.map((c) => [c.index, c.verdict]));
  const passed = new Set(
    draft.claims
      .filter((s, i) => s.kind !== 'claim' || verdicts.get(i) === 'SUPPORTED')
      .flatMap((s) => splitSentences(s.text))
      .map(same)
  );
  const body = splitSentences(final.body).filter((s) => !passed.has(same(s)));
  // Older drafts never had their subject checked.
  const subjectVerdict = verdicts.get(SUBJECT_INDEX);
  const subjectPassed =
    same(final.subject ?? '') === same(draft.subject ?? '') &&
    draft.verifierVersion === VERIFIER_VERSION && (subjectVerdict === undefined || subjectVerdict === 'SUPPORTED');
  return final.subject && !subjectPassed ? [final.subject, ...body] : body;
};

/** Review timing for a decision now: null when the draft was never opened in the UI. */
const decisionTiming = (reviewStartedAt: Date | null) => {
  const decidedAt = new Date();
  return {
    decidedAt,
    reviewDurationMs: reviewStartedAt ? decidedAt.getTime() - reviewStartedAt.getTime() : null,
  };
};

export class ReviewService {
  /**
   * Marks the moment a reviewer first opened a draft, which starts its review
   * clock. Later opens do not reset it. Server time, so clients cannot skew it.
   */
  static async startReview(messageId: string) {
    const { count } = await prisma.outreachMessage.updateMany({
      where: { id: messageId, reviewStartedAt: null, state: { in: [OutreachState.DRAFT, OutreachState.REVIEW] } },
      data: { reviewStartedAt: new Date() },
    });
    return { started: count === 1 };
  }

  /**
   * Edit rate, review time and rejection reasons per prompt and model version,
   * over drafts decided in the last `days` days (G1).
   */
  static async getReviewReport(days = 30) {
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const decided = await prisma.outreachMessage.findMany({
      where: { decidedAt: { gte: since } },
      select: {
        state: true,
        generatedBy: true,
        model: true,
        promptVersion: true,
        edited: true,
        editRatio: true,
        reviewDurationMs: true,
        rejectionReason: true,
      },
    });
    return { windowDays: days, since: since.toISOString(), totalDecided: decided.length, groups: summarizeReviews(decided) };
  }

  /**
   * Retires a lead's open, unsent drafts so that only one can ever be approved
   * and sent. Called when a newer draft is written (each pipeline run writes
   * one) and when the lead is disqualified. SUPERSEDED, not REJECTED: no
   * person rejected these, so they must not count as review rejections.
   */
  static async supersedeOpenDrafts(leadId: string, reason: string) {
    const { count } = await prisma.outreachMessage.updateMany({
      where: {
        leadId,
        sentAt: null,
        state: { in: [OutreachState.DRAFT, OutreachState.REVIEW, OutreachState.APPROVED] },
      },
      data: { state: OutreachState.SUPERSEDED, reviewerNotes: reason },
    });
    if (count > 0) logger.info(`🗂️ Superseded ${count} open draft(s) for lead ${leadId}: ${reason}`);
    return count;
  }

  /**
   * Submits a DRAFT message for review
   */
  static async submitForReview(messageId: string) {
    const msg = await prisma.outreachMessage.findUnique({ where: { id: messageId } });
    if (!msg) throw new Error(`Message not found: ${messageId}`);

    if (msg.state !== OutreachState.DRAFT) {
      throw new Error(`Message must be in DRAFT state to submit for review, current state: ${msg.state}`);
    }

    const updated = await prisma.outreachMessage.update({
      where: { id: messageId },
      data: { state: OutreachState.REVIEW },
    });

    logger.info(`📝 Outreach message ${messageId} submitted for human review.`);
    return updated;
  }

  /**
   * Approves an outreach message. Human sign-off is required before sending!
   */
  static async approveMessage(
    messageId: string,
    reviewerUserId?: string,
    reviewerNotes?: string,
    editedSubject?: string,
    editedBody?: string
  ) {
    const context = await getOrCreateDefaultContext();
    const effectiveUserId = reviewerUserId || context.userId;

    const msg = await prisma.outreachMessage.findUnique({
      where: { id: messageId },
      include: { lead: true },
    });

    if (!msg) throw new Error(`Message not found: ${messageId}`);
    // APPROVED is allowed so a reviewer can re-edit before sending. Rejected
    // or failed drafts must be regenerated, not approved.
    const approvable: OutreachState[] = [OutreachState.DRAFT, OutreachState.REVIEW, OutreachState.APPROVED];
    if (!approvable.includes(msg.state) || msg.sentAt) {
      throw new Error(`Cannot approve a message in '${msg.state}' state.`);
    }

    const finalSubject = editedSubject || msg.subject;
    const finalBody = editedBody || msg.body;
    // Every edit is checked like the draft was, and nothing unsupported passes:
    // a reviewer who knows better adds the fact, with its source, to the lead.
    const checked = await this.checkFinalText(msg, { subject: finalSubject, body: finalBody });

    // Drafts created before review tracking have no stored original; the text
    // as it stood before its first review is the closest record of it.
    const originalSubject = msg.originalBody === null ? msg.subject : msg.originalSubject;
    const originalBody = msg.originalBody ?? msg.body;
    const stats = editStats({ subject: originalSubject, body: originalBody }, { subject: finalSubject, body: finalBody });

    const updated = await prisma.outreachMessage.update({
      where: { id: messageId },
      data: {
        state: OutreachState.APPROVED,
        reviewerUserId: effectiveUserId,
        reviewerNotes: reviewerNotes || null,
        subject: finalSubject,
        body: finalBody,
        approvedAt: new Date(),
        holdReason: null,
        originalSubject,
        originalBody,
        ...stats,
        ...decisionTiming(msg.reviewStartedAt),
      },
    });

    // Audit log
    await prisma.auditLog.create({
      data: {
        orgId: msg.lead.orgId || context.organizationId,
        userId: effectiveUserId,
        action: 'OUTREACH_APPROVED',
        entityType: 'OUTREACH_MESSAGE',
        entityId: messageId,
        metadata: { leadId: msg.leadId, channel: msg.channel, edited: stats.edited, editRatio: stats.editRatio },
      },
    });

    await OutcomeService.record(stats.edited ? 'EDITED' : 'APPROVED', { leadId: msg.leadId, messageId }, {
      editRatio: stats.editRatio, checkedSentences: checked.length, wasHeld: msg.holdReason ?? undefined,
    });

    // Update lead state
    await prisma.lead.update({
      where: { id: msg.leadId },
      data: { status: statusAfterPipelineStage(msg.lead.status, 'OUTREACH_READY') },
    });

    logger.info(`✅ Human Approved outreach message ${messageId} for lead ${msg.lead.fullName}`);
    return updated;
  }

  /** Checks what the verifier has not already passed; throws, listing the statements, when any is not supported. */
  private static async checkFinalText(
    msg: { leadId: string; subject: string | null; claims: unknown; claimChecks: unknown; facts: unknown; verifierVersion: string | null; generatedBy: string | null },
    final: { subject: string | null; body: string }
  ): Promise<EditCheck[]> {
    const toCheck = textToCheck(final, {
      subject: msg.subject,
      claims: (Array.isArray(msg.claims) ? msg.claims : []) as unknown as DraftSentence[],
      checks: (Array.isArray(msg.claimChecks) ? msg.claimChecks : []) as unknown as ClaimCheck[],
      // A template was never checked, its subject included.
      verifierVersion: msg.generatedBy === 'fallback' ? null : msg.verifierVersion,
    });
    if (toCheck.length === 0) return [];
    const added = await prisma.leadFact.findMany({ where: { leadId: msg.leadId } });
    const facts: DraftFact[] = [
      ...((Array.isArray(msg.facts) ? msg.facts : []) as unknown as DraftFact[]),
      ...added.map((f, i): DraftFact => ({ id: `P${i + 1}`, kind: 'person', text: f.text, sourceUrl: f.sourceUrl })),
    ];
    let checks: EditCheck[];
    try {
      checks = await verifyEdits(toCheck, await resolveVerifierFacts(facts));
    } catch (err: any) {
      throw new AppError(`The text could not be fact-checked, so it was not approved. Try again. (${String(err?.message || err).split('\n')[0].slice(0, 200)})`, 503);
    }
    const refused = checks.filter((c) => c.verdict !== 'NOT_A_CLAIM' && c.verdict !== 'SUPPORTED');
    if (refused.length > 0) {
      throw new DetailedError(
        `${refused.length} statement${refused.length === 1 ? ' is' : 's are'} not supported by any source. Change or remove ${refused.length === 1 ? 'it' : 'them'}, or add the fact with its source.`,
        422, refused);
    }
    return checks;
  }

  /**
   * Rejects an outreach message
   */
  static async rejectMessage(
    messageId: string,
    reason: RejectionReason,
    note?: string,
    reviewerUserId?: string
  ) {
    const context = await getOrCreateDefaultContext();
    const effectiveUserId = reviewerUserId || context.userId;

    const msg = await prisma.outreachMessage.findUnique({ where: { id: messageId } });
    if (!msg) throw new Error(`Message not found: ${messageId}`);
    if (msg.state === OutreachState.SENT || msg.sentAt) {
      throw new Error('Cannot reject a message that has already been sent.');
    }

    const updated = await prisma.outreachMessage.update({
      where: { id: messageId },
      data: {
        state: OutreachState.REJECTED,
        reviewerUserId: effectiveUserId,
        rejectionReason: reason,
        reviewerNotes: note || null,
        originalSubject: msg.originalBody === null ? msg.subject : msg.originalSubject,
        originalBody: msg.originalBody ?? msg.body,
        ...decisionTiming(msg.reviewStartedAt),
      },
    });

    await OutcomeService.record('REJECTED', { leadId: msg.leadId, messageId }, { reason, note });
    logger.info(`🚫 Rejected outreach message ${messageId}: ${reason}${note ? ` (${note})` : ''}`);
    return updated;
  }

  /**
   * Sends an APPROVED message for real over SMTP, then records the result.
   *
   * Ordering matters: the email goes out first and the state only advances to
   * SENT once the provider has accepted it. If delivery fails — or SMTP is not
   * configured, or the lead has no email address — the message stays APPROVED
   * and the error propagates, so the UI never shows a delivery that did not
   * happen. Only the EMAIL channel can be dispatched; LinkedIn drafts are
   * copied out of the review screen and sent by hand.
   */
  static async dispatchMessage(messageId: string, options: { accountId?: string; to?: string } = {}) {
    const msg = await prisma.outreachMessage.findUnique({
      where: { id: messageId },
      include: { lead: { include: { company: true } } },
    });

    if (!msg) throw new Error(`Message not found: ${messageId}`);
    if (msg.state !== OutreachState.APPROVED) {
      throw new Error(
        `Message ${messageId} is in '${msg.state}' state. Only 'APPROVED' messages can be sent.`
      );
    }

    if (msg.channel !== 'EMAIL') {
      throw new Error(
        `Automated sending is only supported for the EMAIL channel (this message is ${msg.channel}). ` +
          `Copy the approved text from the review screen and send it yourself.`
      );
    }

    // The reviewer may send to another address than the one on record.
    const address = options.to?.trim() || msg.lead.email;
    if (!address) {
      throw new Error(
        `Lead "${msg.lead.fullName}" has no email address on record, so there is nowhere to send this message.`
      );
    }
    const recipient = parseAddress(address);
    const sender = await EmailAccountService.resolveSender(options.accountId);
    // Checked on the address actually used, as late as possible. Sending to a
    // different address does not get around the lead's own opt-out either.
    await DoNotContactService.assertAllowed(recipient, msg.lead.orgId);
    if (msg.lead.email) await DoNotContactService.assertAllowed(msg.lead.email, msg.lead.orgId);

    // Claim the send before talking to SMTP. Stamping sentAt only while it is
    // still null means two concurrent dispatch requests cannot both send.
    const claim = await prisma.outreachMessage.updateMany({
      where: { id: messageId, state: OutreachState.APPROVED, sentAt: null },
      data: {
        sentAt: new Date(), sentFrom: sender.from.address, sentTo: recipient,
        // Cleared once the outcome is known. Still here later: nobody knows.
        sendUnclear: 'The server stopped while this email was being sent.',
      },
    });
    if (claim.count === 0) {
      throw new Error(`Message ${messageId} is already being sent or was sent.`);
    }
    const release = () => prisma.outreachMessage.update({ where: { id: messageId }, data: { sentAt: null, sentFrom: null, sentTo: null, sendUnclear: null } });

    // Counted after the claim, so messages being sent right now count too.
    const today = await prisma.outreachMessage.count({ where: { sentFrom: sender.from.address, sentAt: { gte: new Date(Date.now() - 86400000) } } });
    if (today > sender.dailyLimit) {
      await release();
      throw new AppError(`${sender.from.address} has reached its limit of ${sender.dailyLimit} emails in 24 hours. Send from another mailbox, or try again later.`, 429);
    }

    // Send first — state only advances on a confirmed handoff to the provider.
    let delivery;
    try {
      delivery = await emailService.send(sender, {
        to: recipient,
        subject: msg.subject || `Quick question, ${msg.lead.fullName}`,
        body: `${msg.body}\n\n${OPT_OUT_LINE}`,
        optOut: true,
      });
      if (delivery.rejected.length > 0) {
        throw new Error(`The mail server rejected ${delivery.rejected.join(', ')}.`);
      }
    } catch (error) {
      if (error instanceof SendUnclearError) {
        // It may have arrived. Never sent again without a person checking first.
        await prisma.outreachMessage.update({ where: { id: messageId }, data: { sendUnclear: error.message } });
        throw error;
      }
      // Definitely not sent: release the claim so it can be retried once the cause is fixed.
      await release();
      throw error;
    }

    return this.recordSent(messageId, delivery.messageId);
  }

  /** Emails that may or may not have gone out, for a person to check in the mailbox's Sent folder. */
  static async unclearSends() {
    return prisma.outreachMessage.findMany({
      where: { state: OutreachState.APPROVED, sendUnclear: { not: null }, sentAt: { lt: new Date(Date.now() - SEND_GRACE_MS) } },
      include: { lead: { select: { id: true, fullName: true, companyName: true } } },
      orderBy: { sentAt: 'asc' },
    });
  }

  /** A person looked: either it was sent, or it was not and may be sent again. */
  static async resolveUnclear(messageId: string, wasSent: boolean) {
    const msg = await prisma.outreachMessage.findUnique({ where: { id: messageId } });
    if (!msg?.sendUnclear || msg.state !== OutreachState.APPROVED || !msg.sentAt) throw new BadRequestError('This message is not waiting for that answer.');
    if (Date.now() - msg.sentAt.getTime() < SEND_GRACE_MS) throw new BadRequestError('This message may still be sending. Try again in a few minutes.');
    if (wasSent) return this.recordSent(messageId, null);
    return prisma.outreachMessage.update({ where: { id: messageId }, data: { sentAt: null, sentFrom: null, sentTo: null, sendUnclear: null } });
  }

  /** The one place a message becomes SENT. */
  private static async recordSent(messageId: string, providerMessageId: string | null) {
    const sent = await prisma.outreachMessage.update({
      where: { id: messageId },
      data: { state: OutreachState.SENT, sendUnclear: null, providerMessageId },
      include: { lead: { include: { company: true } } },
    });
    const { lead: sentLead, ...message } = sent;
    const msg = { ...message, lead: sentLead };

    await prisma.lead.update({
      where: { id: msg.leadId },
      data: {
        status: 'OUTREACH_SENT',
        lastContactedAt: new Date(),
      },
    });

    if (msg.lead.company) {
      await prisma.leadMemoryItem.create({
        data: {
          leadId: msg.leadId,
          companyId: msg.lead.company.id,
          eventType: 'OUTREACH_SENT',
          deltaDescription: `Outreach emailed to ${msg.sentTo} from ${msg.sentFrom} after human sign-off.`,
          metadata: {
            messageId,
            from: msg.sentFrom,
            to: msg.sentTo,
            channel: msg.channel,
            subject: msg.subject,
            providerMessageId,
          },
        },
      });
    }

    await OutcomeService.record('SENT', { leadId: msg.leadId, messageId });
    logger.info(`🚀 Outreach ${messageId} sent (provider id: ${providerMessageId ?? 'unknown'})`);
    return message;
  }
}
