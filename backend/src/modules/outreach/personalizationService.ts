import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import { FALLBACK_TEMPLATE_VERSION, OUTREACH_PROMPT_VERSION } from './reviewMetrics.js';
import { statusAfterPipelineStage } from '../leads/leadStatus.js';
import logger from '../../shared/logger.js';
import { OutreachChannel, OutreachState } from '@prisma/client';

export interface GeneratedOutreach {
  messageId: string;
  channel: OutreachChannel;
  subject: string;
  body: string;
  state: OutreachState;
  usedSignals: Array<{
    signalId?: string;
    headline: string;
    evidence: string;
    reasoning: string;
  }>;
  explanation: string;
  /**
   * How the copy was produced. The deterministic fallback is a safety net, not
   * an equivalent result — surfacing it stops a degraded run from being
   * mistaken for a healthy one in the UI and in the evaluation suite.
   */
  generatedBy: 'llm' | 'fallback';
  /** Why the model call failed, when `generatedBy` is 'fallback'. */
  fallbackReason?: string;
}

export class PersonalizationService {

  /**
   * Generates signal-grounded, role-tailored outreach for a lead.
   * Copy references the company's stored signals; a human checks them at review.
   */
  static async generateOutreach(
    leadId: string,
    channel: OutreachChannel = OutreachChannel.EMAIL,
    campaignId?: string
  ): Promise<GeneratedOutreach> {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        company: {
          include: {
            // Evidenced first (enum order), then newest.
            signals: { orderBy: [{ verification: 'asc' }, { detectedAt: 'desc' }], take: 10 },
            researchDossiers: { orderBy: { generatedAt: 'desc' }, take: 1 },
          },
        },
        memoryItems: { orderBy: { timestamp: 'desc' }, take: 5 },
      },
    });

    if (!lead || !lead.company) {
      throw new Error(`Lead or company not found: ${leadId}`);
    }

    const company = lead.company;
    const signals = company.signals;
    const dossier = company.researchDossiers[0];
    const contactName = lead.firstName || lead.fullName?.split(' ')[0] || 'there';
    const contactRole = lead.role || lead.contactRole || 'Finance Leader';

    // When any signal is evidenced (quoted from a stored page), draft from
    // evidenced signals only; unverified model-memory signals are used only
    // when nothing better exists, and are labelled as such in the prompt.
    const evidenced = signals.filter((s) => s.verification === 'EVIDENCED');
    const topSignals = (evidenced.length > 0 ? evidenced : signals).slice(0, 3);
    const usedSignals = topSignals.map((s) => ({
      signalId: s.id,
      headline: s.headline,
      evidence: s.evidenceQuote || s.detail || s.headline,
      verification: s.verification,
      sourceUrl: s.sourceUrl,
      reasoning: `Referenced to tie the outreach to recent company activity.`,
    }));

    let subject = `Re: ${company.name}'s ${company.fundingStage || 'growth'} momentum`;
    let body = '';
    let generatedBy: 'llm' | 'fallback' = 'llm';
    let fallbackReason: string | undefined;

    try {
      const model = createLlmClient().getGenerativeModel({
        model: MODELS.fast,
        generationConfig: {
          temperature: 0.3,
        },
      });

      // Any change to this prompt must bump OUTREACH_PROMPT_VERSION (reviewMetrics.ts),
      // so review results stay comparable per prompt version.
      const prompt = `You are an elite enterprise B2B sales copywriter for LeadFlow AI.
Generate a high-conviction, personalized outreach message for a prospect.

PROSPECT:
Name: ${contactName}
Role: ${contactRole}
Company: ${company.name} (${company.industry || 'B2B SaaS'}, ${company.employeeCount || 'growing'} employees, ${company.country || 'US'})

DETECTED BUSINESS SIGNALS (reference only what is listed; VERIFIED signals quote the company's own website, UNVERIFIED ones come from model memory and must be phrased cautiously, never as certain fact):
${topSignals.length > 0
  ? topSignals
      .map((s, idx) =>
        s.verification === 'EVIDENCED'
          ? `${idx + 1}. [${s.type}] [VERIFIED${s.evidenceDate ? `, ${s.evidenceDate.toISOString().slice(0, 10)}` : ''}] ${s.headline} - source quote: "${s.evidenceQuote}"`
          : `${idx + 1}. [${s.type}] [UNVERIFIED] ${s.headline} - ${s.detail}`
      )
      .join('\n')
  : 'No specific signals detected — use general growth context'}

RESEARCH DOSSIER SUMMARY:
${dossier?.summary || `${company.name} is a growing ${company.industry || 'SaaS'} company scaling their operations.`}

PAIN POINTS:
${JSON.stringify(dossier?.painPoints || [])}

RULES:
1. NEVER use generic fluff like "Your company is growing" or "I hope you are well".
2. MUST explicitly reference specific signals if available (e.g., European expansion, Series B round, finance leadership hiring).
3. Connect their exact role (${contactRole}) to the operational challenge created by this growth.
4. Keep length concise: under 120 words.
5. Provide a clear low-friction call to action (e.g., quick 15-minute briefing).
6. Return format:
Subject: <subject line>
Body: <email body without placeholders>`;

      const response = await model.generateContent(prompt);
      const text = response.response.text();

      const subjectMatch = text.match(/Subject:\s*(.*)/i);
      if (subjectMatch) {
        subject = subjectMatch[1].trim();
        body = text.replace(/Subject:\s*.*\n*/i, '').replace(/^Body:\s*/i, '').trim();
      } else {
        body = text.trim();
      }
    } catch (err: any) {
      generatedBy = 'fallback';
      fallbackReason = err.message;
      logger.warn(`AI personalization failed (${err.message}). Using signal-grounded fallback template.`);

      // Deterministic fallback — uses only stored signals, never invented data
      const primarySignal = topSignals[0]?.headline;
      const secondarySignal = topSignals[1]?.headline;

      if (primarySignal) {
        subject = `${company.name}: ${primarySignal.slice(0, 60)}`;
        body = `Hi ${contactName},

Noticed ${company.name} ${primarySignal.toLowerCase()}${secondarySignal ? ` and ${secondarySignal.toLowerCase()}` : ''}.

As ${contactRole}, managing the operational complexity that comes with this scale is typically a top priority.

We help teams like yours move faster with less overhead. Would a quick 15-minute call next week make sense?`;
      } else {
        subject = `${company.name} — quick question`;
        body = `Hi ${contactName},

I came across ${company.name} and wanted to reach out regarding how you're scaling your ${contactRole.toLowerCase().includes('finance') ? 'financial operations' : 'go-to-market'} as the company grows.

Would a brief 15-minute conversation next week be worthwhile?`;
      }
    }

    // Persist the new draft and retire this lead's earlier unreviewed drafts in
    // one transaction, so a re-run replaces its draft instead of adding a
    // second one to the review queue. Approved drafts are left alone: a person
    // signed off on them.
    const [superseded, message] = await prisma.$transaction([
      prisma.outreachMessage.updateMany({
        where: { leadId: lead.id, state: { in: [OutreachState.DRAFT, OutreachState.REVIEW] }, sentAt: null },
        data: { state: OutreachState.SUPERSEDED },
      }),
      prisma.outreachMessage.create({
        data: {
          leadId: lead.id,
          campaignId: campaignId || null,
          channel,
          subject,
          body,
          state: OutreachState.DRAFT,
          usedSignals: usedSignals as any,
          // Kept unchanged through review, so edits can be measured (G1).
          originalSubject: subject,
          originalBody: body,
          generatedBy,
          model: generatedBy === 'llm' ? MODELS.fast : null,
          promptVersion: generatedBy === 'llm' ? OUTREACH_PROMPT_VERSION : FALLBACK_TEMPLATE_VERSION,
        },
      }),
    ]);

    // Update Lead status to OUTREACH_PENDING_APPROVAL
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        status: statusAfterPipelineStage(lead.status, 'OUTREACH_PENDING_APPROVAL'),
        outreachMessage: body,
      },
    });

    // Record in Lead Memory
    await prisma.leadMemoryItem.create({
      data: {
        leadId: lead.id,
        companyId: company.id,
        eventType: 'OUTREACH_DRAFTED',
        deltaDescription: `Generated personalized ${channel} draft using ${usedSignals.length} detected signals.`,
        metadata: {
          messageId: message.id,
          supersededDrafts: superseded.count,
          usedSignals,
          generatedBy,
          ...(fallbackReason ? { fallbackReason } : {}),
          model: MODELS.fast,
        },
      },
    });

    logger.info(`✍️ Personalization Engine generated draft ${message.id} for ${lead.fullName} (${company.name})`);

    return {
      messageId: message.id,
      channel,
      subject,
      body,
      state: message.state,
      usedSignals,
      explanation: usedSignals.length > 0
        ? `Outreach based on ${usedSignals.length} detected signals (check before sending): ${topSignals.map((s) => s.headline).join('; ')}`
        : `Outreach generated from company profile for ${company.name}`,
      generatedBy,
      fallbackReason,
    };
  }
}
