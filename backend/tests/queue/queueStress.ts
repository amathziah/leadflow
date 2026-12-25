/**
 * Queue stress test: real worker processes against a real Postgres.
 *
 *   DATABASE_URL=postgresql://…/leadflow_test npm run test:queue
 *
 * Needs a disposable database (its name must contain "test"): the schema is
 * pushed to it and stress-test jobs are written and deleted. Three phases:
 *
 *   1. Single worker, concurrency 1: the old deployment shape, as a baseline.
 *   2. Four worker processes x concurrency 4, the last one joining once a
 *      quarter of the jobs are done. Checks that a starting instance does not
 *      take jobs other workers are still running.
 *   3. The same, plus injected first-attempt failures, and one worker killed
 *      with SIGKILL while it holds jobs. Its leases must lapse and other
 *      workers must finish its jobs.
 *
 * Then a resume check (a retried job skips the stages an earlier attempt
 * completed), a budget check (a spent budget stops a run before any model
 * call, and the worker does not retry it), and a deferral check: a job that
 * fails because a dependency is down is put back later without using an
 * attempt. It keeps waiting, and people are told after a day.
 *
 * Every phase must end with every job COMPLETED, no job ever running in two
 * places at once, and no job run more than once unless the worker running it
 * was killed. The process exits non-zero on any violation.
 */
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { JobStatus } from '@prisma/client';
import { prisma } from '../../src/db/prisma.js';
import logger from '../../src/shared/logger.js';
import { STRESS_QUEUE } from './stressShared.js';
import { deferralMs, OUTAGE_ALERT_MS, QueueWorker, type JobOutcome } from '../../src/modules/jobs/queueWorker.js';
import { DependencyUnavailableError } from '../../src/shared/dependencyErrors.js';
import { runJournaledStep } from '../../src/modules/runtime/stepJournal.js';
import { BudgetExceededError, generate } from '../../src/modules/runtime/modelGateway.js';
import { withRunContext } from '../../src/modules/runtime/runContext.js';

logger.silent = true;

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(here, 'stressWorker.ts');
const JOBS = Number(process.env.STRESS_JOBS ?? 200);
const LEASE_MS = 2000;
/** Retry backoff for attempt 1 is at least 1500 * 2^1 ms (queueWorker.ts). */
const MIN_RETRY_GAP_MS = 2500;
/**
 * Run against a database whose session time zone is not UTC. Prisma stores
 * UTC; SQL `now()` follows the session zone. CI runners use UTC, which once
 * hid a bug where raw SQL compared local and UTC times: west of UTC every job
 * waited hours, east of UTC retry backoff was skipped.
 */
const DB_TIMEZONE = process.env.STRESS_DB_TIMEZONE ?? 'America/Los_Angeles';

interface WorkerEvent {
  type: 'ready' | 'joined' | 'start' | 'end';
  workerId: string;
  jobId?: string;
  attempt?: number;
  ok?: boolean;
  at: number;
}

interface Phase {
  name: string;
  workers: number;
  concurrency: number;
  /** Start the last worker only once this many jobs have completed. */
  lateJoinAfterCompleted?: number;
  /** Fail the first attempt of every Nth job. */
  failEvery?: number;
  /** SIGKILL worker 0 once this many jobs have completed. */
  killAfterCompleted?: number;
}

interface PhaseResult {
  name: string;
  jobs: number;
  processes: number;
  slots: number;
  wallMs: number;
  throughput: number;
  executions: number;
  concurrentDuplicates: number;
  unexpectedReruns: number;
  recoveredFromCrash: number;
  retried: number;
  activeWhenJoined: number;
  failures: string[];
}

const assertDisposableDatabase = () => {
  const url = process.env.DATABASE_URL ?? '';
  const dbName = url.split('?')[0].split('/').pop() ?? '';
  if (!/test/i.test(dbName)) {
    console.error(
      `Refusing to run: database "${dbName}" does not look disposable. ` +
        'Point DATABASE_URL at a database whose name contains "test".'
    );
    process.exit(2);
  }
};

const spawnWorker = (
  workerId: string,
  concurrency: number,
  events: WorkerEvent[],
  waitForGo = false
): ChildProcess => {
  const child = spawn(process.execPath, ['--import', 'tsx', WORKER_SCRIPT], {
    env: {
      ...process.env,
      STRESS_WORKER_ID: workerId,
      STRESS_CONCURRENCY: String(concurrency),
      STRESS_LEASE_MS: String(LEASE_MS),
      STRESS_POLL_MS: '50',
      STRESS_WAIT_FOR_GO: waitForGo ? '1' : '0',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buffered = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('@@EVT ')) events.push(JSON.parse(line.slice(6)));
    }
  });
  return child;
};

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const stopAll = async (children: ChildProcess[]) => {
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
        })
    )
  );
};

const runPhase = async (orgId: string, phase: Phase): Promise<PhaseResult> => {
  await prisma.jobQueueItem.deleteMany({ where: { queueName: STRESS_QUEUE } });

  const events: WorkerEvent[] = [];
  const children: ChildProcess[] = [];
  const workerIds = Array.from({ length: phase.workers }, (_, i) => `${phase.name.split(' ')[0]}-w${i}`);
  const lateJoiner = phase.lateJoinAfterCompleted !== undefined ? workerIds.at(-1)! : null;
  for (const id of workerIds) children.push(spawnWorker(id, phase.concurrency, events, id === lateJoiner));
  await waitFor(() => events.filter((e) => e.type === 'ready').length === workerIds.length, 30000, 'workers to start');

  await prisma.jobQueueItem.createMany({
    data: Array.from({ length: JOBS }, (_, i) => ({
      orgId,
      queueName: STRESS_QUEUE,
      jobType: 'STRESS_TEST',
      payload: { index: i, workMs: 10 + ((i * 7) % 31), failFirstAttempt: phase.failEvery ? i % phase.failEvery === 0 : false },
      status: JobStatus.WAITING,
      maxAttempts: 3,
    })),
  });
  const startedAt = Date.now();

  let killedAt: number | null = null;
  const killedWorker = workerIds[0];
  const completed = () => prisma.jobQueueItem.count({ where: { queueName: STRESS_QUEUE, status: JobStatus.COMPLETED } });
  const running = () => prisma.jobQueueItem.count({ where: { queueName: STRESS_QUEUE, status: JobStatus.ACTIVE } });
  let activeWhenJoined = 0;

  try {
    if (lateJoiner) {
      await waitFor(async () => (await completed()) >= phase.lateJoinAfterCompleted!, 60000, 'jobs before the late join');
      activeWhenJoined = await running();
      children.at(-1)!.stdin!.write('go\n');
    }
    if (phase.killAfterCompleted !== undefined) {
      await waitFor(async () => (await completed()) >= phase.killAfterCompleted!, 60000, 'jobs before the kill');
      children[0].kill('SIGKILL');
      killedAt = Date.now();
    }
    await waitFor(async () => (await completed()) === JOBS, 120000, `all ${JOBS} jobs to complete`);
  } finally {
    await stopAll(children);
  }
  const wallMs = Date.now() - startedAt;

  // --- Checks -----------------------------------------------------------------
  const failures: string[] = [];
  const statusCounts = await prisma.jobQueueItem.groupBy({
    by: ['status'],
    where: { queueName: STRESS_QUEUE },
    _count: { id: true },
  });
  for (const { status, _count } of statusCounts) {
    if (status !== JobStatus.COMPLETED) failures.push(`${_count.id} job(s) ended ${status}`);
  }

  // Rebuild each execution as a [start, end] interval. An execution on the
  // killed worker with no end event ran until the kill.
  type Execution = { workerId: string; attempt: number; start: number; end: number; ok: boolean | null };
  const byJob = new Map<string, Execution[]>();
  for (const e of events.filter((ev) => ev.type === 'start')) {
    const end = events.find(
      (ev) => ev.type === 'end' && ev.jobId === e.jobId && ev.workerId === e.workerId && ev.attempt === e.attempt
    );
    const list = byJob.get(e.jobId!) ?? [];
    list.push({
      workerId: e.workerId,
      attempt: e.attempt!,
      start: e.at,
      end: end?.at ?? killedAt ?? Number.POSITIVE_INFINITY,
      ok: end ? end.ok! : null,
    });
    byJob.set(e.jobId!, list);
  }

  let concurrentDuplicates = 0;
  let unexpectedReruns = 0;
  let recoveredFromCrash = 0;
  let retried = 0;
  let backoffViolations = 0;
  for (const [jobId, runs] of byJob) {
    runs.sort((a, b) => a.start - b.start);
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].start < runs[i - 1].end) {
        concurrentDuplicates++;
        failures.push(`job ${jobId} ran on ${runs[i - 1].workerId} and ${runs[i].workerId} at the same time`);
      }
    }
    // A run on the killed worker either never finished, or finished but was
    // killed before recording the result. Both are re-run by another worker;
    // the second is the at-least-once case the queue documents.
    const crashRun = killedAt === null
      ? undefined
      : runs.find(
          (r) => r.workerId === killedWorker && r.ok !== false && (r.ok === null || runs.some((o) => o.start > r.end))
        );
    const interruptedByKill = crashRun !== undefined;
    const injectedFailure = runs.some((r) => r.ok === false);
    const failedRun = runs.find((r) => r.ok === false);
    const retryRun = failedRun && runs.find((r) => r.start > failedRun.end);
    if (failedRun && retryRun && retryRun.start - failedRun.end < MIN_RETRY_GAP_MS) {
      backoffViolations++;
      failures.push(
        `job ${jobId} was retried ${retryRun.start - failedRun.end}ms after failing; backoff is at least ${MIN_RETRY_GAP_MS}ms`
      );
    }
    if (interruptedByKill) recoveredFromCrash++;
    if (injectedFailure) retried++;
    const successful = runs.filter((r) => r.ok === true).length;
    const allowedSuccesses = crashRun?.ok === true ? 2 : 1;
    if (successful < 1 || successful > allowedSuccesses) {
      failures.push(`job ${jobId} succeeded ${successful} time(s); expected exactly 1`);
    }
    const expectedRuns = 1 + (interruptedByKill ? 1 : 0) + (injectedFailure ? 1 : 0);
    if (runs.length > expectedRuns) {
      unexpectedReruns++;
      failures.push(`job ${jobId} ran ${runs.length} times; only ${expectedRuns} expected`);
    }
  }
  if (byJob.size !== JOBS) failures.push(`${JOBS - byJob.size} job(s) never started`);
  if (lateJoiner && !events.some((e) => e.type === 'joined')) failures.push('the late worker never joined');
  if (lateJoiner && activeWhenJoined === 0) {
    failures.push('no job was running when the late worker joined, so the join was not exercised');
  }
  if (phase.killAfterCompleted !== undefined && recoveredFromCrash === 0) {
    failures.push('the killed worker held no jobs, so crash recovery was not exercised');
  }

  return {
    name: phase.name,
    jobs: JOBS,
    processes: phase.workers,
    slots: phase.workers * phase.concurrency,
    wallMs,
    throughput: JOBS / (wallMs / 1000),
    executions: [...byJob.values()].reduce((n, runs) => n + runs.length, 0),
    concurrentDuplicates,
    unexpectedReruns,
    recoveredFromCrash,
    retried,
    activeWhenJoined,
    failures,
  };
};

/** One in-process worker run until `until` sees the outcome it waits for. */
const runOnce = async (until: (o: JobOutcome) => boolean, handler: () => Promise<void>) => {
  let resolve!: (o: JobOutcome) => void;
  const seen = new Promise<JobOutcome>((r) => (resolve = r));
  const worker = new QueueWorker({
    handler, queueNames: [STRESS_QUEUE], pollIntervalMs: 100, leaseMs: LEASE_MS, workerId: 'deferral-check',
    onOutcome: (o) => { if (until(o)) resolve(o); },
  });
  worker.start();
  const outcome = await Promise.race([seen, new Promise<null>((r) => setTimeout(() => r(null), 10000))]);
  await worker.stop();
  return outcome;
};

const checkDeferrals = async (orgId: string): Promise<string[]> => {
  const failures: string[] = [];
  const job = await prisma.jobQueueItem.create({ data: { orgId, queueName: STRESS_QUEUE, jobType: 'DEFERRAL_CHECK', payload: {} } });
  const outage = () => Promise.reject(new DependencyUnavailableError('Signal model unavailable: fetch failed'));

  // 1. An outage defers the job: same attempts, one deferral, about a minute later.
  const first = await runOnce((o) => o.job.id === job.id, outage);
  const [row] = await prisma.$queryRaw<Array<{ status: string; attempts: number; deferrals: number; waitMs: number }>>`
    SELECT status::text, attempts, deferrals,
           (EXTRACT(EPOCH FROM ("scheduledAt" - (now() AT TIME ZONE 'UTC'))) * 1000)::int AS "waitMs"
    FROM job_queue_items WHERE id = ${job.id}`;
  if (first?.type !== 'deferred') failures.push(`outage outcome was ${first?.type ?? 'nothing'}, expected deferred`);
  if (row.status !== JobStatus.WAITING) failures.push(`deferred job is ${row.status}, expected WAITING`);
  if (row.attempts !== 0) failures.push(`deferral used an attempt (attempts ${row.attempts})`);
  if (row.deferrals !== 1) failures.push(`deferrals ${row.deferrals}, expected 1`);
  if (Math.abs(row.waitMs - deferralMs(0)) > 5000) failures.push(`deferred ${row.waitMs} ms, expected about ${deferralMs(0)}`);

  // 2. A day into the outage: still waiting, never dead-lettered, and flagged once.
  await prisma.jobQueueItem.update({ where: { id: job.id }, data: { deferrals: 40, firstDeferredAt: new Date(Date.now() - OUTAGE_ALERT_MS - 60000), scheduledAt: new Date() } });
  const last = await runOnce((o) => o.job.id === job.id, outage);
  const final = await prisma.jobQueueItem.findUniqueOrThrow({ where: { id: job.id } });
  if (last?.type !== 'deferred' || final.status !== JobStatus.WAITING) failures.push(`after a day of outage: ${last?.type}/${final.status}, expected deferred/WAITING`);
  if (!final.outageAlertedAt) failures.push('nobody was told about a day-long outage');

  await prisma.jobQueueItem.delete({ where: { id: job.id } });
  return failures;
};

/** Fault injection: stage 2 fails on attempt 1; attempt 2 must skip stage 1 and resume at stage 2. */
const checkResume = async (): Promise<string[]> => {
  const failures: string[] = [];
  const jobId = `resume-check-${Date.now()}`;
  const runs: Record<string, number> = { qualify: 0, enrich: 0, score: 0 };
  const pipeline = async (attempt: number, failAt?: string) => {
    for (const stage of ['qualify', 'enrich', 'score']) {
      await runJournaledStep({ jobId, attempt, runId: `${jobId}:${attempt}` }, stage, async () => {
        runs[stage]++;
        if (stage === failAt) throw new Error(`injected failure in ${stage}`);
        return { stage, attempt };
      }, (r) => ({ ...r }));
    }
  };
  await pipeline(1, 'enrich').catch(() => {});
  await pipeline(2);
  if (runs.qualify !== 1) failures.push(`stage 1 ran ${runs.qualify} times; a retry must resume, not restart`);
  if (runs.enrich !== 2) failures.push(`failed stage ran ${runs.enrich} times, expected 2 (failure + retry)`);
  if (runs.score !== 1) failures.push(`stage 3 ran ${runs.score} times, expected 1`);
  const rows = await prisma.stepJournal.findMany({ where: { jobId }, orderBy: { stage: 'asc' } });
  const byStage = Object.fromEntries(rows.map((r) => [r.stage, r]));
  if (byStage.qualify?.attempt !== 1 || byStage.enrich?.attempt !== 2 || rows.some((r) => r.status !== 'COMPLETED')) {
    failures.push(`journal: ${rows.map((r) => `${r.stage}=${r.status}@${r.attempt}`).join(', ')}`);
  }
  await prisma.stepJournal.deleteMany({ where: { jobId } });
  return failures;
};

/** A job that has spent its budget cannot call a model, and the worker dead-letters it at once. */
const checkBudget = async (orgId: string): Promise<string[]> => {
  const failures: string[] = [];
  const jobId = `budget-check-${Date.now()}`;
  await prisma.modelCall.create({ data: { purpose: 'test', requestedModel: 'none', ok: true, costUsd: 1000, durationMs: 0, jobId } });
  const outcome = await withRunContext({ jobId }, () => generate({ purpose: 'test', promptVersion: 'test-v0' }, 'never sent'))
    .then(() => 'called', (err) => err);
  if (!(outcome instanceof BudgetExceededError)) failures.push(`a spent budget did not stop the call (${outcome})`);
  const calls = await prisma.modelCall.count({ where: { jobId } });
  if (calls !== 1) failures.push(`a model call was recorded past the budget (${calls} rows)`);
  await prisma.modelCall.deleteMany({ where: { jobId } });

  const job = await prisma.jobQueueItem.create({ data: { orgId, queueName: STRESS_QUEUE, jobType: 'BUDGET_CHECK', payload: {} } });
  const done = await runOnce((o) => o.job.id === job.id, () => Promise.reject(new BudgetExceededError('run budget spent')));
  const row = await prisma.jobQueueItem.findUniqueOrThrow({ where: { id: job.id } });
  if (done?.type !== 'dead-letter' || row.status !== JobStatus.DLQ || row.attempts !== 1) {
    failures.push(`over-budget job: ${done?.type}/${row.status} after ${row.attempts} attempt(s), expected dead-letter after 1`);
  }
  await prisma.jobQueueItem.delete({ where: { id: job.id } });
  return failures;
};

const main = async () => {
  assertDisposableDatabase();
  // Applies to connections opened after this, i.e. every worker process.
  const [{ db }] = await prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
  await prisma.$executeRawUnsafe(`ALTER DATABASE "${db}" SET timezone TO '${DB_TIMEZONE.replace(/'/g, '')}'`);
  console.log(`Database session time zone: ${DB_TIMEZONE}`);
  const org =
    (await prisma.organization.findFirst({ where: { name: 'Queue stress test' } })) ??
    (await prisma.organization.create({ data: { name: 'Queue stress test' } }));

  const phases: Phase[] = [
    { name: 'baseline: 1 process x 1', workers: 1, concurrency: 1 },
    {
      name: 'scaled: 4 processes x 4, one joining mid-run',
      workers: 4,
      concurrency: 4,
      lateJoinAfterCompleted: Math.floor(JOBS / 4),
    },
    {
      name: 'faults: 4 x 4, SIGKILL + injected failures',
      workers: 4,
      concurrency: 4,
      failEvery: 10,
      killAfterCompleted: Math.floor(JOBS / 4),
    },
  ];

  const results: PhaseResult[] = [];
  for (const phase of phases) {
    console.log(`\n▶ ${phase.name}`);
    const result = await runPhase(org.id, phase);
    results.push(result);
    console.log(
      `  ${result.jobs} jobs in ${result.wallMs}ms (${result.throughput.toFixed(1)} jobs/s) · ` +
        `${result.executions} executions · concurrent duplicates ${result.concurrentDuplicates} · ` +
        `unexpected re-runs ${result.unexpectedReruns}` +
        (result.retried ? ` · retried after injected failure ${result.retried}` : '') +
        (phase.lateJoinAfterCompleted !== undefined ? ` · jobs running when late worker joined ${result.activeWhenJoined}` : '') +
        (phase.killAfterCompleted !== undefined ? ` · recovered from killed worker ${result.recoveredFromCrash}` : '')
    );
    for (const f of result.failures.slice(0, 10)) console.log(`  ✗ ${f}`);
  }

  await prisma.jobQueueItem.deleteMany({ where: { queueName: STRESS_QUEUE } });

  for (const [name, check] of [['resume: a retry skips completed stages', checkResume], ['budget: a spent budget stops the run', () => checkBudget(org.id)]] as const) {
    console.log(`\n▶ ${name}`);
    const found = await check();
    console.log(found.length ? found.map((f) => `  ✗ ${f}`).join('\n') : '  ok');
    if (found.length) results.push({ ...results[0], name, failures: found });
  }

  console.log('\n▶ deferral: an outage puts a job back without using an attempt');
  const deferral = await checkDeferrals(org.id);
  console.log(deferral.length ? deferral.map((f) => `  ✗ ${f}`).join('\n') : '  deferred, still waiting after a day, and people told');
  if (deferral.length) results.push({ ...results[0], name: 'deferral', failures: deferral });

  const base = results[0];
  const scaled = results[1];
  console.log(
    `\nScaling: ${scaled.slots} slots over ${scaled.processes} processes ran ` +
      `${(scaled.throughput / base.throughput).toFixed(1)}x the single-worker throughput.`
  );

  const failed = results.filter((r) => r.failures.length > 0);
  if (failed.length > 0) {
    console.error(`\nFAIL: ${failed.map((r) => r.name).join('; ')}`);
    process.exit(1);
  }
  console.log('\nPASS');
};

main()
  .catch((err) => {
    console.error('Queue stress test crashed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
