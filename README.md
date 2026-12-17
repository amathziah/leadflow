# LeadFlow AI

LeadFlow turns a company list into researched, ICP-qualified prospects and evidence-grounded outreach drafts. A person reviews each draft before delivery. Qualification and scoring use deterministic code; AI is used for research synthesis, enrichment, signal detection, and copy generation, with provenance and fallbacks exposed in the product.

For the full design — pipeline stages, agent contracts, provenance, queue and limits — see [ARCHITECTURE.md](ARCHITECTURE.md) ([PDF](docs/LeadFlow-Architecture.pdf)). For current results, open problems and next-phase goals, see the [research report](docs/RESEARCH-REPORT.md) ([PDF](docs/LeadFlow-Research-Report.pdf)). For a short tour of the project (pitch, architecture, design decisions, verified numbers, lessons and work in progress on the `phase-2-research` branch), see the [project guide](docs/PROJECT-GUIDE.md) ([PDF](docs/LeadFlow-Project-Guide.pdf)).

## Product workflow

```mermaid
flowchart LR
    Import[CSV / JSON import] --> Candidate[Candidate lead + company]
    Candidate --> Queue[Persistent job queue]
    Queue --> Qualify[Deterministic ICP qualification]
    Qualify -->|Fail| Stop[Disqualified; run stops]
    Qualify -->|Pass| Enrich[Company enrichment]
    Enrich --> Signals[Market signal detection]
    Signals --> Score[Deterministic multi-factor score]
    Score --> Research[Tool-augmented research synthesis]
    Research --> Draft[Signal-grounded outreach draft]
    Draft --> Review[Human review]
    Review -->|Reject| Rejected[Rejected]
    Review -->|Approve| Approved[Approved]
    Approved -->|SMTP configured| Send[SMTP delivery]
    Approved -->|SMTP unavailable| Manual[Copy or export]
    Send --> Reply[Reply triage]
    Reply --> Memory[Persist response + update lead + rescore]
```

The full pipeline is asynchronous. A lead that fails deterministic ICP checks stops before AI enrichment and research. Drafts enter a review queue; the server refuses delivery unless a draft is approved, and only records it as sent after the SMTP transport accepts it.

## Engineering highlights

- **Dependency-free qualification evaluation:** Tier 1 is a deterministic CI evaluation harness that runs without a database, network, or model key. On the original 20-case baseline it measured 0.22 ms p99 latency (0.2208 ms). The current matcher handles more title, country and label forms; its cold p99 on that baseline is about 0.25–0.45 ms, almost all of it the first call, and warm calls are under 0.05 ms ([REPORT.md](backend/evals/REPORT.md)).
- **More precise ICP matching:** Token-aware industry and role checks replaced substring matching that accepted adjacent verticals and support roles. The baseline dataset has 20 labelled cases, including 5 adversarial cases; the first run's precision improved from 64% to 100%. An extended suite adds 69 cases (22 adversarial): real-world forms such as `Co-Founder`, `Vice President of Finance`, `U.S.A.` and `Computer Software`, and traps such as `Former CFO`, `Product Owner` and `VP Sales, International` (which contains "intern"). Against the matcher as it stood it scored 72.7% precision and 43.2% recall; after the fixes all 89 cases pass and CI fails on any regression. These are regression results for author-labelled datasets, not a production accuracy guarantee.
- **Visible AI degradation:** Model-generated output carries provenance so deterministic fallback output is not mistaken for a successful model response. Model names use environment-overridable aliases with `latest` defaults; exact versions can still be pinned when reproducibility is required.
- **Multi-worker job queue:** Workers claim jobs with `FOR UPDATE SKIP LOCKED`, hold a renewed lease while a job runs, and can record an outcome only while they still hold that lease. A stress test runs real worker processes against Postgres in CI: 200 jobs across 4 processes × 4 slots ran about 13× the single-worker throughput with zero duplicate runs, including a worker joining mid-run and one killed with `SIGKILL` whose jobs were recovered when its leases lapsed. The previous design re-ran 12 in-flight jobs in the same test.
- **Send-before-state-update delivery:** Outreach can be dispatched only after approval. The backend sends through SMTP first and advances the message to `SENT` only after the mail transport accepts it, avoiding a false sent record when delivery setup or submission fails.

## Screenshots

### Lead intelligence

![LeadFlow AI lead intelligence workspace](docs/screenshots/lead-intelligence.png)

### Outreach review

![LeadFlow AI outreach review queue](docs/screenshots/outreach-review.png)

### Reply triage

![LeadFlow AI reply triage](docs/screenshots/reply-triage.png)

### ICP Studio

![LeadFlow AI ICP Studio](docs/screenshots/icp-studio.png)

### Sales analytics

![LeadFlow AI sales analytics dashboard](docs/screenshots/sales-analytics.png)

## Architecture at a glance

```mermaid
flowchart TB
    Browser[React + TypeScript UI\nVite development server] -->|HTTP JSON /api| Express[Express API\nHelmet · CORS · request logging]
    Express --> Routes[LeadFlow routes]
    Routes --> Services[Domain services]
    Services --> Prisma[Prisma client]
    Prisma --> Postgres[(PostgreSQL)]
    Services --> Gemini[Google Gemini API\noptional at runtime; failures surfaced]
    Services --> SMTP[Nodemailer / SMTP\noptional]
    Express --> Worker[Queue worker per API instance\nSKIP LOCKED claims · leases]
    Worker --> Services
    Services --> Trace[Lead memory stage events]
    Trace --> Postgres
```

### Repository map

```text
frontend/
  src/App.tsx                    App shell, sidebar, tab navigation and page selection
  src/pages/                     Lead pipeline, ICP Studio, analytics, review and reply triage
  src/components/                Shared page components and AgentRunTrace
  src/services/api.ts            Typed fetch client and API data shapes
  src/index.css                  Global theme, layout and component styles
  vite.config.ts                 Vite + React + Tailwind integration

backend/
  README.md                      Backend folder and service reference
  src/server.ts                  Express setup, database bootstrap, worker lifecycle and shutdown
  src/http/routes/               HTTP endpoints and request/response orchestration
  src/http/middleware/           Request logging and centralized error handling
  src/modules/                   Domain modules for companies, leads, outreach, jobs, and more
  src/integrations/              Browser and optional storage adapters
  src/db/prisma.ts               Prisma connection lifecycle
  src/config/env.ts              Environment parsing and validation with Zod
  src/shared/                    Shared logger and application errors
  prisma/schema.prisma           PostgreSQL schema, enums and relations
  evals/                          Deterministic and model-assisted evaluation harnesses
  scripts/                        Manual AI/browser diagnostics

docs/                             Incident postmortem and supporting notes
docker-compose.yml                Local PostgreSQL service
sample_leads.csv                  Example import data
```

## Frontend architecture

The frontend is a React 19 single-page application written in TypeScript and served by Vite. `App.tsx` owns the application shell, sidebar collapse state, backend health indicator, and page navigation. Navigation currently uses local React state rather than a URL router, so pages are selected as tabs and do not have independent route URLs.

| UI page | Responsibility |
| --- | --- |
| Lead Intelligence (`LeadPipelinePage`) | Import and search leads, view lead/company details, run pipeline actions and inspect the agent trace |
| Outreach Review (`OutreachReviewPage`) | Review evidence, edit drafts, approve/reject, copy/export, and send approved email |
| Reply Triage (`ReplyTriagePage`) | Submit an inbound response for classification and view the resulting lead update |
| ICP Studio (`IcpSettingsPage`) | Configure active qualification criteria |
| Sales Analytics (`SalesAnalyticsPage`) | View manager funnel, outreach and queue metrics |

`src/services/api.ts` is the shared typed API client. It uses `VITE_API_BASE_URL` or defaults to `http://localhost:4000/api`. Failed network and HTTP requests throw errors for pages to display; they are not silently converted into empty results. Shared UI elements live under `src/components/ui`. `AgentRunTrace` renders stage events and queue-run information from the lead detail response. The global Soft Dark theme and layout rules are in `src/index.css`.

## Backend architecture

The backend is a Node.js 20+ Express service using TypeScript, Prisma, and PostgreSQL. `server.ts` configures Helmet, CORS, JSON parsing, request logging, API routes, 404 handling, and the error handler. During startup it connects to PostgreSQL, ensures a default organization/ICP context exists, and starts the queue worker. Graceful shutdown stops the worker and disconnects Prisma.

Routes validate and shape HTTP input, then delegate domain work to services. The main service boundaries are:

| Service | Responsibility |
| --- | --- |
| `discoveryService` | Parse CSV/imported records and persist company/lead candidates |
| `icpService` | Create, list, activate and update ICP profiles |
| `qualificationService` | Deterministic, explainable ICP checks and qualification status |
| `enrichmentService` | Enrich company profile fields and record provenance/confidence |
| `signalEngine` | Detect and persist company buying signals |
| `scoringService` | Calculate and persist versioned, itemized lead scores |
| `researchAgentService` | Gather profile, signal, history and model-assisted company research; validate dossier output |
| `personalizationService` | Generate an outreach draft and retain generation provenance/fallback details |
| `reviewService` / `emailService` | Enforce approval state and deliver via SMTP |
| `responseAnalysisService` | Classify a submitted reply, update lead state/memory and rescore |
| `analyticsService` | Build lead 360 and manager dashboard data |
| `queueService` | Persist jobs, execute pipeline stages, retry failures and expose queue metrics |
| `leadMemoryService` | Return timeline and agent trace events for a lead |

### Pipeline job and agent trace

`QueueService` runs a `QueueWorker` in each API process, backed by PostgreSQL rather than a separate broker. Several instances can share one queue. A worker claims due `WAITING` jobs with `FOR UPDATE SKIP LOCKED`, runs up to `WORKER_CONCURRENCY` at once, and renews a lease (`lockedBy`, `lockedUntil`) while each runs. When a worker dies its leases lapse and any worker re-queues those jobs; a healthy worker's jobs are never taken. Outcomes are written only by the current lease holder. Delivery is at-least-once. Idempotency keys prevent duplicate active/recently completed work; re-enqueueing a failed or dead-lettered job re-arms it. Failed jobs are retried with bounded exponential backoff and jitter; jobs that exhaust `maxAttempts` move to `DLQ` with the last error recorded.

For `PROCESS_LEAD_PIPELINE`, the worker records a `LeadMemoryItem` before and after each stage (or on failure):

1. ICP qualification (deterministic; a disqualified lead stops here)
2. Company enrichment
3. Market signal detection
4. Lead scoring
5. Research synthesis
6. Outreach drafting

Trace metadata can include run ID, stage status, duration, qualification checks/reasons, score breakdown, tools used, signals, model/fallback provenance, generated message ID, and error details. Lead detail combines these trace events with related queue runs, qualification history, enrichments, signals, score, research dossier, and outreach. Trace writes are best-effort so an observability write failure does not itself fail a pipeline stage.

The research service is tool-augmented synthesis, not an autonomous unbounded ReAct loop. It gathers structured company profile, stored signals, lead/company history, and a model-assisted company profile lookup, then makes a bounded synthesis call. Output is checked against a Zod schema; malformed output or a model error produces a deterministic fallback with a recorded reason. Model aliases are configurable through `GEMINI_FAST_MODEL` and `GEMINI_DEEP_MODEL`.

### Deterministic and model-assisted work

| Deterministic application logic | Model-assisted work |
| --- | --- |
| ICP criteria checks and disqualification reasons | Company enrichment where configured data is missing |
| Versioned scoring formula and factor breakdown | Signal suggestions/detection |
| Queue idempotency, retry and state transitions | Research dossier synthesis |
| Human approval requirement and send-before-commit behavior | Outreach draft generation |
| Reply classification heuristics and persistence | — |

The model is not treated as an authoritative source of truth. Signals and generated company research should be verified by a reviewer; a source URL or model-generated statement is not proof that the event is accurate or current. Missing credentials or AI errors can cause a deterministic fallback in services that support one. The UI and trace expose the fallback provenance instead of treating it as model success.

## Data model

The authoritative schema is [`backend/prisma/schema.prisma`](backend/prisma/schema.prisma). The model is relational, with JSON fields for variable evidence and explanation payloads. Important entity groups:

| Group | Models | Purpose |
| --- | --- | --- |
| Workspace and targeting | `Organization`, `User`, `IcpProfile`, `Campaign` | Workspace context, user/reviewer references, ICP criteria and campaign grouping |
| Prospect intelligence | `Company`, `Lead`, `EnrichmentRecord`, `CompanySignal` | Company/contact facts, provenance-tracked enrichment and market signals |
| Decisions and evidence | `LeadScore`, `ResearchDossier`, `LeadMemoryItem`, `EvidenceSource` | Explainable scoring, research output, longitudinal history and evidence records |
| Outreach and response | `OutreachMessage`, `InboundResponse`, `ChatMessage` | Draft lifecycle, reviewed delivery, response classification and conversation history |
| Execution and audit | `JobQueueItem`, `Workflow`, `ExecutionLog`, `AuditLog` | Queue execution, legacy workflow telemetry and audit records |

Relations cascade where child records belong to a company or lead. Companies are unique by `(orgId, domain)`. Scores and memory preserve historical results; `Lead.leadScore` is also a cached current score used for list ordering. The schema contains organization and user concepts, but the current API has no authentication or authorization middleware and generally operates on a seeded default workspace. Treat this as a single-workspace development application; the schema alone does not provide tenant isolation.

### Outreach delivery state

Outreach states are represented by the `OutreachState` enum: `DRAFT`, `REVIEW`, `APPROVED`, `SENT`, `REJECTED`, and `FAILED`. The review service permits dispatch only for an approved message. Delivery uses Nodemailer over SMTP. State changes to sent only after the mail transport returns acceptance; failed or unconfigured SMTP does not create a phantom sent record. When SMTP is not configured, approved messages can be copied or exported manually.

## HTTP API

The API is mounted under `/api`. `backend/src/http/routes/index.ts` mounts the LeadFlow router both at `/api` and `/api/leadflow` for compatibility, so the paths below also work with the `/leadflow` prefix. Successful responses generally use `{ success: true, data }`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` or `/api/health` | Service health check |
| `POST` | `/api/import/csv` | Parse/import CSV; optionally enqueue newly created leads with `autoProcess` |
| `POST` | `/api/import/json` | Import company/contact objects; optionally enqueue processing |
| `GET`, `POST`, `PUT` | `/api/icp`, `/api/icp/:id` | List/read active ICP, create, update profile |
| `GET` | `/api/leads` | Search/filter leads by status, text and minimum score |
| `GET` | `/api/leads/:id/360` | Lead, score, signals, dossier, history and agent trace |
| `GET` | `/api/leads/:id/timeline` | Lead memory timeline |
| `POST` | `/api/leads/:id/qualify` | Evaluate ICP rules |
| `POST` | `/api/leads/:id/enrich` | Enrich company and detect signals |
| `POST` | `/api/leads/:id/score` | Recalculate lead score |
| `POST` | `/api/leads/:id/research` | Run research synthesis |
| `POST` | `/api/leads/:id/outreach` | Generate outreach draft |
| `POST` | `/api/leads/:id/pipeline` | Enqueue full pipeline job |
| `GET` | `/api/outreach/pending` | List drafts waiting for human review |
| `POST` | `/api/outreach/:id/review-start` | Start the draft's review clock (first open only) |
| `POST` | `/api/outreach/:id/approve` | Save edited draft and approve it; records edit distance against the generated original |
| `POST` | `/api/outreach/:id/reject` | Reject draft with a `reasonCode` (fixed set) and optional `note` |
| `POST` | `/api/companies/:id/evidence/collect` | Crawl the company's site: find pages from its feeds, sitemaps and homepage links, then fetch the homepage and the best 7 pages that are due into the evidence store |
| `GET` | `/api/companies/:id/evidence/targets` | Pages the crawler knows about for the company, best first, with how each was found, its last outcome and next crawl time |
| `POST` | `/api/companies/:id/evidence/news` | Search for news about the company beyond its own site now, and store the articles that are about it |
| `GET` | `/api/analytics/runtime?days=7` | Model calls, tokens and cost (total, by purpose, per run), retried and resumed runs, and the Phase 0 gate: restarts from stage 1, share of calls costed and traced |
| `GET` | `/api/companies/:id/evidence` | Stored evidence pages with source type, publish date and chunk count |
| `GET` | `/api/companies/:id/evidence/search?q=` | Full-text search over the company's evidence chunks, best match first |
| `GET` | `/api/analytics/evidence` | Share of signals that quote a stored page (target 80%), overall and for the last 30 days |
| `GET` | `/api/analytics/review` | Approval rate, unedited-approval rate, edit size, review time and rejection reasons per prompt and model version |
| `POST` | `/api/outreach/:id/dispatch` | Send an approved email over SMTP |
| `POST` | `/api/leads/:id/response` | Classify and persist an inbound response; update and rescore lead |
| `GET` | `/api/analytics/manager` | Manager funnel and outreach analytics |
| `GET` | `/api/analytics/queue` | Queue and worker metrics (from the database, last 24 h) |
| `GET` | `/api/health/model` | Startup model-call result, recent fallback rate and alert state |
| `GET` | `/api/config/status` | Database, Gemini and SMTP configuration status (no secrets) |
| `POST` | `/api/config/smtp/verify` | Verify SMTP configuration |

## Stack and integrations

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, Lucide icons.
- **Backend:** Node.js 20+, TypeScript, Express 4, Zod, Winston.
- **Persistence:** PostgreSQL 16 and Prisma 5.
- **AI:** Google Generative AI SDK for Gemini. Fast/deep model names are environment-overridable. AI-dependent services retain provenance and may use deterministic fallback behavior.
- **Email:** Nodemailer using any compatible SMTP service (Gmail app password, SES, SendGrid, Mailgun, Postmark, or another relay).
- **Browser utilities:** Playwright-based helpers exist under `backend/src/integrations/browser`; they are not a continuously running browser automation platform.
- **Optional storage:** Supabase configuration is for screenshot/log storage; without it screenshots can be stored locally.
- **Queue:** PostgreSQL-backed, with a leased worker in each API instance; instances can be scaled out against one database. No Redis or external queue broker is required. `npm run test:queue` stress-tests it against a disposable database.

## Local development

Requirements: Node.js 20+, Docker with Compose (or an existing PostgreSQL database), and optionally a Gemini API key for model-assisted stages.

```bash
git clone <repository-url>
cd lead-flow
docker compose up -d --wait

cd backend
npm install
cp .env.example .env
# Set DATABASE_URL and, if desired, GEMINI_API_KEY in backend/.env
npx prisma db push
npm run dev
```

In another terminal:

```bash
cd frontend
npm install
npm run dev
```

The frontend defaults to `http://localhost:4000/api` for the backend. Set `VITE_API_BASE_URL` to change it. The Vite app is normally available at `http://localhost:5173`; the backend defaults to port `4000`.

### Environment settings

Backend configuration is parsed in `backend/src/config/env.ts`; the documented template is [`backend/.env.example`](backend/.env.example).

| Variable | Use |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `PORT`, `NODE_ENV` | HTTP port and runtime mode |
| `GEMINI_API_KEY` | Enables Gemini-backed enrichment, signals, research and outreach |
| `GEMINI_FAST_MODEL`, `GEMINI_DEEP_MODEL` | Override model aliases |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | Optional email delivery configuration |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, bucket settings | Optional screenshot/log storage |
| `BROWSER_MODE`, `CHROME_CDP_PORT`, `BROWSER_HEADLESS` | Browser helper configuration (headless by default) |
| `WORKER_CONCURRENCY` | Jobs each API instance runs at once (default `1`) |
| `EVIDENCE_USER_AGENT` | User agent sent when fetching evidence pages (default `LeadFlowEvidenceBot/1.0`); add a contact URL or email |
| `EVIDENCE_RENDER_JS` | Render pages that show almost no text without JavaScript in a headless browser (default `true`; set `false` to turn off) |
| `NEWS_SEARCH_PROVIDER` | Where news about a company beyond its own site comes from: `gemini` (Google Search grounding with your Gemini key, default), `gdelt` (free, no key) or `none` |
| `NEWS_SEARCH_DAILY_LIMIT` | Grounded news searches allowed per day per process (default `100`); stays below the plan's grounding allowance |
| `PIPELINE_RUN_BUDGET_USD` | Most a pipeline job may spend on model calls, across its attempts (default `0.25`; `0` = no cap); past it the run stops |
| `MODEL_PRICES_JSON` | Optional price table override for cost metering (array of `{ model, from, input, output, cachedInput?, searchPer1000?, source }`, USD per million tokens) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_TRACES_EXPORTER` | Export OpenTelemetry traces over OTLP/HTTP, or `console` to print them; spans are recorded either way |
| `ALERT_WEBHOOK_URL` | Optional; model-health alerts are POSTed here as `{"text": ...}` (Slack-compatible). Alerts are always logged |
| `QUEUE_LEASE_MS` | Lease on a running job (default `60000`); a crashed instance's jobs return to the queue within this time |

To enable real email sending, configure all required SMTP values and verify with `POST /api/config/smtp/verify`. Without SMTP, manual copy/export remains available and dispatch fails closed. Check `GET /api/config/status` for non-secret integration status.

## Evaluation and quality checks

Run the evaluation harness with:

```bash
cd backend
npm run evals
```

Tier 1 exercises deterministic ICP qualification as a pure function and requires no database, network, or model key. It runs a frozen 20-case baseline (5 adversarial) and a 69-case extended suite (22 adversarial), and fails if any of them drops below F1 1.0. Tier 2 evaluates generated outreach and requires a database with signal-bearing leads plus a Gemini key; without them it does not re-measure, and the report carries the last real measurement forward with its date. The latest checked-in run is summarized in [`backend/evals/REPORT.md`](backend/evals/REPORT.md): all 89 qualification cases pass, and Tier 2 measured 5 Gemini drafts with 0% fallback, 100% signal grounding and 0% filler. The authored qualification cases are regression coverage, not a measure of production-wide classification quality. Outreach grounding checks lexical overlap with evidence and does not prove that the source claims are true.

The claim verifier has its own evaluation, which needs a Gemini key but no database:

```bash
cd backend
npm run evals:verifier
```

It checks 200 labelled claim–source pairs and writes [`backend/evals/VERIFIER-REPORT.md`](backend/evals/VERIFIER-REPORT.md). Targets are at least 90% agreement with the labels and at most 2% of unsupported or contradicted claims passed as supported. Two runs gave 96.5% and 95.5% agreement, with none passed as supported. The labels are the author's own, so treat the figure as a regression guard until an independent labeller confirms it.

Stress-test the job queue against a disposable PostgreSQL database (its name must contain `test`):

```bash
cd backend
DATABASE_URL=postgresql://<user>@localhost:5432/leadflow_queue_test npx prisma db push
DATABASE_URL=postgresql://<user>@localhost:5432/leadflow_queue_test npm run test:queue
```

It runs real worker processes: a single-worker baseline, 4 processes × 4 slots with one joining mid-run, and the same with injected failures and one worker killed with `SIGKILL`. It fails if any job runs twice (other than after a kill), runs in two places at once, or never completes. CI runs it on every push.

For more on a past silent model outage and the provenance/evaluation fixes, see [`docs/POSTMORTEM-silent-model-outage.md`](docs/POSTMORTEM-silent-model-outage.md).

## Current boundaries

- There is no login or API authentication. Do not expose this development application publicly without adding access control and tenant scoping.
- Each API process runs its own queue worker. Several processes can share one database, but there is no separate worker tier or autoscaling, and a retried pipeline restarts from its first stage rather than resuming.
- Signal detection and the company research lookup are model-assisted; the system does not subscribe to a guaranteed live news feed or independently verify every source.
- LinkedIn automation is not implemented. LinkedIn-channel drafts can be handled manually; automated dispatch supports email over SMTP only.
- Browser automation helpers and legacy workflow/chat schema are present, but are not the primary lead-processing path described above.

## License

[MIT](LICENSE)
