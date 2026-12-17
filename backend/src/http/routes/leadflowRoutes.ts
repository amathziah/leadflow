import { Router, Request, Response } from 'express';
import { DiscoveryService, RawCompanyInput } from '../../modules/companies/discoveryService.js';
import { IcpNotConfiguredError, IcpService } from '../../modules/icp/icpService.js';
import { BadRequestError } from '../../shared/errors.js';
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
import { QueueService } from '../../modules/jobs/queueService.js';
import { SellerProfileService } from '../../modules/seller/sellerProfileService.js';
import { emailService } from '../../modules/outreach/emailService.js';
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
    res.status(500).json({ success: false, error: error.message });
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
      // Open drafts only, and never for a lead that has since been disqualified.
      where: { state: { in: ['DRAFT', 'REVIEW'] }, lead: { status: { not: 'DISQUALIFIED' } } },
      include: {
        lead: {
          include: {
            company: {
              include: { signals: { take: 3 } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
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
    res.status(400).json({ success: false, error: error.message });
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
    const sent = await ReviewService.dispatchMessage(req.params.id);
    res.json({ success: true, message: 'Message successfully dispatched', data: sent });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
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
      smtp: emailService.describe(),
    },
  });
});

/** Round-trips the SMTP credentials against the server to surface setup errors. */
router.post('/config/smtp/verify', async (_req: Request, res: Response) => {
  const result = await emailService.verify();
  res.status(result.ok ? 200 : 400).json({ success: result.ok, ...result });
});

export default router;
