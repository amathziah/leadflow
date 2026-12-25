import logger from '../../shared/logger.js';
import { InboxService } from '../inbox/inboxService.js';
import { QueueService } from './queueService.js';

/** Work on a timer: read connected inboxes, and send parked leads back when their re-check is due. */
const INTERVAL_MS = 5 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;

const run = async () => {
  for (const [name, task] of [['Reading inboxes', () => InboxService.readAll()], ['Re-checking parked leads', () => QueueService.recheckParked()]] as const) {
    await Promise.resolve(task()).catch((err) => logger.error(`${name} failed: ${err?.message || err}`));
  }
};

export const startMaintenance = () => {
  if (timer) return;
  timer = setInterval(() => void run(), INTERVAL_MS);
  timer.unref();
  void run();
};

export const stopMaintenance = () => {
  if (timer) clearInterval(timer);
  timer = null;
};
