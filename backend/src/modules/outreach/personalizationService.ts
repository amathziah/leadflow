import { env } from '../../config/env.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import { FALLBACK_TEMPLATE_VERSION, OUTREACH_PROMPT_VERSION } from './reviewMetrics.js';
import { assembleDraft, buildDraftPrompt, buildFacts, citationCoverage, fallbackDraft, type AssembledDraft, type DraftSentence } from './draftClaims.js';
import { verifyDraft, type DraftVerification } from './claimVerifierService.js';
import { VERIFIER_VERSION } from './claimVerifier.js';
import { statusAfterPipelineStage } from '../leads/leadStatus.js';
import logger from '../../shared/logger.js';
import { SellerProfileService } from '../seller/sellerProfileService.js';
import { OutreachChannel, OutreachState } from '@prisma/client';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { generate, type ModelCallSpec } from '../runtime/modelGateway.js';

export interface GeneratedOutreach {
  /** null for a dry run: nothing was stored. */
  messageId: string | null;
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
  /** The email as sentences, each with its kind and cited fact ids. */
  claims: DraftSentence[];
  /** Cited claim sentences / claim sentences; null if the draft makes no claims. */
  citationCoverage: number | null;
  /** Verdict per claim sentence, from the claim verifier. */
  verification: DraftVerification;
}

export class PersonalizationService {

  /**
   * Generates signal-grounded, role-tailored outreach for a lead.
   * Copy references the company's stored signals; a human checks them at review.
   */
  static async generateOutreach(
    leadId: string,
    channel: OutreachChannel = OutreachChannel.EMAIL,
    campaignId?: string,
    /**
     * dryRun: generate and return the draft but write nothing. Used by the
     * evaluation suite, which must not retire real drafts or change leads.
     */
    options: { dryRun?: boolean } = {}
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
    const seller = await SellerProfileService.get();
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

    const facts = buildFacts({
      company: { name: company.name, industry: company.industry, employeeCount: company.employeeCount, country: company.country },
      contactRole: lead.role || lead.contactRole,
      signals: topSignals,
      dossier,
    });
    const writerArgs = {
      contactName, contactRole, companyName: company.name, facts,
      sellerName: seller?.companyName ?? null,
      offerBlock: SellerProfileService.promptBlock(seller),
      seller: seller ? { companyName: seller.companyName, offer: seller.offer } : null,
    };

    let draft: AssembledDraft;
    let generatedBy: 'llm' | 'fallback' = 'llm';
    let fallbackReason: string | undefined;

    try {
      const callSpec: ModelCallSpec = {
        purpose: 'draft',
        promptVersion: OUTREACH_PROMPT_VERSION,
        model: MODELS.fast,
        generationConfig: { temperature: 0.3, responseMimeType: 'application/json' },
      };
      // Any change to this prompt must bump OUTREACH_PROMPT_VERSION (reviewMetrics.ts),
      // so review results stay comparable per prompt version.
      const response = await generate(callSpec, buildDraftPrompt(writerArgs));
      const text = response.text().trim();
      draft = assembleDraft(JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? text), facts);
      if (draft.problems.length > 0) logger.warn(`Draft for ${company.name} repaired: ${draft.problems.join('; ')}`);
    } catch (err: any) {
      throwIfDependencyDown(err, 'Outreach drafting model');
      generatedBy = 'fallback';
      fallbackReason = err.message;
      logger.warn(`AI personalization failed (${err.message}). Using the cited fallback template.`);
      // Deterministic, and it cites the facts it uses, like the model's draft.
      draft = fallbackDraft(writerArgs);
    }
    const { subject, body } = draft;
    const coverage = citationCoverage(draft.sentences);
    // A second, separate model call judges each claim against its sources.
    const verification = await verifyDraft(draft.sentences, facts);
    const explanation = usedSignals.length > 0
      ? `Outreach based on ${usedSignals.length} detected signals (check before sending): ${topSignals.map((s) => s.headline).join('; ')}`
      : `Outreach generated from company profile for ${company.name}`;

    if (options.dryRun) {
      return {
        messageId: null, channel, subject, body, state: OutreachState.DRAFT, usedSignals, explanation,
        generatedBy, fallbackReason, claims: draft.sentences, citationCoverage: coverage, verification,
      };
    }

    // Persist the new draft and retire this lead's earlier unsent drafts in one
    // transaction, so only the newest draft can ever be approved and sent.
    // Approved-but-unsent drafts are retired too: they were written from older
    // research and would otherwise stay sendable beside the new one.
    const [superseded, message] = await prisma.$transaction([
      prisma.outreachMessage.updateMany({
        where: {
          leadId: lead.id,
          sentAt: null,
          state: { in: [OutreachState.DRAFT, OutreachState.REVIEW, OutreachState.APPROVED] },
        },
        data: { state: OutreachState.SUPERSEDED, reviewerNotes: 'Replaced by a newer draft from a later pipeline run.' },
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
          facts: facts as any,
          claims: draft.sentences as any,
          citationCoverage: coverage,
          claimChecks: verification.checks as any,
          unsupportedClaims: verification.summary.unsupported + verification.summary.contradicted,
          verifiedAt: verification.summary.claims > verification.summary.unchecked ? new Date() : null,
          verifierVersion: VERIFIER_VERSION,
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
      explanation,
      generatedBy,
      fallbackReason,
      claims: draft.sentences,
      citationCoverage: coverage,
      verification,
    };
  }
}
