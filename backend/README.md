# Backend guide

This file is a map for studying the LeadFlow backend. The main application path is:

```text
src/server.ts
  → src/http/routes/index.ts
  → src/http/routes/leadflowRoutes.ts
  → src/modules/*
  → src/db/prisma.ts
  → PostgreSQL (schema in prisma/schema.prisma)
```

Some work is sent to the database-backed queue and handled by a worker in each API process; several processes can share the queue. Gemini and SMTP are optional integrations for AI work and email delivery.

## Folder map

| Path | What it contains |
| --- | --- |
| `src/server.ts` | Express app setup, middleware registration, startup, queue startup, health endpoint, and graceful shutdown. |
| `src/http/routes/` | HTTP endpoints. Routes parse request data, call services, and return JSON responses. |
| `src/modules/` | Business logic grouped by domain: companies, ICP, leads, outreach, replies, research, analytics, jobs, and workspaces. |
| `src/integrations/` | Browser automation and optional external storage adapters. |
| `src/modules/companies/` | Company discovery, enrichment, and market signals. |
| `src/modules/leads/` | Qualification, scoring, and lead memory. |
| `src/modules/outreach/` | Draft generation, review, and email delivery. |
| `src/modules/research/` | Gemini client configuration and research synthesis. |
| `src/modules/jobs/` | Persistent queue and pipeline worker. |
| `src/modules/` (other domains) | ICP, replies, analytics, and workspace setup. |
| `src/db/` | Prisma client creation and database connect/disconnect helpers. |
| `src/config/` | Environment loading and Zod validation. |
| `src/http/middleware/` | Request logging and centralized error response handling. |
| `src/shared/` | Shared logger and application error classes. |
| `src/integrations/browser/` | Playwright browser utilities and visual element grounding. These are supporting utilities, not the main lead pipeline. |
| `prisma/schema.prisma` | PostgreSQL models, enums, relations, indexes, and generated Prisma client configuration. |
| `evals/` | Deterministic ICP regression evaluation and model-assisted outreach evaluation. |
| `scripts/` | Manual diagnostics for AI and browser integrations. |
| `scripts/testPipeline.ts` | End-to-end pipeline smoke script; needs a configured backend environment. |

## Startup and shared infrastructure

- **`server.ts` — `bootstrap()`** connects to PostgreSQL, creates or finds the default organization/user/ICP context, upgrades any ICP still using the old fixed fields (`IcpService.migrateLegacyProfiles`), starts the queue worker, then listens on `PORT`. **`gracefulShutdown()`** stops the worker and disconnects Prisma when the process exits.
- **`config/env.ts` — `parseEnv()`** loads `.env`, validates settings with Zod, and exits at startup when required configuration such as `DATABASE_URL` is invalid. The parsed values are exported as `env`.
- **`db/prisma.ts` — `prisma`, `connectDatabase()`, `disconnectDatabase()`** expose and manage the shared Prisma client.
- **`http/middleware/requestLogger.ts` — `requestLogger()`** logs HTTP requests. **`http/middleware/errorHandler.ts` — `errorHandler()`** maps thrown errors to HTTP responses.
- **`shared/errors.ts` — `AppError` and subclasses** provide errors with HTTP status codes, such as bad request, not found, and conflict.
- **`shared/logger.ts` — `logger`** configures Winston logging, including console and file transports.
- **`modules/workspaces/seedService.ts` — `getOrCreateDefaultContext()`** ensures a default organization, user, and active ICP exist. The seeded ICP has no rules: LeadFlow ships no target industries, countries, roles or sizes. It does not implement login or API authentication.

## Routes

`http/routes/index.ts` mounts the main router under both `/api` and `/api/leadflow` for compatibility. The important endpoints are:

| Endpoint family | Main operation |
| --- | --- |
| `/import/csv`, `/import/json` | Parse and store candidate companies and contacts (extra CSV columns are kept for custom rules); optionally enqueue processing once the ICP has rules. |
| `/icp` | Get the active profile with its rules, whether it is configured, and the custom CSV columns available; create or update it. Rules are validated with Zod. |
| `/icp/criteria/draft`, `/icp/criteria/preview` | Draft rules from a plain-English description; preview unsaved rules against existing leads. |
| `/leads/:id/fit-decision` | Record or clear a person's fit decision for a lead in fit review. |
| `/leads`, `/leads/:id/360` | Search/list leads and load a detailed lead view. |
| `/leads/:id/qualify`, `/enrich`, `/score`, `/research`, `/outreach` | Run one pipeline stage directly. |
| `/leads/:id/pipeline` | Enqueue the full pipeline asynchronously; `409 ICP_NOT_CONFIGURED` until the ICP has rules. |
| `/outreach/pending`, `/outreach/:id/approve`, `/reject`, `/dispatch` | Review, approve/reject, and dispatch drafts. Dispatch requires approval. |
| `/leads/:id/response`, `/leads/:id/timeline` | Classify an inbound reply and retrieve lead history. |
| `/analytics/manager`, `/analytics/queue` | Return funnel, outreach, and worker metrics. |
| `/config/status`, `/config/smtp/verify` | Report integration readiness and check SMTP configuration. |

Most responses use a JSON envelope such as `{ success: true, data: ... }`. Route handlers should stay focused on HTTP input/output; service modules hold reusable domain rules.

## Core services and functions

### Import and targeting

- **`DiscoveryService.parseCsv(csvContent)`** converts CSV text to normalized input records, keeping funding stage, technologies and any extra columns (stored on the lead as custom fields).
- **`DiscoveryService.cleanDomain(raw)`** normalizes a company domain.
- **`DiscoveryService.ingestCompanies(items, source)`** upserts company/contact records and reports newly created IDs.
- **`IcpService.getActiveIcp()` / `createIcp()` / `updateIcp()`** manage the profile. **`rulesOf(icp)`** returns its rules; **`assertConfigured()`** throws `IcpNotConfiguredError` (409) when there are none; **`draftCriteria()`** and **`previewCriteria()`** back ICP Studio's drafting and preview.
- **`evaluateCriteria(subject, rules)`** (`leads/icpCriteria.ts`) is the pure function that applies the customer's rules: must have, exclude and nice to have, with `ifUnknown` deciding what a missing value does. It returns `QUALIFIED`, `FIT_REVIEW` or `DISQUALIFIED`, a result per rule, and the missing fields. Industry, country and role use the token-based matchers in `leads/icpMatchers.ts`.
- **`QualificationService.assess(lead, icp)`** applies the rules to a lead (no rules → `FIT_REVIEW`) and any fit decision a person recorded; **`evaluateLead(leadId)`** persists the result and status. **`setFitDecision(leadId, decision, note?)`** records or clears that decision. **`qualify(company, lead, icp)`** is the old four-check function, kept only for the matching evaluation suite.

### Intelligence and scoring

- **`EnrichmentService.enrichCompany(companyId)`** fills missing company fields with model estimates and records source/confidence. The model has no web search tool, so these are labelled as model estimates, not looked-up facts.
- **`EvidenceService`** crawls the company's site and searches news into the evidence store; **`hybridSearch()`** ranks stored passages by keywords and embeddings with reciprocal rank fusion.
- **`SignalEngine.detectSignalsWithProvenance(companyId)`** asks the model for buying signals in stored passages; each must quote its passage verbatim (checked in code) to be stored as `EVIDENCED`. Without usable pages, signals come from model memory and are marked `UNVERIFIED`; unknown types are dropped.
- **`ScoringService.computeScore(input)`** is the pure scoring function (formula `v3.0.0`): fit with the customer's rules (65; must-haves and nice-to-haves share it, split with `allocate` so parts add up exactly), buying signals (25; unverified signals count half) and engagement (10). Unknown data earns 0.
- **`ScoringService.scoreLead(leadId)`** runs `computeScore`, persists the score with a row per rule, and records a score change in lead memory naming what moved.
- **`runResearchWorker()`** (`research/researchWorker.ts`) covers a fact checklist with a bounded, code-driven loop: hybrid search, a quarantined model read per fact (quotes checked verbatim), assessment, and a grounded web search for gaps; the step budget grows with the lead score. **`ResearchAgentService.runResearch(companyId, leadId?)`** runs it, then writes the brief from the verified facts and gaps, validated with Zod.
- **`PersonalizationService.generateOutreach(leadId)`** writes a draft whose sentences cite facts, then the claim verifier judges each claim against its cited sources. A person still approves every draft.

The model assists with flexible text and research tasks. Qualification and scoring use application code so those decisions remain repeatable and explainable.

### Queue and pipeline

- **`QueueService.enqueueJob(options)`** persists a job under an hourly idempotency key. A waiting, active or completed job with the same key is returned as-is; a failed or dead-lettered one is re-armed as a retry.
- **`startWorker()` / `stopWorker()`** start or stop this process's `QueueWorker` (`queueWorker.ts`). It claims jobs with `FOR UPDATE SKIP LOCKED`, runs up to `WORKER_CONCURRENCY` at once, and renews a lease on each running job. Jobs whose lease lapses (their worker crashed) are re-queued by any worker; `stopWorker()` hands running jobs back immediately. Outcomes are only written by the worker that still holds the lease. Stress test: `DATABASE_URL=…/leadflow_queue_test npm run test:queue`.
- **`processNextJob()`** finds a due waiting job, claims it atomically (only if still `WAITING`), runs it, and records completion or schedules a retry; exhausted jobs move to `DLQ`.
- **`executeJobLogic(job)`** dispatches a job to its service. For `PROCESS_LEAD_PIPELINE`, the order is qualification → enrichment (then a re-check if qualification was waiting on missing fields) → signals → scoring → research → outreach. A lead that is not a fit, or that needs a person's fit decision, stops after qualification. Each stage is journaled, so a retry resumes at the stage that failed.
- **`getQueueMetrics()`** returns queue and worker statistics.

Each pipeline stage writes best-effort trace events to lead memory. The queue is stored in PostgreSQL and each API process runs a worker; several processes can share one database.

### Review, email, and replies

- **`ReviewService.submitForReview()` / `approveMessage()` / `rejectMessage()`** manage the draft review states. Only `DRAFT`, `REVIEW` or `APPROVED` messages can be approved; sent messages cannot be rejected.
- **`ReviewService.dispatchMessage(messageId)`** rejects non-approved drafts, claims the send (so concurrent requests cannot double-send), sends email first, then sets the message to `SENT` after SMTP acceptance. SMTP acceptance is not proof of inbox delivery, and the SMTP operation plus database update is not one atomic transaction.
- **`emailService.verify()` / `send()`** check SMTP readiness and send through Nodemailer. Without SMTP configuration, send fails rather than recording a message as sent.
- **`ResponseAnalysisService.classify()`** is the pure keyword classifier; it checks opt-outs, then declines, then interest, so phrases like "not interested" or "don't call" are never read as interest.
- **`ResponseAnalysisService.processInboundResponse()`** classifies reply text with those rules, stores the response, updates the lead/conversation status, records memory, and rescores the lead. It is deterministic but can misread context.
- **`LeadMemoryService.getLeadTimeline(leadId)`** assembles timeline events for the UI.

### Analytics and optional integrations

- **`AnalyticsService.getManagerDashboard()`** builds manager funnel/outreach/queue metrics.
- **`AnalyticsService.getSalespersonLead360(leadId)`** assembles one lead’s profile, score, signals, research, outreach, history, and trace.
- **`supabaseStorage`** can store screenshots/log artifacts remotely when configured; local screenshot storage is the fallback.
- **`browserService`**, `pageSetup.ts`, and `somGrounding.ts` provide Playwright setup, browser search/scraping helpers, and Set-of-Mark visual grounding. They are not a continuously running browser agent and are not the primary import-to-outreach path.

## Evaluation and useful commands

From `backend/`:

```bash
npm run dev             # Start the API in watch mode
npm run build           # Compile TypeScript
npm run typecheck        # Type-check without emitting files
npm run test:unit        # Unit tests (ICP rules, scoring, crawler, verifier rules, ...)
npm run evals            # Matching evaluation; the outreach tier may skip without DB/Gemini
npm run smoke            # Run the DB-backed smoke pipeline
npx prisma studio        # Inspect local database records
```

The Tier 1 qualification evaluation needs no database, network, or model key. Tier 2 outreach evaluation requires PostgreSQL data and `GEMINI_API_KEY`. The authored qualification dataset is regression coverage, not a production-wide accuracy guarantee.

## Suggested code-reading order

1. `src/server.ts` — understand startup.
2. `src/http/routes/leadflowRoutes.ts` — see how HTTP requests enter domain modules.
3. `src/modules/companies/discoveryService.ts`, `src/modules/leads/icpCriteria.ts` and `src/modules/leads/qualificationService.ts` — understand ingestion and how the customer's ICP rules are applied.
4. `src/modules/jobs/queueService.ts` — follow the asynchronous pipeline and trace.
5. `src/modules/leads/scoringService.ts`, `src/modules/research/researchWorker.ts`, `src/modules/research/researchAgentService.ts`, and `src/modules/outreach/personalizationService.ts` — see scoring and model-assisted stages.
6. `src/modules/outreach/reviewService.ts`, `src/modules/outreach/emailService.ts`, and `src/modules/replies/responseAnalysisService.ts` — follow approval, delivery, and reply handling.
7. `prisma/schema.prisma` — connect service records to database tables.

## Important boundaries to remember

- The API currently has no authentication or authorization middleware; schema organization fields do not by themselves provide tenant isolation.
- Each API process runs its own queue worker; there is no separate worker tier, and a retried pipeline restarts from its first stage.
- AI provenance says whether an output used a model or a fallback; it does not prove that research claims are true.
- Reply classification uses keyword rules. SMTP acceptance confirms server handoff, not final inbox delivery.
