import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';

export class LeadMemoryService {
  /**
   * Retrieves full chronological timeline of interactions, score changes, signals, and outreach
   */
  static async getLeadTimeline(leadId: string) {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        company: {
          include: {
            signals: { orderBy: { detectedAt: 'desc' } },
            researchDossiers: { orderBy: { generatedAt: 'desc' }, take: 1 },
          },
        },
        scores: { orderBy: { scoredAt: 'desc' } },
        outreachMessages: {
          orderBy: { createdAt: 'desc' },
        },
        inboundResponses: true,
        memoryItems: { orderBy: { timestamp: 'desc' } },
      },
    });

    if (!lead) throw new Error(`Lead not found: ${leadId}`);

    // Aggregate into unified chronological timeline
    const timeline: Array<{
      type: 'SCORE_CHANGE' | 'SIGNAL_DETECTED' | 'OUTREACH_SENT' | 'RESPONSE_RECEIVED' | 'RESEARCH_COMPLETED';
      headline: string;
      detail: string;
      timestamp: Date;
      metadata?: any;
    }> = [];

    // Memory items (score deltas, significant events)
    lead.memoryItems.forEach((m) => {
      // The reply itself is listed below, with its text.
      if (m.eventType === 'RESPONSE_RECEIVED') return;
      timeline.push({
        type: m.eventType as any,
        headline: m.eventType === 'SCORE_CHANGE' ? `Lead Score Recalibration` : `System Event: ${m.eventType}`,
        detail: m.deltaDescription,
        timestamp: m.timestamp,
        metadata: m.metadata,
      });
    });

    // Company signals
    lead.company?.signals.forEach((s) => {
      timeline.push({
        type: 'SIGNAL_DETECTED',
        headline: s.headline,
        detail: s.detail || `Signal detected via ${s.source} (Confidence: ${s.confidence})`,
        timestamp: s.detectedAt,
        metadata: { source: s.source, confidence: s.confidence },
      });
    });

    // Outreach
    lead.outreachMessages.forEach((msg) => {
      timeline.push({
        type: 'OUTREACH_SENT',
        headline: `Outreach [${msg.state}] via ${msg.channel}`,
        detail: msg.subject ? `${msg.subject}: ${msg.body.slice(0, 100)}...` : `${msg.body.slice(0, 120)}...`,
        timestamp: msg.sentAt || msg.createdAt,
        metadata: { state: msg.state, usedSignals: msg.usedSignals },
      });
    });

    // Inbound responses, including those that answer no particular message
    lead.inboundResponses.forEach((resp) => {
      timeline.push({
        type: 'RESPONSE_RECEIVED',
        headline: `Prospect Reply: ${resp.classification}`,
        detail: resp.rawContent,
        timestamp: resp.receivedAt,
        metadata: { responseId: resp.id, intent: resp.classification, reasoning: resp.reasoning, decidedBy: resp.decidedBy, needsReview: resp.needsReview },
      });
    });

    // Sort timeline descending
    timeline.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    // Compute score change narrative (e.g. Last Month vs Today)
    const scoreHistory = lead.scores;
    const currentScore = scoreHistory[0]?.totalScore ?? lead.leadScore ?? null;
    const previousScore = scoreHistory[1]?.totalScore ?? null;
    const scoreDelta = previousScore !== null && currentScore !== null ? currentScore - previousScore : 0;

    // The drivers come from the recorded SCORE_CHANGE event, which lists the
    // factors that actually moved; nothing here is inferred or invented.
    const latestChange = lead.memoryItems.find((m) => m.eventType === 'SCORE_CHANGE');
    let scoreEvolutionNarrative =
      currentScore === null ? 'Not scored yet.' : `Initial score: ${currentScore}/100.`;
    if (previousScore !== null && currentScore !== null) {
      if (scoreDelta !== 0 && latestChange && latestChange.newScore === currentScore) {
        scoreEvolutionNarrative = latestChange.deltaDescription;
      } else if (scoreDelta !== 0) {
        scoreEvolutionNarrative = `Score changed from ${previousScore} to ${currentScore} (${scoreDelta > 0 ? '+' : ''}${scoreDelta} pts).`;
      } else {
        scoreEvolutionNarrative = `Score unchanged at ${currentScore}/100.`;
      }
    }

    return {
      leadId: lead.id,
      companyName: lead.companyName,
      contactName: lead.fullName,
      currentScore,
      previousScore,
      scoreDelta,
      scoreEvolutionNarrative,
      timeline,
      scoreHistory,
    };
  }
}
