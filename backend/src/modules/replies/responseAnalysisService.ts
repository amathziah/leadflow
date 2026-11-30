import { prisma } from '../../db/prisma.js';
import { ResponseIntent, OutreachChannel } from '@prisma/client';
import { ScoringService } from '../leads/scoringService.js';
import logger from '../../shared/logger.js';

export interface ResponseClassificationResult {
  classification: ResponseIntent;
  confidence: number;
  reasoning: string;
  leadId: string;
  newLeadStatus: string;
  reScoredTotal: number;
}

/**
 * Rules are checked from most to least restrictive. Order matters: negative
 * phrases contain positive words ("not interested" contains "interested",
 * "don't call me" contains "call"), so declines must be ruled out before any
 * interest keyword is considered.
 */
const UNSUBSCRIBE_PATTERNS = [
  /\bunsubscribe\b/,
  /\bremove me\b/,
  /\bstop (emailing|contacting|messaging)\b/,
  /\bopt(-| )?out\b/,
  /\b(do not|don'?t) (contact|email|message) me\b/,
  /\btake me off\b/,
];

const DECLINE_PATTERNS = [
  /\bnot (really |at all )?interested\b/,
  /\b(no|not) (thanks|thank you)\b/,
  /\bno need\b/,
  /\bnot (right )?now\b/,
  /\bnot a (good )?fit\b/,
  /\bpass on this\b/,
  /\b(do not|don'?t) (call|need|want)\b/,
  /\bno interest\b/,
  /\bnot looking\b/,
  /\balready (have|use|using)\b/,
];

const INTEREST_PATTERNS = [
  /\binterested\b/,
  /\bdemo\b/,
  /\b(a|quick|brief|short|intro) call\b/,
  /\b(hop|jump|get) on a call\b/,
  /\bcall (me|next|on|this|tomorrow)\b/,
  /\bsend (it |them |this |that )?over\b/,
  /\b(are|i'?m|we'?re|i am|we are) (you )?(free|available)\b/,
  /\bschedule\b/,
  /\bbook (a|some) time\b/,
  /\bsounds good\b/,
  /\blet'?s (chat|talk|connect|meet)\b/,
  /\b(monday|tuesday|wednesday|thursday|friday) (at|morning|afternoon)\b/,
];

export class ResponseAnalysisService {
  /** Pure keyword classifier, exposed for testing. */
  static classify(rawContent: string): { classification: ResponseIntent; confidence: number; reasoning: string } {
    const text = rawContent.trim().toLowerCase().replace(/[’‘]/g, "'");
    const matches = (patterns: RegExp[]) => patterns.some((p) => p.test(text));

    if (matches(UNSUBSCRIBE_PATTERNS)) {
      return {
        classification: ResponseIntent.UNSUBSCRIBE,
        confidence: 0.9,
        reasoning: 'Prospect explicitly requested unsubscription or opt-out.',
      };
    }
    if (matches(DECLINE_PATTERNS)) {
      return {
        classification: ResponseIntent.NOT_INTERESTED,
        confidence: 0.8,
        reasoning: 'Prospect declined or said the timing or fit is wrong.',
      };
    }
    if (matches(INTEREST_PATTERNS)) {
      return {
        classification: ResponseIntent.INTERESTED,
        confidence: 0.75,
        reasoning: 'Prospect expressed interest or asked about a call, demo or times.',
      };
    }
    return {
      classification: ResponseIntent.FOLLOW_UP,
      confidence: 0.5,
      reasoning: 'No clear interest, decline or opt-out phrase found; needs a human read.',
    };
  }

  /**
   * Classifies an inbound prospect response and triggers dynamic status updates and lead re-scoring.
   */
  static async processInboundResponse(
    leadId: string,
    rawContent: string,
    messageId?: string,
    channel: OutreachChannel = OutreachChannel.EMAIL
  ): Promise<ResponseClassificationResult> {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: { company: true },
    });

    if (!lead || !lead.company) {
      throw new Error(`Lead not found: ${leadId}`);
    }

    // 1. Classification (deterministic keyword rules)
    const { classification, confidence, reasoning } = this.classify(rawContent);

    // 2. Persist response in inbound_responses
    const responseRecord = await prisma.inboundResponse.create({
      data: {
        leadId: lead.id,
        messageId: messageId || null,
        channel,
        rawContent,
        classification,
        confidence,
        reasoning,
      },
    });

    // 3. Determine new stage and status
    let newLeadStatus = lead.status;
    let newConversationStage = lead.conversationStage;

    switch (classification) {
      case ResponseIntent.INTERESTED:
        newLeadStatus = 'RESPONDED';
        newConversationStage = 'MEETING_REQUESTED';
        break;
      case ResponseIntent.FOLLOW_UP:
        newLeadStatus = 'RESPONDED';
        newConversationStage = 'OBJECTION_HANDLING';
        break;
      case ResponseIntent.NOT_INTERESTED:
        newLeadStatus = 'LOST';
        newConversationStage = 'UNRESPONSIVE';
        break;
      case ResponseIntent.UNSUBSCRIBE:
        newLeadStatus = 'LOST';
        newConversationStage = 'UNRESPONSIVE';
        break;
    }

    // Update Lead
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        status: newLeadStatus as any,
        conversationStage: newConversationStage,
        lastChatAt: new Date(),
        conversationSummary: `Received ${classification} reply: "${rawContent.slice(0, 80)}..."`,
      },
    });

    // 4. Record event in Lead Memory
    await prisma.leadMemoryItem.create({
      data: {
        leadId: lead.id,
        companyId: lead.company.id,
        eventType: 'RESPONSE_RECEIVED',
        deltaDescription: `Inbound reply classified as ${classification}. ${reasoning}`,
        metadata: {
          responseId: responseRecord.id,
          classification,
          rawContent,
        },
      },
    });

    // 5. Re-score the lead dynamically to account for response engagement!
    const reScore = await ScoringService.scoreLead(lead.id);

    logger.info(`💬 Inbound response processed for ${lead.fullName}: classified ${classification}. Lead re-scored: ${reScore.totalScore}/100.`);

    return {
      classification,
      confidence,
      reasoning,
      leadId: lead.id,
      newLeadStatus,
      reScoredTotal: reScore.totalScore,
    };
  }
}
