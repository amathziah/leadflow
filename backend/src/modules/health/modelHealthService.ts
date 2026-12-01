import { prisma } from '../../db/prisma.js';
import { env } from '../../config/env.js';
import logger from '../../shared/logger.js';
import { createLlmClient, hasUsableGeminiKey, MODELS } from '../research/llmClient.js';
import { generate } from '../runtime/modelGateway.js';

/**
 * Notices when the model stops working.
 *
 * Every AI stage already records whether its output came from the model
 * (`generatedBy: 'llm'`) or from a template (`'fallback'`). That made a model
 * outage *visible*, but someone still had to look: the outage in
 * docs/POSTMORTEM-silent-model-outage.md went unnoticed for weeks. This
 * service watches for it instead:
 *
 *   1. At startup it makes one real model call, so a bad key or a retired
 *      model is caught before the first lead is processed.
 *   2. Every CHECK_INTERVAL_MS it reads the most recent AI stage results and
 *      raises an alert when the fallback share passes FALLBACK_ALERT_RATE.
 *
 * An alert is logged at error level and, if ALERT_WEBHOOK_URL is set, posted
 * to it (Slack-compatible `{ text }`), once when it starts and once when it
 * clears. With several API instances each one checks and may alert.
 */

/** Start of MissingApiKeyError's message (llmClient.ts). */
const MISSING_KEY_PREFIX = 'GEMINI_API_KEY is not set';

export interface StartupCheck {
  status: 'pending' | 'ok' | 'failed' | 'not_configured';
  model: string;
  checkedAt?: string;
  latencyMs?: number;
  error?: string;
}

export interface RecentProvenance {
  /** AI stage results considered (llm + fallback; stages that needed no call are excluded). */
  sample: number;
  fallbacks: number;
  /** null when there is nothing to measure. */
  fallbackRate: number | null;
  windowSize: number;
  windowHours: number;
  /** Most recent distinct fallback reasons, newest first. */
  latestFallbackReasons: string[];
}

export interface ModelHealth {
  configured: boolean;
  model: string;
  startupCheck: StartupCheck;
  recent: RecentProvenance;
  alert: { active: boolean; reasons: string[]; threshold: number; minSample: number };
}

export class ModelHealthService {
  /** Most recent AI stage results to consider. */
  static readonly WINDOW_SIZE = 50;
  /** Ignore results older than this, so an old outage does not alert forever. */
  static readonly WINDOW_HOURS = 24;
  static readonly FALLBACK_ALERT_RATE = 0.2;
  /** Below this many results the rate is too noisy to alert on. */
  static readonly MIN_SAMPLE = 5;
  /** With a 5-minute check an outage is reported well within 15 minutes. */
  static readonly CHECK_INTERVAL_MS = 5 * 60 * 1000;
  static readonly STARTUP_TIMEOUT_MS = 20000;

  private static startup: StartupCheck = { status: 'pending', model: MODELS.fast };
  private static alertActive = false;
  private static timer: NodeJS.Timeout | null = null;

  static start() {
    if (this.timer) return;
    this.runStartupCheck()
      .then(() => this.evaluate())
      .catch((err) => logger.error(`Model health startup check crashed: ${err?.message || err}`));
    this.timer = setInterval(() => {
      this.evaluate().catch((err) => logger.error(`Model health check failed: ${err?.message || err}`));
    }, this.CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  static stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One small real call. Catches a bad key or a retired model at boot. */
  static async runStartupCheck(): Promise<StartupCheck> {
    const model = MODELS.fast;
    if (!hasUsableGeminiKey()) {
      this.startup = { status: 'not_configured', model, checkedAt: new Date().toISOString() };
      logger.warn('Model health: GEMINI_API_KEY is not set; AI stages will use their template fallbacks.');
      return this.startup;
    }

    const startedAt = Date.now();
    try {
      const call = generate({ purpose: 'health', promptVersion: 'health-check-v1', model }, 'Reply with the single word OK.');
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`no response within ${this.STARTUP_TIMEOUT_MS} ms`)), this.STARTUP_TIMEOUT_MS).unref()
      );
      const result = await Promise.race([call, timeout]);
      const text = result.text().trim();
      if (!text) throw new Error('the model returned an empty response');
      this.startup = { status: 'ok', model, checkedAt: new Date().toISOString(), latencyMs: Date.now() - startedAt };
      logger.info(`Model health: startup call to ${model} succeeded in ${this.startup.latencyMs} ms.`);
    } catch (err: any) {
      this.startup = {
        status: 'failed',
        model,
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedAt,
        error: String(err?.message || err).slice(0, 500),
      };
      logger.error(`🚨 Model health: startup call to ${model} failed: ${this.startup.error}`);
    }
    return this.startup;
  }

  static async recentProvenance(): Promise<RecentProvenance> {
    const since = new Date(Date.now() - this.WINDOW_HOURS * 3600 * 1000);
    const rows = await prisma.$queryRaw<Array<{ generated_by: string; reason: string | null }>>`
      SELECT metadata->>'generatedBy' AS generated_by, metadata->>'fallbackReason' AS reason
      FROM lead_memory_items
      WHERE "eventType" = 'AGENT_STAGE'
        AND metadata->>'status' = 'COMPLETED'
        AND metadata->>'generatedBy' IN ('llm', 'fallback')
        AND "timestamp" >= ${since}
      ORDER BY "timestamp" DESC
      LIMIT ${this.WINDOW_SIZE}`;

    const counted = this.countableResults(rows, hasUsableGeminiKey());
    const fallbacks = counted.filter((r) => r.generated_by === 'fallback');
    const reasons = [...new Set(fallbacks.map((r) => (r.reason || 'no reason recorded').split('\n')[0].slice(0, 200)))];
    return {
      sample: counted.length,
      fallbacks: fallbacks.length,
      fallbackRate: counted.length === 0 ? null : fallbacks.length / counted.length,
      windowSize: this.WINDOW_SIZE,
      windowHours: this.WINDOW_HOURS,
      latestFallbackReasons: reasons.slice(0, 3),
    };
  }

  /**
   * Fallbacks recorded because no key was set describe a configuration that no
   * longer applies once a key is configured; counting them would keep the
   * alert on after the problem is fixed. Every other fallback counts.
   */
  static countableResults<T extends { generated_by: string; reason: string | null }>(rows: T[], configured: boolean): T[] {
    if (!configured) return rows;
    return rows.filter((r) => !(r.generated_by === 'fallback' && (r.reason || '').startsWith(MISSING_KEY_PREFIX)));
  }

  /** Pure decision, exposed for tests. */
  static alertReasons(configured: boolean, startup: StartupCheck, recent: RecentProvenance): string[] {
    const reasons: string[] = [];
    // Without a key, fallbacks are expected and the UI already says so; that is
    // a configuration state, not an outage.
    if (!configured) return reasons;
    if (startup.status === 'failed') {
      reasons.push(`Startup call to ${startup.model} failed: ${startup.error}`);
    }
    if (
      recent.fallbackRate !== null &&
      recent.sample >= this.MIN_SAMPLE &&
      recent.fallbackRate > this.FALLBACK_ALERT_RATE
    ) {
      reasons.push(
        `${recent.fallbacks} of the last ${recent.sample} AI stage results (${Math.round(recent.fallbackRate * 100)}%) ` +
          `fell back to templates, above the ${Math.round(this.FALLBACK_ALERT_RATE * 100)}% threshold` +
          (recent.latestFallbackReasons[0] ? `. Latest reason: ${recent.latestFallbackReasons[0]}` : '')
      );
    }
    return reasons;
  }

  static async getHealth(): Promise<ModelHealth> {
    const configured = hasUsableGeminiKey();
    const recent = await this.recentProvenance();
    const reasons = this.alertReasons(configured, this.startup, recent);
    return {
      configured,
      model: MODELS.fast,
      startupCheck: this.startup,
      recent,
      alert: {
        active: reasons.length > 0,
        reasons,
        threshold: this.FALLBACK_ALERT_RATE,
        minSample: this.MIN_SAMPLE,
      },
    };
  }

  /** Check now; notify when the alert starts or clears. */
  static async evaluate(): Promise<ModelHealth> {
    const health = await this.getHealth();
    if (health.alert.active && !this.alertActive) {
      this.alertActive = true;
      const message = `🚨 LeadFlow model alert: ${health.alert.reasons.join(' | ')}`;
      logger.error(message);
      await this.notify(message);
    } else if (!health.alert.active && this.alertActive) {
      this.alertActive = false;
      const message = '✅ LeadFlow model alert cleared: AI stages are producing model output again.';
      logger.warn(message);
      await this.notify(message);
    }
    return health;
  }

  private static async notify(text: string) {
    if (!env.ALERT_WEBHOOK_URL) return;
    try {
      const response = await fetch(env.ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) logger.warn(`Alert webhook answered HTTP ${response.status}`);
    } catch (err: any) {
      logger.warn(`Alert webhook could not be reached: ${err?.message || err}`);
    }
  }
}
