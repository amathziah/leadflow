import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';

/**
 * The outcome log: what people and prospects did with the system's work, each
 * event with the prompt, model, verifier, score and rules versions behind it.
 * Tuning (tuningService.ts) and the replay evaluation read it; nothing edits it.
 */

export type OutcomeKind = 'APPROVED' | 'EDITED' | 'REJECTED' | 'FIT_FIXED' | 'STOP_CHECKED' | 'SENT' | 'REPLY' | 'BOUNCE' | 'MEETING' | 'TUNED';

/** The versions that produced a lead's current state, or a particular message. */
const versionsFor = async (leadId?: string | null, messageId?: string | null) => {
  const [message, score, qualification] = await Promise.all([
    messageId
      ? prisma.outreachMessage.findUnique({ where: { id: messageId }, select: { promptVersion: true, model: true, verifierVersion: true, createdAt: true } })
      : null,
    leadId ? prisma.leadScore.findFirst({ where: { leadId }, orderBy: { scoredAt: 'desc' }, select: { formulaVersion: true, totalScore: true } }) : null,
    leadId
      ? prisma.leadMemoryItem.findFirst({ where: { leadId, eventType: 'QUALIFICATION_EVALUATED' }, orderBy: { timestamp: 'desc' }, select: { metadata: true } })
      : null,
  ]);
  const q = qualification?.metadata as { icpId?: string; rulesVersion?: number } | null | undefined;
  return {
    prompt: message?.promptVersion ?? null,
    model: message?.model ?? null,
    verifier: message?.verifierVersion ?? null,
    scoreFormula: score?.formulaVersion ?? null,
    score: score?.totalScore ?? null,
    icpId: q?.icpId ?? null,
    rules: q?.rulesVersion ?? null,
  };
};

export class OutcomeService {
  /** Records one outcome. Best effort: a failed log write never undoes the action it describes. */
  static async record(kind: OutcomeKind, ref: { leadId?: string | null; messageId?: string | null }, detail: Record<string, unknown> = {}) {
    try {
      await prisma.outcomeEvent.create({
        data: {
          kind,
          leadId: ref.leadId ?? null,
          messageId: ref.messageId ?? null,
          detail: JSON.parse(JSON.stringify(detail)),
          versions: await versionsFor(ref.leadId, ref.messageId),
        },
      });
    } catch (err: any) {
      logger.warn(`Could not record outcome ${kind}: ${err?.message || err}`);
    }
  }
}
