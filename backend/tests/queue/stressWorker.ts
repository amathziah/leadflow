/**
 * One worker process for the queue stress test (`queueStress.ts`).
 *
 * Runs a real `QueueWorker` against the stress-test queue with a handler that
 * sleeps for a short, varied time. It reports each execution to the parent on
 * stdout as `@@EVT <json>` lines; the parent kills some of these processes
 * with SIGKILL to simulate crashes, so nothing here can be relied on to run at
 * exit.
 */
import { QueueWorker } from '../../src/modules/jobs/queueWorker.js';
import logger from '../../src/shared/logger.js';
import { STRESS_QUEUE } from './stressShared.js';

logger.silent = true;

const emit = (event: Record<string, unknown>) => process.stdout.write(`@@EVT ${JSON.stringify(event)}\n`);

const workerId = process.env.STRESS_WORKER_ID ?? `stress-${process.pid}`;

const worker = new QueueWorker({
  workerId,
  queueNames: [STRESS_QUEUE],
  concurrency: Number(process.env.STRESS_CONCURRENCY ?? 1),
  pollIntervalMs: Number(process.env.STRESS_POLL_MS ?? 50),
  leaseMs: Number(process.env.STRESS_LEASE_MS ?? 2000),
  handler: async (job) => {
    const payload = job.payload as { workMs: number; failFirstAttempt: boolean };
    emit({ type: 'start', jobId: job.id, workerId, attempt: job.attempts, at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, payload.workMs));
    const failed = payload.failFirstAttempt && job.attempts === 1;
    emit({ type: 'end', jobId: job.id, workerId, attempt: job.attempts, ok: !failed, at: Date.now() });
    if (failed) throw new Error('Injected first-attempt failure');
  },
});

// A late-joining worker boots up front (tsx start-up takes about a second)
// and starts only when the parent writes "go", so it joins mid-run.
if (process.env.STRESS_WAIT_FOR_GO === '1') {
  emit({ type: 'ready', workerId, at: Date.now() });
  process.stdin.once('data', () => {
    worker.start();
    emit({ type: 'joined', workerId, at: Date.now() });
  });
} else {
  worker.start();
  emit({ type: 'ready', workerId, at: Date.now() });
}

process.on('SIGTERM', async () => {
  await worker.stop();
  process.exit(0);
});
