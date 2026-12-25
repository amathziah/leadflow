import crypto from 'crypto';
import os from 'os';
import { Prisma } from '@prisma/client';
import { JobStatus } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { DependencyUnavailableError } from '../../shared/dependencyErrors.js';
import { notifyTeam } from '../../shared/notify.js';

/**
 * Lease-based worker for the Postgres-backed job queue.
 *
 * Several workers — in one process or many — can share the queue:
 *
 *   - **Claiming** uses `SELECT … FOR UPDATE SKIP LOCKED` inside a single
 *     `UPDATE`, so concurrent workers each take a different due job without
 *     waiting on one another's row locks.
 *   - **Leases.** A claimed job records `lockedBy` and `lockedUntil`. The
 *     worker renews the lease while the job runs. If the worker dies, the lease
 *     lapses and any worker re-queues the job, so no job is lost. A healthy
 *     worker's job is never taken from it, unlike the previous design, which
 *     re-queued every ACTIVE job whenever any instance started.
 *   - **Fenced writes.** The outcome (completed, retry, dead-letter) is written
 *     only while `lockedBy` still names this worker. A worker that lost its
 *     lease cannot overwrite the result of the worker that took over.
 *
 * Delivery is at-least-once: a worker that finishes a job but dies before
 * recording it will have that job run again. Pipeline stages are written to be
 * re-runnable for this reason.
 */

export interface ClaimedJob {
  id: string;
  orgId: string;
  queueName: string;
  jobType: string;
  payload: unknown;
  /** Attempts including the one now running. */
  attempts: number;
  maxAttempts: number;
  /** Times this job was put back because a dependency was down. */
  deferrals: number;
  /** When the current outage began for this job, and whether people were told. */
  firstDeferredAt: Date | null;
  outageAlertedAt: Date | null;
}

export type JobHandler = (job: ClaimedJob) => Promise<void>;

export type JobOutcome =
  | { type: 'completed'; job: ClaimedJob; durationMs: number }
  | { type: 'retry'; job: ClaimedJob; durationMs: number; error: string; retryInMs: number }
  | { type: 'dead-letter'; job: ClaimedJob; durationMs: number; error: string }
  | { type: 'deferred'; job: ClaimedJob; durationMs: number; error: string; retryInMs: number }
  | { type: 'lease-lost'; job: ClaimedJob; durationMs: number };

export interface QueueWorkerOptions {
  handler: JobHandler;
  /** Jobs this worker runs at once. */
  concurrency?: number;
  pollIntervalMs?: number;
  /** How long a claim lasts without renewal. Renewed every third of this. */
  leaseMs?: number;
  /** Restrict to these queues. Omit to take jobs from every queue. */
  queueNames?: string[];
  workerId?: string;
  onOutcome?: (outcome: JobOutcome) => void;
}

/**
 * The current time in UTC, as SQL. Prisma stores DateTime columns as UTC in
 * `timestamp without time zone`; plain `now()` is converted to the session's
 * time zone instead. Mixing the two once made every job wait hours on servers
 * west of UTC and skipped retry backoff east of it. Use this, never `now()`.
 */
const UTC_NOW = Prisma.raw(`(now() AT TIME ZONE 'UTC')`);

const backoffMs = (attempt: number) => Math.min(30000, 1500 * Math.pow(2, attempt) + Math.random() * 500);

/**
 * A job that failed because a dependency was down waits 1, 2, 4 ... minutes,
 * up to 30, and does not use an attempt. It keeps waiting for as long as the
 * outage lasts: an outage says nothing about the job, and giving up would lose
 * it. After OUTAGE_ALERT_MS people are told, once a day at most.
 */
export const OUTAGE_ALERT_MS = 24 * 3600 * 1000;
export const deferralMs = (deferrals: number) => Math.min(30 * 60000, 60000 * Math.pow(2, Math.min(deferrals, 10)));

export class QueueWorker {
  readonly id: string;
  private readonly handler: JobHandler;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly queueNames?: string[];
  private readonly onOutcome?: (outcome: JobOutcome) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private currentTick: Promise<void> = Promise.resolve();
  private lastReclaimAt = 0;
  /** Running jobs, each with the timer that renews its lease. */
  private readonly inFlight = new Map<string, NodeJS.Timeout>();
  private readonly settled = new Set<Promise<void>>();

  constructor(options: QueueWorkerOptions) {
    this.handler = options.handler;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.leaseMs = options.leaseMs ?? 60000;
    this.queueNames = options.queueNames;
    this.onOutcome = options.onOutcome;
    this.id = options.workerId ?? `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
  }

  get isRunning() {
    return this.running;
  }

  get activeJobs() {
    return this.inFlight.size;
  }

  start() {
    if (this.running) return;
    this.running = true;
    logger.info(
      `⚙️ Queue worker ${this.id} started (concurrency ${this.concurrency}, poll ${this.pollIntervalMs}ms, lease ${this.leaseMs}ms)`
    );
    this.timer = setInterval(() => this.poke(), this.pollIntervalMs);
    this.poke();
  }

  /** Check for work now instead of waiting for the next poll. */
  poke() {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    this.currentTick = this.tick()
      .catch((err) => {
        logger.error(`Queue worker ${this.id} poll failed: ${err?.message || err}`);
      })
      .finally(() => {
        this.ticking = false;
      });
  }

  /**
   * Stop claiming. Jobs still running are handed back to the queue straight
   * away (their attempt is not counted) rather than waiting for their leases
   * to lapse, so another instance can pick them up during a deploy.
   */
  async stop() {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // A claim already sent may still return a job; wait for it, so a stopped
    // worker never starts one (tick releases it instead).
    await this.currentTick;

    const ids = [...this.inFlight.keys()];
    for (const heartbeat of this.inFlight.values()) clearInterval(heartbeat);
    this.inFlight.clear();

    if (ids.length > 0) {
      const { count } = await prisma.jobQueueItem.updateMany({
        where: { id: { in: ids }, lockedBy: this.id, status: JobStatus.ACTIVE },
        data: {
          status: JobStatus.WAITING,
          attempts: { decrement: 1 },
          lockedBy: null,
          lockedUntil: null,
          scheduledAt: new Date(),
          lastError: `Released by worker ${this.id} on shutdown; re-queued.`,
        },
      });
      logger.info(`⏹️ Queue worker ${this.id} released ${count} running job(s) on shutdown.`);
    }
    logger.info(`⏹️ Queue worker ${this.id} stopped.`);
  }

  /** Wait for every job this worker started to finish. Used by tests. */
  async drain() {
    while (this.settled.size > 0) await Promise.allSettled([...this.settled]);
  }

  private async tick() {
    // Lease recovery is cheap (an indexed UPDATE) but need not run every poll.
    if (Date.now() - this.lastReclaimAt >= Math.min(this.leaseMs / 2, 10000)) {
      this.lastReclaimAt = Date.now();
      await QueueWorker.reclaimExpiredLeases();
    }

    while (this.running && this.inFlight.size < this.concurrency) {
      const job = await this.claim();
      if (!job) return;
      if (!this.running) {
        // Stopped while the claim was in flight: hand the job straight back.
        await prisma.jobQueueItem.updateMany({
          where: { id: job.id, lockedBy: this.id, status: JobStatus.ACTIVE },
          data: { status: JobStatus.WAITING, attempts: { decrement: 1 }, lockedBy: null, lockedUntil: null, scheduledAt: new Date() },
        });
        return;
      }
      this.run(job);
    }
  }

  private async claim(): Promise<ClaimedJob | null> {
    const queueFilter =
      this.queueNames && this.queueNames.length > 0
        ? Prisma.sql`AND "queueName" IN (${Prisma.join(this.queueNames)})`
        : Prisma.empty;

    const rows = await prisma.$queryRaw<ClaimedJob[]>`
      UPDATE job_queue_items
      SET status = 'ACTIVE'::"JobStatus",
          attempts = attempts + 1,
          "lockedBy" = ${this.id},
          "lockedUntil" = ${UTC_NOW} + (${this.leaseMs}::int * interval '1 millisecond'),
          "startedAt" = ${UTC_NOW},
          "updatedAt" = ${UTC_NOW}
      WHERE id = (
        SELECT id FROM job_queue_items
        WHERE status = 'WAITING'::"JobStatus" AND "scheduledAt" <= ${UTC_NOW} ${queueFilter}
        ORDER BY "scheduledAt", "createdAt"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, "orgId", "queueName", "jobType", payload, attempts, "maxAttempts", deferrals, "firstDeferredAt", "outageAlertedAt"`;

    return rows[0] ?? null;
  }

  private run(job: ClaimedJob) {
    const heartbeat = setInterval(() => {
      this.renewLease(job).catch((err) =>
        logger.warn(`Could not renew lease on job ${job.id}: ${err?.message || err}`)
      );
    }, Math.max(50, Math.floor(this.leaseMs / 3)));
    this.inFlight.set(job.id, heartbeat);

    const done = this.execute(job).finally(() => {
      clearInterval(heartbeat);
      this.inFlight.delete(job.id);
      this.settled.delete(done);
      // A slot just opened; fill it now rather than on the next poll.
      this.poke();
    });
    this.settled.add(done);
  }

  private async execute(job: ClaimedJob) {
    const startedAt = Date.now();
    logger.info(`▶️ [${this.id}] Job ${job.id} (${job.jobType}, attempt ${job.attempts}/${job.maxAttempts})`);

    let error: string | null = null;
    let stack: string | undefined;
    let outage = false;
    let overBudget = false;
    try {
      await this.handler(job);
    } catch (err: any) {
      error = err?.message || String(err);
      stack = err?.stack;
      outage = err instanceof DependencyUnavailableError;
      // A spent budget is final: retrying would only hit the same cap.
      overBudget = err?.name === 'BudgetExceededError';
    }
    const durationMs = Date.now() - startedAt;
    // Only the current lease holder may record the outcome.
    const fence = { id: job.id, lockedBy: this.id, status: JobStatus.ACTIVE };
    const release = { lockedBy: null, lockedUntil: null };

    if (error === null) {
      const { count } = await prisma.jobQueueItem.updateMany({
        where: fence,
        data: { ...release, status: JobStatus.COMPLETED, processedAt: new Date(), firstDeferredAt: null },
      });
      if (count === 0) return this.leaseLost(job, durationMs);
      logger.info(`✅ [${this.id}] Job ${job.id} completed in ${durationMs}ms.`);
      this.onOutcome?.({ type: 'completed', job, durationMs });
      return;
    }

    if (overBudget) {
      const { count } = await prisma.jobQueueItem.updateMany({
        where: fence,
        data: { ...release, status: JobStatus.DLQ, lastError: `DEAD-LETTER QUEUE: over budget. ${error}`, processedAt: new Date() },
      });
      if (count === 0) return this.leaseLost(job, durationMs);
      logger.error(`💀 [DLQ] Job ${job.id} stopped: ${error}`);
      this.onOutcome?.({ type: 'dead-letter', job, durationMs, error });
      return;
    }

    if (outage) {
      // Not the job's fault: put it back for later without using an attempt.
      const retryInMs = deferralMs(job.deferrals);
      const since = job.firstDeferredAt ?? new Date();
      const waiting = Date.now() - since.getTime();
      const alert = waiting >= OUTAGE_ALERT_MS && (!job.outageAlertedAt || Date.now() - job.outageAlertedAt.getTime() >= OUTAGE_ALERT_MS);
      const { count } = await prisma.jobQueueItem.updateMany({
        where: fence,
        data: {
          ...release,
          status: JobStatus.WAITING,
          attempts: { decrement: 1 },
          deferrals: { increment: 1 },
          scheduledAt: new Date(Date.now() + retryInMs),
          firstDeferredAt: since,
          ...(alert ? { outageAlertedAt: new Date() } : {}),
          lastError: `Waiting for an outage to end (try ${job.deferrals + 1}): ${error}`,
        },
      });
      if (count === 0) return this.leaseLost(job, durationMs);
      logger.warn(`⏸️ [${this.id}] Job ${job.id} deferred ${Math.round(retryInMs / 60000)} min: ${error}`);
      if (alert) await QueueWorker.alertOutage(job.id, waiting, error);
      this.onOutcome?.({ type: 'deferred', job, durationMs, error, retryInMs });
      return;
    }
    logger.error(`❌ [${this.id}] Job ${job.id} failed on attempt ${job.attempts}: ${error}`);

    if (job.attempts < job.maxAttempts) {
      const retryInMs = backoffMs(job.attempts);
      const { count } = await prisma.jobQueueItem.updateMany({
        where: fence,
        data: {
          ...release,
          status: JobStatus.WAITING,
          scheduledAt: new Date(Date.now() + retryInMs),
          lastError: `Attempt ${job.attempts} failed: ${error}`,
        },
      });
      if (count === 0) return this.leaseLost(job, durationMs);
      logger.info(`🔁 Scheduled retry for job ${job.id} in ${Math.round(retryInMs / 1000)}s.`);
      this.onOutcome?.({ type: 'retry', job, durationMs, error, retryInMs });
      return;
    }

    const { count } = await prisma.jobQueueItem.updateMany({
      where: fence,
      data: {
        ...release,
        status: JobStatus.DLQ,
        lastError: `DEAD-LETTER QUEUE: Exhausted ${job.maxAttempts} attempts. Error: ${error}`,
        processedAt: new Date(),
      },
    });
    if (count === 0) return this.leaseLost(job, durationMs);
    logger.error(`💀 [DLQ] Job ${job.id} moved to dead-letter queue. Stack: ${stack}`);
    this.onOutcome?.({ type: 'dead-letter', job, durationMs, error });
  }

  /** Tells people an outage has lasted a day. One message a day, however many jobs are waiting. */
  private static async alertOutage(jobId: string, waitingMs: number, error: string) {
    const others = await prisma.jobQueueItem.count({
      where: { id: { not: jobId }, outageAlertedAt: { gte: new Date(Date.now() - OUTAGE_ALERT_MS) } },
    });
    const waiting = await prisma.jobQueueItem.count({ where: { status: JobStatus.WAITING, firstDeferredAt: { not: null } } });
    const message = `🚨 LeadFlow: ${waiting} job(s) have been waiting ${Math.round(waitingMs / 3600000)} hours for a service that is down. They will keep retrying. Latest error: ${error}`;
    logger.error(message);
    if (others === 0) await notifyTeam(message);
  }

  private leaseLost(job: ClaimedJob, durationMs: number) {
    logger.warn(
      `⚠️ [${this.id}] Lost the lease on job ${job.id} before recording its outcome; ` +
        'another worker owns it now, so this result is discarded.'
    );
    this.onOutcome?.({ type: 'lease-lost', job, durationMs });
  }

  private async renewLease(job: ClaimedJob) {
    const renewed = await prisma.$executeRaw`
      UPDATE job_queue_items
      SET "lockedUntil" = ${UTC_NOW} + (${this.leaseMs}::int * interval '1 millisecond')
      WHERE id = ${job.id} AND "lockedBy" = ${this.id} AND status = 'ACTIVE'::"JobStatus"`;
    if (renewed === 0) {
      logger.warn(`⚠️ [${this.id}] Lease on job ${job.id} was taken over; it will not be renewed again.`);
      const heartbeat = this.inFlight.get(job.id);
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  /**
   * Re-queue ACTIVE jobs whose lease has lapsed: their worker crashed, hung,
   * or was cut off from the database. A job already on its last attempt goes
   * to the dead-letter queue instead, so a job that kills its worker every
   * time cannot loop forever. Rows with no lease at all were claimed by the
   * pre-lease worker and are treated as lapsed.
   */
  static async reclaimExpiredLeases(): Promise<{ requeued: number; deadLettered: number }> {
    const rows = await prisma.$queryRaw<Array<{ status: JobStatus }>>`
      UPDATE job_queue_items
      SET status = CASE WHEN attempts >= "maxAttempts" THEN 'DLQ'::"JobStatus" ELSE 'WAITING'::"JobStatus" END,
          "processedAt" = CASE WHEN attempts >= "maxAttempts" THEN ${UTC_NOW} ELSE "processedAt" END,
          "lastError" = CASE
            WHEN attempts >= "maxAttempts" THEN
              'DEAD-LETTER QUEUE: lease held by ' || COALESCE("lockedBy", 'an earlier worker') ||
              ' lapsed on the final attempt (' || attempts || ' of ' || "maxAttempts" || ').'
            ELSE
              'Lease held by ' || COALESCE("lockedBy", 'an earlier worker') || ' lapsed; re-queued.'
          END,
          "scheduledAt" = ${UTC_NOW},
          "lockedBy" = NULL,
          "lockedUntil" = NULL,
          "updatedAt" = ${UTC_NOW}
      WHERE status = 'ACTIVE'::"JobStatus" AND ("lockedUntil" IS NULL OR "lockedUntil" < ${UTC_NOW})
      RETURNING status`;

    const deadLettered = rows.filter((r) => r.status === JobStatus.DLQ).length;
    const requeued = rows.length - deadLettered;
    if (requeued > 0) logger.warn(`♻️ Re-queued ${requeued} job(s) whose worker lease lapsed.`);
    if (deadLettered > 0) logger.error(`💀 ${deadLettered} job(s) lapsed on their final attempt; moved to DLQ.`);
    return { requeued, deadLettered };
  }
}
