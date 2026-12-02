import { prisma } from '../../db/prisma.js';
import { OutreachState } from '@prisma/client';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { emailService } from './emailService.js';
import logger from '../../shared/logger.js';

export class ReviewService {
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

    const updated = await prisma.outreachMessage.update({
      where: { id: messageId },
      data: {
        state: OutreachState.APPROVED,
        reviewerUserId: effectiveUserId,
        reviewerNotes: reviewerNotes || null,
        subject: editedSubject || msg.subject,
        body: editedBody || msg.body,
        approvedAt: new Date(),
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
        metadata: { leadId: msg.leadId, channel: msg.channel },
      },
    });

    // Update lead state
    await prisma.lead.update({
      where: { id: msg.leadId },
      data: { status: 'OUTREACH_READY' },
    });

    logger.info(`✅ Human Approved outreach message ${messageId} for lead ${msg.lead.fullName}`);
    return updated;
  }

  /**
   * Rejects an outreach message
   */
  static async rejectMessage(messageId: string, reason: string, reviewerUserId?: string) {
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
        reviewerNotes: reason,
      },
    });

    logger.info(`🚫 Rejected outreach message ${messageId}: ${reason}`);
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
  static async dispatchMessage(messageId: string) {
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

    const recipient = msg.lead.email;
    if (!recipient) {
      throw new Error(
        `Lead "${msg.lead.fullName}" has no email address on record, so there is nowhere to send this message.`
      );
    }

    // Claim the send before talking to SMTP. Stamping sentAt only while it is
    // still null means two concurrent dispatch requests cannot both send.
    const claim = await prisma.outreachMessage.updateMany({
      where: { id: messageId, state: OutreachState.APPROVED, sentAt: null },
      data: { sentAt: new Date() },
    });
    if (claim.count === 0) {
      throw new Error(`Message ${messageId} is already being sent or was sent.`);
    }

    // Send first — state only advances on a confirmed handoff to the provider.
    let delivery;
    try {
      delivery = await emailService.send({
        to: recipient,
        subject: msg.subject || `Quick question, ${msg.lead.fullName}`,
        body: msg.body,
      });
      if (delivery.rejected.length > 0) {
        throw new Error(`The mail server rejected ${delivery.rejected.join(', ')}.`);
      }
    } catch (error) {
      // Release the claim so the message can be retried once the cause is fixed.
      await prisma.outreachMessage.update({ where: { id: messageId }, data: { sentAt: null } });
      throw error;
    }

    const sent = await prisma.outreachMessage.update({
      where: { id: messageId },
      data: {
        state: OutreachState.SENT,
        sentAt: new Date(),
      },
    });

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
          deltaDescription: `Outreach emailed to ${recipient} after human sign-off.`,
          metadata: {
            messageId,
            channel: msg.channel,
            subject: msg.subject,
            providerMessageId: delivery.messageId,
          },
        },
      });
    }

    logger.info(`🚀 Outreach ${messageId} sent to ${recipient} (provider id: ${delivery.messageId})`);
    return sent;
  }
}
