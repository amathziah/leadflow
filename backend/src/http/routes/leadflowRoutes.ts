import { Router, Request, Response } from 'express';
import { DiscoveryService, RawCompanyInput } from '../../modules/companies/discoveryService.js';
import { IcpNotConfiguredError, IcpService } from '../../modules/icp/icpService.js';
import { AppError, BadRequestError } from '../../shared/errors.js';
import { LeadActionsService } from '../../modules/leads/leadActionsService.js';
import { DoNotContactService, REASON_TEXT } from '../../modules/outreach/doNotContactService.js';
import { InboxService } from '../../modules/inbox/inboxService.js';
import { TuningService } from '../../modules/outcomes/tuningService.js';
import { QualificationService } from '../../modules/leads/qualificationService.js';
import { EnrichmentService } from '../../modules/companies/enrichmentService.js';
import { SignalEngine } from '../../modules/companies/signalEngine.js';
import { ScoringService } from '../../modules/leads/scoringService.js';
import { ResearchAgentService } from '../../modules/research/researchAgentService.js';
import { PersonalizationService } from '../../modules/outreach/personalizationService.js';
import { ReviewService } from '../../modules/outreach/reviewService.js';
import { ResponseAnalysisService } from '../../modules/replies/responseAnalysisService.js';
import { LeadMemoryService } from '../../modules/leads/leadMemoryService.js';
import { AnalyticsService } from '../../modules/analytics/analyticsService.js';
import { QueueService, type PipelineOptions } from '../../modules/jobs/queueService.js';
import { SellerProfileService } from '../../modules/seller/sellerProfileService.js';
import { emailService } from '../../modules/outreach/emailService.js';
import { EmailAccountService } from '../../modules/outreach/emailAccountService.js';
import { hasUsableGeminiKey } from '../../modules/research/llmClient.js';
import { prisma } from '../../db/prisma.js';
import { resolveStatusFilter } from '../../modules/leads/leadStatus.js';
import { ModelHealthService } from '../../modules/health/modelHealthService.js';
import { EvidenceService } from '../../modules/evidence/evidenceService.js';
import { runtimeMetrics } from '../../modules/analytics/runtimeMetrics.js';
import { parseRejectionReason, REJECTION_REASONS } from '../../modules/outreach/reviewMetrics.js';
import logger from '../../shared/logger.js';

const router = Router();

// ============================================================================
// 1. LEAD DISCOVERY & IMPORT
// ============================================================================

router.post('/import/csv', async (req: Request, res: Response) => {
  try {
    const { csvContent } = req.body;
    if (!csvContent || typeof csvContent !== 'string') {
      return res.status(400).json({ success: false, error: 'csvContent string required' });
    }

    const items = DiscoveryService.parseCsv(csvContent);
    if (items.length === 0) {
      return res.status(400).json({ success: false, error: 'No companies were found. The first row must hold the column names, with at least a "Company Name" or "Domain" column.' });
    }
    const result = await DiscoveryService.ingestCompanies(items, 'CSV_UPLOAD');

    // Optionally enqueue pipeline for each newly created lead, only once the
    // customer's ICP has rules; otherwise the leads wait.
    const icpReady = (await IcpService.getActiveIcp().then((icp) => IcpService.rulesOf(icp).length > 0));
    const notice = req.body.autoProcess && !icpReady
      ? 'Leads imported but not processed: your ideal customer profile has no rules yet. Set it up in ICP Studio, then run the pipeline.'
      : undefined;
    if (req.body.autoProcess && icpReady && result.createdLeadIds.length > 0) {
      for (let i = 0; i < result.createdLeadIds.length; i++) {
        const leadId = result.createdLeadIds[i];
        const companyId = result.createdCompanyIds[i];
        await QueueService.enqueueJob({
          jobType: 'PROCESS_LEAD_PIPELINE',
          payload: { leadId, companyId },
        });
      }
    }

    res.status(201).json({ success: true, data: { ...result, notice } });
  } catch (error: any) {
    logger.error('Error importing CSV:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/import/json', async (req: Request, res: Response) => {
  try {
    const { companies, autoProcess } = req.body;
    if (!Array.isArray(companies) || companies.length === 0) {
      return res.status(400).json({ success: false, error: 'Array of company objects required' });
    }

    const result = await DiscoveryService.ingestCompanies(companies, 'API_IMPORT');

    const icpReady = (await IcpService.getActiveIcp().then((icp) => IcpService.rulesOf(icp).length > 0));
    if (autoProcess && icpReady && result.createdLeadIds.length > 0) {
      for (let i = 0; i < result.createdLeadIds.length; i++) {
        await QueueService.enqueueJob({
          jobType: 'PROCESS_LEAD_PIPELINE',
          payload: { leadId: result.createdLeadIds[i], companyId: result.createdCompanyIds[i] },
        });
      }
    }

    res.status(201).json({ success: true, data: result });
  } catch (error: any) {
    logger.error('Error importing JSON:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// 2. ICP PROFILES
// ============================================================================

router.get('/icp', async (_req: Request, res: Response) => {
  try {
    const active = await IcpService.getActiveIcp();
    const all = await IcpService.listIcps();
    const rules = active ? IcpService.rulesOf(active) : [];
    const customFields = await IcpService.customFields();
    res.json({ success: true, data: { active, all, rules, configured: rules.length > 0, customFields } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/icp', async (req: Request, res: Response) => {
  try {
    const icp = await IcpService.createIcp(req.body);
    res.status(201).json({ success: true, data: icp });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.put('/icp/:id', async (req: Request, res: Response) => {
  try {
    const updated = await IcpService.updateIcp(req.params.id, req.body);
    res.json({ success: true, data: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// Custom criteria: draft from plain English (a person reviews before saving)
// and preview against existing leads (changes nothing).
router.post('/icp/criteria/draft', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await IcpService.draftCriteria(req.body?.description) });
  } catch (error: any) {
    const status = error instanceof BadRequestError ? 400 : 502;
    res.status(status).json({ success: false, error: status === 502 ? `The model could not be reached: ${error.message}` : error.message });
  }
});

router.post('/icp/criteria/preview', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await IcpService.previewCriteria(req.body?.criteria) });
  } catch (error: any) {
    res.status(error instanceof BadRequestError ? 400 : 500).json({ success: false, error: error.message });
  }
});

// Seller profile: what we sell. The only source the outreach writer may use
// to describe our offer; `null` means not configured yet.
router.get('/seller-profile', async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await SellerProfileService.get() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/seller-profile', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await SellerProfileService.update(req.body) });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// 3. LEADS & PIPELINE EXECUTION
// ============================================================================

router.get('/leads', async (req: Request, res: Response) => {
  try {
    const { status, search, minScore } = req.query;

    const where: any = {};
    const statuses = resolveStatusFilter(status);
    if (statuses === undefined) {
      return res.status(400).json({ success: false, error: `Unknown status filter '${String(status)}'` });
    }
    if (statuses) {
      where.status = { in: [...statuses] };
    }
    if (minScore) {
      where.leadScore = { gte: Number(minScore) };
    }
    if (search) {
      where.OR = [
        { fullName: { contains: String(search), mode: 'insensitive' } },
        { companyName: { contains: String(search), mode: 'insensitive' } },
        { role: { contains: String(search), mode: 'insensitive' } },
        { industry: { contains: String(search), mode: 'insensitive' } },
      ];
    }

    const leads = await prisma.lead.findMany({
      where,
      include: {
        company: {
          select: {
            id: true,
            domain: true,
            employeeCount: true,
            country: true,
            fundingStage: true,
            technologies: true,
            signals: { take: 3, orderBy: { detectedAt: 'desc' } },
            _count: { select: { signals: true } },
          },
        },
        scores: { take: 1, orderBy: { scoredAt: 'desc' } },
        outreachMessages: { take: 1, orderBy: { createdAt: 'desc' } },
      },
      orderBy: [{ leadScore: 'desc' }, { createdAt: 'desc' }],
    });

    res.json({ success: true, count: leads.length, data: leads });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/leads/:id/360', async (req: Request, res: Response) => {
  try {
    const data = await AnalyticsService.getSalespersonLead360(req.params.id);
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(404).json({ success: false, error: error.message });
  }
});

router.post('/leads/:id/qualify', async (req: Request, res: Response) => {
  try {
    const result = await QualificationService.evaluateLead(req.params.id);
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/** Runs a handler and answers in the API's usual shape; errors carry their own status and details. */
const handle = (work: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: (await work(req)) ?? null });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message, ...(error?.details ? { details: error.details } : {}) });
  }
};

const queueRun = async (leadId: string, options: PipelineOptions) => {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { companyId: true } });
  if (!lead?.companyId) throw new AppError('Lead not found.', 404);
  const { job, reused, reason } = await QueueService.enqueueLeadPipeline(leadId, lead.companyId, { rerun: true, ...options });
  return { jobId: job.id, status: job.status, reused, reason };
};

// Correct (or confirm) one field a rule depends on; the rules then decide
// again, and a lead that now fits goes on.
router.post('/leads/:id/fit-fix', handle(async (req) => {
  const { qualification } = await QualificationService.fixField(req.params.id, req.body?.field, req.body?.value);
  const run = qualification.outcome === 'QUALIFIED' ? await queueRun(req.params.id, {}) : null;
  return { qualification, run };
}));

router.post('/leads/:id/park', handle((req) => LeadActionsService.park(req.params.id, 'parked by a person')));

/** Goes on with a parked lead whatever its score. */
router.post('/leads/:id/unpark', handle((req) => queueRun(req.params.id, { startAt: 'signals', ignoreCutoff: true })));

router.get('/leads/:id/facts', handle((req) => prisma.leadFact.findMany({ where: { leadId: req.params.id }, orderBy: { createdAt: 'asc' } })));
router.post('/leads/:id/facts', handle((req) => LeadActionsService.addFact(req.params.id, req.body)));
router.delete('/leads/:id/facts/:factId', handle((req) => LeadActionsService.removeFact(req.params.id, req.params.factId)));

/** Writes the draft from the facts already gathered: after a fact was added, or a budget ran out. */
router.post('/leads/:id/draft', handle((req) => queueRun(req.params.id, { startAt: 'draft' })));

router.post('/leads/:id/meeting', handle((req) => ResponseAnalysisService.recordMeeting(req.params.id)));

router.get('/stop-checks', handle(() => QualificationService.openStopChecks()));
router.post('/stop-checks/:id', handle(async (req) => {
  if (typeof req.body?.right !== 'boolean') throw new BadRequestError('right must be true or false');
  const lead = await QualificationService.answerStopCheck(req.params.id, req.body.right);
  return req.body.right ? null : queueRun(lead.id, {});
}));

// Who must never be emailed.
router.get('/do-not-contact', handle(() => DoNotContactService.list()));
router.post('/do-not-contact', handle((req) => {
  const reason = req.body?.reason ?? 'MANUAL';
  if (!(reason in REASON_TEXT)) throw new BadRequestError(`reason must be one of: ${Object.keys(REASON_TEXT).join(', ')}`);
  return DoNotContactService.addMany(req.body?.values, reason, typeof req.body?.note === 'string' ? req.body.note : undefined);
}));
router.delete('/do-not-contact/:id', handle((req) => DoNotContactService.remove(req.params.id)));

// Replies only a person can place, and what they decided.
router.get('/replies/awaiting', handle(() => ResponseAnalysisService.awaitingPerson()));
router.post('/replies/:id/decide', handle((req) => ResponseAnalysisService.decide(req.params.id, req.body?.intent)));
router.post('/inbox/read', handle(async () => { await InboxService.readAll(); return EmailAccountService.list(); }));

// How well the system does, and what it suggests changing.
router.get('/tuning', handle((req) => TuningService.report(Math.min(365, Math.max(1, Number(req.query.days) || 90)))));
router.post('/tuning/apply', handle((req) => TuningService.apply(req.body)));

/** Everything waiting for a person, for the dashboard. */
router.get('/attention', handle(async () => {
  const [fitReview, needsFacts, drafts, unclear, replies, stops] = await Promise.all([
    prisma.lead.count({ where: { status: 'FIT_REVIEW' } }),
    prisma.lead.count({ where: { status: 'NEEDS_FACTS' } }),
    prisma.outreachMessage.count({ where: { state: { in: ['DRAFT', 'REVIEW'] }, lead: { status: { not: 'DISQUALIFIED' } } } }),
    ReviewService.unclearSends(),
    prisma.inboundResponse.count({ where: { needsReview: true } }),
    QualificationService.openStopChecks(),
  ]);
  return { fitReview, needsFacts, drafts, unclearSends: unclear.length, repliesToRead: replies, stopChecks: stops.length };
}));

// Emails that may or may not have gone out.
router.get('/outreach/unclear', handle(() => ReviewService.unclearSends()));
router.post('/outreach/:id/resolve', handle((req) => {
  if (typeof req.body?.wasSent !== 'boolean') throw new BadRequestError('wasSent must be true or false');
  return ReviewService.resolveUnclear(req.params.id, req.body.wasSent);
}));

// A person decides a lead's fit (usually one waiting in FIT_REVIEW), or clears
// that decision so the criteria decide again.
router.post('/leads/:id/fit-decision', async (req: Request, res: Response) => {
  const decision = req.body?.decision;
  if (!['QUALIFIED', 'DISQUALIFIED', 'CLEAR'].includes(decision)) {
    return res.status(400).json({ success: false, error: 'decision must be QUALIFIED, DISQUALIFIED or CLEAR' });
  }
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    res.json({ success: true, data: await QualificationService.setFitDecision(req.params.id, decision, note) });
  } catch (error: any) {
    res.status(/not found/i.test(error.message) ? 404 : 500).json({ success: false, error: error.message });
  }
});

router.post('/leads/:id/enrich', async (req: Request, res: Response) => {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead || !lead.companyId) return res.status(404).json({ success: false, error: 'Lead company not found' });

    const enrichment = await EnrichmentService.enrichCompany(lead.companyId);
    const signals = await SignalEngine.detectSignals(lead.companyId);

    res.json({ success: true, data: { enrichment, signals } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/leads/:id/score', async (req: Request, res: Response) => {
  try {
    const score = await ScoringService.scoreLead(req.params.id);
    res.json({ success: true, data: score });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/leads/:id/research', async (req: Request, res: Response) => {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead || !lead.companyId) return res.status(404).json({ success: false, error: 'Lead company not found' });

    const dossier = await ResearchAgentService.runResearch(lead.companyId, lead.id);
    res.json({ success: true, data: dossier });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/leads/:id/outreach', async (req: Request, res: Response) => {
  try {
    const draft = await PersonalizationService.generateOutreach(req.params.id);
    res.json({ success: true, data: draft });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

// Trigger full pipeline asynchronously
router.post('/leads/:id/pipeline', async (req: Request, res: Response) => {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead || !lead.companyId) return res.status(404).json({ success: false, error: 'Lead company not found' });

    // No pipeline runs against targets nobody chose.
    await IcpService.assertConfigured(lead.orgId || undefined);

    const rerun = req.body?.rerun === true;
    const { job, reused, reason } = await QueueService.enqueueLeadPipeline(lead.id, lead.companyId, { rerun });

    res.json({
      success: true,
      message: reused ? reason : rerun ? 'Pipeline re-run queued.' : 'Lead intelligence pipeline queued for execution.',
      data: { jobId: job.id, status: job.status, reused, rerun },
    });
  } catch (error: any) {
    res.status(error instanceof IcpNotConfiguredError ? 409 : 500).json({ success: false, error: error.message, code: error instanceof IcpNotConfiguredError ? 'ICP_NOT_CONFIGURED' : undefined });
  }
});

// ============================================================================
// 4. HUMAN REVIEW WORKFLOW
// ============================================================================

router.get('/outreach/pending', async (_req: Request, res: Response) => {
  try {
    const pending = await prisma.outreachMessage.findMany({
      // Drafts to decide on, and approved ones still to be sent; never for a
      // lead that has since been disqualified.
      where: { OR: [{ state: { in: ['DRAFT', 'REVIEW'] } }, { state: 'APPROVED', sentAt: null }], lead: { status: { not: 'DISQUALIFIED' } } },
      include: {
        lead: {
          include: {
            company: {
              include: { signals: { take: 3 } },
            },
            facts: { orderBy: { createdAt: 'asc' } },
          },
        },
      },
      // Best leads first; an unscored lead goes last.
      orderBy: [{ lead: { leadScore: { sort: 'desc', nulls: 'last' } } }, { createdAt: 'desc' }],
    });
    res.json({ success: true, count: pending.length, data: pending });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/outreach/:id/approve', async (req: Request, res: Response) => {
  try {
    const { reviewerNotes, editedSubject, editedBody } = req.body;
    const approved = await ReviewService.approveMessage(
      req.params.id,
      undefined,
      reviewerNotes,
      editedSubject,
      editedBody
    );
    res.json({ success: true, message: 'Outreach approved by SDR', data: approved });
  } catch (error: any) {
    res.status(error?.statusCode || 400).json({ success: false, error: error.message, ...(error?.details ? { details: error.details } : {}) });
  }
});

router.post('/outreach/:id/review-start', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await ReviewService.startReview(req.params.id) });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/outreach/:id/reject', async (req: Request, res: Response) => {
  try {
    // `reasonCode` is one of RejectionReason; `note` is free text. Older
    // clients sent only free text as `reason`: kept as the note, coded OTHER.
    const { reasonCode, note, reason } = req.body ?? {};
    const code = reasonCode === undefined && typeof reason === 'string' ? 'OTHER' : parseRejectionReason(reasonCode);
    if (!code) {
      return res.status(400).json({
        success: false,
        error: `reasonCode must be one of: ${REJECTION_REASONS.join(', ')}`,
      });
    }
    const rejected = await ReviewService.rejectMessage(req.params.id, code, note ?? reason);
    res.json({ success: true, data: rejected });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/outreach/:id/dispatch', async (req: Request, res: Response) => {
  try {
    // Both optional: the default mailbox and the lead's address otherwise.
    const { accountId, to } = req.body ?? {};
    const sent = await ReviewService.dispatchMessage(req.params.id, {
      accountId: typeof accountId === 'string' ? accountId : undefined,
      to: typeof to === 'string' ? to : undefined,
    });
    res.json({ success: true, message: 'Message successfully dispatched', data: sent });
  } catch (error: any) {
    res.status(error?.statusCode || 400).json({ success: false, error: error.message });
  }
});

// ============================================================================
// 5. INBOUND RESPONSE SIMULATION & FEEDBACK
// ============================================================================

router.post('/leads/:id/response', async (req: Request, res: Response) => {
  try {
    const { rawContent, messageId } = req.body;
    if (!rawContent) {
      return res.status(400).json({ success: false, error: 'rawContent reply text required' });
    }

    const result = await ResponseAnalysisService.processInboundResponse(req.params.id, rawContent, messageId);
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// 6. TIMELINE & LEAD MEMORY
// ============================================================================

router.get('/leads/:id/timeline', async (req: Request, res: Response) => {
  try {
    const timeline = await LeadMemoryService.getLeadTimeline(req.params.id);
    res.json({ success: true, data: timeline });
  } catch (error: any) {
    res.status(404).json({ success: false, error: error.message });
  }
});

// ============================================================================
// 7. OBSERVABILITY & ANALYTICS
// ============================================================================

router.get('/analytics/manager', async (_req: Request, res: Response) => {
  try {
    const data = await AnalyticsService.getManagerDashboard();
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// EVIDENCE (G2): pages fetched from company websites, stored and searchable
// ============================================================================

router.post('/companies/:id/evidence/collect', async (req: Request, res: Response) => {
  try {
    const maxPages = Math.min(15, Math.max(1, Number(req.body?.maxPages) || 8));
    res.json({ success: true, data: await EvidenceService.collectCompanyWebsite(req.params.id, maxPages) });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/companies/:id/evidence/news', async (req: Request, res: Response) => {
  try {
    const maxFetches = Math.min(10, Math.max(1, Number(req.body?.maxFetches) || 5));
    res.json({ success: true, data: await EvidenceService.collectCompanyNews(req.params.id, maxFetches, { force: true }) });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/companies/:id/evidence', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await EvidenceService.listDocuments(req.params.id) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/companies/:id/evidence/targets', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await EvidenceService.listTargets(req.params.id) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/companies/:id/evidence/search', async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q ?? '');
    const limit = Number(req.query.limit) || 8;
    res.json({ success: true, data: await EvidenceService.search(req.params.id, q, limit) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/analytics/runtime', async (req: Request, res: Response) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 7));
    res.json({ success: true, data: await runtimeMetrics(days) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/analytics/evidence', async (req: Request, res: Response) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    res.json({ success: true, data: await EvidenceService.coverage(days) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/analytics/review', async (req: Request, res: Response) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    res.json({ success: true, data: await ReviewService.getReviewReport(days) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/analytics/queue', async (_req: Request, res: Response) => {
  try {
    const data = await QueueService.getQueueMetrics();
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// 8. CONFIGURATION STATUS
// ============================================================================

/**
 * Reports which integrations are actually wired up, so the UI can tell the
 * user what works right now instead of letting them hit a failure later.
 */
/** Key presence plus whether the model is actually working (see /health/model). */
const geminiStatus = async () => {
  try {
    const health = await ModelHealthService.getHealth();
    return {
      configured: health.configured,
      startupCheck: health.startupCheck.status,
      fallbackRate: health.recent.fallbackRate,
      alert: health.alert,
    };
  } catch {
    return { configured: hasUsableGeminiKey() };
  }
};

router.get('/health/model', async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await ModelHealthService.getHealth() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/config/status', async (_req: Request, res: Response) => {
  let database = false;
  try {
    await prisma.$queryRaw`SELECT 1`;
    database = true;
  } catch {
    database = false;
  }

  res.json({
    success: true,
    data: {
      database,
      // Research, enrichment, signal detection and copywriting need this.
      gemini: await geminiStatus(),
      // Without SMTP, approved drafts can still be copied or exported.
      smtp: await EmailAccountService.status(),
    },
  });
});

/** Signs in to the default sender's mail server to surface setup errors. */
router.post('/config/smtp/verify', async (_req: Request, res: Response) => {
  try {
    await emailService.verify(await EmailAccountService.resolveSender());
    res.json({ success: true, ok: true });
  } catch (error: any) {
    res.status(400).json({ success: false, ok: false, error: error.message });
  }
});

// ============================================================================
// EMAIL ACCOUNTS: the mailboxes approved outreach can be sent from
// ============================================================================

router.get('/email-accounts', async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await EmailAccountService.list() });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

/** Connects a mailbox after signing in to it; the same address again replaces it. */
router.post('/email-accounts', async (req: Request, res: Response) => {
  try {
    res.status(201).json({ success: true, data: await EmailAccountService.connect(req.body) });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

router.post('/email-accounts/:id/default', async (req: Request, res: Response) => {
  try {
    await EmailAccountService.setDefault(req.params.id);
    res.json({ success: true });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

/** Sends a short fixed test message from this mailbox to any address. */
router.post('/email-accounts/:id/test', async (req: Request, res: Response) => {
  try {
    await EmailAccountService.sendTest(req.params.id, req.body?.to);
    res.json({ success: true });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

router.post('/email-accounts/:id/limit', handle((req) => EmailAccountService.setDailyLimit(req.params.id, req.body?.dailyLimit)));

router.delete('/email-accounts/:id', async (req: Request, res: Response) => {
  try {
    await EmailAccountService.remove(req.params.id);
    res.json({ success: true });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, error: error.message });
  }
});

export default router;
