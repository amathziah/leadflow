import { env } from '../config/env.js';
import logger from './logger.js';

/**
 * Posts a line to ALERT_WEBHOOK_URL (Slack-compatible `{ text }`), if one is
 * set. Never throws: telling people about a problem must not cause another.
 */
export const notifyTeam = async (text: string): Promise<boolean> => {
  if (!env.ALERT_WEBHOOK_URL) return false;
  try {
    const response = await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) logger.warn(`Alert webhook answered HTTP ${response.status}`);
    return response.ok;
  } catch (err: any) {
    logger.warn(`Alert webhook could not be reached: ${err?.message || err}`);
    return false;
  }
};
