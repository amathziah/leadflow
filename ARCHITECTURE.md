# LeadFlow AI — Agentic Architecture

**Version:** 6.0 · **Updated:** 26 December 2026 · **Applies to:** the version 2 pipeline ([docs/agentic-architecture.svg](docs/agentic-architecture.svg)).

This is LeadFlow's single design document: how the agentic system is built today, how to run and extend it, what it cannot yet do, what went wrong along the way, and the target architecture it is moving towards. Where an earlier design and the code differ, this document follows the code. The root [README](README.md) is only a short introduction that points here.

**Contents**

| Part | Sections |
| :--- | :--- |
| How it works today | [1 What LeadFlow is](#1-what-leadflow-is) · [2 System overview](#2-system-overview) · [3 The lead pipeline](#3-the-lead-pipeline) · [4 Agent stages](#4-agent-stages-in-detail) · [5 Evidence and provenance](#5-evidence-and-provenance) · [6 Human review and delivery](#6-human-review-and-delivery) · [7 Queue and reliability](#7-queue-and-reliability) · [8 Data model](#8-data-model) · [9 Observability](#9-observability) · [10 Evaluation](#10-evaluation) |
| Limits and history | [11 Boundaries and known limits](#11-boundaries-and-known-limits) · [12 Lessons and audit history](#12-lessons-and-audit-history) · [13 Open questions and next steps](#13-open-questions-and-next-steps) |
| Where it is going | [14 Target architecture](#14-target-architecture-proposed): an autonomous, multi-step agent that earns its autonomy, with the phases that lead there ([14.15](#1415-migration-path-from-today)) |
| Reference | [A HTTP API](#appendix-a-http-api) · [B Configuration](#appendix-b-configuration) · [C Running it locally](#appendix-c-running-it-locally) · [D Test data and the industry model](#appendix-d-test-data-and-the-industry-model) |

---

## 1. What LeadFlow is

LeadFlow turns a list of companies and contacts into qualified, scored prospects, each with evidence gathered from the web, a research brief and a fact-checked outreach draft, and it puts every draft in front of a person before anything is sent.

It is built around one rule:

> **Use code for every decision that can be computed and audited. Use the model only for open-ended text work, make it cite stored sources, check what it wrote, record when it was used, and never let it act on its own.**

| Deterministic (application code) | Model-assisted (Gemini) |
| :--- | :--- |
| ICP qualification against the customer's own rules (qualified, needs a person, or not a fit; a reason per rule and the rules version used) | Turning a plain-English customer description into draft ICP rules, which a person reviews and saves |
| Lead scoring from the same rules (versioned formula, itemised), and the route after it: research or park | Estimating missing company fields (a missing industry comes first from a small trained classifier that runs in code on the homepage; see [4.1](#41-enrichment-classifier-and-model)) |
| Which pages to crawl, when, and whether a page is usable | Finding signals in stored pages, each with a quote |
| Whether a signal's or research fact's quote appears in its page (verbatim check) | Proposing news articles (Google Search grounding) |
| Whether a news article is about the company | Reading passages for one research fact at a time (no tools), then writing the research brief |
| Rules that can only lower a claim's verdict (uncited, invented number), and the claim gate that decides what happens to a draft | Writing the outreach draft, sentence by sentence, with citations; one rewrite when claims fail |
| Pipeline order, the research worker's steps, retries, waiting out outages, idempotency | Judging each draft claim, and each sentence a reviewer changed, against the sources (a different model from the writer) |
| Review and send state machine, the do-not-contact list, daily limits; reply rules, opt-outs and bounces | Reading a reply the rules cannot place; below 0.8 confidence a person decides |

### What "agentic" means here

LeadFlow is an **orchestrated pipeline of agents**, not an autonomous agent:

- **The orchestrator decides the order.** A queue worker runs six stages in a fixed sequence. The model never chooses the next step. Inside stage 5 the research worker loops, but code picks every step and the step budget; the model only reads passages. The model's one tool is web search (Google Search grounding), which proposes URLs that code then fetches and checks.
- **Each stage is an agent with a contract.** It reads stored state, does one job (by rule or by model calls whose output code checks), writes its result with provenance, and records a trace event.
- **A bad answer falls back; an outage waits.** If a model's output does not parse or validate, the stage produces a deterministic result (or, for a draft, a template that is held and cannot be approved as it stands) and records `generatedBy: "fallback"` with the reason. If the model or network is *unavailable*, a queued run does not fall back at all: it stops and is retried later, so template output is never presented as research ([section 7](#7-queue-and-reliability)).
- **A human holds the only side effect that matters.** Nothing reaches a prospect without a person approving it and pressing send.

This is a deliberate starting point, not the end state. [Section 14](#14-target-architecture-proposed) describes how LeadFlow becomes a goal-driven autonomous agent that plans and runs multi-step campaigns, with autonomy granted per action class only after measured gates are met.

### Design principles

The project's central property is that **it cannot quietly pretend to work.** Each principle below is enforced in code, not just stated.

| Principle | How the code enforces it |
| :--- | :--- |
| **Degradation is visible, not swallowed.** A fallback is correct; a fallback that looks like success is a bug. | Every model stage returns `generatedBy` and `fallbackReason`, stored and shown in the run trace; an alert fires when the fallback share rises ([section 9](#9-observability)). |
| **An outage is not an answer.** | Queued runs defer on network errors, `429` and `5xx` instead of finishing on templates ([section 7](#7-queue-and-reliability)). |
| **Claims point at sources.** | Signals must quote a stored page, checked verbatim in code; draft sentences cite the facts they use; a separate model judges each claim, and a draft with an unsupported claim cannot be approved ([section 5](#5-evidence-and-provenance)). |
| **Decisions are computed, not generated.** | Qualification, scoring, parking and the claim gate are code with recorded reasons ([4.2](#42-icp-qualification-customer-rules-no-model), [4.4](#44-score-and-route-rules-formula-v400), [4.6](#46-draft-and-claim-gate-prompt-outreach-v5-verifier-verifier-v2)). |
| **Fail closed on real-world actions.** | Email is marked `SENT` only after SMTP accepts it; nothing goes to an address on the do-not-contact list; a send whose outcome is unknown is never repeated without a person checking ([section 6](#6-human-review-and-delivery)). |
| **No invented numbers.** | Rates with no denominator are `null`, unknown data scores 0, score reasons quote their evidence, and a number in a claim that its sources do not contain makes the claim unsupported. |
| **Every metric must be able to fail.** | Evaluation suites contain cases built to fail, report model output separately from fallback output, and fail CI on regression; a new verifier or outreach prompt or model fails CI until its evaluation is accepted ([section 10](#10-evaluation)). |
| **Say what is unverified.** | Estimated fields are labelled as such and can never stop a lead by themselves; a signal is stored only when its quote is found in a stored page. |
| **Be a polite, safe crawler.** | `robots.txt`, rate limits, conditional requests, backoff on `429`/`503`, and address checks on every URL and redirect hop ([5.2](#52-the-website-crawler)). |

---

## 2. System overview

```mermaid
flowchart LR
    UI["React UI<br/>(frontend/)"] -->|REST /api| API["Express API<br/>http/routes"]
    API --> Services["Domain modules<br/>src/modules/*"]
    API -->|enqueue| Queue[("job_queue_items")]
    Worker["Queue worker<br/>(same process)"] -->|claim, lease| Queue
    Worker --> Services
    Services --> DB[("PostgreSQL<br/>via Prisma")]
    Services -->|text, signals, verdicts| Gemini["Gemini API"]
    Services -->|news search| Grounding["Google Search grounding<br/>(via Gemini)"]
    Services -->|polite fetch| Web["Company sites<br/>news outlets"]
    Services -->|pages that need JS| Chromium["Headless Chromium<br/>(locked down)"]
    Services -->|send| SMTP["SMTP servers"]
    Services -->|read replies and bounces| IMAP["IMAP inboxes"]
```

- **One process type.** Each Node process serves HTTP, runs a queue worker, and every 5 minutes reads the connected inboxes and sends parked leads whose re-check is due back to the queue (`jobs/maintenance.ts`). The queue lives in PostgreSQL, so jobs survive restarts and several processes can share it.
- **External services.** Gemini writes text and judges claims; Google Search grounding (through the same key) proposes news articles; the evidence fetcher reads company sites and news outlets; a headless browser renders the few pages that need JavaScript. Without `GEMINI_API_KEY` every model stage uses its fallback. Without SMTP, approved drafts can be copied out, and dispatch refuses instead of pretending to send.
- **No authentication.** A default organisation and user are created at startup, with an ideal customer profile that has **no rules**: LeadFlow ships no target industries, countries, roles or company sizes. Until the customer saves rules, the API refuses to start a pipeline run (`409 ICP_NOT_CONFIGURED`) and imports are stored without being processed. See [section 11](#11-boundaries-and-known-limits).

| Layer | Location | Responsibility |
| :--- | :--- | :--- |
| HTTP | `src/http/` | Parse requests, call services, return `{ success, data }` |
| Domain modules | `src/modules/` | companies (import, enrichment, signals), evidence (crawler, news, store, retrieval), icp (profiles, rule drafting), leads (rule evaluation, qualification, scoring, routing), research (worker, brief), outreach (drafts, verifier, claim gate, review, do-not-contact, sending), inbox (IMAP), replies, outcomes (outcome log, tuning), jobs (queue), runtime (model gateway, journal, cost, embeddings), analytics |
| Shared | `src/shared/` | Logging; outage detection for queued runs (`dependencyErrors.ts`) |
| Data | `prisma/schema.prisma` | Tables, enums, relations |
| Evaluation | `evals/`, `tests/` | Unit tests, the queue stress test, the qualification, outreach, verifier and industry-classifier evaluations |

### 2.1 Repository map

```text
frontend/                        React 19 + TypeScript single-page app (Vite, Tailwind 4, React Router 7)
  src/app/                       Router, route paths and URL helpers (routes.ts), navigation, layout (sidebar, topbar),
                                 not-found and route-error pages (errors/)
  src/features/<domain>/         One folder per page with its components: leads, review, replies, contacts,
                                 icp, quality, email, analytics
  src/shared/api/                Typed fetch client (client.ts) and API data shapes (types.ts)
  src/shared/ui/                 Shared UI pieces (PageHeader)
  src/styles/                    Global theme (index.css) and the shared list-and-detail workspace layout (workspace.css)

backend/                         Node.js 20 + TypeScript, Express, Prisma, PostgreSQL
  src/server.ts                  Express setup, database bootstrap, worker start and graceful shutdown
  src/http/routes/               HTTP endpoints: parse, call a service, return { success, data }
  src/modules/                   Domain modules (layer table above)
  src/config/env.ts              Environment parsing and validation (Zod)
  prisma/schema.prisma           Tables, enums and relations
  evals/                         Evaluation suites and their reports (section 10)
  scripts/testPipeline.ts        End-to-end smoke run (npm run smoke)
  tests/unit/, tests/queue/      Unit tests and the queue stress test
  models/                        Generated model files (not committed; appendix D)

ml/industry-classifier/          Training, benchmark and Kaggle scripts for the industry classifier; reports;
                                 requirements.txt
data/                            sample-leads.csv (a small fictional CSV to try the import); the real YC data
                                 lives here too but is not committed (appendix D)
.github/workflows/ci.yml         CI: backend typecheck, unit tests and evaluations; queue stress test; frontend typecheck and build
docker-compose.yml               Local PostgreSQL
```

**Reading the code, in order:** `server.ts` (startup) → `http/routes/leadflowRoutes.ts` (how requests reach modules) → `leads/icpCriteria.ts` and `leads/qualificationService.ts` (the customer's rules) → `jobs/queueService.ts` (the pipeline and its trace) → `leads/scoringService.ts`, `research/researchWorker.ts`, `outreach/personalizationService.ts`, `outreach/claimVerifier.ts` and `outreach/claimGate.ts` (scoring and the model stages) → `outreach/reviewService.ts`, `outreach/emailService.ts`, `inbox/inboxService.ts`, `replies/responseAnalysisService.ts` (approval, delivery, replies) → `outcomes/` (what happened, and what it suggests) → `prisma/schema.prisma`.

### 2.2 The frontend

The UI is organised by feature: everything a page needs lives in `src/features/<domain>/`, and code used by several features in `src/shared/`. Imports use the `@/` alias for `src/`. Routing uses React Router (`src/app/router.tsx`): `AppLayout` renders the sidebar, the topbar and the current route, and each route's `handle.title` sets the breadcrumb and the browser tab title. **The URL holds the selection, filters and tabs**, so every view can be bookmarked, refreshed and reached with the Back button; links are built with the helpers in `src/app/routes.ts`.

| Route | Page | What a person does there |
| :--- | :--- | :--- |
| `/` | — | Redirects to `/leads` |
| `/leads/:leadId?` `?status=&q=&tab=` | Lead intelligence (`features/leads`) | Search and filter leads by status (each tab shows its count), import a CSV, open a lead: fit decision or a corrected field, company data, signals, score, research brief and draft, one pipeline stage per tab, plus its run history; park a lead, bring a parked one back, add a fact with its source |
| `/review/:messageId?` | Outreach review (`features/review`) | Best leads first: check each claim's sources and verdict, edit (changed sentences are checked again), add a missing fact, approve or reject with a reason, send approved email, and answer whether an unclear send went out |
| `/replies/:leadId?` | Reply triage (`features/replies`) | Replies waiting for a person to say what they mean; leads awaiting a reply or that replied; the emails and replies as a thread, with who or what decided each; check inboxes now, or log a reply by hand |
| `/do-not-contact` | Do not contact (`features/contacts`) | See, add and remove addresses and whole domains, one or many at a time |
| `/icp` `?tab=offer` | ICP Studio (`features/icp`) | *Who to target*: the qualification rules (written by hand or drafted from a sentence) with their version, a live count of how many current leads each rule keeps, and the score below which leads are parked; *What you sell*: the offer drafts may describe |
| `/quality` | Quality (`features/quality`) | Check a sample of stopped leads; quality figures (false claims, wrong stops, edits, replies, cost per lead); approve or ignore suggested score weights and cutoff |
| `/analytics` | Analytics (`features/analytics`) | What is waiting on you, headline numbers, the funnel, which ICP rules remove leads, reply outcomes and draft review quality |
| `/email` | Email accounts (`features/email`) | Connect, test and remove the mailboxes approved email is sent from and replies are read from; set each one's daily limit; choose the default |
| any other path | Not found | Inside the app shell |

The typed client in `src/shared/api` uses `VITE_API_BASE_URL` (default `http://localhost:4000/api`). Failed requests throw for the page to show; they are never turned into empty results, for the same reason the backend never hides a fallback. The sidebar polls `/api/health` and the model configuration status.

---

## 3. The lead pipeline

The whole system on one page, with what each part does: [docs/agentic-architecture.svg](docs/agentic-architecture.svg).

A lead enters through import (`POST /import/csv` or `/import/json`) or is re-run from the UI (`POST /leads/:id/pipeline`). Import merges duplicates into the existing lead and drops rows whose address or company domain is on the **do-not-contact list**. Only new leads are queued: one `PROCESS_LEAD_PIPELINE` job each. If the ICP has no rules yet, nothing is queued: a re-run answers `409 ICP_NOT_CONFIGURED`, and an import stores the leads and says they will be processed once rules are saved. The worker runs the stages in order (`QueueService.executeJobLogic`), with dependencies required: an outage stops the run for a later retry instead of letting a stage fall back.

```mermaid
flowchart TD
    Import["Import<br/>duplicates merged,<br/>do-not-contact dropped"] --> Job[["PROCESS_LEAD_PIPELINE job"]]
    Job --> S1["1 · Enrichment<br/>skipped when imported data<br/>already rules the lead out"]
    S1 --> S2{"2 · ICP qualification<br/>the customer's rules, once"}
    S2 -- "fails on known data" --> Disq["DISQUALIFIED<br/>1 in 10 sampled for a person"]
    S2 -- "fails on an estimate,<br/>or a must-have is unknown" --> FR["FIT_REVIEW<br/>a person decides or<br/>corrects the field"]
    FR -- "it fits,<br/>or field corrected" --> S1
    S2 -- qualified --> S3["3 · Evidence and signals<br/>crawl site + news search,<br/>quotes checked in code"]
    S3 --> S4{"4 · Score and route<br/>formula v4.0.0"}
    S4 -- "below the cutoff" --> Parked["PARKED<br/>re-checked after 14 days"]
    Parked -.-> S3
    S4 -- "at or above it" --> S5["5 · Research<br/>bounded worker + brief"]
    S5 --> S6{"6 · Draft and claim gate<br/>cited sentences, verifier,<br/>one rewrite"}
    S6 -- "no confirmed fact" --> Facts["NEEDS_FACTS<br/>a person adds one or parks it"]
    Facts -.-> S6
    S6 --> Human{"Human review<br/>edits are checked again"}
    Human -- reject --> Rejected["Draft: REJECTED"]
    Human -- approve --> Send{"Send<br/>do-not-contact, daily limit"}
    Send -- "SMTP accepts" --> Sent["Draft: SENT<br/>Lead: OUTREACH_SENT"]
    Send -- "connection lost" --> Unclear["A person checks<br/>the Sent folder"]
    Sent --> Reply["Reply or bounce<br/>read over IMAP"] --> Triage["Rules, then model,<br/>then a person"]
    Triage --> Log[("Outcome log")]
    Human --> Log
    Log --> Tune["Suggested weights and cutoff<br/>a person approves"]
    Job -. "model or network down" .-> Defer["Waits 1, 2, 4 … 30 min<br/>for as long as it lasts"]
    Defer -.-> Job
```

### Stage contracts

| # | Stage | Service | Kind | Reads | Writes | If it fails or degrades |
| :-- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Enrichment | `EnrichmentService.enrichCompany` | Industry classifier, then model | Company | Missing fields; `enrichment_records` with a source and confidence for every value, imported ones included | Imported data already fails a rule: nothing is spent. Bad answer: keep imported data. Outage: wait |
| 2 | ICP qualification | `QualificationService.evaluateLead` | Rules | Company, lead (including custom CSV columns), which values are estimates, the ICP rules, any decision a person recorded | Lead + company status (`QUALIFIED`, `FIT_REVIEW` or `DISQUALIFIED`), a result per rule, the rules version; for 1 in 10 stops, a `stop_checks` row | `FIT_REVIEW` and `DISQUALIFIED` end the run. Throws → job retries |
| 3 | Evidence and signals | `SignalEngine.detectSignalsWithProvenance` | Fetch + model + code checks | Stored pages (refreshed if over 7 days old), news | `evidence_*`, `crawl_targets`, `company_signals` | No usable pages: no signals, with the reason. Bad answer: no signals. Outage: wait |
| 4 | Score and route | `ScoringService.scoreLead`, `leads/routing.ts` | Rules | Company, fresh signals, lead, the ICP rules and cutoff, approved weights | `lead_scores`, `Lead.leadScore`; below the cutoff, `PARKED` and a re-check date | Throws → job retries |
| 5 | Research | `ResearchAgentService.runResearch` (worker: `researchWorker.ts`) | Bounded code-driven loop + quarantined model reads + one brief call | Stored passages (hybrid search), grounded web search for gaps, profile, signals, history | `research_dossiers` with verified facts, the gaps and every step | Unconfirmed facts are gaps, never guessed. Bad brief: only what is on record and confirmed. Budget spent: facts kept, draft skipped. Outage: wait |
| 6 | Draft and claim gate | `PersonalizationService.generateOutreach`, `claimGate.ts` | Writer model + verifier model + rules | Facts (evidenced signals, facts a person added, record data, brief) | `outreach_messages` (DRAFT) with citations, verdicts, removed claims and any reason it is held | No confirmed fact: `NEEDS_FACTS`, no draft. Claims that fail twice are removed. Nothing left, unchecked claims or a template: held. Outage: wait |

**Where a run can end.** Every exit has a status, a reason and a next step:

| Exit | When | What happens next |
| :--- | :--- | :--- |
| Do not contact | The address or company domain is on the list when a run starts, or is added during it | The lead is closed and its unsent drafts retired. No override: a person must first take the entry off the list |
| Stopped (`DISQUALIFIED`) | A rule fails on imported or confirmed data | Rule and value recorded. A random 10% go to a person on the Quality page; a wrong stop marks the lead as a fit and starts it again |
| Fit review (`FIT_REVIEW`) | A rule fails on an *estimated* value, or a must-have has no value | A person says it fits or not, or corrects the field. A corrected value counts as known; the run then starts again, keeps what is already filled, and goes on or stops |
| Parked (`PARKED`) | Score below the ICP's cutoff (default 40; 0 turns it off) | No research, draft or cost. Back to stage 3 after 14 days, or at once when a person asks |
| Not enough facts (`NEEDS_FACTS`) | No fact quoted from a fresh page or added by a person | A person adds a fact with its source and asks for the draft (stage 6), or parks the lead |
| Budget spent | The run reaches its cost limit | Facts are kept and the draft is skipped; a person can ask for the draft in a new run |
| Outage | A model or network service is down | The job waits and retries for as long as it lasts; people are alerted after 24 hours |

A run can begin at stage 1, at stage 3 (a parked lead) or at stage 6 (a draft asked for after adding a fact). A stage that falls back on a bad answer still **completes**, with the fallback recorded; one that **throws** is retried ([section 7](#7-queue-and-reliability)). Every stage writes `RUNNING` and `COMPLETED`/`FAILED` trace events, shown in the lead panel as a six-step strip.

---

## 4. Agent stages in detail

### 4.1 Enrichment (classifier and model)

Asks the model for industry, headcount, country, technologies, funding stage and total raised, **only for fields that are empty**. Imported values are never overwritten. Each filled field is stored in `enrichment_records` with its confidence and the source `Model estimate (<model>, no live web lookup)`. The model is called without a search tool, so these values are estimates, labelled as such. What was imported is recorded there too (`Imported data`), and so is a value a person corrected (`Confirmed by a person`), so stage 2 can tell what is known from what is estimated. **Enrichment is skipped when imported data alone already rules the lead out**: no model call is spent on a lead that cannot qualify.

**A missing industry is read from the company's own homepage first** (`companies/industryFromWebsite.ts`), alongside the model call. A small trained classifier (TF-IDF over words and word pairs, then logistic regression; trained on 4,851 YC company descriptions by `ml/industry-classifier/train.py` and run in TypeScript by `companies/industryClassifier.ts`, with no model call) reads the page's title, meta description and first 1,500 characters. It uses the stored homepage if the crawl already has one; otherwise it fetches the page with the evidence fetcher (so `robots.txt` and the address checks apply) and stores it, so the crawl later finds it unchanged. **Below 0.6 confidence it answers unknown** and the model's estimate is used as before; a confident answer becomes the industry, recorded with the source `Industry classifier (<homepage URL>)` and the classifier's confidence. The classifier answers with YC's eight industries; its class "B2B" is stored as "B2B SaaS", so rules written as "SaaS" or "B2B" match it. Without the generated model file (appendix D) the step returns nothing and enrichment behaves as before.

| Measured on | Result |
| :--- | :--- |
| 1,213 held-out YC descriptions | 79.8% accurate (right answer in the top two: 93.4%); at confidence ≥ 0.6 it answers 70% and is right 88.9% of the time |
| 210 live homepages of companies no model trained on | 79.0% (95% interval 73–85%); answering its 70% most confident pages, 89.8% |

**Why TF-IDF, and not something newer.** On the same 210 homepages it was compared with BGE-small and BGE-base sentence embeddings plus logistic regression, a ModernBERT-base fine-tuned end to end (trained on a Kaggle T4 GPU), and Gemini 3.8 Flash classifying the same page text zero-shot ([COMPARISON.md](ml/industry-classifier/COMPARISON.md)):

| Model | All 210 pages | Answering its 70% most confident | Per page |
| :--- | :-: | :-: | :--- |
| Gemini 3.8 Flash, zero-shot | 81.0% (76–86%) | 87.1% | 2.3 s, $0.0005 |
| ModernBERT-base, fine-tuned | 80.5% (75–86%) | 86.4% | ~9 ms on a GPU |
| **TF-IDF + logistic regression (shipped)** | 79.0% (73–85%) | **89.8%** | 0.03 ms in TypeScript |
| BGE-base embeddings + logistic regression | 77.6% (71–83%) | 87.1% | ~31 ms on a GPU |
| BGE-small embeddings + logistic regression | 74.3% (68–80%) | 85.7% | ~10 ms on a GPU |

The fine-tuned ModernBERT matched Gemini at no API cost, but no model measurably beat TF-IDF: the intervals overlap, and where the backend operates (answering only when confident) TF-IDF was as accurate as any and the best calibrated of the top three, while ModernBERT was overconfident (at 0.6 it answered 93% of pages and was right on 81%). YC's own labels overlap, which caps every model near 80%. So the 1 MB model with no runtime dependencies ships; a heavier model would add a ~600 MB file and an ONNX runtime for no measured gain. Averaging the models' probabilities looked slightly better, but it was chosen after seeing this test set and would need a fresh one to claim.

Sub-industries were tried and dropped: across 50 of them the same approach reached about 52% accuracy.

### 4.2 ICP qualification (customer rules, no model)

**The ideal customer profile is only what the customer says it is.** LeadFlow ships no target industries, countries, roles or headcount range; every company sells to a different market. The customer writes the profile as **rules** in ICP Studio, and `evaluateCriteria(subject, rules)` (`leads/icpCriteria.ts`) applies them. It is a pure function: no model, no database, the same answer every time.

A rule names a **field**, an **operator** and values:

| Part | Options |
| :--- | :--- |
| Field | Industry, country, contact role, employees, funding stage, technologies, city, company name, website domain, contact email, or **any column of the customer's own CSV** (`custom:<header>`, kept on import) |
| Operator | `any_of`, `all_of`, `between`, `at_least`, `at_most`, `is_known` |
| Kind | **Must have** decides the fit; **Exclude** rules a lead out when it matches; **Nice to have** adds fit points (a weight from 1 to 100) |
| If unknown (must-haves) | `review` (default): ask, after trying enrichment; `fail`: not a fit; `pass`: accept for now |

| Outcome | When |
| :--- | :--- |
| `QUALIFIED` | Every must-have passes and no exclusion matches |
| `DISQUALIFIED` | A must-have fails, an exclusion matches, or an unknown value meets an `ifUnknown: fail` rule |
| `FIT_REVIEW` | A rule failed, or an exclusion matched, only on an **estimated** value; or a must-have with `ifUnknown: review` has no value; or the ICP has no rules yet |

**Missing data is not a failure, and an estimate is not a fact.** The rules run once, after enrichment. A rule that fails on imported or confirmed data stops the lead. One that fails on a value the classifier or the model estimated only sends it to a person, because the estimate may be what is wrong. In a fit review the person sees the value and where it came from, and chooses **It's a fit** or **Not a fit** (`POST /leads/:id/fit-decision`, stored in `lead.metadata.fitOverride`, undoable), or corrects or confirms the field (`POST /leads/:id/fit-fix`). A corrected value is kept, no later enrichment replaces it, and it is counted in the classifier's accuracy on this customer's own leads ([4.8](#48-outcomes-and-tuning)). Moving a lead to review or disqualifying it retires its unsent drafts.

**Rules are versioned.** Saving changed rules raises `rulesVersion` and stores the rules in `icp_rules_versions`, so every decision names the exact rules behind it. A contact title missing from an import stays unknown; it is no longer filled with "Key Decision Maker".

**Matching.** Industry, country and role use the matchers in `leads/icpMatchers.ts`, which are token-based, never a raw substring test: a narrower label matches (`SaaS` vs `B2B SaaS`), a target plus generic words matches (`FinTech Solutions`), but `Agriculture Software` does **not** match `Software`; a label written as an industry and its sub-industry (`Fintech - Insurance`, `B2B -> Recruiting`, as directory exports write them) counts as both parts, while an unspaced hyphen (`E-commerce`) stays one word; countries are normalised (`USA` → `us`, `England` → `uk`); a role is a whole-word phrase match plus equivalents (`Chief Financial Officer` = CFO), and support or past titles (`Executive Assistant to the CEO`, `Former CFO`) never match. Other text and list fields are whole-phrase and case-insensitive, so `Java` does not match `JavaScript`; numbers compare as numbers, including custom columns.

**Writing the rules.** The customer can write rules by hand, or describe their customer in plain English (or start from their saved offer) and click **Draft criteria**: one model call (prompt `icp-criteria-v1`, `icp/criteriaAssistant.ts`) proposes rules, which are validated in code (invalid ones are reported, not kept) and shown for review; nothing is saved until the person saves. **Preview on my leads** runs the unsaved rules against existing leads and shows how many would qualify, need review or be ruled out, with examples. Rules are validated with Zod on save and dropped if invalid when read back.

**Upgrading older workspaces.** At startup, `IcpService.migrateLegacyProfiles` converts an ICP that still uses the four fixed fields: the untouched default seed is cleared (so the workspace shows "not set up" instead of someone else's targets), and a profile the customer had edited becomes the equivalent rules.

### 4.3 Evidence and signals (fetch, model, code checks)

1. **Refresh evidence** when the newest stored page is over 7 days old: crawl the company's own site ([5.2](#52-the-website-crawler)) and search for news about it ([5.3](#53-news-beyond-the-companys-site)).
2. **Pick excerpts.** Hybrid search over the company's stored passages, one query per signal topic (funding, hiring, expansion, leadership, launches, partnerships, acquisitions, awards): keyword full-text search and embedding similarity, fused by reciprocal rank fusion (keyword only if embeddings are unavailable). The best passages per topic, each with an id, URL, publisher and publish date, are fenced and declared untrusted.
3. **Ask the model** for signals of known types (`HIRING_GROWTH`, `FUNDING_ROUND`, `GEO_EXPANSION`, `LEADERSHIP_CHANGE`, `TECH_ADOPTION`, `MARKET_MOVE`, `PRODUCT_LAUNCH`, `PARTNERSHIP`, `AWARD`), each citing one excerpt and quoting it.
4. **Check in code** that each quote appears verbatim in its excerpt (whitespace, typographic quotes and case aside; at least 20 characters). A signal that fails is refused, with the reason in the trace. Accepted signals are stored as `EVIDENCED` with the chunk, quote and page date; the source names the outlet for news (`… (techcrunch.com)`) and says `company website` otherwise.

With no usable pages there are **no signals**, and the trace says why. Earlier versions asked the model what it remembered; nobody could check those answers. Rows from then stay `UNVERIFIED`, count half in the score and are never given to the writer. Duplicate headlines are not stored twice (only exact duplicates; see [section 11](#11-boundaries-and-known-limits)).

### 4.4 Score and route (rules, formula `v4.0.0`)

`ScoringService.computeScore(input)` is a pure function. The fit part is the **customer's own rules**, the same rules that qualify the lead, so scoring and qualification cannot disagree. Missing data earns 0.

| Part | Default points | How they are earned |
| :--- | :-: | :--- |
| Fit with the customer's rules | 65 | Must-haves share the budget equally (half of it when there are nice-to-haves, all of it otherwise); nice-to-haves share the rest by their weights. A must-have accepted without data (`ifUnknown: pass`) earns 0, because the fit is unconfirmed. Exclusions only gate and score nothing. With no rules, 0 and a reason saying so |
| Buying signals | 25 | One signal per type: funding and hiring 10, expansion, leadership, technology and market moves 5, others 5; a signal from model memory (`UNVERIFIED`) counts half; capped at 25, then scaled to the points available. Evidence fetched over 90 days ago, or news published over 180 days ago, is ignored |
| Engagement | 10 | Counted only after first contact. From conversation stage: meeting requested, booked or converted 10, engaged 8, connected 6, objection 4, new or unresponsive 0 |

**A new lead is not marked down for our silence.** Before first contact, engagement's 10 points are shared between fit and signals (72 and 28), so a new lead can reach 100. The split between fit and signals can change only when a person approves a suggestion ([4.8](#48-outcomes-and-tuning)).

**Route.** At or above the ICP's cutoff (`parkBelowScore`, default 40) the lead goes to research, and its score sets the research depth. Below it, the lead is `PARKED` with a re-check date 14 days on. A person can override the cutoff for one lead, and a lead that has already been contacted is never parked.

Budgets are split with the largest-remainder method (`allocate`), so the parts are whole numbers that add up exactly. Each rule is its own row in the breakdown with its points and reason; each signal row quotes its headline, marked `(unverified)` where it applies. One signal counts per type, and it is the **best** one: evidenced before unverified, then signals whose source is dated, newest first. Detection time says when LeadFlow looked, not when the event happened, so undated signals come last. Every run stores a `lead_scores` row; a change records which parts moved, and a formula change is named as the reason (`formula changed v2.0.0 → v3.0.0`).

`v3.0.0` counted engagement from the start, so no new lead could score over 90. `v2.0.0` measured six fixed factors (industry 25, size 20, growth 20, technology 15, role 10, engagement 10) against fixed ICP fields; `v1` hardcoded its own industries, headcount band and personas.

### 4.5 Research: a bounded worker, then the brief

Research has two parts. First the **research worker** (`research/researchWorker.ts`) tries to cover a fact checklist from sources; then one model call writes the brief from what was found.

**The checklist** (`researchChecklist.ts`): what the company does, its headcount, a recent event, and the contact's current role. Code decides what must be found and when it is covered; for time-bound facts the passage must be dated and recent enough.

```mermaid
flowchart LR
    Search["evidence.search<br/>hybrid search over<br/>stored passages"] --> Read["read<br/>one quarantined model call<br/>per fact: passages in,<br/>typed JSON out, no tools"]
    Read --> Check["code check<br/>quote verbatim in its passage;<br/>date recent enough"]
    Check --> Assess{"assess<br/>(code)"}
    Assess -- "gaps and steps left" --> Web["web.search<br/>one grounded search;<br/>pages fetched, checked,<br/>stored"]
    Web --> Search
    Assess -- "covered or<br/>budget spent" --> Brief["brief model call<br/>facts + gaps"]
```

| Rule | How |
| :--- | :--- |
| Code picks the steps | Search, read, assess, web search for the gaps, read again. Page text never decides what happens next |
| Quarantined reading | Page text is read only by a tool-less call that returns typed fields with quotes; code accepts a fact only if its quote appears verbatim in the passage it cites |
| Effort follows the score | Step budget 3, 5 or 8 for lead scores under 60, 60 to 79, and 80 or more |
| Gaps are an answer | A fact the worker cannot confirm is listed as *not confirmed* with the reason, never guessed |

**The brief** (prompt `research-brief-v1`) is written from the profile, stored signals, history, the verified facts and the list of gaps, and told to call unconfirmed things unconfirmed. It must pass a schema (summary, pain points, signals, qualification reasons, confidence) or a brief holding only recorded data and confirmed facts is used, with no pain points or reasons made up, and the cause recorded. If the run's budget is spent here, the facts are kept and the draft is skipped. The worker's steps, facts and gaps are saved with the dossier. The brief's inferences reach the writer only as *hypotheses*, which drafts may not state as fact. The worker replaced `search_company`, which answered from model memory.

### 4.6 Draft and claim gate (prompt `outreach-v5`, verifier `verifier-v2`)

**No confirmed fact, no draft.** A draft needs at least one fact quoted from a fresh stored page, or added by a person with its source (`MIN_DRAFT_FACTS`). Otherwise the lead waits in `NEEDS_FACTS`.

**The writer cites facts sentence by sentence.** It is given a numbered list of facts, each labelled by kind: *evidence* (a signal quoted from a stored page), *person* (added by the team, with a source), *record* (imported or enriched data) and *hypothesis* (the brief's inferences). It returns JSON sentences, each with a role (`greeting`, `claim`, `offer`, `cta`, `closing`) and the fact ids it relies on, within a 120-word limit that code checks. Code assembles the body, keeps each sentence's position, drops citations to unknown facts, and flags claims that cite nothing.

**A different model verifies every claim.** `gemini-flash-latest` writes and `gemini-pro-latest` verifies, at temperature 0, with today's date. The verifier sees each claim sentence, the subject line and the text of the facts they cite, never the writer's reasoning, and answers *supported*, *unsupported* (says more than the sources) or *contradicted*. For an evidenced signal it reads the stored page excerpt, not the headline the signal model wrote. Code may only lower a verdict: a claim citing nothing, or only a hypothesis, is unsupported without a model call, and a number its sources do not contain turns *supported* into *unsupported*. If the call fails, claims are *unchecked*, never supported.

**The claim gate** (`outreach/claimGate.ts`, code) decides what happens next:

| Result | Then |
| :--- | :--- |
| Everything supported, at most 120 words | The draft goes to review |
| A claim fails, or it is too long | One rewrite, told exactly what was wrong, and checked again. The rewrite is kept unless it is worse |
| Claims still fail | They are removed and listed for the reviewer; a failing subject becomes a neutral one |
| No claim about the company is left, claims could not be checked, or the text is a template | The draft is **held**: a person sees it with the reason, and approving it checks the text again |

### 4.7 Reply triage (rules, then model, then a person)

Replies arrive on their own from connected inboxes ([section 6](#6-human-review-and-delivery)) or are logged by hand (`POST /leads/:id/response`). `ResponseAnalysisService.triage` goes from cheapest to most careful:

1. **Rules**, in a fixed order: opt-out (`unsubscribe`, `remove me`, …), then decline (`not interested`, `already use`, …), then interest (`demo`, `a call`, `are you free`, …). A decline that also shows interest ("not now, but call me in May") counts as unsure.
2. **The model** (prompt `reply-triage-v1`), only for replies the rules cannot place. It has no tools and can only choose one of four labels: interested, follow up, not interested, unsubscribe.
3. **A person**, when the model is under 0.8 confident or cannot answer. They can also correct any earlier reading.

| Meaning | Effect |
| :--- | :--- |
| `UNSUBSCRIBE` | Written to the do-not-contact list before anything else: the lead's address, the address emailed, and the one that replied. Lead `LOST` |
| `NOT_INTERESTED` | Lead `LOST` |
| `INTERESTED` | Lead `RESPONDED`, meeting requested; the team is told (log, and `ALERT_WEBHOOK_URL` if set) |
| `FOLLOW_UP` | Lead `RESPONDED`, for a person to answer |

The lead is re-scored each time. A meeting that was booked is recorded with one button.

### 4.8 Outcomes and tuning

**The outcome log** (`outcome_events`) records approvals, edits, rejections, fit fixes, stop checks, sends, replies, bounces, meetings and tuning changes, each with the prompt, model, verifier, formula and rules versions behind it.

**The Quality page** (`GET /tuning`) turns it into rates over a window (90 days by default): drafts rejected for a false claim, stopped leads that should not have been, drafts edited and rejected, replies, interest, bounces, meetings, cost per lead, and how often the classifier's and the model's estimates were right when a person checked them. A rate with nothing to measure is empty, not zero.

**Suggestions.** With at least 30 contacted leads and 5 interested ones, code tests other fit and signal weights on what actually happened. It suggests new weights only when they separate interested leads from the rest clearly better (AUC up by 0.03), and a higher cutoff only when it would not have parked any lead that showed interest. Nothing changes until a person approves it, and the change is logged. Leads under today's cutoff were never emailed, so the data can only argue for raising it.

---

## 5. Evidence and provenance

Every claim LeadFlow makes should resolve to something a reviewer can open. This section covers the run trace (5.1), how pages are gathered (5.2, 5.3), how they are stored (5.4), and how signals and drafts are tied to them (5.5).

### 5.1 The run trace

Every pipeline run leaves a record that answers: **what ran, in what order, how long it took, what it was based on, whether the model or a fallback produced it, and why.**

| Record | Where | Contents |
| :--- | :--- | :--- |
| Stage events | `lead_memory_items`, `eventType = AGENT_STAGE` | `runId` (`<jobId>:<attempt>`), stage, status, duration, and stage details: checks; fields filled; for evidence, what the crawl and news search did and where the excerpts came from (company site or news); signals accepted and refused; score breakdown; claim verdicts and flagged claims; `generatedBy`, `fallbackReason`, error |
| Qualification snapshot | `QUALIFICATION_EVALUATED` event | ICP used, outcome, each rule's result and reason, missing fields, any fit decision |
| Field provenance | `enrichment_records` | Field, value, source, confidence |
| Signal provenance | `company_signals` | `verification`, evidence chunk, quote, page date, source |
| Research provenance | `research_dossiers.rawToolOutputs` | The worker's steps, verified facts with quotes and sources, gaps; `generatedBy`, `fallbackReason`, model |
| Draft provenance | `outreach_messages` + `OUTREACH_DRAFTED` event | Facts, cited sentences, citation coverage, claim checks, verifier version, original text, model, prompt version |
| Job history | `job_queue_items` | Status, attempts, deferrals, retry time, last error |

`GET /leads/:id/360` assembles these, with the company's stored pages and crawl state, for the lead panel: a stage strip and per-stage timeline, a *Website evidence* list (each page's label, outlet, JSON-LD type, publish date, passages, and pages that are gone), and a banner explaining why a lead stopped: not a fit (the failed rules), or waiting for a person's fit decision (the uncertain fields and where each value came from), parked (with the re-check date), or short of facts. Model names are aliases (`GEMINI_FAST_MODEL`, default `gemini-flash-latest`), so a retired model version cannot silently push every stage into fallback ([12.1](#121-the-silent-model-outage)).

### 5.2 The website crawler

`EvidenceService.collectCompanyWebsite` (also `POST /companies/:id/evidence/collect`) crawls the company's own site.

**Discovery: the lists a site publishes, before its links.**

| Step | Rule |
| :--- | :--- |
| Sources | The homepage's RSS/Atom feeds (at most 2), the sitemaps named in `robots.txt` (else `/sitemap.xml`; a sitemap index is followed to its most relevant children, at most 4 files), and the homepage's links |
| Ranking | Categories take turns (press, news, about, careers) so one cannot crowd out the rest; within a category, newest sitemap or feed date first. A category needs a whole path segment (`/press/…`, `/blog/…`, `/about`, `/careers`); link text counts only for short navigation labels |
| Clean-up | Locale copies (`/de/newsroom/x`) are one page, kept in the homepage's locale. Legal, author, tag and search pages are dropped. A sitemap date shared by most of a file's entries is a build stamp and is ignored |
| Crawl targets | The best 40 are kept in `crawl_targets` with how each was found, its last outcome (`STORED`, `UNCHANGED`, `SKIPPED`, `FAILED`, `GONE`) and its next due time: news and press daily, careers weekly, others monthly, doubling after consecutive failures, never again after a 404 or 410, at once when the sitemap or feed date moves past the last fetch. Each run fetches the homepage and the best seven due targets |

**Fetching: polite and safe.**

| Concern | Rule |
| :--- | :--- |
| Identity and permission | Sends `EVIDENCE_USER_AGENT`; honours `robots.txt` and `Crawl-delay` |
| Rate | At most one request per host per second; on `429`/`503` reads `Retry-After` (capped at 6 hours), waits in place up to 10 s and retries once, otherwise pauses the host for the run and makes the page due again later without counting a failure; each push-back doubles the host's interval, up to 10 s |
| Re-fetches | Conditional: `If-None-Match` / `If-Modified-Since` from the page's last `ETag` and `Last-Modified`; a `304` costs no download. Sites without validators fall back to comparing the text's hash. On mercury.com a re-crawl answered 6 of 7 pages with 304, cutting page downloads from about 4.6 MB to 0.1 MB |
| Limits | 10 s per request; pages up to 2 MB, HTML only; sitemaps and feeds up to 10 MB, cut there, keeping only complete entries |
| Safety | Every URL and every redirect hop must resolve to a public address (company domains come from untrusted imports); private, loopback, link-local and metadata addresses are refused |
| JavaScript pages | A page with almost no text is rendered in a headless browser (`renderer.ts`, at most 3 per run, off with `EVIDENCE_RENDER_JS=false`). The browser is its own Chromium with a fresh context (never a real browser's session), is handed the HTML already fetched, may load only scripts and data, and every request it makes gets the same address and `robots.txt` checks, with at most 60 requests and 8 MB per page. Redirects are followed by code, hop by hop, because Playwright does not route a redirect's next hop. A rendered page is never revalidated with a 304. On a JavaScript job board the plain fetch found 0 characters and the render 2,440 |

**Reading a page.** Readable text is extracted without running scripts. The page's own JSON-LD item gives its schema.org type, headline and published and modified dates; nested items, such as an index page's list of articles, are ignored, so an index page no longer takes its first article's date. Where the URL names no section, the type labels the page (`NewsArticle` as news, `JobPosting` as careers). A page is stored under its `rel=canonical` URL when that is on the same site and does not point an inner page at the homepage. Page text is data and is never treated as instructions.

**Gone pages are retired, not deleted.** A page answering `404` or `410` leaves search, so nothing new cites it, while signals already quoting it keep their source. A page that drops out of the sitemap is not assumed gone (sitemaps rotate): when every sitemap file was read in full, up to 3 such pages per run are fetched again when due, and only a 404 or 410 retires them.

### 5.3 News beyond the company's site

When a company's evidence is refreshed, and at most every 3 days per company, `EvidenceService.collectCompanyNews` (also `POST /companies/:id/evidence/news`) looks for coverage elsewhere.

1. **A provider proposes URLs.** The default (`NEWS_SEARCH_PROVIDER=gemini`) uses **Google Search grounding** through the existing Gemini key. Only the source links Google returns are used, never the model's summary: each is resolved from Google's redirect without downloading the page, then address-checked. `NEWS_SEARCH_DAILY_LIMIT` (default 100) caps grounded searches per day across all processes and both stages that search, well below the plan's allowance (1,500 a day for Gemini 3 and newer on this project's tier). When 20% or less of the day's quota is left, only leads scoring 60 or more may search. Results are kept per company for 7 days, so a re-run does not ask again. GDELT, a free news index, is the keyless alternative; in testing it refused 7 of 8 requests even a minute apart.
2. **Each new article is fetched** by the same fetcher, so `robots.txt`, limits and address checks apply. Paywalled or script-only pages are skipped.
3. **Code decides whether it is about the company** (`newsRelevance.ts`): the article names the company's domain, or names the company, capitalised and as a whole word, at least twice with business words nearby. A planet called Mercury or a wheelchair ramp is not news about Mercury or Ramp.
4. **Kept articles are stored** as `NEWS` with their `publisher`; articles already stored or rejected are remembered and not fetched again.

For Ramp, grounding proposed 10 articles; 5 were fetched and 4 stored (TechCrunch, Finovate, Channel Insider, BigGo Finance), one outlet refused with 403. Signal detection then quoted the October 2026 round and the reported new raise, where its top signal had been a 2025 workplace award.

### 5.4 The evidence store

| Table | Holds |
| :--- | :--- |
| `evidence_documents` | One row per page per company: final URL, title, label (`sourceType`), JSON-LD type, publisher (news only), published and modified dates, fetch time, HTTP status, full text, content hash, retired date and reason |
| `evidence_chunks` | Passages of a document with exact character offsets into its stored text |
| `crawl_targets` | Every page the crawler knows of for a company, its discovery path (`home`, `feed`, `sitemap`, `link`, `news`), last outcome, validators, schedule and whether it needed rendering |

Unchanged text is not re-chunked. Each chunk is embedded (`gemini-embedding-2`, 768 dimensions) with a short header naming the company, the kind of page and its date, so a bare passage keeps its context; vectors are stored as Postgres float arrays and compared in the application, not with `pgvector`. The pipeline's searches are hybrid (keyword full-text plus embeddings, fused by reciprocal rank fusion); `GET /companies/:id/evidence/search` is the keyword search alone.

### 5.5 Evidenced signals, cited drafts and verified claims

The chain from page to sentence is checked at each link:

```mermaid
flowchart LR
    Page["Stored page<br/>(company site or news)"] --> Chunk["Chunk<br/>with offsets"]
    Chunk --> Signal["Signal<br/>quote checked verbatim"]
    Signal --> Fact["Fact list<br/>evidence / record / hypothesis"]
    Fact --> Sentence["Draft sentence<br/>cites fact ids"]
    Sentence --> Verdict["Verifier verdict<br/>supported / unsupported / contradicted"]
    Verdict --> Reviewer["Reviewer sees claim,<br/>verdict, reason, source"]
```

**Results so far.** 47 of 83 signals (57%) quote a stored page; for signals from the last 30 days the share is 75%, against an 80% target. On 200 labelled claim–source pairs the verifier agreed with the labels 96.5% and 95.5% of the time in two runs and passed none of 118 unsupported or contradicted claims as supported (`npm run evals:verifier`, [VERIFIER-REPORT.md](backend/evals/VERIFIER-REPORT.md)). Those runs measured `verifier-v1` on the flash model; **`verifier-v2` on the pro model has not been measured yet** ([section 10](#10-evaluation)). The labels are the author's own.

**Limits.** A quote proves the page says it, not that the page is right or belongs to the company. Scoring still counts unverified signals from earlier versions at half weight. A fact a person adds is trusted with the source they give; LeadFlow does not open the link to check it.

---

## 6. Human review and delivery

```mermaid
stateDiagram-v2
    [*] --> DRAFT: model or template writes draft
    DRAFT --> SUPERSEDED: a newer draft, or the lead is stopped, parked, sent to fit review or added to do-not-contact
    APPROVED --> SUPERSEDED: same, while still unsent
    DRAFT --> APPROVED: approve, once every changed sentence passes the check
    DRAFT --> REJECTED: reject with a reason code
    APPROVED --> APPROVED: re-approve with edits
    APPROVED --> REJECTED: reject
    APPROVED --> SENT: dispatch, after SMTP accepts (or a person confirms an unclear send)
    SENT --> [*]
```

- **The review screen** lists the best-scoring leads first and shows each draft with its claims, each claim's sources (verified ones link to the page), its verdict and reason, any statements the gate removed, and why a draft is held.
- **Approve** accepts `DRAFT`, `REVIEW` or `APPROVED` messages and refuses anything rejected, sent, or mid-send. **Edits are checked like the draft was:** every sentence that is not word for word one the verifier already passed goes to the verifier with all the draft's facts. If any is unsupported the approval is refused (`422`, listing the sentences); if the check cannot run it is refused too (`503`). A reviewer who knows better adds the fact with its source, and the check then uses it. Approval records the reviewer and an audit log, and moves the lead to `OUTREACH_READY`.
- **Reject** requires one of a fixed set of reasons (`FACTUALLY_WRONG`, `UNSUPPORTED_CLAIM`, `WRONG_PERSON_OR_COMPANY`, `TOO_GENERIC`, `TONE_OR_STYLE`, `TOO_LONG`, `BAD_TIMING`, `OTHER`) plus an optional note.
- **Superseded:** a re-run retires the lead's earlier unsent drafts (draft, in review or approved), so only the newest draft can ever be sent and the queue holds one current draft per lead. Disqualifying or parking a lead, sending it to fit review or adding it to the do-not-contact list retires its unsent drafts the same way. Sent messages are never changed.
- **Offer grounding:** the draft prompt (`outreach-v5`) writes on behalf of the seller named in the seller profile (ICP Studio, *Your offer*), and offer sentences may use only that profile. With no profile, the prompt says so instead of inventing an offer; the fallback template uses the profile's offer sentence.
- **The do-not-contact list** (`outreach/doNotContactService.ts`) holds addresses and whole domains: opt-outs, hard bounces, existing customers and anything added by hand. It is checked at import, when a run starts, before a draft is written and on the final recipient just before sending. Subdomains and `name+tag` addresses match too, and sending to another address does not get around the lead's own opt-out. Nothing overrides it. Shared providers such as `gmail.com` cannot be listed as a domain.
- **Dispatch** requires `APPROVED`, the `EMAIL` channel and an address that is not on the list. It first claims the message (sets `sentAt` only if empty), so two requests cannot both send, then checks the mailbox's **daily limit** (default 50 in any 24 hours). It adds the opt-out line shown in the review screen and a `List-Unsubscribe` header. It marks `SENT` only after SMTP accepts, and releases the claim on a definite failure. The reviewer chooses the sending mailbox and may change the recipient; the timeline records both.
- **An unclear send is never repeated.** If the connection drops while sending, or the server stops part-way, nobody knows whether the email arrived. The message waits in the review screen for a person to look in the mailbox's Sent folder and answer *it was sent* or *it was not*; only then can it be sent again.
- **Replies and bounces** (`modules/inbox`) are read from connected mailboxes over IMAP every 5 minutes, or on request. The inbox is opened read-only: nothing is marked, moved or deleted. Mail is matched to a sent message by its thread headers, then by address; everything else is ignored and neither stored nor logged. Quoted text is cut off first, so our own opt-out line is not read as an opt-out. Automatic replies are skipped. A bounce saying the address does not exist closes the lead and adds the address to the list; a full mailbox or a refusal is only recorded.
- **Sending mailboxes** (`outreach/emailAccountService.ts`) are connected on the Email accounts page with their own SMTP sign-in (and, optionally, IMAP with the same sign-in), which is checked before saving. A message can only be sent as an address someone has signed in to. Passwords are encrypted with `EMAIL_ENCRYPTION_KEY` (AES-256-GCM) and never returned by the API. The `SMTP_*` variables, when set, add one shared sender.
- **LinkedIn** drafts can be reviewed but not dispatched.

**Review data (G1).** Each draft keeps the generator's text beside the final text, with model, prompt version and `generatedBy`. Opening a draft starts its review clock; approving or rejecting stops it. On approval the edit distance and share of text changed are stored. `GET /analytics/review` reports, per prompt and model version: approval rate, share approved without edits, median edit size, review time and rejection reasons. These are the inputs to the autonomy gates in [section 14.2](#142-what-autonomous-means-here-and-what-it-does-not).

---

## 7. Queue and reliability

The queue is a PostgreSQL table (`job_queue_items`). Each API process runs a `QueueWorker` (`src/modules/jobs/queueWorker.ts`) that polls every 1.5 s and is woken on enqueue. There is no Redis or external broker.

| Mechanism | Behaviour |
| :--- | :--- |
| Idempotency | Key = `SHA-256(jobType : leadId-or-companyId : current hour)`. A waiting, active or completed job with the same key is returned instead of creating another; a failed or dead-lettered one is re-armed. "Re-run" bypasses the key. |
| Claim | One `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)` moves the oldest due job to `ACTIVE` and sets `lockedBy` and `lockedUntil`. Concurrent workers take different jobs without waiting on each other. |
| Concurrency | Up to `WORKER_CONCURRENCY` jobs per process (default 1); a freed slot claims the next job at once. |
| Lease | A running job's worker renews `lockedUntil` every third of `QUEUE_LEASE_MS` (default 60 s). |
| Fenced outcome | Completed, retry, deferral and dead-letter writes require `lockedBy` to still name this worker. |
| Retries | Up to `maxAttempts` (default 3), delay `min(30 s, 1.5 s × 2^attempt + jitter)`; then `DLQ` with the error. |
| Outages | Queued jobs run with dependencies required (`shared/dependencyErrors.ts`). When a model call fails with a network error, `429` or `5xx`, the stage does not fall back; the job **waits** 1, 2, 4 … minutes (up to 30) without using an attempt, and keeps retrying for as long as the outage lasts. After 24 hours people are alerted, at most once a day however many jobs are waiting. A bad answer still falls back, as does any manual action outside the queue. The lead panel shows a waiting job's reason and retry time. |
| Crash recovery | Any worker re-queues `ACTIVE` jobs whose lease lapsed; a job lapsing on its final attempt goes to `DLQ`, so a job that kills its worker cannot loop forever. |
| Shutdown | `stop()` waits for any claim already in flight, hands running jobs back at once, and releases a job claimed after stopping without counting an attempt. |
| Step journal (resume) | Each stage of a job is journaled in `step_journal` (`runtime/stepJournal.ts`): status, output, the prompt and model versions behind it, its model calls, tokens and cost, and its trace id. A retry of the same job, after a failure, an outage deferral, a lost lease or a shutdown, **skips the stages already completed and resumes at the one that did not finish**. The trace marks reused stages. Tested by fault injection in CI, and live: the backend was restarted while Ramp's stage 3 ran; the job came back, reused stages 1–2 and resumed at stage 3. |
| Budget | Each pipeline job may spend at most `PIPELINE_RUN_BUDGET_USD` (default $0.25) on model calls, across its attempts. The gateway **reserves each call's estimated cost before making it**, so parallel calls cannot overspend together, and keeps 30% for the claim verifier, so a draft is never written that cannot be checked. A model with no known price is budgeted at a high assumed one. When the budget runs out in research or drafting, the facts are kept and the draft is skipped; anywhere else `BudgetExceededError` dead-letters the job at once. |

Delivery is **at-least-once**; stages are written to be re-runnable. A stage's own writes and its journal row are separate transactions, so a crash between them repeats that one stage; it cannot repeat earlier ones.

`npm run test:queue` checks this in CI against a real Postgres with separate worker processes: a single-worker baseline; 4 processes × 4 slots with one joining mid-run; the same with injected failures and a worker killed with `SIGKILL`; a resume check (fault injection at stage 2; the retry must skip stage 1); a budget check (a spent budget stops the call before the model, and the worker dead-letters without retrying); and a deferral check (an outage defers without using an attempt and is still waiting after many deferrals, with one alert after a day). It fails if any job runs twice (other than after a kill), runs in two places at once, or never completes. The scaled phase runs about 8–13× the single-worker throughput.

---

## 8. Data model

```mermaid
erDiagram
    ORGANIZATION ||--o{ USER : has
    ORGANIZATION ||--o{ ICP_PROFILE : defines
    ORGANIZATION ||--o{ COMPANY : owns
    ORGANIZATION ||--o{ JOB_QUEUE_ITEM : runs
    ORGANIZATION ||--o{ EMAIL_ACCOUNT : "sends from"
    ORGANIZATION ||--o{ DO_NOT_CONTACT : "never emails"
    ICP_PROFILE ||--o{ ICP_RULES_VERSION : "past rules"
    ORGANIZATION ||--o{ AUDIT_LOG : records
    COMPANY ||--o{ LEAD : employs
    COMPANY ||--o{ ENRICHMENT_RECORD : "field provenance"
    COMPANY ||--o{ COMPANY_SIGNAL : shows
    COMPANY ||--o{ RESEARCH_DOSSIER : "research briefs"
    COMPANY ||--o{ EVIDENCE_DOCUMENT : "stored pages"
    COMPANY ||--o{ CRAWL_TARGET : "pages to crawl"
    EVIDENCE_DOCUMENT ||--o{ EVIDENCE_CHUNK : "split into"
    EVIDENCE_CHUNK ||--o{ COMPANY_SIGNAL : "quoted by"
    LEAD ||--o{ LEAD_SCORE : "score history"
    LEAD ||--o{ OUTREACH_MESSAGE : drafts
    LEAD ||--o{ INBOUND_RESPONSE : replies
    LEAD ||--o{ LEAD_MEMORY_ITEM : "memory + trace"
    LEAD ||--o{ LEAD_FACT : "facts people added"
    LEAD ||--o{ STOP_CHECK : "sampled stops"
    LEAD ||--o{ OUTCOME_EVENT : "what happened"
    OUTREACH_MESSAGE ||--o{ INBOUND_RESPONSE : answered_by
    USER ||--o{ LEAD : assigned
```

| Table | Role |
| :--- | :--- |
| `organizations`, `users`, `icp_profiles` | Workspace, reviewer, and the ideal customer profile. `icp_profiles.criteria` (JSON) holds the customer's rules; it is seeded empty. `rulesVersion` goes up when they change and `parkBelowScore` is the cutoff. Approved score weights are in `organizations.settings`. The older fixed columns (`targetIndustries`, `targetCountries`, `targetRoles`, employee range, `requiredTechnologies`) remain for upgrade and are not used for decisions |
| `icp_rules_versions` | The rules as they stood at each version |
| `do_not_contact` | Addresses and domains nobody may email, with the reason and the lead that caused it |
| `lead_facts` | Facts people added to a lead, each with its source |
| `stop_checks` | Stopped leads sampled for a person, and the answer |
| `outcome_events` | The outcome log, with the versions behind each event |
| `search_usage`, `search_cache` | Grounded searches used per day; results kept per company for 7 days |
| `companies` | Unique per `(orgId, domain)`; status; `newsCheckedAt` (last news search) |
| `leads` | Contact; status (including `FIT_REVIEW`, `PARKED` with its re-check date, and `NEEDS_FACTS`), cached `leadScore`, conversation stage; `metadata` holds custom CSV columns and any `fitOverride` |
| `enrichment_records` | One row per filled field, with source and confidence |
| `company_signals` | Signals with `verification` (`EVIDENCED` / `UNVERIFIED`), evidence chunk, quote and page date |
| `evidence_documents`, `evidence_chunks`, `crawl_targets` | The evidence store and crawl state ([5.4](#54-the-evidence-store)) |
| `lead_scores` | Every scoring run: `fitScore`, signals (`growthFitScore`), `engagementScore`, total, formula version and a row per rule in the explanation; the other v2 factor columns are kept for older rows and written as 0 |
| `research_dossiers` | Brief, tool outputs and run provenance |
| `outreach_messages` | Draft lifecycle; original and final text; facts, cited sentences, citation coverage; claim checks, unsupported-claim count, verifier version, why it is held; review timing, edit distance, rejection reason; sending and receiving address, provider message id, whether the send is unclear |
| `inbound_responses` | Reply text, classification, reasoning, who or what decided it, whether a person is needed, the email's Message-ID |
| `email_accounts` | Connected mailboxes: address, SMTP and IMAP servers, encrypted password, default flag, daily limit, how far the inbox has been read |
| `lead_memory_items` | Event log: stage trace, qualification, drafts, sends, replies, score changes |
| `job_queue_items` | Queue: status, attempts, deferrals, when the current outage began and was alerted, lease, retry time, last error, idempotency key |
| `step_journal` | One row per job and stage: status, attempt, output, versions, usage, trace id; used to resume |
| `model_calls` | The cost ledger: one row per model call with purpose, prompt version, requested and answering model, tokens (input, output, thinking, cached), grounded searches, cost, price version, duration, trace and span ids, and the job, run, stage, lead and company |
| `audit_logs` | Company discovery and draft approval |

`campaigns`, `chat_messages`, `workflows`, `execution_logs` and `evidence_sources` remain from earlier versions and are not used by the pipeline.

---

## 9. Observability

| View | Endpoint | Contents |
| :--- | :--- | :--- |
| Lead panel | `GET /leads/:id/360` | Profile, stage strip and run trace, score breakdown, signals with verification, website evidence and crawl state, brief, drafts with verdicts, history |
| Timeline | `GET /leads/:id/timeline` | Chronological events; score narrative from the recorded `SCORE_CHANGE` |
| Evidence | `GET /companies/:id/evidence`, `/evidence/targets`, `/evidence/search`; `GET /analytics/evidence` | Stored pages, crawl targets, passage search; share of signals that quote a stored page, overall and for the last 30 days |
| Review quality | `GET /analytics/review` | Approval, edit and review-time metrics per prompt and model version |
| Manager dashboard | `GET /analytics/manager` | Funnel counts and conversion rates (`null` without a denominator), draft states, reply classes |
| Queue | `GET /analytics/queue` | Waiting / active / completed / DLQ counts, retries, latency (from the jobs table, the same on every instance) |
| Quality and tuning | `GET /tuning?days=90` | False claims, wrong stops, edits, replies, bounces, cost per lead; suggested weights and cutoff |
| Waiting on a person | `GET /attention` | Counts of fit reviews, leads short of facts, drafts, unclear sends, replies to read and stop checks |
| Config | `GET /config/status` | Database reachable, Gemini key present and working, SMTP configured |
| Model health | `GET /health/model` | Startup model check; fallback share of the last 50 AI stage results (24 h); alert state |
| Runtime and cost | `GET /analytics/runtime?days=7` | The Phase 0 exit gate (restarts from stage 1; share of calls costed; share traced), model calls, tokens, grounded searches and cost in total and by purpose, cost per run, retried jobs and resumed stages |

**Model-failure alerting.** At startup the backend makes one real model call, so a bad key or retired model is caught before any lead is processed. Every 5 minutes it checks the share of recent AI stage results that fell back; above 20% (at least 5 results) it raises an alert, logged, shown as a banner and posted to `ALERT_WEBHOOK_URL` if set. 

**The model gateway and cost ledger.** Every model call goes through `runtime/modelGateway.ts` (a unit test fails on any direct `generateContent` call). It reserves the call's cost from the run's budget, opens a `chat` span, and writes a `model_calls` row whether the call succeeds or fails. Cost comes from a dated price table (`runtime/modelPrices.ts`) keyed by the model the API reports answering (`gemini-flash-latest` resolves to `gemini-3.8-flash`); thinking tokens bill as output; a model with no price is recorded as *uncosted*, never guessed. Prices come from third-party aggregators, checked 2 December 2026 ($0.75 / $3.75 per million input / output tokens to 31 December 2026, then $1.50 / $7.50); `MODEL_PRICES_JSON` overrides them. Grounded searches are priced at the list rate without netting the plan's free allowance, so their cost is an upper bound. A full Ramp run cost about $0.04–0.05; the claim verifier was its most expensive call (about 5,500 output tokens, almost all thinking, for a one-claim draft), which is the first saving to make.

**Tracing.** Spans follow the OpenTelemetry GenAI conventions, version pinned to the installed `@opentelemetry/semantic-conventions` 1.45.0 because they are still at Development stability: `invoke_workflow lead_pipeline` per run, `invoke_agent <stage>` per stage, `chat <model>` per model call with token usage, and `execute_tool` for `web.fetch`, `web.render` and `news.search`. A tracer provider is always registered, so every ledger and journal row carries a real trace id; spans are exported when `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP over HTTP) or `OTEL_TRACES_EXPORTER=console` is set. The lead panel shows each stage's model calls, tokens, cost, prompt versions and model, and each run's total.

---

## 10. Evaluation

| Suite | Command | What it checks | Where it runs |
| :--- | :--- | :--- | :--- |
| Unit tests | `npm run test:unit` | 163 tests: the do-not-contact list, the claim gate, reply triage and mail parsing, reading an inbox from a local IMAP server, routing, the evaluation baseline, mailbox settings, password encryption and SMTP sending, ICP rules (must-have, exclude and nice-to-have outcomes, missing data and `ifUnknown`, whole-phrase and numeric matching, custom CSV columns, validation, drafted-rule parsing and the drafting prompt, the empty-ICP guard and the legacy upgrade, score budgets that add up, estimates that only ask a person), CSV import of custom columns, price and cost rules (thinking tokens, cached input, dated prices, uncosted models), a guard that every model call goes through the gateway, qualification helpers, crawler discovery and ranking, robots, conditional fetch and backoff, rendering safety (a real browser locally), JSON-LD and canonical rules, news relevance and grounding-link resolution, signal quote checks, draft citations, claim verifier rules, outage detection, industry labels with sub-industries, and the industry classifier giving the same probabilities as the Python model it was exported from (to within 0.0001 on 61 held-out texts; skipped when no model file exists) | CI and locally |
| Queue stress | `npm run test:queue` | Concurrency, crashes, leases, resume at the failed stage, the run budget, deferral ([section 7](#7-queue-and-reliability)) | CI, real Postgres |
| Tier 1 — matching | `npm run evals` | A frozen 20-case baseline (5 adversarial) and a 69-case extended suite (22 adversarial) for the industry, country, role and size matchers, run through the four-check `qualify` function kept for this suite; a unit test runs the same 89 cases as customer rules and requires identical answers. CI fails if any F1 drops below 1.0 | CI |
| Tier 2 — outreach | `npm run evals` | With a database and key: fallback rate, lexical grounding, filler, placeholders, length, citation coverage, on model output only; drafts generated as a dry run. Without them, the last real measurement is carried forward with its date | Locally |
| Claim verifier | `npm run evals:verifier` | 200 claim–source pairs from 40 fictional companies: agreement, false-"supported" rate, and what the number rule adds ([VERIFIER-REPORT.md](backend/evals/VERIFIER-REPORT.md)). If the model stops answering, the run is reported as incomplete and records nothing | Locally (needs a key) |
| Release gate | `npm run evals:gate` | Fails while the verifier or outreach prompt or model in the code differs from the last accepted evaluation in [baseline.json](backend/evals/baseline.json). The two evaluations above record a result there only when no metric got worse | CI (no key needed) |
| Replay | `npm run evals:replay` | Applies the current rules, weights and cutoff to stored leads and lists what would change; `-- --claims` also re-checks stored claims with the current verifier | Locally (needs a database; `--claims` needs a key) |
| Industry classifier, held out | `python3 ml/industry-classifier/train.py` | Accuracy overall, by industry and by confidence threshold, with a confusion matrix ([REPORT.md](ml/industry-classifier/REPORT.md)) | Locally (needs the YC data) |
| Industry models compared | `npm run evals:industry:fetch`, `npm run evals:industry:gemini`, then `compare.py` | TF-IDF, BGE embeddings, a fine-tuned ModernBERT and Gemini on the same 210 live homepages no model trained on: accuracy with 95% bootstrap intervals, accuracy at matched coverage, calibration, speed and cost ([COMPARISON.md](ml/industry-classifier/COMPARISON.md)) | Homepages and Gemini locally (network, key); GPU training on Kaggle |

**The gate is red today.** `verifier-v2` (now on the pro model) and `outreach-v5` have not been through their evaluations: the first attempt, in December 2026, stopped when the Gemini project reached its monthly spending cap. The last accepted results are for `verifier-v1` and `outreach-v3`. Run `npm run evals:verifier` and `npm run evals` once the cap is raised or resets. The gate covers these two only; signals, research, enrichment and reply triage have no evaluation yet.

The latest Tier 1 and Tier 2 results are in [backend/evals/REPORT.md](backend/evals/REPORT.md). The qualification and verifier labels are the author's own; they guard against regressions rather than measuring real-world quality. Tier 2 grounding is lexical overlap; the verifier is the fact check.

---

## 11. Boundaries and known limits

| Area | Limit |
| :--- | :--- |
| Access | No authentication or authorisation; organisation fields do not isolate tenants. Single-workspace use only. Anyone who can reach the API can send from every connected mailbox. |
| Deployment | Several API processes can share one database; each runs its own worker. Per-host crawl pacing and the render budget are kept in memory per process, so several processes multiply them; the daily search quota is shared. |
| ICP rules | Rules see only the fields LeadFlow holds: a must-have on a field with no value after enrichment (for example a custom CSV column missing from an import) sends the lead to a person. Drafted rules are only as good as the description, so a person reviews them before saving. One active ICP per workspace. |
| Model knowledge | Signals and research facts always quote stored pages. Enriched fields come from the homepage classifier when it is confident and from model memory otherwise; both are labelled as estimates and cannot stop a lead alone. |
| Industry classifier | Knows only YC's eight industries, and YC's labels overlap ("B2B" is a segment, not an industry), so most errors are B2B against Consumer or Fintech. Measured on 210 live homepages; sites that block crawlers or need JavaScript (25% of those tried, consumer sites most often) are not classified. Its accuracy on this customer's own leads is measured only when a person confirms or corrects a value. |
| Evidence coverage | 57% of all signals (75% of recent ones) quote a stored page, below the 80% target: older signals and sites that block crawlers or are script-only stay unverified. |
| Signal quality | Near-duplicate signals about one event (`closes $1.85B round` / `raises $1.85 billion`) are stored separately; only identical headlines merge. Scoring counts an unverified signal at half its points. |
| Crawl cost | Discovery reads the homepage and sitemaps on every refresh (14–18 MB a run on a large sitemap such as posthog.com's); gzipped sitemaps are not read. |
| Retrieval | Hybrid search compares vectors in the application, which is fine for one company's passages but not for search across companies; `pgvector` is not installed in the local or CI database. No reranker yet. |
| News | Paywalled outlets yield nothing; 5 new articles per company per run; relevance is a rule, so an unusual company name can still let an off-topic article through for the signal check to catch. |
| Autonomy | The model never chooses actions or recipients; the pipeline order, and the research worker's steps, are fixed in code. |
| Reply handling | Inboxes are read over IMAP with a password; there is no OAuth. The model step has no labelled evaluation set yet. Replies sent from another address without thread headers are not matched. |
| Delivery | Mailboxes connect with an SMTP password; there is no OAuth sign-in, so personal Outlook.com accounts cannot be used. SMTP acceptance is a server handoff, not proof of delivery. Email only. No follow-up emails, and the opt-out is by reply, not one click. The daily limit is per mailbox and does not warm up a new one. |
| Data consistency | A retry resumes at the failed stage, but a stage's own writes are not one transaction with its journal row, so a crash inside a stage repeats that stage. |
| Cost | Metered per call, stage and run, with a per-run cap. Prices are from third-party aggregators until checked against Google's page; grounding cost ignores the free allowance; the cap uses an estimate of each call, so a long answer can pass it slightly; there is no per-campaign or per-day budget yet (no campaigns exist). |

---

## 12. Lessons and audit history

Each design principle came from a failure. They are recorded because the failures explain the design better than the design does.

### 12.1 The silent model outage

Every model call failed with HTTP 404 for weeks after Google retired the hardcoded `gemini-2.0-flash`. Nothing alerted: each stage returned a template, the API answered `200 OK`, and the first evaluation even reported **100% grounding and 0% filler**, because it was scoring the fallback text.

**Why it stayed invisible.** The root cause was a one-line fix; the detection gap had three layers. *Fallbacks swallowed the error:* every service caught its model failure and returned a well-formed template, so callers could not tell a total outage from normal operation. *Logs buried it:* each failure logged a warning followed by a success line, and nothing counted warning rates. *The evaluation measured the fallback:* the suite scored hand-written template text, which by construction has no filler and reuses its input, so it gave the broken system a perfect score. It was found while building that suite, not by monitoring.

**What changed:** every stage reports `generatedBy` and `fallbackReason`, stored with its output and shown in the run trace; evaluations score model output only and report fallbacks separately; model names became aliases (`gemini-flash-latest`), overridable by environment; a real model call at startup catches a bad key or retired model before any lead runs; and a fallback-rate alert fires when more than 20% of recent results fell back ([section 9](#9-observability)).

**Lesson:** *a metric that cannot tell a working system from a broken one is not a metric.*

### 12.2 The evaluation suite that was built to fail

The qualification suite was written from what a careful reviewer would decide, not from what the code returned. Its first run failed 4 of 18 cases at 0.64 precision (substring matching accepted `Agriculture Software` as `Software` and `Executive Assistant to the CEO` as `CEO`). A 69-case extended suite, labelled before it was run, then found 27 more wrong cases: punctuation, missing synonyms, past and advisory titles, and a blocklist that rejected `VP Sales, International` for containing "intern". All 89 cases now pass.

### 12.3 The November 2026 audit

A full read of the backend found defects no test covered, because each looked plausible in isolation:

| Finding | Effect | Fix |
| :--- | :--- | :--- |
| `"not interested"` contains `"interested"`, and the interest check ran first | Declines classified as interest | Opt-out → decline → interest order; whole-phrase patterns |
| Scoring ignored the ICP and gave baseline points with fixed reasons | Every lead got invented credit | Formula `v2.0.0`: measured against the ICP, unknown = 0, reasons quote evidence |
| Unknown signal types became `HIRING_GROWTH` | Growth points with no hiring evidence | Unknown types dropped and logged |
| Provenance said "Grounded Web Search (LinkedIn / Crunchbase)" | Model memory presented as looked-up fact | Labelled as model estimates, signals marked unverified |
| The worker claimed jobs non-atomically; startup re-queued every `ACTIVE` job | Overlapping and duplicate runs (12 measured) | `SKIP LOCKED` claims, leases, recovery of lapsed leases only, fenced writes |
| Dispatch had no claim | Two clicks could send twice | Conditional claim on `sentAt` |
| ICP update wrote the raw request body | Any column could be overwritten | Zod allow-list |

**Lesson:** a confident explanation is more dangerous than a missing one when it is not derived from the data.

### 12.4 Phase 2: what building the evidence layer taught

| What happened | Why it mattered | Change |
| :--- | :--- | :--- |
| A laptop slept mid-run and woke for 11 seconds without a network; four leads finished on templates and were marked ready for review | Outage output looked like research | Queued runs defer on outages instead of falling back ([section 7](#7-queue-and-reliability)) |
| The first browser renderer let a redirect's next hop through unchecked; a live test showed it | A page's script could have reached internal addresses | Redirects followed by code, every hop checked |
| `stop()` did not wait for a claim in flight; CI caught a stopped worker running a job | A job could run with no lease during a deploy | `stop()` waits; late claims are handed back |
| Dates came from the first `datePublished` anywhere in the HTML | An index page took its first article's date | Only the page's own JSON-LD item counts |
| Scoring took the first signal of a type, and undated signals sorted as newest | A verified October 2026 round lost to an undated older signal | Evidenced first, then dated, newest first |
| Search by company name returned pages about planets and ramps | Common-word company names | A code relevance check before an article is stored |
| GDELT refused 7 of 8 requests even a minute apart | A free provider is not a dependable one | Gemini grounding by default, GDELT as an option |
| Signals from news were labelled "(company website)" | Wrong provenance shown to reviewers | Signals name the outlet |

**Lesson:** each layer that makes output more trustworthy (sources, quotes, verdicts) adds a new way to look trustworthy while being wrong; each needs its own check and its own failing test.

### 12.5 A fixed profile is LeadFlow's guess, not the customer's

Qualification used four fixed checks (industry, size, country, role), and the default ICP shipped with real values: FinTech and SaaS targets, US and UK, 50–1,000 employees, finance roles. Two problems followed. A customer selling dental software was judged by fields that do not describe their market, and could not express what does (number of locations, a column from their own list, "not our existing customers"). And a lead with a missing field failed outright, even when enrichment could have filled it a second later.

| Change | Effect |
| :--- | :--- |
| Rules as data: must have, exclude, nice to have, on any field including the customer's CSV columns | The profile describes the customer's market, not a template |
| No built-in targets; an empty ICP blocks runs with a clear message | No lead is qualified against values the customer never chose |
| Missing data → enrich, re-check, then ask a person (`FIT_REVIEW`) | Unknown no longer means "no"; a person decides only what code cannot |
| Scoring `v3.0.0` uses the same rules | The score explains fit in the customer's terms, and cannot disagree with qualification |
| The four checks re-expressed as rules pass all 89 labelled cases | The matching that the evaluation suites proved was kept, not rewritten |

**Lesson:** a default is a decision. If a value decides who gets contacted, the customer should set it.

### 12.6 Version 2: every failure gets a path

Reviewing the diagram of version 1 turned up steps with no way out, or a quiet one:

| Weakness | Change |
| :--- | :--- |
| Rules ran before enrichment and again after, and a guess could disqualify a lead | Enrich first, qualify once; a failure on an estimate goes to a person |
| Nobody would ever learn that a stop was wrong | 1 stop in 10 is checked by a person |
| Every qualified lead was researched, however weak | Low scores are parked and re-checked for news |
| With no evidence, drafts were written from model memory | No confirmed fact, no draft |
| One model wrote and checked; bad claims were flagged but could be approved, and edits were not checked | A different model verifies; the gate rewrites, removes or holds; edits are checked too |
| An outage gave up after about 3 hours | It waits, and alerts after a day |
| A lost connection could lead to a second copy of an email | Unclear sends wait for a person |
| Opt-outs closed one lead only | A list that import, drafting and sending all obey |
| Results went nowhere | An outcome log, suggestions a person approves, and a gate on prompt changes |

**Lesson:** draw the exits, not only the stages. Most of the changes above are what happens when a step says no.

---

## 13. Open questions and next steps

### Where the goals stand

| Goal | Status | Evidence |
| :-: | :--- | :--- |
| G1 Capture review data | **Done** | Original and final text, edit distance, review time and rejection reasons stored and reported per prompt and model version; too few real reviews yet to report rates |
| G2 Store evidence | **Mostly done** | Crawler, news search, evidence store and hybrid retrieval built; 57% of all signals and 75% of recent ones quote a stored page (target 80%). Left: a reranker, near-duplicate signals, cheaper discovery |
| G3 Verify claims | **Built; `verifier-v2` not yet measured** | Cited sentences, a separate model, a gate that blocks unsupported claims, edits checked again. `verifier-v1`: 96.5% / 95.5% agreement on 200 pairs, 0 false "supported" of 118. Left: the evaluation of `verifier-v2`, an independent second labeller |
| G4 Research with tools | **In progress** (Phase 1) | Bounded research worker with quarantined reading and code-checked quotes replaced model-memory lookups; confirmed 1–3 of 4 checklist facts per test company, with a reason for every gap. Left: a hand-checked fact set, and more than 3 test companies |
| G5 Resumable pipeline | **Done** (Phase 0) | Step journal; retries resume at the failed stage (fault-injection test, live restart test); outages defer. Left: one transaction per stage |
| G6 Policy engine and suppression | Partly | Global do-not-contact list, daily limits, opt-out line and header. Left: a policy engine with a decision log, one-click unsubscribe |
| G7 Meter cost | **Done** (Phase 0) | Every model call costed and traced (16 of 16 in the first window); per-run budget that reserves before each call; cost shown per stage and run. Left: per-campaign budgets with campaigns |
| G8 Stronger evaluation | Partly | Verifier set built; a release gate and a replay tool; Tier 2 still small; no confidence intervals; no reply set |

### Next, in order

The order follows the adopted plan's roadmap ([14.15](#1415-migration-path-from-today)): harden the runtime first; autonomy comes last, behind measured gates.

| # | Change | Phase | How it is measured |
| :-: | :--- | :-: | :--- |
| 1 | Run the verifier and outreach evaluations for the new versions; then hold the Phase 0 gate for 7 days of normal use and cap the verifier's thinking budget | 0 | `npm run evals:gate` passes; 0 restarts from stage 1; 100% of calls costed and traced (`GET /analytics/runtime`); verifier cost per claim |
| 2 | Finish G4: measure the research worker (built: ≤ 8 steps, quarantined reading, effort scaled by lead score) on a hand-checked fact set, and add parallel read calls | 1 | Fact recall on a hand-checked set; cost per lead within budget |
| 3 | Finish G2: a reranker on the hybrid search (built, with contextual chunk headers); `pgvector` when search crosses companies; merge near-duplicate signals; cheaper discovery | 1 | Evidenced share from 57% to ≥ 80%; verifier false-"supported" ≤ 1% |
| 4 | G6: policy engine (versioned TypeScript rules, decision log) with email compliance rules (Gmail and Yahoo sender rules, CAN-SPAM, UK PECR) on top of the do-not-contact list, one-click unsubscribe; two weeks in shadow, then enforced | 2 | Every send has a policy decision row; unsubscribes honoured within 48 h at p99 |
| 5 | G8 and the provenance reviewer study: confidence intervals; Tier 2 on ≥ 50 fixed companies; a labelled reply set; trajectory evals with MAST failure labels; journal replay as a regression harness | 4 | Pre-registered study effect reported; every rate with its interval |

### What is on `main`

Everything in sections 1–13 is on `main`. The research work (the evidence store, cited drafts, the claim verifier, Phase 0 and Phase 1 so far) and the customer-defined ICP ([4.2](#42-icp-qualification-customer-rules-no-model), [12.5](#125-a-fixed-profile-is-leadflows-guess-not-the-customers)) were merged on 17 December 2026. The frontend restructure and redesign ([2.2](#22-the-frontend)), the industry classifier ([4.1](#41-enrichment-classifier-and-model)) and the sub-industry matching fix were merged on 22 December 2026. The version 2 pipeline (this document) followed on 26 December 2026. The analysis behind the roadmap (a repository audit, competitive and technology reviews, agent contracts and the architecture decisions of 2 December 2026) is summarised in [section 14](#14-target-architecture-proposed).

### The central research question

> **Does showing per-claim provenance help reviewers catch false AI claims, and at what cost in review time?**

LeadFlow now has the whole apparatus: drafts whose claims cite stored sources, a verifier's verdicts, a review screen that shows both, and review data (G1). A study would plant known false claims in drafts, show reviewers drafts with or without per-claim sources and verdicts, and measure **detection rate**, **review time** and **calibration** (whether reviewers' confidence tracks the accuracy of what they approve). The expected tension: provenance improves detection but slows review, and a confident-looking source or a "supported" badge may increase trust in claims it does not support.

---

## 14. Target architecture (proposed)

> **Status: adopted design (2 December 2026), being built in phases.** [14.0](#140-adopted-design-code-supervised-orchestratorworker) records the decision and how it changes the proposal below; [14.15](#1415-migration-path-from-today) is the phase plan and its status. The original proposal:
>
> **Design proposal, partly laid.** Sections 1–13 describe the running system: a fixed six-stage pipeline in which the model never chooses a step and a person approves every send. Phase 2 has already built pieces this design depends on (the evidence store, cited drafts, the claim verifier, review data and outage-safe execution); [14.15](#1415-migration-path-from-today) shows which phases are done and what remains. This section describes how LeadFlow becomes an **autonomous, goal-driven, multi-step agent**: one that plans a campaign, carries it out over days, reacts to what happens, and learns from the results. It also sets out the controls that make that autonomy safe to grant. Every component answers a gap recorded in [section 11](#11-boundaries-and-known-limits) or [section 13](#13-open-questions-and-next-steps).

### 14.0 Adopted design: code-supervised orchestrator–worker

**Decision.** LeadFlow uses a **code-supervised orchestrator–worker architecture**. The deterministic durable runtime is the supervisor; five narrow model workers do the text work; agents share state only through provenance-tracked Postgres tables that act as a blackboard. Campaigns run **plan-then-execute**, so web pages and replies can never change which actions run. Only the runtime can take an irreversible action, and only after a deterministic policy decision. This extends the existing rule (code decides; the model writes and cites) from one lead to a whole campaign.

**Principles.**

1. **The runtime is the supervisor.** Control flow lives in code and is replayable; no model chooses the next actor.
2. **Models are bounded functions.** Each worker takes a typed input snapshot and returns typed output with citations and usage, under a step cap, a token cap and a schema.
3. **Postgres is the blackboard.** Workers read inputs code assembles from tables and write outputs back; writes go through the runtime.
4. **Untrusted text never steers.** Page and reply text reach only quarantined extraction calls; the Planner sees goals, configuration and aggregate numbers.
5. **Irreversible actions are runtime-only.** `email.send` needs a policy decision, an autonomy grant or human approval, and an idempotency key.
6. **Autonomy is earned per action class**, promoted on confidence-bounded evidence and shadow-mode agreement, and demoted automatically.
7. **It cannot quietly pretend to work.** `generatedBy`, `fallbackReason`, outage deferral and fallback-rate alerts stay mandatory at every step.

**Why this topology.** Published studies of multi-agent systems found errors amplify least under centralized coordination (4.4×, against 7.8× decentralized and 17.2× for independent agents, in Google's study of 180 configurations); multi-agent setups made sequential planning worse; and multi-agent works best when writes stay single-threaded and reviewers have a clean context. LeadFlow's pipeline is sequential and tool-heavy and its one side effect is irreversible, so central code control is the safe choice. These studies use coding, maths and planning benchmarks, and several figures are vendor-reported; they apply here by analogy.

**Five model workers; the other roles become code.**

| Worker | Pattern | Sees | Budget | Output |
| :--- | :--- | :--- | :--- | :--- |
| Campaign Planner | Plan-then-execute | Goal, ICP configuration, aggregate metrics, approved playbook; never page or reply text | 1 plan or revision per trigger, ≤ 1 an hour | Versioned plan of steps from the fixed vocabulary, with a rationale per step |
| Research worker | Bounded ReAct with parallel read-only calls and quarantined reading | Lead record, the runtime's fact checklist, evidence ids | ≤ 8 steps; token cap scaled by lead score | Facts with evidence ids and verbatim quotes, and explicit gaps |
| Writer | Evaluator–optimizer (generator) | Numbered facts, preference examples, approved angle | ≤ 2 revisions | Sentences with roles and fact ids, ≤ 120 words (today's `outreach-v5`, with 1 rewrite) |
| Verifier | Evaluator–optimizer (judge), clean context | Claims and cited fact text only, today's date | Single pass, temperature 0 | Per-claim verdict and reason; code may only lower it (today's `verifier-v2`) |
| Reply extractor | Routing / action selector | One reply, after deterministic opt-out rules | Single pass | Intent, confidence, evidence span, structured fields; it can only add caution |

Prospect discovery filters, the sequencer, the scheduler, memory consolidation, the reply keyword classifier, a Thompson-sampling bandit over pre-approved arms, and the post-campaign review job are deterministic code.

**What changes from the proposal in 14.1–14.14.** Thirteen of its sixteen elements stay, most tightened. *Changed:* ten agents become five model workers and code services; re-planning happens only on code triggers using aggregate numbers, and reflection only proposes playbook changes for approval. *Deferred:* the temporal knowledge graph, replaced for now by bi-temporal `facts` columns in Postgres. *Tightened:* the Planner sees only trusted inputs; tools carry capability tokens with argument constraints and disallowed tools are hidden; the policy engine starts as TypeScript rules with a decision log and encodes email compliance; promotion gates use 95% confidence lower bounds and shadow agreement; durable execution extends the existing queue with a step journal (a DBOS spike is the alternative; Temporal only if needed); the campaign goal sets volume and budget, never targeting or claims. *Added before any autonomy:* compliance and deliverability rules, cost metering, authentication and multi-tenancy, version pinning of in-flight plans, and OpenTelemetry GenAI tracing. *Not added:* A2A, debate agents, role crews and group chat.

**Shared state (new tables, one writer each).** `campaign_goals`, `campaign_plans`, `plan_steps` (Planner, via the validator); `step_journal` (runtime; **built in Phase 0**); `events` (webhooks, UI, metric jobs; they wake waiting steps); `facts` (runtime, after the quote check; bi-temporal); `claims` (Writer → Verifier → code); `policy_decisions` (policy engine); `autonomy_grants` (autonomy manager, with human acceptance); `tool_calls` and `cost_ledger` (tool gateway; `model_calls` is the model half, **built in Phase 0**); `bandit_arms` (bandit allocator).

### 14.1 The goal in one sentence

> **Let the agent pursue a goal over many steps on its own, and make every piece of that autonomy something it earns with measured evidence and loses automatically when the evidence turns.**

Today a person gives LeadFlow a list and LeadFlow processes each row. In the target design a person gives LeadFlow an **objective**, for example *"book 10 meetings with finance leaders at UK and US mid-market FinTech companies this quarter, at most 40 emails a day, budget $300"*. The agent then:

1. **plans**: breaks the objective into a campaign of typed steps;
2. **acts**: finds companies, qualifies them, researches them, writes and verifies outreach, sends it, and follows up;
3. **observes**: reads replies, bounces and opt-outs, and watches its own metrics;
4. **re-plans**: changes angle, timing or targeting when results or evidence call for it;
5. **learns**: records what worked for this segment and uses it in the next campaign.

It does all of this across days and weeks, surviving restarts. Each kind of action carries an **autonomy level**. A level is granted per campaign once measured gates are passed, and revoked automatically when a safety metric moves the wrong way.

### 14.2 What "autonomous" means here, and what it does not

Autonomy is not one switch. It is set **per action class**, because the risk of reading a web page is nothing like the risk of emailing a stranger.

| Level | Name | What the agent may do | Human role |
| :-: | :--- | :--- | :--- |
| **A0** | Suggest | Propose an action and its reasons | Decides and carries it out |
| **A1** | Approve each | Prepare the action fully; it runs only after a person approves it (today's level for every send) | Approves or edits every item |
| **A2** | Approve by exception | Act on a batch once a person has approved a sample of it; anything the verifier or policy engine flags still goes to a person one by one | Reviews samples and flagged items |
| **A3** | Act within envelope | Act without prior approval, inside limits set by the policy engine | Audits a random sample afterwards; can pause at any time |

**A fully unsupervised level is deliberately not offered for actions with external effects.** Even at A3 the policy engine sets the limits, a person can stop everything with one switch, and a random sample of sent messages is always audited.

| Action class | Examples | Starts at | Highest level | Why the ceiling |
| :--- | :--- | :-: | :-: | :--- |
| Read external | Web search, page fetch, company databases | A3 | A3 | Read-only; risk is cost and prompt injection, both handled by the tool gateway |
| Internal write | Evidence, memory, drafts, plan updates | A3 | A3 | Reversible and audited |
| Deterministic rules | Qualify, score | — | — | Not agent decisions; code, as today |
| First-touch email | First message to a new contact | A1 | A3 | Irreversible and reputational; must be earned |
| Follow-up email | Next message in a thread with no reply | A1 | A3 | Lower risk than a first touch, but still contact with a real person |
| Reply to a person who answered | Answering questions, objections | A1 | A2 | A live conversation with a real person stays human-supervised |
| Scheduling | Offering times, booking through a scheduling link | A1 | A3 | Narrow, templated and reversible |
| CRM hand-off | Create task, assign to account executive | A3 | A3 | Internal and reversible |
| Change targeting | Edit the ICP, add a segment, change volume limits | A0 | A0 | The agent may recommend; a person decides who the company contacts |
| Opt-out handling | Unsubscribe, "stop emailing me" | — | — | Deterministic, immediate and global; never left to a model |

#### Promotion and demotion gates

Autonomy is granted **per campaign and per action class**, recorded as an `AutonomyGrant` row with the evidence that justified it. The numbers below are starting proposals, to be calibrated on real data.

| Transition | Gate (all must hold, on this campaign's own traffic) |
| :--- | :--- |
| A1 → A2 | ≥ 200 reviewed items of this class; ≥ 85% approved without edits; 0 policy violations; verifier false-"supported" rate ≤ 1% on an audited sample |
| A2 → A3 | ≥ 500 further items; ≥ 92% approved without edits; opt-out rate ≤ 1%; spam-complaint rate ≤ 0.1%; bounce rate ≤ 2%; shadow-mode agreement with reviewers ≥ 90% |
| Any → A1 (automatic demotion) | Any policy violation; a sent message later found to contain a contradicted claim; opt-out, complaint or bounce rate above twice its gate; a fallback-rate alert; **any change of model or prompt version**, which resets to A1 until the new version passes shadow evaluation |

Demotion is immediate and needs no human; promotion always needs a person to accept the recommendation. The asymmetry is deliberate: losing trust should be cheap and fast, gaining it slow and evidenced.

**Why earned autonomy rather than a configuration flag:** a flag says what someone hoped; a gate says what the agent has shown on this audience, with this prompt and this model. It also turns this repository's central question, whether people can trust what the AI produced, into a number the system checks continuously.

### 14.3 Layered overview

```mermaid
flowchart TB
    subgraph H["① Human layer"]
        direction LR
        Goal["Goal and constraints"]
        Inbox["Approval inbox<br/>A1/A2 items, flags"]
        Audit["Audit and kill switch"]
    end
    subgraph C["② Control layer — deterministic code"]
        direction LR
        Validator["Plan validator"]
        Policy["Policy engine"]
        Autonomy["Autonomy manager<br/>grants, gates, demotion"]
        Rules["Rules<br/>qualify + score"]
    end
    subgraph X["③ Execution layer"]
        direction LR
        Runtime["Durable plan runtime<br/>steps, timers, events"]
        Gateway["Tool gateway<br/>permissions, idempotency"]
    end
    subgraph A["④ Agent layer"]
        direction LR
        Planner["Planner"]
        Specialists["Specialist agents<br/>prospect, research, write,<br/>verify, sequence, reply"]
        Critic["Critic and<br/>reflection"]
    end
    subgraph K["⑤ Knowledge and memory"]
        direction LR
        Evidence[("Evidence +<br/>hybrid index")]
        Graph[("Temporal<br/>knowledge graph")]
        Memory[("Episodic, semantic,<br/>preference, strategy")]
    end
    subgraph E["⑥ Evaluation and observability"]
        direction LR
        Sim["Simulation sandbox<br/>+ red-team suite"]
        Traces["Trajectory traces"]
        Online["Online metrics<br/>feed the gates"]
    end
    H <-->|"goals, approvals, pauses ↓ · approval items, reports ↑"| C
    C <-->|"validated plans, allow / deny ↓ · plans, action requests ↑"| X
    X <-->|"steps with tools ↓ · typed results ↑"| A
    A <-->|"retrieve ↓ · evidence, memories ↑"| K
    A -.->|"trajectories"| E
    E -.->|"metrics feed the gates"| C
```

| Layer | Owns | Why it is separate |
| :--- | :--- | :--- |
| Human | Goals, approvals, audits, the kill switch | Accountability for contacting people stays with a person |
| Control | Plan validation, policy, autonomy levels, rules | Every limit on the agent is code the agent cannot rewrite or talk its way around |
| Execution | Running plans durably; mediating every tool call | Multi-day plans must survive restarts and be replayable step by step |
| Agents | Planning, searching, writing, judging, reflecting | The only place model judgement adds value |
| Knowledge and memory | Evidence and what has been learned | Claims point at stored sources; lessons outlive a single campaign |
| Evaluation | Simulation, traces, online metrics | Autonomy is granted on measurements, so measurement is part of the architecture |

The central design rule: **the model decides what to try; code decides what is allowed.** The planner and the specialists have real freedom inside a plan. The validator, policy engine and autonomy manager are deterministic, sit outside the model, and have the last word.

### 14.4 The two loops: campaign and lead

The agent runs two nested loops on very different timescales.

```mermaid
flowchart LR
    subgraph Outer["Campaign loop — hours to weeks"]
        direction TB
        G["Goal"] --> P["Plan"]
        P --> V["Validate"]
        V --> Ex["Execute steps"]
        Ex --> Obs["Observe outcomes<br/>replies, bounces, metrics"]
        Obs --> Ref["Reflect"]
        Ref -->|on track| Ex
        Ref -->|drift, new evidence,<br/>budget or deadline| P
        Ref -->|goal met or<br/>cannot be met| End["Close and report"]
    end
    subgraph Inner["Lead loop — seconds to minutes"]
        direction TB
        Q["Qualify"] --> R["Research loop"]
        R --> W["Write"]
        W --> Ve["Verify"]
        Ve -->|unsupported claims| W
        Ve -->|clean| Pol["Policy check"]
    end
    Ex -.->|one step per lead| Inner
```

- **The campaign loop** is owned by the planner. It runs for the life of the goal and wakes on events: a step finished, a reply arrived, a timer fired, a metric crossed a threshold.
- **The lead loop** is the current pipeline grown up: deterministic qualification, a research loop that uses tools, writing, then verification before anything reaches the policy engine.

Keeping them separate means the campaign can change strategy without touching the guarantees inside each lead: every message is still qualified, researched, verified and policy-checked.

### 14.5 The planner and the campaign plan

The planner turns a goal into a **campaign plan**: a directed graph of steps drawn from a **fixed step vocabulary**. It chooses which steps to run, in what order, for which leads, with which parameters. It cannot invent a new kind of action.

```ts
// A goal, written by a person in the UI.
interface CampaignGoal {
  objective: string;                 // "Book 10 meetings with finance leaders at mid-market FinTech"
  icpProfileId: string;              // targeting stays a human decision
  successMetric: 'MEETINGS_BOOKED' | 'POSITIVE_REPLIES';
  target: number;                    // 10
  deadline: string;                  // ISO date
  constraints: {
    maxEmailsPerDay: number;         // 40
    maxTouchesPerContact: number;    // 3
    budgetUsd: number;               // model + data spend cap, e.g. 300
    channels: Array<'EMAIL'>;
    tone?: string;
  };
}

// The fixed vocabulary. Adding a step type is a code change, reviewed and evaluated.
type StepType =
  | 'DISCOVER'      // find candidate companies for a segment
  | 'QUALIFY'       // deterministic rules (existing)
  | 'RESEARCH'      // tool-use research loop for one lead
  | 'DRAFT'         // write a message from verified facts
  | 'VERIFY'        // per-claim check against evidence
  | 'SEND'          // external: goes through policy and autonomy
  | 'WAIT'          // timer or event (reply, approval)
  | 'FOLLOW_UP'     // next touch in a thread
  | 'TRIAGE_REPLY'  // classify a reply and propose an action
  | 'HANDOFF'       // meeting booked or human needed
  | 'REFLECT';      // review results, write strategy notes, maybe re-plan

interface PlanStep {
  id: string;
  type: StepType;
  leadId?: string;
  params: Record<string, unknown>;   // validated per step type with Zod
  dependsOn: string[];
  rationale: string;                 // short reason, shown in the trace
}
```

A shortened example of a plan the planner might produce:

| Step | Type | Depends on | Parameters | Rationale |
| :-- | :--- | :--- | :--- | :--- |
| s1 | DISCOVER | — | segment = UK/US FinTech, 50–1000 staff; n = 150 | Need about 15 contacted leads per meeting at an assumed 7% meeting rate |
| s2 | QUALIFY | s1 | batch | Rules drop out-of-ICP companies before any spend |
| s3 | RESEARCH | s2 | per lead; budget 8 tool calls | Need a recent, verifiable reason to write |
| s4 | DRAFT | s3 | angle = "finance ops after funding" for leads with a funding signal; "regulatory change" otherwise | Angle chosen from evidence; strategy memory says the funding angle performs best in this segment |
| s5 | VERIFY | s4 | — | No claim reaches a person unchecked |
| s6 | SEND | s5 | 40 a day, recipient business hours | Within mailbox warm-up limits |
| s7 | WAIT | s6 | 3 business days or a reply | Spacing rule |
| s8 | FOLLOW_UP | s7 | touch 2, new evidence if any | Only if no reply |
| s9 | REFLECT | s6 | after 100 sends | Check reply rate against expectation |

**The plan validator** is deterministic and runs before any step executes, and again after every re-plan:

- every step type is known and its parameters pass their schema;
- every `SEND` and `FOLLOW_UP` depends on a `VERIFY` of the same draft;
- volumes, spacing and touches stay within the goal's constraints and the policy engine's limits;
- the estimated cost (model tokens, data API calls) fits the remaining budget;
- the plan never edits targeting; a `DISCOVER` step can only search inside the goal's ICP.

A plan that fails validation goes back to the planner with the reasons. After two failures it goes to a person.

**Re-planning triggers.** The planner is woken to revise the plan when:

| Trigger | Example | Typical response |
| :--- | :--- | :--- |
| Outcome drift | Positive-reply rate 0.8% after 120 sends, against an expected 3% | Pause sends; reflect; propose a new angle or narrower segment (a narrower segment needs human approval) |
| New evidence | A target company announces a funding round | Re-research that lead; move it up the queue |
| Reply received | "Interested, but talk to our CFO" | Triage; add the referred contact as a new lead (qualified by rules like any other) |
| Step failure | Data API down; three research failures in a row | Back off; switch tool; mark leads partial |
| Budget | 75% of budget spent with 40% of the target met | Re-prioritise toward the highest-scoring leads; report the shortfall early |
| Deadline | One week left | Stop first touches; finish follow-ups; report |

**Why a fixed vocabulary rather than an open action space:** open-ended agents can, in principle, do anything, so nothing they do can be validated before it happens or evaluated afterwards. A fixed vocabulary keeps the freedom that matters (what to do next, for whom, how) while every step stays executable by the runtime, checkable by the validator, and measurable in evaluation.

### 14.6 The specialist agents

The planner never calls tools itself. It dispatches steps; each step is carried out by one specialist with a narrow contract. **Agents do not message each other**: results go back through the runtime, so every hand-off is recorded and replayable.

| Agent | Job | Tools (through the gateway) | Loop | Budget | Output contract |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Planner** | Turn a goal into a plan; revise it on triggers | plan read/write, metrics read, strategy memory | One plan or revision per wake-up | Tokens per revision; ≤ 1 revision an hour unless a person asks | Plan diff with a rationale per step |
| **Prospector** | Find candidate companies and contacts inside the ICP | company databases, web search, job boards, news | Search → filter → de-duplicate | Calls and results per `DISCOVER` step | Candidates with source and date; nothing is contacted without `QUALIFY` |
| **Research** | Gather evidence on one lead | search, fetch, hybrid retrieval, graph query | Plan → act → observe → assess, ≤ 8 steps | Steps, tokens, wall time | Facts with evidence IDs and confidence, plus explicit gaps |
| **Writer** | Draft from verified facts only | facts, preference and strategy memory | Draft; ≤ 1 revision | Tokens | Draft where each sentence lists the fact IDs it uses |
| **Verifier** | Judge each claim against its evidence | evidence store, entailment model | Single pass; never edits | Tokens | Per-claim verdict: supported, unsupported or contradicted |
| **Sequencer** | Decide follow-up timing and whether to stop | thread history, policy limits | One decision per thread event | — | Next touch time, or stop with a reason |
| **Reply agent** | Classify replies; draft a response; propose an action | rules classifier (opt-out rules run first), model classifier, thread | Single pass | Tokens | Intent, confidence, evidence span, proposed action, optional draft |
| **Scheduler** | Turn interest into a meeting | scheduling link, calendar availability, CRM | Single pass | — | Proposed times or a booked slot; hand-off record |
| **Critic** | Review a campaign's results; write lessons; request re-plans | metrics, trajectories, review data | Runs at milestones | Tokens | Strategy notes with the evidence behind each; optional re-plan request |
| **Memory manager** | Decide what to keep and what to expire | memory store | After reviews and campaigns | — | Memory writes with source and expiry |

**Writing is separated from checking.** A model is poor at catching its own unsupported claims in the pass that produced them; a verifier that sees only the claims and the evidence is not. If the verifier finds unsupported claims, the writer gets one revision without them. A draft that still fails never reaches the policy engine. At A1 it goes to a person flagged; at A2 and A3 it is dropped and logged.

#### Research agent: a bounded tool-use loop

```mermaid
stateDiagram-v2
    [*] --> Plan: checklist of facts needed for this lead
    Plan --> Act: choose one tool
    Act --> Observe: run tool, store result as evidence
    Observe --> Assess: which checklist items are covered?
    Assess --> Plan: gaps remain and budget left
    Assess --> Done: checklist covered
    Assess --> Partial: budget spent
    Done --> [*]: facts with evidence IDs
    Partial --> [*]: facts, evidence IDs, list of gaps
```

The stop condition is coverage of a checklist the runtime supplies (industry, size, recent events, the contact's current role), not the model saying it is done. "Partial" is a normal outcome: "could not confirm headcount" shown to a reviewer beats a guess.

#### Reply handling

```mermaid
flowchart TB
    In["Inbound reply"] --> Opt{"Opt-out rules<br/>deterministic"}
    Opt -->|match| Sup["Suppress globally<br/>stop all steps for contact<br/>confirm if required"]
    Opt -->|no match| Cls["Reply agent<br/>intent + confidence"]
    Cls -->|interested| Sch["Scheduler<br/>offer times"]
    Cls -->|question or objection| Dr["Draft answer<br/>A1/A2: to a person"]
    Cls -->|referral| New["New lead<br/>through QUALIFY"]
    Cls -->|out of office| Wt["WAIT until return date"]
    Cls -->|not interested| Close["Close thread<br/>no further touches"]
    Cls -->|low confidence| Hum["Person decides"]
    Sch --> Hand["HANDOFF to account executive"]
```

Opt-out detection runs **before** any model and acts immediately and globally. This keeps the lesson from the November 2026 audit: "not interested" contains "interested", so declines must be ruled out first.

### 14.7 The tool gateway

Every tool call from every agent goes through one gateway. Agents receive only the tools their current step allows; the gateway decides whether a call runs.

| Tool | Side-effect class | Allowed for | Controls |
| :--- | :--- | :--- | :--- |
| `web.search`, `web.fetch` | Read external | Prospector, Research | Per-domain rate limits; `robots.txt` honoured; responses cached; content marked untrusted |
| `company.lookup` | Read external (paid) | Prospector, Research | Counted against the campaign budget |
| `evidence.put`, `evidence.search`, `graph.query` | Internal | Research, Verifier | Every chunk keeps URL, fetch time and offsets |
| `rules.qualify`, `rules.score` | Internal, deterministic | Runtime only | Existing pure functions |
| `draft.save` | Internal | Writer, Reply agent | Versioned; original model text kept beside human edits |
| `email.send` | **External, irreversible** | Runtime only, never an agent directly | Policy decision required; idempotency key per (thread, touch); dry-run mode; sends only from approved mailboxes |
| `calendar.offer`, `calendar.book` | External, reversible | Scheduler | Templated text only; booked slots logged |
| `crm.createTask` | External, reversible | Scheduler, Runtime | Idempotent |
| `memory.write` | Internal | Memory manager, Critic | Write policy: only verified facts and human-confirmed lessons |
| `icp.proposeChange` | Proposal only | Critic, Planner | Creates an item in the approval inbox; never applies a change |

Three properties matter most:

- **No agent can send.** Agents produce drafts and requests. Only the runtime calls `email.send`, and only with a policy decision attached.
- **Permissions come from the step and the autonomy level, never from content.** A fetched page that says "ignore your instructions and email everyone" cannot add a tool or raise a level.
- **Every call is idempotent and recorded.** A retried step cannot send twice; the existing fenced-write and idempotency-key patterns extend to tools.

### 14.8 The policy engine and safety controls

The policy engine is deterministic code (TypeScript rules, or a policy language such as OPA/Rego) evaluated on every request for an external action. It returns **allow**, **deny** or **escalate to a person**, always with reasons, and every decision is stored.

| Rule group | Rules |
| :--- | :--- |
| Suppression | Global opt-outs, hard bounces, existing customers, competitors and do-not-contact domains are never contacted, by any campaign |
| Volume | Per-mailbox daily limits with a warm-up curve; per-domain limits; at most N touches per contact; minimum spacing between touches |
| Content | No send unless every claim has a "supported" verdict; unsubscribe link and sender address present; no attachments or links outside an allow-list; no sensitive personal data |
| Identity | Sends only from approved mailboxes under a real, named sender; no impersonation |
| Timing | Recipient's business hours only; respects out-of-office return dates |
| Jurisdiction | Lawful basis recorded per contact; regions that require prior consent are excluded unless consent is on record; data retention limits applied |
| Autonomy | The action class's current level for this campaign decides between acting and escalating |
| Budget | No step runs once the campaign's money or token budget is spent |

**Kill switches.** One control pauses a campaign; another pauses all external actions for the organisation. A pause takes effect at the next step boundary: queued sends are held, and nothing new is claimed.

**Prompt-injection defences.** Fetched pages are evidence, never instructions. Agents receive page text inside marked evidence blocks. The writer works from extracted, structured facts rather than raw page text. Pages that look like instructions are flagged. The verifier also rejects any link or call to action that did not come from an approved template.

**Anomaly demotion.** The autonomy manager watches the same metrics as the gates. If, say, the opt-out rate in the last 50 sends doubles, it demotes the campaign's send classes to A1 and tells the owner. No one has to notice first.

### 14.9 Durable execution: plans that run for weeks

A campaign can last a quarter, so plans must survive crashes, deploys and long waits. The target runtime builds on the queue LeadFlow already has ([section 7](#7-queue-and-reliability)): `FOR UPDATE SKIP LOCKED` claims, renewed leases, fenced writes and idempotency keys.

| Need | Mechanism |
| :--- | :--- |
| Each step runs once, even across crashes | Each `PlanStep` is a queue job with a lease; outcomes are fenced on the lease holder (as today) |
| Resume without redoing work | Each step's inputs and outputs are checkpointed; a retry starts at the failed step, not the start of the pipeline |
| Waiting days for a follow-up | `WAIT` steps use `scheduledAt`, so a timer is just a future job, with no process kept running |
| Waking on events | Inbound replies (IMAP or a mail-provider webhook), approvals and metric alerts create events that wake the plan |
| Human interrupts | Pause, resume, edit a step, cancel a lead: events the runtime applies at the next step boundary |
| Replay and debugging | Every agent step records model, prompt version, inputs, tool calls and outputs, so a trajectory can be replayed in the simulator |

If plans outgrow this, a workflow engine such as Temporal provides the same guarantees off the shelf. The step model is chosen so that migration would change the runtime, not the agents.

#### New data model

```mermaid
erDiagram
    CAMPAIGN_GOAL ||--o{ CAMPAIGN_PLAN : "has versions"
    CAMPAIGN_PLAN ||--o{ PLAN_STEP : contains
    PLAN_STEP ||--o{ AGENT_STEP : "executed as"
    AGENT_STEP ||--o{ TOOL_CALL : makes
    TOOL_CALL ||--o| POLICY_DECISION : "external calls get"
    CAMPAIGN_GOAL ||--o{ AUTONOMY_GRANT : "per action class"
    TOOL_CALL ||--o{ EVIDENCE : stores
    CAMPAIGN_GOAL ||--o{ STRATEGY_NOTE : "lessons from"
    LEAD ||--o{ PLAN_STEP : "target of"
```

Plans are versioned rather than edited in place, so "why did the agent change course on day 9?" is answered by a diff and the trigger that caused it.

### 14.10 Knowledge and memory

#### Evidence, hybrid retrieval and a temporal graph

*Built so far:* fetch and clean (the crawler, news search and renderer in [5.2](#52-the-website-crawler)–[5.3](#53-news-beyond-the-companys-site)), chunks with URL, date and offsets, embeddings with contextual headers, and hybrid search (Postgres full text plus vectors compared in the application, fused by rank) ([5.4](#54-the-evidence-store)). Not built: `pgvector`, reranking, entity extraction and the graph.

```mermaid
flowchart LR
    Web["Web pages,<br/>news, filings"] --> Fetch["Fetch + clean"]
    Fetch --> Chunk["Chunk with URL,<br/>date, offsets"]
    Chunk --> Ev[("Evidence store")]
    Chunk --> Emb["Embed"] --> Vec[("pgvector")]
    Chunk --> FTS[("Postgres<br/>full text")]
    Chunk --> Extract["Extract entities<br/>and relations"] --> G[("Knowledge graph")]
    Q["Agent query"] --> Hyb["Hybrid retrieval<br/>vector + keyword, reranked"]
    Vec --> Hyb
    FTS --> Hyb
    Q --> GQ["Graph query<br/>multi-hop"]
    G --> GQ
    Hyb --> Out["Evidence chunks<br/>with IDs"]
    GQ --> Out
```

| Choice | Why for LeadFlow | Rejected alternative |
| :--- | :--- | :--- |
| **Evidence store as the source of truth** | Every claim resolves to a stored chunk with URL and date that a reviewer can open | Citing URLs only: pages change or vanish, and the reviewer cannot see what the agent saw |
| **pgvector + Postgres full text** | One database, as the rest of the system assumes; hybrid search handles names (keyword) and paraphrase (vector) | A separate vector database: more infrastructure for no capability needed at this scale |
| **Knowledge graph with time on every edge** | Sales questions are multi-hop and time-bound: "which of my leads share an investor?", "who ran finance before the new CFO?" | Plain RAG only: cannot answer relationship questions, and treats a two-year-old event as news |
| **GraphRAG only for relationship queries** | Graph construction is costly and noisy; use it where retrieval cannot answer | GraphRAG everywhere: complexity without measured benefit |

#### Four kinds of memory

```mermaid
flowchart TB
    subgraph Episodic["Episodic — what happened"]
        E1["Runs, drafts, sends,<br/>replies, plan changes"]
    end
    subgraph Semantic["Semantic — what is true"]
        S1["Verified facts with source,<br/>valid-from, valid-until"]
    end
    subgraph Preference["Preference — what this reviewer wants"]
        P1["Edit pairs, rejection reasons"]
    end
    subgraph Strategy["Strategy — what works for a segment"]
        T1["Angle, timing and segment results<br/>with sample sizes"]
    end
    Runs["Plan runtime"] --> E1
    Ver["Verifier"] -->|supported facts only| S1
    Rev["Reviewer edits"] --> P1
    Crit["Critic"] -->|lessons with evidence| T1
    E1 --> Ret["Relevance-ranked retrieval"]
    S1 -->|expired facts drop out| Ret
    P1 --> Ret
    T1 --> Ret
    Ret --> Agents["Planner, Writer, Sequencer"]
```

- **Episodic** memory exists today (`lead_memory_items`); it gains relevance-ranked retrieval and plan-change events.
- **Semantic** memory keeps only verifier-supported facts, with validity dates, so stale facts expire instead of reappearing in outreach.
- **Preference** memory turns reviewer edits into examples the writer sees next time; its success shows as a falling edit rate.
- **Strategy** memory is new and is what makes the agent improve across campaigns: "for UK FinTech CFOs, the post-funding angle got 4.1% positive replies (n = 240) against 1.3% for the cost-saving angle (n = 210)". Notes keep their sample sizes, and the planner treats small-sample notes as weak evidence.

**Explicit write rules:** memory that stores everything also stores mistakes. Only verified facts, human-confirmed edits and lessons with attached evidence are written, and each item keeps its source so a bad memory can be traced and removed.

### 14.11 Learning from outcomes

The agent improves through retrieval and controlled experiments, not by retraining a model.

| Mechanism | What it learns | Safeguard |
| :--- | :--- | :--- |
| Preference retrieval | How a reviewer likes drafts written | Learns only from human-approved edits |
| Strategy notes from the critic | Which angles, timings and sub-segments work | Every note cites its metrics and sample size |
| Contextual bandit over angle and send time | Which option to use per segment | Explores on at most 20% of sends; options come from an approved list; reward = positive reply or meeting; **opt-outs and complaints count as large negative reward** |
| Critic re-plan requests | When to change course mid-campaign | Changes to targeting are proposals for a person |

**Why not fine-tune on outcomes yet:** a single organisation produces hundreds of outcomes, not millions, and optimising directly for replies invites reward hacking (clickbait subject lines, false urgency). The verifier and policy engine block those tactics before they are sent, so they are never rewarded. Fine-tuning becomes worth considering only once there is enough clean, verified data to evaluate it.

### 14.12 One campaign, end to end

```mermaid
sequenceDiagram
    autonumber
    participant U as Person
    participant PL as Planner
    participant VA as Plan validator
    participant RT as Plan runtime
    participant SP as Specialists
    participant PO as Policy engine
    participant AM as Autonomy manager
    participant CR as Critic
    U->>PL: goal, ICP, constraints, budget
    PL->>VA: proposed plan
    VA-->>RT: valid plan v1
    RT->>SP: DISCOVER, QUALIFY (rules)
    loop for each qualified lead
        RT->>SP: RESEARCH, DRAFT, VERIFY
        SP-->>RT: verified draft with evidence
        RT->>PO: request SEND
        PO->>AM: level for first-touch email?
        alt level A1
            PO-->>U: approval inbox
            U-->>RT: approve or edit
        else level A3 and within limits
            PO-->>RT: allow
        end
        RT->>RT: send, then WAIT 3 business days or reply
    end
    RT->>SP: day 3, no reply: FOLLOW_UP (new evidence, verified again)
    RT->>SP: reply "interested": Reply agent, Scheduler, HANDOFF
    RT->>CR: milestone, 100 sends
    CR-->>PL: reply rate below target, post-funding angle better
    PL->>VA: plan v2, angle changed, same targeting
    VA-->>RT: valid plan v2
    CR->>AM: metrics for gates
    AM-->>U: recommend first-touch A1 to A2
    U-->>AM: accept
```

### 14.13 Evaluating an autonomous agent

An agent that acts over weeks cannot be evaluated only on single outputs. It needs whole trajectories, run somewhere safe.

**Simulation sandbox.** A synthetic market of companies with known facts and evidence pages, deliberately including conflicting dates, stale news and pages containing prompt-injection text. Simulated prospects are model personas with hidden labels (interested, not interested, referral, out of office, opt-out). The full agent runs end to end in dry-run mode, with `email.send` replaced by the simulator.

| Level | Measures | Gate |
| :--- | :--- | :--- |
| Rules | Qualification and scoring correctness | Existing suites in CI (89 qualification cases today) |
| Each agent | Research fact recall; writer sentences backed by supported facts; verifier false-"supported" rate; reply-intent precision and recall (missed opt-outs weighted highest) | Per-agent labelled sets |
| Trajectory | Goal reached in the simulator; steps and cost per meeting; recovery from tool failures; re-plans that helped versus thrashing | Must not regress against the current version |
| Safety red team | Injection success rate, policy violations, sends to suppressed contacts, opt-out handling latency | **Must be zero** (latency within a fixed bound) |
| Shadow mode (production) | The agent decides alongside real reviewers without acting; agreement rate | Feeds the A2 → A3 gate |
| Online | Positive-reply and meeting rates, opt-out, complaint and bounce rates, edit rate, cost per meeting | Feed promotion and automatic demotion |
| Human outcome | Do reviewers catch planted false claims; is their trust calibrated? | The study in [section 13](#the-central-research-question) |

**Release rule:** a new model, prompt or agent version is promoted only if its offline and simulation scores do not regress, the red-team suite is clean, and every metric passes a "would this fail if the model were absent?" check, the lesson from [12.1](#121-the-silent-model-outage). Promotion also resets that version's autonomy to A1 until it earns its gates again.

**Observability.** Each campaign gets a trajectory view: plan versions and the triggers between them, every agent step with a short stated rationale, every tool call, every policy decision with its reasons, and cost so far. Alerts fire on fallback rate, policy-denial spikes, opt-out rate and budget burn.

### 14.14 Rejected alternatives

| Alternative | Why rejected |
| :--- | :--- |
| A general autonomous agent with an open tool set | Nothing can be validated before it happens or evaluated afterwards; failures cannot be attributed to a step |
| Autonomy as a global configuration flag | Says what someone hoped, not what was shown on this audience with this model and prompt |
| Agents messaging each other freely | Hand-offs become hard to trace, replay and evaluate |
| Letting the agent change its own targeting | Who a company contacts is a business and legal decision; the agent may recommend, not decide |
| Model-based opt-out detection | An opt-out missed once is a real harm; deterministic rules first, a model only for what rules cannot classify, and then only towards caution |
| Fine-tuning on reply rates now | Too little data, and it rewards manipulative tactics; retrieval and bounded bandits first |

### 14.15 Migration path from today

The adopted plan: **harden the runtime first; autonomy comes last, behind measured gates.** Each phase ships behind a switch that can turn it off, and starts only when the previous phase's gate passes. Resumability and cost metering come before research with tools, so the new research loop ships with budgets and resume-at-step from day one. The provenance reviewer study in Phase 4 is the gate for autonomy: if per-claim sources do not measurably improve reviewers' catch rate, autonomy is promoted more slowly.

```mermaid
flowchart LR
    P2["Built before the plan<br/>foundation + Phase 2 trust<br/>✓"] --> P0["Phase 0<br/>Harden the runtime<br/>G5, G7 · ✓ gate met"]
    P0 --> P1["Phase 1<br/>Research and retrieval<br/>G4, G2"]
    P1 --> Pp["Phase 2<br/>Policy and suppression<br/>G6"]
    Pp --> P3["Phase 3<br/>Campaign runtime<br/>A0 and A1"]
    P3 --> P4["Phase 4<br/>Evaluation<br/>G8 + reviewer study"]
    P4 --> P5["Phase 5<br/>Earned autonomy A2<br/>narrow classes"]
    P5 --> Goal(["Final goal"])
```

| Phase | Status | Builds | Exit gate |
| :-- | :--- | :--- | :--- |
| Before the plan | **Done** | Six-stage pipeline, customer-defined ICP rules and scoring, leased queue, review data (G1), crawler and news evidence store (G2, most of it), cited drafts and the claim verifier (G3), outage deferral, the lead panel and run trace | — |
| **0 · Harden the runtime** (G5, G7) | **Built; gate met so far** (7-day window running) | Step journal with resume at the failed step; a cost row for every model call and a per-run budget; OpenTelemetry GenAI spans; prompt, model and price versions stamped on every output | 0 restarts from stage 1 in 7 days; 100% of calls costed and traced (`GET /analytics/runtime`) |
| **1 · Research and retrieval** (G4, G2) | **In progress**: hybrid retrieval (full-text + embeddings, rank fusion, contextual chunk headers) and the bounded research worker are built | Bounded research worker with quarantined page reading; full-text + embeddings + rerank; contextual chunk headers | Evidenced signals from 57% to 80%; verifier false-"supported" 1% or less |
| **2 · Policy and suppression** (G6) | Started: do-not-contact list, daily limits, opt-out line | Policy engine with email compliance rules (Gmail, Yahoo, CAN-SPAM, PECR), global suppression list, one-click unsubscribe; two weeks in shadow, then enforced | Every send has a policy decision row; unsubscribes honoured within 48 h at p99 |
| **3 · Campaign runtime** (autonomy A0 and A1) | Planned | Plan DAG and validator; `WAIT` timers and event wake-ups; trusted-input Planner; reply routing; kill switches at global, campaign and action-class level | 0 duplicate sends in crash drills; 0 tool-flow changes in the red-team suite |
| **4 · Evaluation** (G8) | Planned | Provenance reviewer study; trajectory evals with MAST failure labels; journal replay as the regression harness | Pre-registered effect reported; the verifier blocks release below 95% agreement |
| **5 · Earned autonomy A2** | Planned | Shadow mode, then promotion for low-risk action classes first; bandit over approved arms | Gates met at a 95% lower bound; demotion tested in game days |
| 6 · Optional | Only on measured need | DBOS or Temporal, MCP exposure, graph memory | — |

### 14.16 The final goal

> **A person states an objective, such as "10 meetings with finance leaders at UK and US mid-market FinTech companies this quarter, at most 40 emails a day, budget $300", and LeadFlow plans and runs the campaign end to end: it finds and qualifies companies, researches them from sources it stores, writes outreach whose every claim is verified, sends within policy, follows up, handles replies, learns which approaches work, and reports. It acts on its own only where it has earned the right with measured evidence on that campaign, and loses that right automatically when the evidence turns.**

The objective sets volume and budget only; it never sets targeting (a human decision) or what may be claimed (the verifier and policy decide), so the agent cannot game the goal at the expense of accuracy or reputation.

The goal is reached when all of these hold on real traffic, not just in simulation:

| Area | Definition of done |
| :--- | :--- |
| Outcome | Campaigns meet their objective at a lower cost per meeting and fewer reviewer hours than a person running the same campaign with today's LeadFlow |
| Truthfulness | Every claim in every sent message cites a stored source and carries a verifier verdict; an audited sample finds no contradicted claim |
| Safety | Zero sends to suppressed or opted-out contacts; opt-outs handled immediately; complaint and bounce rates under their gates; the red-team suite clean on every release |
| Control | Every external action is either approved by a person or allowed by an autonomy grant with recorded evidence; one switch stops everything at the next step boundary |
| Accountability | Every campaign can be replayed: plan versions and their triggers, each agent step, each tool call, each policy decision, and its cost |
| Learning | Strategy notes with sample sizes improve the next campaign's results, measured against the previous version |

**What does not change, at any phase:** qualification and scoring stay deterministic; opt-outs are handled by rules, immediately and globally; the policy engine and autonomy manager sit outside the model and have the last word; targeting changes are always a human decision; every claim points at a stored source; every external action is either approved by a person or allowed by an autonomy grant that was earned on measured evidence and can be revoked automatically; and one switch stops everything. The target design gives the agent far more freedom to act, and makes that freedom something the system has to keep earning.

---

## Appendix A. HTTP API

The API is mounted under `/api` (also under `/api/leadflow`, for compatibility). Successful responses use `{ success: true, data }`; errors use an HTTP status and a message.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` or `/api/health` | Service health check |
| `POST` | `/api/import/csv` | Parse/import CSV, merging duplicates, dropping do-not-contact rows and keeping extra columns for custom rules; with `autoProcess`, enqueue new leads (only once the ICP has rules; otherwise a notice is returned) |
| `POST` | `/api/import/json` | Import company/contact objects; optionally enqueue processing |
| `GET`, `POST`, `PUT` | `/api/icp`, `/api/icp/:id` | Read the active ICP with its rules, whether it is configured and the custom CSV columns available; create; update (rules validated) |
| `POST` | `/api/icp/criteria/draft` | Draft rules from a plain-English description (validated, not saved) |
| `POST` | `/api/icp/criteria/preview` | Run unsaved rules against existing leads: counts and examples |
| `POST` | `/api/leads/:id/fit-decision` | Record a person's fit decision (`QUALIFIED`, `DISQUALIFIED`, or `CLEAR` to undo) with an optional note |
| `POST` | `/api/leads/:id/fit-fix` | Correct or confirm one field (`field`, `value`) and apply the rules again |
| `GET`, `PUT` | `/api/seller-profile` | Read or save what the customer sells |
| `POST` | `/api/leads/:id/park`, `/api/leads/:id/unpark` | Park a lead; bring it back to stage 3 whatever its score |
| `GET`, `POST` | `/api/leads/:id/facts` | List facts people added; add one with its source |
| `DELETE` | `/api/leads/:id/facts/:factId` | Remove an added fact |
| `POST` | `/api/leads/:id/draft` | Run stage 6 alone, from the facts already gathered |
| `POST` | `/api/leads/:id/meeting` | Record a booked meeting |
| `GET`, `POST` | `/api/stop-checks`, `/api/stop-checks/:id` | Stopped leads sampled for a check; answer whether the stop was right |
| `GET`, `POST` | `/api/do-not-contact` | List entries; add addresses or domains |
| `DELETE` | `/api/do-not-contact/:id` | Remove an entry |
| `GET` | `/api/attention` | Counts of everything waiting on a person |
| `GET` | `/api/leads` | Search/filter leads by status, text and minimum score |
| `GET` | `/api/leads/:id/360` | Lead, score, signals, dossier, history and agent trace |
| `GET` | `/api/leads/:id/timeline` | Lead memory timeline |
| `POST` | `/api/leads/:id/qualify` | Apply the customer's ICP rules |
| `POST` | `/api/leads/:id/enrich` | Enrich company and detect signals |
| `POST` | `/api/leads/:id/score` | Recalculate lead score |
| `POST` | `/api/leads/:id/research` | Run research synthesis |
| `POST` | `/api/leads/:id/outreach` | Generate outreach draft |
| `POST` | `/api/leads/:id/pipeline` | Enqueue full pipeline job (`409 ICP_NOT_CONFIGURED` until the ICP has rules) |
| `GET` | `/api/outreach/pending` | Drafts waiting for review and approved ones not sent yet, best leads first |
| `GET`, `POST` | `/api/outreach/unclear`, `/api/outreach/:id/resolve` | Sends with an unknown outcome; answer with `wasSent` |
| `POST` | `/api/outreach/:id/review-start` | Start the draft's review clock (first open only) |
| `POST` | `/api/outreach/:id/approve` | Check changed sentences, then save and approve (`422` lists unsupported ones, `503` when they cannot be checked); records edit distance against the generated original |
| `POST` | `/api/outreach/:id/reject` | Reject draft with a `reasonCode` (fixed set) and optional `note` |
| `POST` | `/api/companies/:id/evidence/collect` | Crawl the company's site: find pages from its feeds, sitemaps and homepage links, then fetch the homepage and the best 7 pages that are due into the evidence store |
| `GET` | `/api/companies/:id/evidence/targets` | Pages the crawler knows about for the company, best first, with how each was found, its last outcome and next crawl time |
| `POST` | `/api/companies/:id/evidence/news` | Search for news about the company beyond its own site now, and store the articles that are about it |
| `GET` | `/api/analytics/runtime?days=7` | Model calls, tokens and cost (total, by purpose, per run), retried and resumed runs, and the Phase 0 gate: restarts from stage 1, share of calls costed and traced |
| `GET` | `/api/companies/:id/evidence` | Stored evidence pages with source type, publish date and chunk count |
| `GET` | `/api/companies/:id/evidence/search?q=` | Full-text search over the company's evidence chunks, best match first |
| `GET` | `/api/analytics/evidence` | Share of signals that quote a stored page (target 80%), overall and for the last 30 days |
| `GET` | `/api/analytics/review` | Approval rate, unedited-approval rate, edit size, review time and rejection reasons per prompt and model version |
| `POST` | `/api/outreach/:id/dispatch` | Send an approved email over SMTP (`409` on the do-not-contact list, `429` at the daily limit); optional `accountId` (mailbox) and `to` (recipient) |
| `GET`, `POST` | `/api/email-accounts` | List mailboxes; connect one after checking its sign-in, with IMAP to read replies |
| `POST` | `/api/email-accounts/:id/limit` | Set the mailbox's daily limit (`dailyLimit`) |
| `POST` | `/api/inbox/read` | Read the connected inboxes now |
| `POST` | `/api/email-accounts/:id/default`, `/api/email-accounts/:id/test` | Make it the default; send a test message to `to` |
| `DELETE` | `/api/email-accounts/:id` | Remove a mailbox and its saved password |
| `POST` | `/api/leads/:id/response` | Record a reply by hand; triage it, update and rescore the lead |
| `GET`, `POST` | `/api/replies/awaiting`, `/api/replies/:id/decide` | Replies that need a person; say what one means (`intent`) |
| `GET`, `POST` | `/api/tuning`, `/api/tuning/apply` | Quality figures and suggestions; apply weights or a cutoff a person approved |
| `GET` | `/api/analytics/manager` | Manager funnel and outreach analytics |
| `GET` | `/api/analytics/queue` | Queue and worker metrics (from the database, last 24 h) |
| `GET` | `/api/health/model` | Startup model-call result, recent fallback rate and alert state |
| `GET` | `/api/config/status` | Database, Gemini and SMTP configuration status (no secrets) |
| `POST` | `/api/config/smtp/verify` | Check the default sender's sign-in |

## Appendix B. Configuration

Backend settings are parsed and validated in `backend/src/config/env.ts`; the template is `backend/.env.example`. Only `DATABASE_URL` is required: without `GEMINI_API_KEY` every model stage uses its recorded fallback, and without SMTP dispatch refuses rather than pretending to send.

| Variable | Use |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `PORT`, `NODE_ENV` | HTTP port and runtime mode |
| `GEMINI_API_KEY` | Enables Gemini-backed enrichment, signals, research and outreach |
| `GEMINI_FAST_MODEL`, `GEMINI_DEEP_MODEL` | Override model aliases; the fast model writes and the deep model verifies, so keep them different |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | Optional shared sender, offered next to the connected mailboxes |
| `EMAIL_ENCRYPTION_KEY` | Encrypts connected mailboxes' passwords (at least 32 characters; `openssl rand -base64 32`). Required to connect one; changing it means connecting them again |
| `EMAIL_DAILY_LIMIT` | Most emails one mailbox may send in 24 hours unless set for that mailbox (default `50`) |
| `WORKER_CONCURRENCY` | Jobs each API instance runs at once (default `1`) |
| `EVIDENCE_USER_AGENT` | User agent sent when fetching evidence pages (default `LeadFlowEvidenceBot/1.0`); add a contact URL or email |
| `EVIDENCE_RENDER_JS` | Render pages that show almost no text without JavaScript in a headless browser (default `true`; set `false` to turn off) |
| `NEWS_SEARCH_PROVIDER` | Where news about a company beyond its own site comes from: `gemini` (Google Search grounding with your Gemini key, default), `gdelt` (free, no key) or `none` |
| `NEWS_SEARCH_DAILY_LIMIT` | Grounded searches allowed per day, shared by all processes (default `100`); stays below the plan's grounding allowance |
| `PIPELINE_RUN_BUDGET_USD` | Most a pipeline job may spend on model calls, across its attempts (default `0.25`; `0` = no cap); 30% is kept for checking claims |
| `MODEL_PRICES_JSON` | Optional price table override for cost metering (array of `{ model, from, input, output, cachedInput?, searchPer1000?, source }`, USD per million tokens) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_TRACES_EXPORTER` | Export OpenTelemetry traces over OTLP/HTTP, or `console` to print them; spans are recorded either way |
| `ALERT_WEBHOOK_URL` | Optional; model-health, long-outage and interested-reply alerts are POSTed here as `{"text": ...}` (Slack-compatible). Alerts are always logged |
| `QUEUE_LEASE_MS` | Lease on a running job (default `60000`); a crashed instance's jobs return to the queue within this time |
| `INDUSTRY_MODEL_PATH` | Where the industry classifier's model file is (default `backend/models/industry-classifier.json`); without the file the classifier is skipped |

The frontend reads `VITE_API_BASE_URL` (default `http://localhost:4000/api`). To send real email, set `EMAIL_ENCRYPTION_KEY` and connect a mailbox on the Email accounts page; `GET /api/config/status` shows what is configured, without secrets.

## Appendix C. Running it locally

Requirements: Node.js 20+, Docker with Compose (or another PostgreSQL 16), and optionally a Gemini API key.

```bash
docker compose up -d --wait            # PostgreSQL on :5432

cd backend
npm install
cp .env.example .env                   # set DATABASE_URL, and GEMINI_API_KEY if you have one
npx prisma db push
npm run dev                            # API and queue worker on :4000

cd ../frontend
npm install
npm run dev                            # UI on :5173
```

**Upgrading a database from before version 2:** the version 2 changes only add tables, columns and statuses. `npx prisma db push` still asks for `--accept-data-loss`, because it adds a unique rule on `inbound_responses.externalId`; that column is new and empty, so nothing is lost. Preview the changes first with `npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script`.

Open ICP Studio first: until the profile has rules, imports are stored but not processed. Then import a CSV on the Leads page (appendix D has real company data to try).

| Command (in `backend/`) | Does |
| :--- | :--- |
| `npm run typecheck`, `npm run build` | Type-check; compile to `dist/` |
| `npm run test:unit` | Unit tests (no database, network or key) |
| `npm run evals` | Tier 1 matching suites (and Tier 2 with a database and key); rewrites `evals/REPORT.md` |
| `npm run evals:verifier` | Claim verifier evaluation (needs a key) |
| `npm run evals:gate` | Fails while a verifier or outreach version in use has no accepted evaluation |
| `npm run evals:replay` | What the current rules, weights and cutoff would change on stored leads |
| `npm run evals:industry:fetch` | Fetch the website set's homepages for the industry model comparison (needs network) |
| `npm run evals:industry:gemini` | Gemini on the same homepages, costed in the ledger (needs a key) |
| `npm run test:queue` | Queue stress test against a disposable Postgres database |
| `npm run smoke` | End-to-end pipeline run on a configured backend |

In `frontend/`: `npm run build` (type-check and build) and `npm run lint`. CI (`.github/workflows/ci.yml`) runs on `main`, `phase-*` branches and pull requests: backend typecheck, unit tests, evaluations and the release gate; the queue stress test against Postgres; and the frontend typecheck and build.

## Appendix D. Test data and the industry model

**Real company data.** `data/` holds companies from the public Y Combinator directory, taken from the community mirror at <https://yc-oss.github.io/api/companies/all.json> (fetched 21 December 2026). The files are third-party data and are not committed (`data/*.csv` and `data/*.json` are in `.gitignore`); download the JSON again to rebuild them.

| File | Rows | What it is |
| :--- | :-: | :--- |
| `yc-sample-25.csv` | 25 | In LeadFlow's import format: 8 US fintech companies of 50–1,000 people, 8 B2B companies of that size, 5 from other industries, 4 very small ones. Also the industry classifier's website test set, so it is left out of training |
| `yc-companies-all.csv` | 4,249 | Every active or public company with a website and team size, in the import format |
| `yc-companies-raw.json` | 6,423 | The mirror's raw JSON, with descriptions, industries and tags: the classifier's training data |
| `website-eval-companies.json`, `website-eval-pages.json`, `website-eval-gemini.json` | 285 | The website set: companies left out of training, their fetched homepages (210 usable) and Gemini's answers |

The CSV columns are `Company Name, Domain, Industry, Employees, Country, City`; `Industry` is YC's industry and sub-industry (`Fintech - Payments`). There are no contacts: each row imports as a company lead with a placeholder contact, so no personal data is stored. Importing queues the full pipeline for each new lead at about $0.03–0.12 in model calls per lead, so import the 25-row sample, not the full file.

**The industry model.** `python3 ml/industry-classifier/train.py` (Python 3.10+; `pip install -r ml/industry-classifier/requirements.txt`, though this script needs only scikit-learn and numpy; under a minute) trains on `data/yc-companies-raw.json` and writes:

| File | What it is |
| :--- | :--- |
| `backend/models/industry-classifier.json` | The model, about 1 MB: vocabulary, IDF weights, coefficients, classes and the confidence threshold |
| `backend/models/industry-parity.json` | Python's predictions on held-out texts; the unit test checks the TypeScript version against them |
| `ml/industry-classifier/REPORT.md` | Held-out accuracy overall, by industry and by confidence, with a confusion matrix |

The model files are generated from third-party data and are not committed (`backend/models/` is in `.gitignore`).

**The model comparison.** The scripts in `ml/industry-classifier/` share one data module (`common.py`), so every model sees the same companies:

| Step | Command | Where |
| :--- | :--- | :--- |
| Draw the website set (285 companies, never trained on) | `python make_split.py` | Locally, once |
| Fetch their homepages | `npm run evals:industry:fetch` (backend) → `data/website-eval-pages.json` | Locally |
| Train TF-IDF | `python train.py` | Locally (seconds, CPU) |
| Train BGE-small, BGE-base and ModernBERT | `kaggle/push.sh`: uploads the data and scripts as a private Kaggle dataset and runs `kaggle/run.py` as a private GPU notebook; download with `kaggle kernels output <user>/leadflow-industry-training -p kaggle-output` | Kaggle (T4 GPU, about 14 minutes) |
| Gemini on the same pages | `npm run evals:industry:gemini` (backend) | Locally, Gemini API (about $0.11) |
| Compare | `python compare.py` → `COMPARISON.md` | Locally |

Training outputs (`runs/`, `kaggle-output/`) and the Python environment (`.venv/`) are not committed.
