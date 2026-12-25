import { MODELS } from '../research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import { FALLBACK_TEMPLATE_VERSION, OUTREACH_PROMPT_VERSION } from './reviewMetrics.js';
import { assembleDraft, buildDraftPrompt, buildFacts, citationCoverage, confirmedFacts, fallbackDraft, type AssembledDraft, type DraftSentence } from './draftClaims.js';
import { verifyDraft, type DraftVerification } from './claimVerifierService.js';
import { summarizeChecks, VERIFIER_VERSION } from './claimVerifier.js';
import { runClaimGate, type GateResult } from './claimGate.js';
import { DoNotContactService } from './doNotContactService.js';
import { isFreshSignal, MIN_DRAFT_FACTS } from '../leads/routing.js';
import { ReviewService } from './reviewService.js';
import { AppError } from '../../shared/errors.js';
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
  /** Why it cannot be approved as it stands, or null. */
  holdReason: string | null;
  rewrites: number;
  /** Statements taken out because they failed the fact check. */
  removedClaims: string[];
}

/** Too few confirmed facts to write from. The lead waits for a person to add one, or to park it. */
export class NotEnoughFactsError extends AppError {
  constructor(readonly found: number) {
    super(`There ${found === 1 ? 'is 1 confirmed fact' : `are ${found} confirmed facts`} about this company; a draft needs ${MIN_DRAFT_FACTS}. Add a fact with its source, or park the lead.`, 409);
    this.name = 'NotEnoughFactsError';
  }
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
            signals: { where: { verification: 'EVIDENCED' }, orderBy: { detectedAt: 'desc' }, take: 20 },
            researchDossiers: { orderBy: { generatedAt: 'desc' }, take: 1 },
          },
        },
        facts: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!lead || !lead.company) {
      throw new Error(`Lead or company not found: ${leadId}`);
    }

    const company = lead.company;
    const seller = await SellerProfileService.get();
    const signals = company.signals;
    const dossier = company.researchDossiers[0];
    const contactName = lead.firstName || (lead.fullName?.includes(' @ ') ? null : lead.fullName?.split(' ')[0]) || 'there';
    const contactRole = lead.role || lead.contactRole || 'role not known';

    // Only signals quoted from a stored page, and only while they are recent.
    const topSignals = signals.filter((sig) => isFreshSignal(sig)).slice(0, 3);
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
      added: lead.facts,
    });

    if (!options.dryRun) {
      // Nobody writes to a listed address, so nothing is spent drafting to one.
      if (lead.email) await DoNotContactService.assertAllowed(lead.email, lead.orgId);
      const confirmed = confirmedFacts(facts).length;
      if (confirmed < MIN_DRAFT_FACTS) {
        await ReviewService.supersedeOpenDrafts(lead.id, 'There are no longer enough confirmed facts for this draft.');
        await prisma.lead.update({ where: { id: lead.id }, data: { status: statusAfterPipelineStage(lead.status, 'NEEDS_FACTS') } });
        throw new NotEnoughFactsError(confirmed);
      }
    }

    const writerArgs = {
      contactName, contactRole, companyName: company.name, facts,
      sellerName: seller?.companyName ?? null,
      offerBlock: SellerProfileService.promptBlock(seller),
      seller: seller ? { companyName: seller.companyName, offer: seller.offer } : null,
    };

    let gate: GateResult;
    let generatedBy: 'llm' | 'fallback' = 'llm';
    let fallbackReason: string | undefined;

    // Any change to this prompt must bump OUTREACH_PROMPT_VERSION (reviewMetrics.ts),
    // so review results stay comparable per prompt version.
    const callSpec: ModelCallSpec = {
      purpose: 'draft',
      promptVersion: OUTREACH_PROMPT_VERSION,
      model: MODELS.fast,
      generationConfig: { temperature: 0.3, responseMimeType: 'application/json' },
    };
    const write = async (rewrite?: { subject: string; body: string; problems: string[] }): Promise<AssembledDraft> => {
      const ask = async () => {
        const text = (await generate(callSpec, buildDraftPrompt({ ...writerArgs, rewrite }))).text().trim();
        return assembleDraft(JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? text), facts);
      };
      const written = await ask().catch((err) => {
        throwIfDependencyDown(err, 'Outreach drafting model');
        // An unusable answer is worth one more try; a missing key is not.
        if (err?.name === 'MissingApiKeyError') throw err;
        return ask();
      });
      if (written.problems.length > 0) logger.warn(`Draft for ${company.name} repaired: ${written.problems.join('; ')}`);
      return written;
    };

    try {
      gate = await runClaimGate({ facts, neutralSubject: `${company.name}: quick question`, write, verify: (d) => verifyDraft(d, facts) });
    } catch (err: any) {
      throwIfDependencyDown(err, 'Outreach drafting model');
      generatedBy = 'fallback';
      fallbackReason = err.message;
      logger.warn(`AI personalization failed (${err.message}). Storing the template for a person to rewrite.`);
      gate = {
        draft: fallbackDraft(writerArgs),
        verification: { checks: [], summary: summarizeChecks([]) },
        rewrites: 0,
        removed: [],
        hold: 'This is a template, not a written draft: the model could not be used. Rewrite it before approving.',
      };
    }
    const { draft, verification } = gate;
    const { subject, body } = draft;
    const coverage = citationCoverage(draft.sentences);
    const explanation = usedSignals.length > 0
      ? `Outreach based on ${usedSignals.length} detected signals (check before sending): ${topSignals.map((s) => s.headline).join('; ')}`
      : `Outreach generated from company profile for ${company.name}`;

    if (options.dryRun) {
      return {
        messageId: null, channel, subject, body, state: OutreachState.DRAFT, usedSignals, explanation,
        generatedBy, fallbackReason, claims: draft.sentences, citationCoverage: coverage, verification,
        holdReason: gate.hold, rewrites: gate.rewrites, removedClaims: gate.removed,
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
          holdReason: gate.hold,
          rewrites: gate.rewrites,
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
          ...(gate.removed.length ? { removedClaims: gate.removed } : {}),
          ...(gate.hold ? { holdReason: gate.hold } : {}),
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
      holdReason: gate.hold,
      rewrites: gate.rewrites,
      removedClaims: gate.removed,
    };
  }
}
