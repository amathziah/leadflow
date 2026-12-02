import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { SellerProfileService } from '../seller/sellerProfileService.js';
import { ReviewService } from './reviewService.js';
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
            signals: { orderBy: { detectedAt: 'desc' }, take: 5 },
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
    const seller = await SellerProfileService.get();
    const signals = company.signals;
    const dossier = company.researchDossiers[0];
    const contactName = lead.firstName || lead.fullName?.split(' ')[0] || 'there';
    const contactRole = lead.role || lead.contactRole || 'Finance Leader';

    // Pick top high-impact signals
    const topSignals = signals.slice(0, 3);
    const usedSignals = topSignals.map((s) => ({
      signalId: s.id,
      headline: s.headline,
      evidence: s.detail || s.headline,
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

      const prompt = `You are an enterprise B2B sales copywriter${seller ? ` writing on behalf of ${seller.companyName}` : ''}.
Generate a high-conviction, personalized outreach message for a prospect.

${SellerProfileService.promptBlock(seller)}

PROSPECT:
Name: ${contactName}
Role: ${contactRole}
Company: ${company.name} (${company.industry || 'B2B SaaS'}, ${company.employeeCount || 'growing'} employees, ${company.country || 'US'})

DETECTED BUSINESS SIGNALS (model-suggested; reference only what is listed):
${topSignals.length > 0
  ? topSignals.map((s, idx) => `${idx + 1}. [${s.type}] ${s.headline} - ${s.detail}`).join('\n')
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
6. Describe what we offer ONLY with the OUR OFFER section above; never invent product features, customers or numbers.
7. Return format:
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
${seller ? `\n${seller.companyName}: ${seller.offer}\n` : ''}
Would a quick 15-minute call next week make sense?`;
      } else {
        subject = `${company.name} — quick question`;
        body = `Hi ${contactName},

I came across ${company.name} and wanted to reach out regarding how you're scaling your ${contactRole.toLowerCase().includes('finance') ? 'financial operations' : 'go-to-market'} as the company grows.
${seller ? `\n${seller.companyName}: ${seller.offer}\n` : ''}
Would a brief 15-minute conversation next week be worthwhile?`;
      }
    }

    // Only the newest draft stays open: older unsent drafts for this lead are
    // retired so a reviewer cannot approve and send a stale one.
    await ReviewService.supersedeOpenDrafts(lead.id, 'Replaced by a newer draft from a later pipeline run.');

    // Persist outreach message in DRAFT state — must be reviewed before sending
    const message = await prisma.outreachMessage.create({
      data: {
        leadId: lead.id,
        campaignId: campaignId || null,
        channel,
        subject,
        body,
        state: OutreachState.DRAFT,
        usedSignals: usedSignals as any,
      },
    });

    // Update Lead status to OUTREACH_PENDING_APPROVAL
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        status: 'OUTREACH_PENDING_APPROVAL',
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
