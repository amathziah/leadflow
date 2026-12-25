import crypto from 'crypto';
import { prisma } from '../../db/prisma.js';
import { JobStatus } from '@prisma/client';
import { getOrCreateDefaultContext } from '../workspaces/seedService.js';
import { EnrichmentService } from '../companies/enrichmentService.js';
import { SignalEngine } from '../companies/signalEngine.js';
import { QualificationService } from '../leads/qualificationService.js';
import { ScoringService } from '../leads/scoringService.js';
import { ResearchAgentService } from '../research/researchAgentService.js';
import { NotEnoughFactsError, PersonalizationService } from '../outreach/personalizationService.js';
import { env } from '../../config/env.js';
import { IcpService } from '../icp/icpService.js';
import { statusAfterPipelineStage } from '../leads/leadStatus.js';
import { LeadActionsService } from '../leads/leadActionsService.js';
import { routeForScore } from '../leads/routing.js';
import { DoNotContactError, DoNotContactService, REASON_TEXT } from '../outreach/doNotContactService.js';
import { ReviewService } from '../outreach/reviewService.js';
import logger from '../../shared/logger.js';
import { QueueWorker, type ClaimedJob } from './queueWorker.js';
import { whileDependenciesRequired } from '../../shared/dependencyErrors.js';
import { withSpan } from '../../shared/telemetry.js';
import { withRunContext } from '../runtime/runContext.js';
import { runJournaledStep } from '../runtime/stepJournal.js';

/** The stage a run begins at. */
export type PipelineStart = 'enrichment' | 'signals' | 'draft';

export interface PipelineOptions {
  rerun?: boolean;
  startAt?: PipelineStart;
  /** A person chose to go on with a lead below the cutoff. */
  ignoreCutoff?: boolean;
}

export interface EnqueueJobOptions {
  queueName?: string;
  jobType: 'PROCESS_LEAD_PIPELINE' | 'ENRICH_COMPANY' | 'DETECT_SIGNALS' | 'QUALIFY_LEAD' | 'SCORE_LEAD' | 'RUN_RESEARCH' | 'GENERATE_OUTREACH';
  payload: Record<string, any>;
  idempotencyKey?: string;
  maxAttempts?: number;
}

export interface PipelineProgressEvent {
  jobId: string;
  leadId: string;
  companyId: string;
  stage: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  details?: string;
  data?: any;
}

export class QueueService {
  /** This process's worker. Other API instances run their own against the same table. */
  private static worker: QueueWorker | null = null;

  /** Persist a best-effort lifecycle event without allowing observability to
   * change pipeline behavior if the audit write itself is unavailable. */
  private static async recordAgentStage(
    leadId: string,
    companyId: string,
    runId: string,
    stage: string,
    status: 'RUNNING' | 'COMPLETED' | 'FAILED',
    details?: Record<string, unknown>
  ) {
    try {
      await prisma.leadMemoryItem.create({
        data: {
          leadId,
          companyId,
          eventType: 'AGENT_STAGE',
          deltaDescription: `${stage}: ${status.toLowerCase()}`,
          metadata: JSON.parse(JSON.stringify({ runId, stage, status, ...details })) as any,
        },
      });
    } catch (error: any) {
      logger.warn(`Could not persist agent trace event for ${stage}: ${error.message}`);
    }
  }

  /**
   * Run one pipeline stage through the step journal (runtime/stepJournal.ts):
   * skipped when an earlier attempt of this job completed it, otherwise run
   * inside an `invoke_agent` span with its model calls attributed. Trace
   * events record the outcome, with usage and versions, for the lead panel.
   */
  private static async runTracedStage<T>(
    job: ClaimedJob,
    leadId: string,
    companyId: string,
    runId: string,
    stage: string,
    action: () => Promise<T>,
    describe: (result: T) => Record<string, unknown> = () => ({})
  ): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    const key = { jobId: job.id, attempt: job.attempts, runId, leadId, companyId };
    try {
      const outcome = await runJournaledStep(key, stage, action, describe,
        () => this.recordAgentStage(leadId, companyId, runId, stage, 'RUNNING'));
      await this.recordAgentStage(leadId, companyId, runId, stage, 'COMPLETED', {
        ...(outcome.resumed ? {} : { durationMs: Date.now() - startedAt }),
        ...outcome.details,
        ...(outcome.resumed ? { resumedFromAttempt: outcome.attempt } : {}),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        ...(outcome.versions ? { versions: outcome.versions } : {}),
      });
      return outcome.details;
    } catch (error: any) {
      await this.recordAgentStage(leadId, companyId, runId, stage, 'FAILED', {
        durationMs: Date.now() - startedAt,
        error: error.message || String(error),
      });
      throw error;
    }
  }

  /**
   * Generates a deterministic idempotency key
   */
  static generateIdempotencyKey(jobType: string, entityId: string, bucket = 'hourly'): string {
    const timeBucket = bucket === 'hourly' ? new Date().toISOString().slice(0, 13) : 'infinite';
    return crypto.createHash('sha256').update(`${jobType}:${entityId}:${timeBucket}`).digest('hex');
  }

  /**
   * Enqueue a job with idempotency and duplicate prevention
   */
  static async enqueueJob(options: EnqueueJobOptions, orgId?: string) {
    const context = await getOrCreateDefaultContext();
    const effectiveOrgId = orgId || context.organizationId;

    const idempotencyKey =
      options.idempotencyKey ||
      this.generateIdempotencyKey(options.jobType, options.payload.leadId || options.payload.companyId || 'global');

    // 1. Duplicate Prevention Check
    const existing = await prisma.jobQueueItem.findUnique({
      where: { idempotencyKey },
    });

    if (existing) {
      if (existing.status === JobStatus.WAITING || existing.status === JobStatus.ACTIVE) {
        logger.info(`🛡️ Idempotent skip: Job already queued or active with key: ${idempotencyKey}`);
        return existing;
      }
      if (existing.status === JobStatus.COMPLETED) {
        logger.info(`🛡️ Idempotent skip: Job recently completed with key: ${idempotencyKey}`);
        return existing;
      }

      // FAILED or DLQ: the key is unique, so a fresh insert would violate the
      // constraint. Re-arm the existing row instead — this is an explicit retry.
      const rearmed = await prisma.jobQueueItem.update({
        where: { id: existing.id },
        data: {
          status: JobStatus.WAITING,
          attempts: 0,
          payload: options.payload,
          maxAttempts: options.maxAttempts || existing.maxAttempts,
          scheduledAt: new Date(),
          processedAt: null,
          lastError: existing.lastError ? `Re-queued after: ${existing.lastError}` : null,
        },
      });
      logger.info(`🔁 Re-queued ${existing.status} job ${existing.id} (key ${idempotencyKey.slice(0, 10)}...)`);
      this.wakeWorker();
      return rearmed;
    }

    // 2. Persist new job
    let job;
    try {
      job = await prisma.jobQueueItem.create({
        data: {
          orgId: effectiveOrgId,
          queueName: options.queueName || 'lead-pipeline',
          jobType: options.jobType,
          payload: options.payload,
          status: JobStatus.WAITING,
          maxAttempts: options.maxAttempts || 3,
          idempotencyKey,
        },
      });
    } catch (error: any) {
      // Two concurrent enqueues with the same key: the loser returns the winner's job.
      if (error?.code === 'P2002') {
        const winner = await prisma.jobQueueItem.findUnique({ where: { idempotencyKey } });
        if (winner) return winner;
      }
      throw error;
    }

    logger.info(`📥 Enqueued job ${job.id} [${job.jobType}] (Idempotency: ${idempotencyKey.slice(0, 10)}...)`);

    // Ensure the worker is running and looks at the queue now.
    this.wakeWorker();

    return job;
  }

  /**
   * Queue the full pipeline for one lead, and say plainly what happened.
   *
   * - A run already waiting or active for this lead is returned, never
   *   duplicated, so a double click cannot start two runs.
   * - Without `rerun`, the hourly idempotency key applies: a lead processed in
   *   the last hour returns that completed job with `reused: true`. Imports and
   *   other automatic callers rely on this.
   * - With `rerun`, the lead is processed again now; a person asked for it.
   *   The key names the lead's previous run, so concurrent clicks that both
   *   pass the in-flight check still collapse into one job through the unique
   *   constraint, while the next click after it finishes gets a new key.
   */
  static async enqueueLeadPipeline(
    leadId: string,
    companyId: string,
    options: PipelineOptions = {}
  ): Promise<{ job: { id: string; status: JobStatus }; reused: boolean; reason?: string }> {
    const latest = await prisma.jobQueueItem.findFirst({
      where: { jobType: 'PROCESS_LEAD_PIPELINE', payload: { path: ['leadId'], equals: leadId } },
      orderBy: { createdAt: 'desc' },
    });
    if (latest && (latest.status === JobStatus.WAITING || latest.status === JobStatus.ACTIVE)) {
      this.wakeWorker();
      return { job: latest, reused: true, reason: 'A pipeline run for this lead is already queued or running.' };
    }

    const idempotencyKey = options.rerun
      ? crypto.createHash('sha256').update(`PROCESS_LEAD_PIPELINE:${leadId}:after:${latest?.id ?? 'none'}`).digest('hex')
      : this.generateIdempotencyKey('PROCESS_LEAD_PIPELINE', leadId);

    const job = await this.enqueueJob({
      jobType: 'PROCESS_LEAD_PIPELINE',
      payload: {
        leadId, companyId,
        ...(options.startAt ? { startAt: options.startAt } : {}),
        ...(options.ignoreCutoff ? { ignoreCutoff: true } : {}),
      },
      idempotencyKey,
    });

    if (job.status === JobStatus.COMPLETED) {
      return {
        job,
        reused: true,
        reason: 'This lead was already processed in the last hour. Ask for a re-run to process it again.',
      };
    }
    return { job, reused: false };
  }

  /**
   * Starts this process's queue worker. Safe to run in several API instances
   * at once: see `QueueWorker` for how claims, leases and recovery work.
   */
  static startWorker() {
    if (this.worker?.isRunning) return;
    this.worker = new QueueWorker({
      // Queued work has nobody watching it: an outage defers the job rather
      // than letting a stage fall back to template output.
      handler: (job) => whileDependenciesRequired(() => this.executeJobLogic(job)),
      concurrency: env.WORKER_CONCURRENCY,
      leaseMs: env.QUEUE_LEASE_MS,
    });
    this.worker.start();
  }

  /** Stops claiming and hands any running jobs back to the queue. */
  static async stopWorker() {
    await this.worker?.stop();
    this.worker = null;
  }

  /** Enqueueing should not wait up to a full poll interval to start work. */
  private static wakeWorker() {
    if (this.worker?.isRunning) this.worker.poke();
    else this.startWorker();
  }

  /** Closes a lead whose address or company is on the do-not-contact list. */
  private static async blockedByDoNotContact(leadId: string): Promise<boolean> {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, include: { company: { select: { domain: true } } } });
    const entry = lead && ((lead.email && (await DoNotContactService.find(lead.email, lead.orgId))) || (lead.company && (await DoNotContactService.find(lead.company.domain, lead.orgId))));
    if (!lead || !entry) return false;
    const reason = `On the do-not-contact list: ${REASON_TEXT[entry.reason]}`;
    await ReviewService.supersedeOpenDrafts(leadId, reason);
    await prisma.lead.update({ where: { id: leadId }, data: { status: statusAfterPipelineStage(lead.status, 'DISQUALIFIED'), disqualificationReason: reason } });
    logger.info(`Lead ${leadId} is on the do-not-contact list. Pipeline stopped.`);
    return true;
  }

  /** Sends parked leads whose re-check is due back to stage 3. Safe to run in several instances. */
  static async recheckParked(limit = 50): Promise<number> {
    const due = await prisma.lead.findMany({
      where: { status: 'PARKED', recheckAt: { lte: new Date() }, companyId: { not: null } },
      select: { id: true, companyId: true }, orderBy: { recheckAt: 'asc' }, take: limit,
    });
    let queued = 0;
    for (const lead of due) {
      // Two instances asking at once share one job (see enqueueLeadPipeline).
      await this.enqueueLeadPipeline(lead.id, lead.companyId!, { rerun: true, startAt: 'signals' });
      // Tried again tomorrow if that job never gets to decide; parking sets the real date.
      await prisma.lead.updateMany({ where: { id: lead.id, status: 'PARKED' }, data: { recheckAt: new Date(Date.now() + 86400000) } });
      queued++;
    }
    if (queued) logger.info(`🅿️ ${queued} parked lead(s) sent back to be re-checked.`);
    return queued;
  }

  /**
   * Dispatches job execution to corresponding domain services
   */
  private static async executeJobLogic(job: ClaimedJob) {
    const payload = job.payload as Record<string, any>;

    switch (job.jobType) {
      case 'PROCESS_LEAD_PIPELINE': {
        const leadId = payload.leadId;
        const companyId = payload.companyId;
        // `attempts` already counts the attempt now running.
        const runId = `${job.id}:${job.attempts}`;
        // Every model call below is attributed to this job, run, lead and
        // company, and the whole run is one `invoke_workflow` trace.
        await withRunContext({ jobId: job.id, runId, leadId, companyId }, () =>
          withSpan('invoke_workflow', 'lead_pipeline', { 'leadflow.job_id': job.id, 'leadflow.attempt': job.attempts, 'leadflow.lead_id': leadId }, async () => {

          // Nothing is spent on someone who must not be contacted. No override.
          const blocked = await this.blockedByDoNotContact(leadId);
          if (blocked) return;

          // Where to begin. A draft asked for by a person (after adding a fact,
          // or with a new budget) uses the facts already gathered. A parked
          // lead comes back at stage 3: its data has not changed, its news may have.
          const startAt: PipelineStart = payload.startAt ?? 'enrichment';

          if (startAt === 'enrichment') {
            // Stage 1: Enrichment, unless what was imported already rules the lead out.
            const enriched = await this.runTracedStage(job, leadId, companyId, runId, 'Company enrichment',
              async () => {
                if (await QualificationService.excludedByImport(leadId)) return null;
                return EnrichmentService.enrichCompany(companyId);
              },
              (result) => result === null
                ? { generatedBy: 'not_needed', excludedByImport: true }
                : {
                    generatedBy: result.generatedBy,
                    fallbackReason: result.fallbackReason,
                    fieldsUpdated: result.records.map((record) => ({ field: record.field, source: record.source, confidence: record.confidence })),
                    recordsCreated: result.records.length,
                  }
            );
            if (enriched.excludedByImport === true) logger.info(`Lead ${leadId} is ruled out by its imported data; not enriched.`);
          }

          if (startAt !== 'draft') {
            // Stage 2: Qualification, once, by code, on everything now known.
            const qual = await this.runTracedStage(job, leadId, companyId, runId, 'ICP qualification',
              () => QualificationService.evaluateLead(leadId),
              ({ qualification: q }) => ({
                qualified: q.outcome === 'QUALIFIED',
                outcome: q.outcome,
                mode: q.mode,
                rulesVersion: q.rulesVersion,
                checks: q.checks,
                reasons: q.reasons,
                disqualificationReasons: q.disqualificationReasons,
                reviewReasons: q.reviewReasons,
                missingFields: q.missingFields,
                fitPoints: q.fitPoints,
                fitMax: q.fitMax,
              })
            );
            if (qual.qualified !== true) {
              logger.info(`Lead ${leadId} ${qual.outcome === 'FIT_REVIEW' ? 'needs a fit review' : 'disqualified deterministically'}. Pipeline stopped.`);
              return;
            }

            // Stage 3: Signal Detection
            await this.runTracedStage(job, leadId, companyId, runId, 'Market signal detection',
              () => SignalEngine.detectSignalsWithProvenance(companyId),
              (result) => ({
                generatedBy: result.generatedBy,
                fallbackReason: result.fallbackReason,
                signalCount: result.signals.length,
                // How the signals were grounded: stored page excerpts, or none to quote.
                evidenceMode: result.evidence.mode,
                excerptsShown: result.evidence.excerptsShown,
                evidencedSignals: result.signals.filter((s) => s.verification === 'EVIDENCED').length,
                refusedSignals: result.evidence.rejected,
                noEvidenceReason: result.evidence.noEvidenceReason,
                excerptsFrom: result.evidence.excerptsFrom,
                collection: result.evidence.collection,
                retrieval: result.evidence.retrieval,
              })
            );

            // Stage 4: Score, then route: research, or park until there is a better reason.
            const scored = await this.runTracedStage(job, leadId, companyId, runId, 'Lead scoring',
              async () => {
                const score = await ScoringService.scoreLead(leadId);
                const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, select: { orgId: true, status: true } });
                const cutoff = (await IcpService.getActiveIcp(lead.orgId || undefined))?.parkBelowScore ?? 0;
                const contacted = statusAfterPipelineStage(lead.status, 'PARKED') !== 'PARKED';
                const route = payload.ignoreCutoff === true || contacted ? 'research' as const : routeForScore(score.totalScore, cutoff);
                const parked = route === 'park' ? await LeadActionsService.park(leadId, `score ${score.totalScore} is below the cutoff of ${cutoff}`) : null;
                return { score, cutoff, route, recheckAt: parked?.recheckAt };
              },
              ({ score, cutoff, route, recheckAt }) => ({
                totalScore: score.totalScore, formulaVersion: score.formulaVersion, explanation: score.explanation,
                cutoff, route, ...(recheckAt ? { recheckAt } : {}),
              })
            );
            if (scored.route === 'park') {
              logger.info(`Lead ${leadId} parked: scored ${scored.totalScore}, cutoff ${scored.cutoff}.`);
              return;
            }

            // Stage 5: AI Research Agent Dossier Synthesis
            const researched = await this.runTracedStage(job, leadId, companyId, runId, 'Research synthesis',
              () => ResearchAgentService.runResearch(companyId, leadId),
              (result) => ({
                generatedBy: result.generatedBy, fallbackReason: result.fallbackReason, model: result.model, tools: result.tools,
                budgetSpent: result.research.budgetSpent === true,
                research: {
                  status: result.research.status,
                  facts: result.research.facts.map((f) => ({ field: f.field, value: f.value, source: f.publisher ?? f.url, published: f.publishedAt })),
                  gaps: result.research.gaps,
                  steps: result.research.steps,
                  stepBudget: result.research.stepBudget,
                  retrieval: result.research.retrieval,
                  webSearch: result.research.webSearch,
                },
              })
            );

            if (researched.budgetSpent === true) {
              logger.warn(`Lead ${leadId}: the run's model budget is spent. Facts kept, draft skipped.`);
              return;
            }
          }

          // Stage 6: Draft and claim gate. Too few facts, a spent budget or a
          // new opt-out end here as recorded outcomes, not failures.
          await this.runTracedStage(job, leadId, companyId, runId, 'Outreach drafting',
            async () => {
              try {
                return await PersonalizationService.generateOutreach(leadId);
              } catch (err: any) {
                if (err instanceof NotEnoughFactsError) return { exit: 'NOT_ENOUGH_FACTS' as const, reason: err.message };
                if (err instanceof DoNotContactError) return { exit: 'DO_NOT_CONTACT' as const, reason: err.message };
                if (err?.name === 'BudgetExceededError') return { exit: 'BUDGET_SPENT' as const, reason: err.message };
                throw err;
              }
            },
            (result) => 'exit' in result ? { generatedBy: 'not_needed', exit: result.exit, exitReason: result.reason } : ({
              rewrites: result.rewrites,
              removedClaims: result.removedClaims,
              ...(result.holdReason ? { holdReason: result.holdReason } : {}),
              messageId: result.messageId,
              generatedBy: result.generatedBy,
              fallbackReason: result.fallbackReason,
              usedSignals: result.usedSignals,
              citationCoverage: result.citationCoverage,
              uncitedClaims: result.claims.filter((c) => c.uncited).map((c) => c.text),
              claimVerdicts: result.verification.summary,
              ...(result.verification.error ? { verifierError: result.verification.error } : {}),
              flaggedClaims: result.verification.checks
                .filter((c) => c.verdict === 'UNSUPPORTED' || c.verdict === 'CONTRADICTED')
                .map((c) => ({ text: c.text, verdict: c.verdict, reason: c.reason })),
            })
          );
          }));
        break;
      }

      case 'ENRICH_COMPANY':
        await EnrichmentService.enrichCompany(payload.companyId);
        break;

      case 'DETECT_SIGNALS':
        await SignalEngine.detectSignals(payload.companyId);
        break;

      case 'QUALIFY_LEAD':
        await QualificationService.evaluateLead(payload.leadId);
        break;

      case 'SCORE_LEAD':
        await ScoringService.scoreLead(payload.leadId);
        break;

      case 'RUN_RESEARCH':
        await ResearchAgentService.runResearch(payload.companyId);
        break;

      case 'GENERATE_OUTREACH':
        await PersonalizationService.generateOutreach(payload.leadId);
        break;

      default:
        throw new Error(`Unknown jobType: ${job.jobType}`);
    }
  }

  /** Window for throughput, latency and retry figures on the dashboard. */
  static readonly METRICS_WINDOW_HOURS = 24;

  /**
   * Queue metrics, computed from the jobs table so every API instance reports
   * the same numbers and a restart does not reset them. (They used to be
   * in-memory counters per process, which were wrong as soon as more than one
   * instance ran.) Throughput, latency and retries cover the last
   * METRICS_WINDOW_HOURS; status counts are current.
   */
  static async getQueueMetrics() {
    const counts = await prisma.jobQueueItem.groupBy({
      by: ['status'],
      _count: { id: true },
    });
    const statusCounts: Record<string, number> = { WAITING: 0, ACTIVE: 0, COMPLETED: 0, FAILED: 0, DLQ: 0 };
    counts.forEach((c) => {
      statusCounts[c.status] = c._count.id;
    });

    const since = new Date(Date.now() - this.METRICS_WINDOW_HOURS * 3600 * 1000);
    const [window] = await prisma.$queryRaw<
      Array<{ completed: bigint; retries: bigint | null; avg_ms: number | null; avg_wait_ms: number | null }>
    >`
      SELECT
        count(*) FILTER (WHERE status = 'COMPLETED'::"JobStatus") AS completed,
        sum(GREATEST(attempts - 1, 0)) AS retries,
        avg(EXTRACT(EPOCH FROM ("processedAt" - "startedAt")) * 1000)
          FILTER (WHERE status = 'COMPLETED'::"JobStatus" AND "startedAt" IS NOT NULL) AS avg_ms,
        avg(EXTRACT(EPOCH FROM ("startedAt" - "createdAt")) * 1000)
          FILTER (WHERE "startedAt" IS NOT NULL AND attempts = 1) AS avg_wait_ms
      FROM job_queue_items
      WHERE "updatedAt" >= ${since}`;

    const round = (v: number | null) => (v === null || v === undefined ? null : Math.round(Number(v)));

    return {
      activeQueueSize: statusCounts.WAITING + statusCounts.ACTIVE,
      waiting: statusCounts.WAITING,
      active: statusCounts.ACTIVE,
      completed: statusCounts.COMPLETED,
      dlq: statusCounts.DLQ,
      failures: statusCounts.FAILED + statusCounts.DLQ,
      windowHours: this.METRICS_WINDOW_HOURS,
      retries: Number(window?.retries ?? 0),
      leadsProcessed: Number(window?.completed ?? 0),
      averageLatencyMs: round(window?.avg_ms ?? null),
      averageQueueWaitMs: round(window?.avg_wait_ms ?? null),
    };
  }
}
