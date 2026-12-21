# LeadFlow AI

LeadFlow turns a company list into researched, qualified prospects and evidence-grounded outreach drafts. Each business defines its own ideal customer profile as rules (LeadFlow ships no built-in targets); code applies those rules to qualify and score every lead. AI drafts the rules from a plain-English description, enriches missing fields, finds signals in stored web pages, researches each company and writes the outreach, with every claim citing a source and checked by a verifier. A person reviews each draft before delivery.

Documentation:

- [ARCHITECTURE.md](ARCHITECTURE.md): the full design (pipeline stages, agent contracts, provenance, queue, limits, lessons and the roadmap).
- [Project overview (PDF)](docs/LeadFlow-Project-Overview.pdf): a designed summary with diagrams.
- [Project guide](docs/PROJECT-GUIDE.md): a short tour (pitch, decisions, numbers, likely questions, demo).
- [Research and architecture plan](docs/leadflow-research-plan/README.md): the dated analysis of 16 December 2026 behind the roadmap.
- [Postmortem: the silent model outage](docs/POSTMORTEM-silent-model-outage.md).

## Product workflow

```mermaid
flowchart LR
    Import[CSV / JSON import] --> Candidate[Candidate lead + company]
    Candidate --> Queue[Persistent job queue]
    Rules[Customer's ICP rules<br/>written or drafted in ICP Studio] -.-> Qualify
    Queue --> Qualify[Qualification against the customer's rules]
    Qualify -->|A rule fails| Stop[Disqualified; run stops]
    Qualify -->|Unknown, cannot enrich| Review1[Needs fit review; a person decides]
    Qualify -->|Qualified, or unknown fields to fill| Enrich[Company enrichment, then re-check]
    Enrich --> Signals[Evidence store + quoted signals]
    Signals --> Score[Score: fit with the rules, signals, engagement]
    Score --> Research[Bounded research worker + brief]
    Research --> Draft[Cited draft + claim verifier]
    Draft --> Review[Human review]
    Review -->|Reject| Rejected[Rejected]
    Review -->|Approve| Approved[Approved]
    Approved -->|SMTP configured| Send[SMTP delivery]
    Approved -->|SMTP unavailable| Manual[Copy or export]
    Send --> Reply[Reply triage]
    Reply --> Memory[Persist response + update lead + rescore]
```

The full pipeline is asynchronous. A lead that fails one of the customer's rules stops before AI enrichment and research; a lead with missing data is enriched and checked again, and waits for a person only if the data is still unknown. Until the customer has saved rules, nothing is qualified: runs are refused with a message pointing to ICP Studio. Drafts enter a review queue; the server refuses delivery unless a draft is approved, and only records it as sent after the SMTP transport accepts it.

## Engineering highlights

- **A profile defined by the customer, not by LeadFlow:** rules are *must have*, *exclude* or *nice to have*, on standard fields or any column of the customer's own CSV, with a choice of what a missing value does. A model can draft the rules from a sentence; a preview shows how they would sort existing leads before saving. Scoring (`v3.0.0`) uses the same rules, so the score and the decision cannot disagree.
- **Claims point at stored sources:** a crawler and news search fill an evidence store; a signal or research fact is accepted only if its quote appears verbatim on a stored page; each draft sentence cites facts, and a verifier model labels every claim. On 200 labelled pairs it agreed 96.5% of the time and passed none of 118 bad claims as supported.
- **Dependency-free matching evaluation:** Tier 1 is a deterministic CI evaluation harness that runs without a database, network, or model key. On the original 20-case baseline it measured 0.22 ms p99 latency (0.2208 ms). The current matcher handles more title, country and label forms; its cold p99 on that baseline is about 0.25–0.45 ms, almost all of it the first call, and warm calls are under 0.05 ms ([REPORT.md](backend/evals/REPORT.md)).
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

### Analytics

![LeadFlow AI analytics dashboard](docs/screenshots/sales-analytics.png)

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
  src/app/                       App shell: router, route paths, navigation, layout (sidebar, topbar)
  src/features/<domain>/         One folder per feature: page + its components (leads, review, replies, icp, analytics)
  src/shared/api/                Typed fetch client (client.ts) and API data shapes (types.ts)
  src/shared/ui/                 Reusable UI pieces (PageHeader)
  src/pages/                     Not-found and route-error pages
  src/styles/index.css           Global theme, layout and component styles
  vite.config.ts                 Vite + React + Tailwind integration

backend/
  README.md                      Backend folder and service reference
  src/server.ts                  Express setup, database bootstrap, worker lifecycle and shutdown
  src/http/routes/               HTTP endpoints and request/response orchestration
  src/http/middleware/           Request logging and centralized error handling
  src/modules/                   Domain modules for companies, leads, outreach, jobs, and more
  src/db/prisma.ts               Prisma connection lifecycle
  src/config/env.ts              Environment parsing and validation with Zod
  src/shared/                    Shared logger and application errors
  prisma/schema.prisma           PostgreSQL schema, enums and relations
  evals/                          Deterministic and model-assisted evaluation harnesses
  scripts/testPipeline.ts         End-to-end pipeline smoke script (npm run smoke)
  models/                         Generated model files (not committed; see ml/)

ml/industry-classifier/          Trains the homepage → industry model that enrichment runs; REPORT.md and WEBSITE-EVAL.md evaluate it
data/                             Real YC company data for imports and training (CSV/JSON not committed)

docs/                             Project overview PDF, project guide, research plan, postmortem, screenshots
docker-compose.yml                Local PostgreSQL service
sample_leads.csv                  Example import data
```

## Frontend architecture

The frontend is a React 19 single-page application written in TypeScript and served by Vite. It is organised by feature: everything a page needs lives in `src/features/<domain>/`, and code used by several features lives in `src/shared/`. Imports use the `@/` alias for `src/` (configured in `vite.config.ts` and `tsconfig.app.json`).

Routing uses React Router (`src/app/router.tsx`). `AppLayout` renders the sidebar, the topbar and the current route; each route sets its title through its `handle`, which drives the breadcrumb and the browser tab title. The URL holds the selection and filters, so every view can be bookmarked, refreshed, and reached with the Back button. Build links with the helpers in `src/app/routes.ts` rather than writing paths by hand.

| Route | Page | Responsibility |
| --- | --- | --- |
| `/` | — | Redirects to `/leads` |
| `/leads/:leadId?` `?status=&q=&tab=` | Lead Intelligence (`features/leads/LeadPipelinePage`) | Search and filter leads (each status tab shows its count), import a CSV, and open a lead: its fit decision, company data, signals, score, research brief and draft, one pipeline stage per tab, plus its run history |
| `/review/:messageId?` | Outreach Review (`features/review/OutreachReviewPage`) | Review evidence, edit drafts, approve/reject, copy/export, and send approved email |
| `/replies/:leadId?` | Reply Triage (`features/replies/ReplyTriagePage`) | Pick a lead (awaiting reply, replied, or all), see the emails sent to them and their replies as a thread, log a new reply for the model to classify, and see the resulting status and score change and the lead's activity |
| `/icp` `?tab=offer` | ICP Studio (`features/icp/IcpSettingsPage`) | Who to target: edit the qualification rules (or draft them from a plain-English description) and see live how many current leads each rule keeps; What you sell: the offer drafts may describe |
| `/analytics` | Analytics (`features/analytics/SalesAnalyticsPage`) | What is waiting on you, the funnel, which ICP rules remove leads, reply outcomes and draft review quality |
| any other path | `pages/NotFoundPage` | Not-found page inside the app shell |

`src/shared/api` is the shared typed API client. It uses `VITE_API_BASE_URL` or defaults to `http://localhost:4000/api`. Failed network and HTTP requests throw errors for pages to display; they are not silently converted into empty results. The sidebar polls `/api/health` and the model configuration status through `app/useServerHealth.ts`. `AgentRunTrace` (`features/leads/components/run-trace/`) renders stage events and queue-run information from the lead detail response. The global Soft Dark theme and layout rules are in `src/styles/index.css`.

## Backend architecture

The backend is a Node.js 20+ Express service using TypeScript, Prisma, and PostgreSQL. `server.ts` configures Helmet, CORS, JSON parsing, request logging, API routes, 404 handling, and the error handler. During startup it connects to PostgreSQL, ensures a default organization and an (empty) ICP exist, upgrades any ICP still using the old fixed fields, and starts the queue worker. Graceful shutdown stops the worker and disconnects Prisma.

Routes validate and shape HTTP input, then delegate domain work to services. The main service boundaries are:

| Service | Responsibility |
| --- | --- |
| `discoveryService` | Parse CSV/imported records and persist company/lead candidates |
| `icpService` / `criteriaAssistant` | ICP profiles and their rules; the not-configured guard; drafting rules from a description; previewing rules on existing leads |
| `icpCriteria` / `qualificationService` | Apply the customer's rules (pure); qualification status, enrich-then-recheck, and a person's fit decision |
| `enrichmentService` | Enrich company profile fields and record provenance/confidence; a missing industry comes from the trained industry classifier on the homepage when it is confident |
| `evidenceService` | Crawl company sites, search news, store pages and passages, hybrid search |
| `signalEngine` | Detect buying signals that quote stored pages |
| `scoringService` | Score fit with the customer's rules, signals and engagement (`v3.0.0`), itemised per rule |
| `researchWorker` / `researchAgentService` | A bounded research loop over stored and searched pages, then the research brief |
| `personalizationService` / `claimVerifierService` | Write a cited outreach draft and judge each claim against its sources |
| `reviewService` / `emailService` | Enforce approval state and deliver via SMTP |
| `responseAnalysisService` | Classify a submitted reply, update lead state/memory and rescore |
| `analyticsService` | Build lead 360 and manager dashboard data |
| `queueService` | Persist jobs, execute pipeline stages, retry failures and expose queue metrics |
| `leadMemoryService` | Return timeline and agent trace events for a lead |

### Pipeline job and agent trace

`QueueService` runs a `QueueWorker` in each API process, backed by PostgreSQL rather than a separate broker. Several instances can share one queue. A worker claims due `WAITING` jobs with `FOR UPDATE SKIP LOCKED`, runs up to `WORKER_CONCURRENCY` at once, and renews a lease (`lockedBy`, `lockedUntil`) while each runs. When a worker dies its leases lapse and any worker re-queues those jobs; a healthy worker's jobs are never taken. Outcomes are written only by the current lease holder. Delivery is at-least-once. Idempotency keys prevent duplicate active/recently completed work; re-enqueueing a failed or dead-lettered job re-arms it. Failed jobs are retried with bounded exponential backoff and jitter; jobs that exhaust `maxAttempts` move to `DLQ` with the last error recorded.

For `PROCESS_LEAD_PIPELINE`, the worker records a `LeadMemoryItem` before and after each stage (or on failure):

1. ICP qualification against the customer's rules (deterministic; a lead that is not a fit, or that needs a person's fit decision, stops here)
2. Company enrichment, then a re-check if qualification was waiting on the data
3. Evidence and signal detection
4. Lead scoring
5. Research worker and brief
6. Outreach drafting and claim verification

Trace metadata can include run ID, stage status, duration, qualification checks/reasons, score breakdown, tools used, signals, model/fallback provenance, generated message ID, and error details. Lead detail combines these trace events with related queue runs, qualification history, enrichments, signals, score, research dossier, and outreach. Trace writes are best-effort so an observability write failure does not itself fail a pipeline stage.

Research is a bounded loop whose steps code chooses: hybrid search over stored passages, one tool-less model read per checklist fact (quotes checked verbatim in code), an assessment of what is still missing, and a grounded web search for the gaps; the step budget grows with the lead's score. What it cannot confirm is reported as a gap. A brief is then written from the verified facts and checked against a Zod schema; malformed output produces a deterministic fallback with a recorded reason. Model aliases are configurable through `GEMINI_FAST_MODEL` and `GEMINI_DEEP_MODEL`.

### Deterministic and model-assisted work

| Deterministic application logic | Model-assisted work |
| --- | --- |
| Applying the customer's ICP rules, with a reason per rule | Drafting ICP rules from a description (reviewed before saving) |
| Versioned scoring formula and per-rule breakdown | Company enrichment where data is missing |
| Verbatim quote checks for signals and research facts | Signal detection from stored passages |
| The research worker's steps and budget | Reading passages; writing the research brief |
| Queue idempotency, retry, resume and state transitions | Outreach draft generation with citations |
| Human approval requirement and send-before-commit behavior | Judging each claim against its sources |
| Reply classification heuristics and persistence | — |

The model is not treated as an authoritative source of truth. Signals and generated company research should be verified by a reviewer; a source URL or model-generated statement is not proof that the event is accurate or current. Missing credentials or AI errors can cause a deterministic fallback in services that support one. The UI and trace expose the fallback provenance instead of treating it as model success.

## Data model

The authoritative schema is [`backend/prisma/schema.prisma`](backend/prisma/schema.prisma). The model is relational, with JSON fields for variable evidence and explanation payloads. Important entity groups:

| Group | Models | Purpose |
| --- | --- | --- |
| Workspace and targeting | `Organization`, `User`, `IcpProfile` | Workspace context (the seller's offer is in `Organization.settings.sellerProfile`), reviewer references, and the customer's ICP rules (`IcpProfile.criteria`) |
| Prospect intelligence | `Company`, `Lead`, `EnrichmentRecord`, `CompanySignal` | Company/contact facts, provenance-tracked enrichment and market signals |
| Decisions and evidence | `LeadScore`, `ResearchDossier`, `LeadMemoryItem`, `EvidenceDocument`, `EvidenceChunk`, `CrawlTarget` | Explainable scoring, research output, history and trace, stored pages and passages with embeddings, crawl state |
| Outreach and response | `OutreachMessage`, `InboundResponse`, `ChatMessage` | Draft lifecycle, reviewed delivery, response classification and conversation history |
| Execution and audit | `JobQueueItem`, `StepJournal`, `ModelCall`, `AuditLog` | Queue execution, per-stage journal for resume, the cost ledger, audit records (`Campaign`, `Workflow`, `ExecutionLog`, `ChatMessage` and `EvidenceSource` remain from earlier versions, unused) |

Relations cascade where child records belong to a company or lead. Companies are unique by `(orgId, domain)`. Scores and memory preserve historical results; `Lead.leadScore` is also a cached current score used for list ordering. The schema contains organization and user concepts, but the current API has no authentication or authorization middleware and generally operates on a seeded default workspace. Treat this as a single-workspace development application; the schema alone does not provide tenant isolation.

### Outreach delivery state

Outreach states are represented by the `OutreachState` enum: `DRAFT`, `REVIEW`, `APPROVED`, `SENT`, `REJECTED`, and `FAILED`. The review service permits dispatch only for an approved message. Delivery uses Nodemailer over SMTP. State changes to sent only after the mail transport returns acceptance; failed or unconfigured SMTP does not create a phantom sent record. When SMTP is not configured, approved messages can be copied or exported manually.

## HTTP API

The API is mounted under `/api`. `backend/src/http/routes/index.ts` mounts the LeadFlow router both at `/api` and `/api/leadflow` for compatibility, so the paths below also work with the `/leadflow` prefix. Successful responses generally use `{ success: true, data }`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` or `/api/health` | Service health check |
| `POST` | `/api/import/csv` | Parse/import CSV, keeping extra columns for custom rules; with `autoProcess`, enqueue new leads (only once the ICP has rules; otherwise a notice is returned) |
| `POST` | `/api/import/json` | Import company/contact objects; optionally enqueue processing |
| `GET`, `POST`, `PUT` | `/api/icp`, `/api/icp/:id` | Read the active ICP with its rules, whether it is configured and the custom CSV columns available; create; update (rules validated) |
| `POST` | `/api/icp/criteria/draft` | Draft rules from a plain-English description (validated, not saved) |
| `POST` | `/api/icp/criteria/preview` | Run unsaved rules against existing leads: counts and examples |
| `POST` | `/api/leads/:id/fit-decision` | Record a person's fit decision (`QUALIFIED`, `DISQUALIFIED`, or `CLEAR` to undo) with an optional note |
| `GET` | `/api/leads` | Search/filter leads by status, text and minimum score |
| `GET` | `/api/leads/:id/360` | Lead, score, signals, dossier, history and agent trace |
| `GET` | `/api/leads/:id/timeline` | Lead memory timeline |
| `POST` | `/api/leads/:id/qualify` | Apply the customer's ICP rules |
| `POST` | `/api/leads/:id/enrich` | Enrich company and detect signals |
| `POST` | `/api/leads/:id/score` | Recalculate lead score |
| `POST` | `/api/leads/:id/research` | Run research synthesis |
| `POST` | `/api/leads/:id/outreach` | Generate outreach draft |
| `POST` | `/api/leads/:id/pipeline` | Enqueue full pipeline job (`409 ICP_NOT_CONFIGURED` until the ICP has rules) |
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

- **Frontend:** React 19, React Router 7, TypeScript, Vite, Tailwind CSS v4, Lucide icons.
- **Backend:** Node.js 20+, TypeScript, Express 4, Zod, Winston.
- **Persistence:** PostgreSQL 16 and Prisma 5.
- **AI:** Google Generative AI SDK for Gemini. Fast/deep model names are environment-overridable. AI-dependent services retain provenance and may use deterministic fallback behavior.
- **Email:** Nodemailer using any compatible SMTP service (Gmail app password, SES, SendGrid, Mailgun, Postmark, or another relay).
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

Tier 1 exercises the deterministic industry, country, role and size matchers that ICP rules use, and requires no database, network, or model key; a unit test runs the same 89 cases written as customer rules and requires identical answers. It runs a frozen 20-case baseline (5 adversarial) and a 69-case extended suite (22 adversarial), and fails if any of them drops below F1 1.0. Tier 2 evaluates generated outreach and requires a database with signal-bearing leads plus a Gemini key; without them it does not re-measure, and the report carries the last real measurement forward with its date. The latest checked-in run is summarized in [`backend/evals/REPORT.md`](backend/evals/REPORT.md): all 89 qualification cases pass, and Tier 2 measured 5 Gemini drafts with 0% fallback, 100% signal grounding and 0% filler. The authored qualification cases are regression coverage, not a measure of production-wide classification quality. Outreach grounding checks lexical overlap with evidence and does not prove that the source claims are true.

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
- Each API process runs its own queue worker. Several processes can share one database, but there is no separate worker tier or autoscaling. A retried pipeline resumes at the stage that failed.
- A quote proves a page says something, not that the page is right. Enrichment, and signals for companies without usable pages, come from model memory and are labelled unverified.
- ICP rules can only use fields LeadFlow holds; a must-have on a field enrichment cannot fill sends the lead to a person. One active ICP per workspace.
- LinkedIn automation is not implemented. LinkedIn-channel drafts can be handled manually; automated dispatch supports email over SMTP only.
- Browser automation helpers and legacy workflow/chat schema are present, but are not the primary lead-processing path described above.

## License

[MIT](LICENSE)
