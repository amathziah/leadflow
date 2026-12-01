import dotenv from 'dotenv';
import { z } from 'zod';

// Load .env file
dotenv.config();

const envSchema = z.object({
  PORT: z.string().transform((val) => parseInt(val, 10)).default('4000'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string({
    required_error: 'DATABASE_URL environment variable is required',
  }).min(1, 'DATABASE_URL cannot be empty'),
  // Optional: Supabase is only used for remote screenshot/log storage. Without
  // it the server falls back to the local `logs/screenshots` directory, which
  // it already serves statically.
  SUPABASE_URL: z.string().url('SUPABASE_URL must be a valid URL').optional().or(z.literal('')),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_SCREENSHOTS_BUCKET: z.string().default('leadflow-screenshots'),
  SUPABASE_LOGS_BUCKET: z.string().default('leadflow-logs'),
  // Optional. Without it the deterministic stages (qualification, scoring,
  // review) still run; each AI stage uses its template fallback and records
  // `generatedBy: 'fallback'` with the reason. There is no offline model.
  GEMINI_API_KEY: z.string().optional(),
  BROWSER_MODE: z.enum(['local', 'cdp']).default('local'),
  // Only applies to BROWSER_MODE=local. Set to false to watch the browser.
  BROWSER_HEADLESS: z.string().transform((v) => v !== 'false').default('true'),
  CHROME_CDP_PORT: z.string().transform((val) => parseInt(val, 10)).default('9222'),

  // Outbound email (SMTP). Optional: without it, approved messages can still be
  // copied or exported from the review screen, but `dispatch` refuses to run
  // rather than marking a message SENT that was never actually sent.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().transform((val) => parseInt(val, 10)).default('587'),
  SMTP_SECURE: z.string().transform((v) => v === 'true').default('false'),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().optional(),

  // Job queue. Each API instance runs one worker; WORKER_CONCURRENCY jobs run
  // at once per instance. A job's lease is renewed every third of
  // QUEUE_LEASE_MS while it runs, so a crashed instance's jobs return to the
  // queue within one lease period.
  WORKER_CONCURRENCY: z.string().transform((val) => parseInt(val, 10)).default('1'),
  QUEUE_LEASE_MS: z.string().transform((val) => parseInt(val, 10)).default('60000'),

  // Optional. When set, model-health alerts (startup call failed, or too many
  // AI stages falling back to templates) are POSTed here as { "text": ... },
  // which Slack and most chat webhooks accept.
  // Sent with every evidence fetch. Sites may want a way to reach you: e.g.
  // "LeadFlowEvidenceBot/1.0 (+https://example.com/bot; ops@example.com)".
  EVIDENCE_USER_AGENT: z.string().optional(),
  // When a page has almost no text without JavaScript, run it in a headless
  // browser (scripts and data requests only). Set to false to never do so.
  // Where news about a company beyond its own site comes from: 'gemini'
  // (Google Search grounding with the Gemini key), 'gdelt' (free, no key) or
  // 'none'. Grounded searches are capped per day per process.
  // Most a pipeline job may spend on model calls, in USD, across its
  // attempts; the next call past it stops the run (0 = no cap).
  PIPELINE_RUN_BUDGET_USD: z.string().transform((v) => Math.max(0, Number(v) || 0)).default('0.25'),
  NEWS_SEARCH_PROVIDER: z.enum(['gemini', 'gdelt', 'none']).default('gemini'),
  NEWS_SEARCH_DAILY_LIMIT: z.string().transform((v) => Math.max(0, parseInt(v, 10) || 0)).default('100'),
  EVIDENCE_RENDER_JS: z.string().transform((v) => v !== 'false').default('true'),

  ALERT_WEBHOOK_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
});

const parseEnv = () => {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    console.error('❌ Environment validation failed:');
    result.error.errors.forEach((err) => {
      console.error(`   - ${err.path.join('.')}: ${err.message}`);
    });
    process.exit(1);
  }

  return result.data;
};

export const env = parseEnv();
