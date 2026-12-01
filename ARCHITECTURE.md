# LeadFlow AI — Agentic Architecture

**Version:** 2.3 · **Updated:** 2 December 2026 · **Applies to:** `main`, including the November 2026 audit fixes (scoring formula `v2.0.0`), the extended qualification suite, and the leased multi-worker queue

> **Scope.** Sections 1–13 describe the code on `main`. Later work (an evidence store, quote-checked signals, a claim verifier, a hardened runtime and a research worker) is on the `phase-2-research` branch, built and tested but not merged; [13](#13-open-questions-and-next-steps) says which next steps it covers, and [14.0](#140-adopted-design-code-supervised-orchestratorworker) records the design it follows. An interview-oriented summary is in [docs/PROJECT-GUIDE.md](docs/PROJECT-GUIDE.md).

This document describes how LeadFlow is built today. Where the code and an earlier design differ, this document follows the code. Limits are stated next to the feature they affect, and collected again in [section 11](#11-boundaries-and-known-limits). [Section 12](#12-lessons-and-audit-history) records what went wrong and what changed; [section 13](#13-open-questions-and-next-steps) sets out what comes next and how it would be measured; [section 14](#14-target-architecture-proposed) is the proposed target architecture, an autonomous multi-step agent with earned autonomy (not yet built).

---

## 1. What LeadFlow is

LeadFlow turns a list of companies and contacts into qualified, scored prospects with a research brief and an outreach draft, and puts every draft in front of a person before anything is sent.

It is built around one rule:

> **Use code for every decision that can be computed and audited. Use the model only for open-ended text work, record when it was used, and never let it act on its own.**

| Deterministic (application code) | Model-assisted (Gemini) |
| :--- | :--- |
| ICP qualification (pass/fail with per-check reasons) | Estimating missing company fields |
| Lead scoring (versioned formula, itemised) | Suggesting business signals |
| Pipeline order, retries, idempotency | Writing the research brief |
| Review and send state machine | Writing the outreach draft |
| Reply classification (keyword rules) | — |

### What "agentic" means here

LeadFlow is an **orchestrated pipeline of agents**, not an autonomous agent:

- **The orchestrator decides the order.** A queue worker runs six stages in a fixed sequence. The model never chooses the next step, never calls tools by itself, and never loops.
- **Each stage is an agent with a contract.** It reads stored state, does one job (by rule or by one model call), writes its result with provenance, and records a trace event.
- **Every model stage has a fallback.** If the key is missing, the call fails, or the output does not validate, the stage produces a deterministic result and records `generatedBy: "fallback"` with the reason. The run continues and the degradation is visible.
- **A human holds the only side effect that matters.** Nothing reaches a prospect without a person approving it and pressing send.

This is a deliberate starting point, not the end state. [Section 14](#14-target-architecture-proposed) describes how LeadFlow becomes a goal-driven autonomous agent that plans and runs multi-step campaigns, with autonomy granted per action class only after measured gates are met.

### Design principles

The project's central property is that **it cannot quietly pretend to work.** Each principle below is enforced in code, not just stated.

| Principle | How the code enforces it |
| :--- | :--- |
| **Degradation is visible, not swallowed.** A fallback is correct; a fallback that looks like success is a bug. | Every model stage returns `generatedBy` and `fallbackReason`; both are stored and shown in the UI trace and the eval report ([section 5](#5-provenance-and-the-agent-trace)). |
| **Decisions are computed, not generated.** | Qualification and scoring are pure functions with itemised reasons; the model only writes text ([4.1](#41-icp-qualification-rules-no-model), [4.4](#44-scoring-rules-formula-v200)). |
| **Fail closed on real-world actions.** | Email is marked `SENT` only after SMTP accepts it; without SMTP, dispatch refuses ([section 6](#6-human-review-and-delivery)). |
| **No invented numbers.** | Rates with no denominator are `null`, unknown data scores 0, and score reasons quote their evidence. |
| **Every metric must be able to fail.** | The eval suite has adversarial cases, a CI floor, and reports model output separately from fallback output ([section 10](#10-evaluation)). |
| **Say what is unverified.** | Model-sourced fields and signals are labelled as model estimates, not looked-up facts. |

---

## 2. System overview

```mermaid
flowchart LR
    UI["React UI<br/>(frontend/)"] -->|REST /api| API["Express API<br/>http/routes"]
    API --> Services["Domain modules<br/>src/modules/*"]
    API -->|enqueue| Queue[("job_queue_items")]
    Worker["Queue worker<br/>(same process)"] -->|poll 1.5s| Queue
    Worker --> Services
    Services --> DB[("PostgreSQL<br/>via Prisma")]
    Services -->|optional| Gemini["Gemini API"]
    Services -->|optional| SMTP["SMTP server"]
```

- **One process type.** Each Node process serves HTTP and runs a queue worker. The queue lives in PostgreSQL, so jobs survive restarts, and several processes can share it.
- **Two optional integrations.** Without `GEMINI_API_KEY`, every model stage uses its fallback. Without SMTP, approved drafts can be copied out, and dispatch refuses to run instead of pretending to send.
- **No authentication.** A default organisation, user and ICP are created at startup. See [section 11](#11-boundaries-and-known-limits).

| Layer | Location | Responsibility |
| :--- | :--- | :--- |
| HTTP | `src/http/` | Parse requests, call services, return `{ success, data }` |
| Domain modules | `src/modules/` | companies, icp, leads, research, outreach, replies, jobs, analytics, workspaces |
| Integrations | `src/integrations/` | Playwright browser helpers, Supabase storage (not used by the pipeline) |
| Data | `prisma/schema.prisma` | Tables, enums, relations |
| Evaluation | `evals/` | Regression suite run in CI |

---

## 3. The lead pipeline

A lead enters through import (`POST /import/csv` or `/import/json`) or is re-run from the UI (`POST /leads/:id/pipeline`). Either way the API enqueues one `PROCESS_LEAD_PIPELINE` job and returns immediately. The worker then runs the stages in order (`QueueService.executeJobLogic`).

```mermaid
flowchart TD
    Import["Import<br/>CSV / JSON"] --> Cand["Lead: CANDIDATE"]
    Cand --> Job[["PROCESS_LEAD_PIPELINE job"]]
    Job --> S1{"1 · ICP qualification<br/>rules"}
    S1 -- fail --> Disq["Lead: DISQUALIFIED<br/>pipeline stops"]
    S1 -- pass --> S2["2 · Enrichment<br/>model, fills gaps only"]
    S2 --> S3["3 · Signal detection<br/>model"]
    S3 --> S4["4 · Scoring<br/>formula v2.0.0"]
    S4 --> S5["5 · Research brief<br/>tools + model + schema check"]
    S5 --> S6["6 · Outreach draft<br/>model"]
    S6 --> Draft["Draft: DRAFT<br/>Lead: OUTREACH_PENDING_APPROVAL"]
    Draft --> Human{"Human review"}
    Human -- approve --> Approved["Draft: APPROVED"]
    Human -- reject --> Rejected["Draft: REJECTED"]
    Approved -- "dispatch (SMTP accepts)" --> Sent["Draft: SENT<br/>Lead: OUTREACH_SENT"]
    Sent --> Reply["Reply submitted"] --> Classify["Keyword classifier"] --> Rescore["Update lead + re-score"]
```

### Stage contracts

| # | Stage | Service | Kind | Reads | Writes | If it fails or degrades |
| :-- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | ICP qualification | `QualificationService.evaluateLead` | Rules | Company, lead, active ICP | Lead + company status, reasons | Throws → job retries |
| 2 | Enrichment | `EnrichmentService.enrichCompany` | Model | Company | Missing fields, `enrichment_records` | Fallback: keep imported data only |
| 3 | Signal detection | `SignalEngine.detectSignalsWithProvenance` | Model | Company name + domain | `company_signals` | Fallback: no signals |
| 4 | Scoring | `ScoringService.scoreLead` | Rules | Company, signals, lead, ICP | `lead_scores`, `Lead.leadScore` | Throws → job retries |
| 5 | Research brief | `ResearchAgentService.runResearch` | Tools + model | Profile, signals, history, model lookup | `research_dossiers` | Fallback: template brief from stored data |
| 6 | Outreach draft | `PersonalizationService.generateOutreach` | Model | Signals, brief, lead | `outreach_messages` (DRAFT) | Fallback: template that quotes stored signals |

A model stage that falls back still **completes**; the fallback is recorded, not raised. A stage that **throws** fails the whole job, which is then retried (see [section 7](#7-queue-and-reliability)).

---

## 4. Agent stages in detail

### 4.1 ICP qualification (rules, no model)

`QualificationService.qualify(company, lead, icp)` is a pure function. It runs four checks and passes only if all four pass:

| Check | Pass rule | Unknown value |
| :--- | :--- | :--- |
| Industry | Exact match; or a narrower label (`SaaS` vs `B2B SaaS`); or the target as a whole phrase plus only generic words (`FinTech Solutions`). `Agriculture Software` does **not** match `Software`. | Fail |
| Size | `minEmployees ≤ count ≤ maxEmployees` (inclusive) | Provisional pass, pending enrichment |
| Country | Normalised aliases (`USA` → `us`, `England` → `uk`) | Fail: an unknown region is a compliance risk |
| Role | Whole-word phrase match plus known equivalents (`Chief Financial Officer` = CFO). Support titles (`Assistant`, `Coordinator`, …) never match. | Fail |

Matching is token-based, never a raw substring test. The function returns each check's verdict and reason, which are stored in the lead's trace and shown in the UI.

### 4.2 Enrichment (model)

Asks the model for industry, headcount, country, technologies, funding stage and total raised, **only for fields that are empty**. Imported values are never overwritten. Each filled field is stored in `enrichment_records` with its confidence and the source `Model estimate (<model>, no live web lookup)`.

The model is called **without a search tool**, so these values come from its training data. They are estimates, labelled as such.

### 4.3 Signal detection (model)

Asks the model for up to five buying signals of known types (`HIRING_GROWTH`, `FUNDING_ROUND`, `GEO_EXPANSION`, `LEADERSHIP_CHANGE`, `TECH_ADOPTION`, `MARKET_MOVE`, `PRODUCT_LAUNCH`, `PARTNERSHIP`, `AWARD`).

- Signals with a missing field or an unknown type are dropped and logged.
- Duplicate headlines for the same company are not stored twice.
- The source is stored as `<named source> (via <model>, unverified)`. Like enrichment, this is model knowledge, not a live lookup, so a reviewer must check a signal before relying on it.

### 4.4 Scoring (rules, formula `v2.0.0`)

`ScoringService.computeScore(input)` is a pure function. Every factor is measured against the **active ICP** and recorded data; missing data earns 0, not provisional credit. Industry and role reuse the qualification matcher, so scoring and qualification cannot disagree about what counts as a match.

| Factor | Max | Points |
| :--- | :-: | :--- |
| Industry fit | 25 | 25 if it matches a target industry (or the ICP has none); 0 if not or unknown |
| Company size | 20 | 20 inside the ICP range; 0 outside or unknown |
| Growth signals | 20 | +10 funding signal (or +5 funding stage on record), +10 hiring signal, up to +5 expansion signal; capped at 20 |
| Technology fit | 15 | `15 × matched / required` against `requiredTechnologies`; 15 if the ICP requires none |
| Role fit | 10 | 10 target persona (or no role restriction); 5 senior title that is not a persona; 0 otherwise |
| Engagement | 10 | From conversation stage: meeting requested/booked 10, engaged 8, connected 6, objection 4, new or unresponsive 0 |

Each factor's reason quotes its evidence, for example `+10 Funding signal: Raised $30M Series B`. Every run stores a `lead_scores` row. When the total changes, a `SCORE_CHANGE` memory event records which factors moved, and notes a formula-version change if there was one.

### 4.5 Research brief (tools + one model call)

This is the most agent-like stage, and it is still bounded: **the tools always run, in a fixed order, before the model is called.** There is no reason/act/observe loop and the model cannot request more tools.

```mermaid
sequenceDiagram
    participant W as Queue worker
    participant R as ResearchAgentService
    participant DB as PostgreSQL
    participant M as Gemini
    W->>R: runResearch(companyId)
    R->>DB: get_company_profile
    R->>DB: get_signals (latest 10)
    R->>DB: get_history (latest 10 memory events)
    R->>M: search_company(domain) — model knowledge, no web
    R->>M: synthesise brief from all four tool outputs
    M-->>R: JSON
    R->>R: Zod schema check
    alt valid
        R->>DB: save dossier (generatedBy: llm)
    else invalid, or model unavailable
        R->>R: template brief from stored data
        R->>DB: save dossier (generatedBy: fallback, reason)
    end
```

| Tool | Source | Returns |
| :--- | :--- | :--- |
| `get_company_profile(companyId)` | Database | Name, domain, industry, headcount, country, technologies, funding |
| `get_signals(companyId)` | Database | Stored signals with source and confidence |
| `get_history(companyId)` | Database | Recent memory events, including score changes |
| `search_company(domain)` | Model (no web access) | Overview, target market, products; falls back to a placeholder profile |

The output must match this schema or the fallback is used:

```typescript
{
  summary: string;                       // at least 10 characters
  pain_points: Array<string | { area?: string; description: string; evidence?: string }>; // ≥ 1
  signals: Array<string | { signal: string; relevance?: string; confidence?: number }>;
  qualification_reasons: string[];        // ≥ 1
  confidence: number;                     // 0–1
}
```

The full tool payload and the run's provenance (`generatedBy`, `fallbackReason`, model, tools) are saved with the dossier in `rawToolOutputs`.

### 4.6 Outreach draft (model)

Builds a prompt from the lead's name and role, up to three of the company's latest signals, and the latest brief, with rules against generic filler and placeholders and a 120-word limit. The model returns `Subject:` and `Body:`; the draft is stored as `DRAFT`, with the signals it used in `usedSignals`, and the lead moves to `OUTREACH_PENDING_APPROVAL`.

If the model is unavailable, a template is used that quotes up to two stored signal headlines, or a neutral question if there are none. It never invents facts.

### 4.7 Reply classification (rules)

`ResponseAnalysisService.classify(text)` checks keyword patterns in a fixed order, so negative phrases are ruled out before positive words are considered:

1. **Opt-out** (`unsubscribe`, `remove me`, `stop emailing`, …) → `UNSUBSCRIBE`
2. **Decline** (`not interested`, `no thanks`, `don't call`, `already use`, …) → `NOT_INTERESTED`
3. **Interest** (`interested`, `demo`, `a call`, `are you free`, `let's talk`, …) → `INTERESTED`
4. **Anything else** → `FOLLOW_UP`, for a person to read

The reply is stored, the lead's status and conversation stage are updated (interest → `RESPONDED` / meeting requested; follow-up → `RESPONDED` / objection handling; decline or opt-out → `LOST` / unresponsive), and the lead is re-scored, which moves its engagement points.

Replies are submitted through the API (`POST /leads/:id/response`); there is no inbox listener.

---

## 5. Provenance and the agent trace

Every pipeline run leaves a record that answers: **what ran, in what order, how long it took, whether the model or the fallback produced it, and why.**

| Record | Where | Contents |
| :--- | :--- | :--- |
| Stage events | `lead_memory_items`, `eventType = AGENT_STAGE` | `runId` (`<jobId>:<attempt>`), stage, `RUNNING` / `COMPLETED` / `FAILED`, duration, stage-specific details (checks, fields filled, signal count, score breakdown, `generatedBy`, `fallbackReason`, error) |
| Qualification snapshot | `QUALIFICATION_EVALUATED` event | ICP used, each check and reason |
| Field provenance | `enrichment_records` | Field, value, source, confidence |
| Research provenance | `research_dossiers.rawToolOutputs._agentRun` | `generatedBy`, `fallbackReason`, model, tools |
| Draft provenance | `OUTREACH_DRAFTED` event | Message ID, signals used, `generatedBy`, model |
| Job history | `job_queue_items` | Status, attempts, last error |

`GET /leads/:id/360` assembles these into `agentTrace` (events, runs, qualification, enrichment), which the UI renders as a per-stage timeline with "Model generated" / "Fallback used" badges and the fallback reason.

Writing a trace event is best-effort: if it fails, the stage still runs. Model names are aliases (`GEMINI_FAST_MODEL`, default `gemini-flash-latest`; `GEMINI_DEEP_MODEL`, default `gemini-pro-latest`) so a retired model version cannot silently push every stage into fallback (see [docs/POSTMORTEM-silent-model-outage.md](docs/POSTMORTEM-silent-model-outage.md)).

---

## 6. Human review and delivery

```mermaid
stateDiagram-v2
    [*] --> DRAFT: model or template writes draft
    DRAFT --> APPROVED: approve (optionally edit)
    DRAFT --> REJECTED: reject with reason
    APPROVED --> APPROVED: re-approve with edits
    APPROVED --> REJECTED: reject
    APPROVED --> SENT: dispatch, after SMTP accepts
    SENT --> [*]
```

- **Approve** accepts `DRAFT`, `REVIEW` or `APPROVED` messages and refuses anything rejected, sent, or mid-send. It records the reviewer and an audit log, and moves the lead to `OUTREACH_READY`.
- **Reject** refuses messages that were sent.
- **Dispatch** requires `APPROVED`, the `EMAIL` channel and a lead email address. It first claims the message (sets `sentAt` only if still empty), so two concurrent requests cannot both send. It then sends over SMTP and marks `SENT` only after the server accepts. If sending fails, the claim is released and the message stays `APPROVED`.
- **LinkedIn** drafts can be reviewed but not dispatched; they are copied out and sent by hand.

The schema also has `REVIEW` and `FAILED` states; the current API does not move messages into them.

---

## 7. Queue and reliability

The queue is a PostgreSQL table (`job_queue_items`). Each API process runs a `QueueWorker` (`src/modules/jobs/queueWorker.ts`) that polls every 1.5 s and is also woken on enqueue. There is no Redis or external broker.

| Mechanism | Behaviour |
| :--- | :--- |
| Idempotency | Key = `SHA-256(jobType : leadId-or-companyId : current hour)`. A waiting, active or completed job with the same key is returned instead of creating another. A failed or dead-lettered one is reset and re-queued. |
| Claim | One `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)` moves the oldest due job to `ACTIVE` and sets `lockedBy` and `lockedUntil`. Concurrent workers take different jobs without waiting on each other. |
| Concurrency | Up to `WORKER_CONCURRENCY` jobs per process (default 1); a freed slot claims the next job at once. |
| Lease | While a job runs its worker renews `lockedUntil` every third of `QUEUE_LEASE_MS` (default 60 s). |
| Fenced outcome | Completed, retry and dead-letter writes require `lockedBy` to still name this worker, so a worker that lost its lease cannot overwrite the result of the one that took over. |
| Retries | Up to `maxAttempts` (default 3), delay `min(30 s, 1.5 s × 2^attempt + up to 0.5 s jitter)`. |
| Dead-letter queue | After the last attempt the job moves to `DLQ` with the error. |
| Crash recovery | Any worker re-queues `ACTIVE` jobs whose lease has lapsed; a job that lapses on its final attempt goes to `DLQ`, so a job that kills its worker cannot loop forever. Jobs on healthy workers are never touched. On shutdown a worker hands its running jobs back at once. |

Delivery is **at-least-once**: a worker that finishes a job and dies before recording it will see that job run again, so pipeline stages are written to be re-runnable.

`npm run test:queue` checks this in CI against a real Postgres, using separate worker processes: a single-worker baseline; 4 processes × 4 slots with one joining mid-run; and the same with injected failures and one worker killed with `SIGKILL`. It fails if any job runs twice (other than after a kill), runs in two places at once, or never completes. With 200 jobs the scaled phase runs about 13× the single-worker throughput. Run against the previous recovery rule (re-queue every `ACTIVE` job when a worker starts), the same test reported 12 jobs run twice.

---

## 8. Data model

```mermaid
erDiagram
    ORGANIZATION ||--o{ USER : has
    ORGANIZATION ||--o{ ICP_PROFILE : defines
    ORGANIZATION ||--o{ COMPANY : owns
    ORGANIZATION ||--o{ JOB_QUEUE_ITEM : runs
    ORGANIZATION ||--o{ AUDIT_LOG : records
    COMPANY ||--o{ LEAD : employs
    COMPANY ||--o{ ENRICHMENT_RECORD : "field provenance"
    COMPANY ||--o{ COMPANY_SIGNAL : shows
    COMPANY ||--o{ RESEARCH_DOSSIER : "research briefs"
    LEAD ||--o{ LEAD_SCORE : "score history"
    LEAD ||--o{ OUTREACH_MESSAGE : drafts
    LEAD ||--o{ INBOUND_RESPONSE : replies
    LEAD ||--o{ LEAD_MEMORY_ITEM : "memory + trace"
    OUTREACH_MESSAGE ||--o{ INBOUND_RESPONSE : answered_by
    USER ||--o{ LEAD : assigned
```

| Table | Role in the pipeline |
| :--- | :--- |
| `organizations`, `users`, `icp_profiles` | Workspace, reviewer, targeting rules (one default of each is seeded) |
| `companies` | Unique per `(orgId, domain)`; status `CANDIDATE` → `QUALIFIED` / `DISQUALIFIED` |
| `leads` | Contact; status, cached `leadScore`, conversation stage |
| `enrichment_records` | One row per filled field, with source and confidence |
| `company_signals` | Model-suggested signals, marked unverified |
| `lead_scores` | Every scoring run: six factor scores, formula version, explanation |
| `research_dossiers` | Brief + tool outputs + run provenance |
| `outreach_messages` | Draft lifecycle, reviewer, `usedSignals`, `approvedAt`, `sentAt` |
| `inbound_responses` | Reply text, classification, reasoning |
| `lead_memory_items` | Event log: stage trace, qualification, signals, drafts, sends, replies, score changes |
| `job_queue_items` | Queue, attempts, errors, idempotency key |
| `audit_logs` | Company discovery and draft approval |

`campaigns`, `chat_messages`, `workflows`, `execution_logs` and `evidence_sources` are in the schema from earlier versions and are not used by the current pipeline.

---

## 9. Observability

| View | Endpoint | Contents |
| :--- | :--- | :--- |
| Lead 360 | `GET /leads/:id/360` | Profile, score breakdown, signals, brief, drafts, history, agent trace |
| Timeline | `GET /leads/:id/timeline` | Chronological events; score narrative taken from the recorded `SCORE_CHANGE` |
| Manager dashboard | `GET /analytics/manager` | Funnel counts and drop-off, conversion rates (`null` when there is no denominator), draft states, reply classes, per-user counts |
| Queue | `GET /analytics/queue` | Waiting / active / completed / DLQ counts, retries, average latency |
| Config | `GET /config/status` | Database reachable, Gemini key present, SMTP configured |

Queue latency and retry counters are kept in memory and reset on restart; the status counts come from the database. Token usage and model cost are not tracked.

---

## 10. Evaluation

`npm run evals` runs in CI on every push (`.github/workflows/ci.yml`).

- **Tier 1 — qualification.** A frozen 20-case baseline (5 adversarial) and a 69-case extended suite (22 adversarial) run against the pure `qualify` function; no database connection, network or API key. Each suite and their combination are reported separately, and CI fails if any F1 drops below 1.0.
- **Tier 2 — outreach quality.** Needs a database with signal-bearing leads and a Gemini key. Without them it does not re-measure: the report carries forward the last real measurement, labelled with its date. Measures fallback rate, lexical grounding against the signals used, filler phrases, placeholder leaks and length, on model output only. Drafts it creates are deleted afterwards.

The Tier 1 cases are written by the project author and guard the rules against regressions; they are not a measure of real-world lead quality. Tier 2 grounding is lexical overlap, not fact-checking.

---

## 11. Boundaries and known limits

| Area | Limit |
| :--- | :--- |
| Access | No authentication or authorisation; the organisation fields do not isolate tenants. Single-workspace use only. |
| Deployment | Several API processes can share one database. Each runs its own worker; there is no separate worker tier or autoscaling. |
| Model knowledge | Enrichment, signals and `search_company` use model memory, not live web search. Treat them as leads to verify. |
| Autonomy | The model never chooses actions, tools or recipients; the pipeline order is fixed in code. |
| Reply classification | Keyword rules; sarcasm, mixed messages and other languages can be misread. Replies are submitted via API, not read from an inbox. |
| Delivery | SMTP acceptance is a server handoff, not proof of inbox delivery. Email only. |
| Browser helpers | `src/integrations/browser/` (Playwright search, scraping, Set-of-Mark overlays) is not called by the pipeline. It skips pages that show a bot check rather than solving them. |
| Data consistency | Stage writes are not wrapped in one transaction; a failure mid-stage can leave partial records, which a retry then adds to. Re-running a pipeline creates a new draft each time. |

---

## 12. Lessons and audit history

Each of the design principles above came from a failure. They are recorded here because the failures explain the design better than the design does.

### 12.1 The silent model outage

Every model call failed with HTTP 404 for weeks after Google retired the hardcoded `gemini-2.0-flash`. Nothing alerted: each stage caught the error and returned a template, the API answered `200 OK`, and the dashboard looked healthy. The first evaluation run even reported **100% grounding and 0% filler**, because it was scoring the hand-written fallback text, not model output.

**What changed:** every stage now reports `generatedBy` and `fallbackReason`; the eval reports fallback rate separately and scores model output only; model names became overridable aliases. Full write-up: [docs/POSTMORTEM-silent-model-outage.md](docs/POSTMORTEM-silent-model-outage.md).

**Lesson:** *a metric that cannot tell a working system from a broken one is not a metric.*

### 12.2 The evaluation suite that was built to fail

The qualification suite was written from what a careful reviewer would decide, not from what the code returned. On its first run it failed 4 of 18 cases at **0.64 precision**: substring industry matching (`Agriculture Software` accepted as `Software`), substring role matching (`Executive Assistant to the CEO` accepted as `CEO`), and blank country and role fields passing automatically. After token-aware matching and explicit handling of unknown values, it passes all 20 cases, including 5 adversarial ones, and CI fails on any regression.

That 20-case set is now frozen as the baseline. A 69-case extended suite (22 adversarial), labelled before it was run, found the next layer of defects: 27 cases wrong, at 72.7% precision and 43.2% recall. Punctuation broke matches (`Co-Founder`, `U.S.`); title and country synonyms were missing (`Vice President of Finance`, `AU`, `Scotland`); the support-role blocklist was a substring test, so `VP Sales, International` was rejected for containing "intern"; past and advisory titles passed (`Former CFO`, `Advisor to the CEO`, `Product Owner`); and the narrower-label rule accepted bare `Infrastructure` and `B2B`. All 89 cases now pass. The fixes first raised cold p99 from 0.22 ms to about 0.6 ms, because each phrase test compiled a regex; plain string matching brought it back to about 0.25–0.45 ms.

### 12.3 The November 2026 audit

A full read of the backend found defects that no test covered, because each looked plausible in isolation:

| Finding | Effect | Fix |
| :--- | :--- | :--- |
| `"not interested"` contains `"interested"`, and the interest check ran first | Declines were classified as interest; `"don't call me"` matched `"call"` | Rules ordered opt-out → decline → interest; whole-phrase patterns; pure `classify()` |
| Scoring ignored the ICP and gave baseline points with fixed reasons | `"Retail"` matched `"ai"`; every lead got "+8 high-propensity timing"; the timeline claimed "funding round and executive hiring" for any score rise | Formula `v2.0.0`: measured against the ICP, unknown = 0, reasons quote evidence, changes name the factors that moved |
| Unknown signal types became `HIRING_GROWTH` | Growth points with no hiring evidence | Unknown types are dropped and logged |
| Provenance said "Grounded Web Search (LinkedIn / Crunchbase)" | Model memory presented as looked-up fact | Labelled as model estimates, signals marked unverified |
| Re-queuing a failed job hit the unique idempotency key | HTTP 500 instead of a retry | Failed and dead-lettered jobs are re-armed |
| The worker claimed jobs non-atomically and started one every 1.5 s | Overlapping runs; crashed jobs stuck `ACTIVE` | Atomic claim, one job at a time, recovery on start |
| Startup recovery re-queued every `ACTIVE` job | A second instance (or a rolling deploy) re-ran jobs still running elsewhere; the stress test measured 12 duplicate runs | `SKIP LOCKED` claims, renewed leases, recovery of lapsed leases only, fenced outcome writes |
| Dispatch had no claim | Two clicks could send the same email twice | Conditional claim on `sentAt`, released on failure |
| ICP update wrote the raw request body | Any column, including `orgId`, could be overwritten | Zod schema with an allow-list |

**Lesson:** the same pattern as the outage, at a smaller scale. A score with a confident explanation is more dangerous than a missing one when the explanation is not derived from the data.

---

## 13. Open questions and next steps

> The [research report](docs/RESEARCH-REPORT.md) collects current results, every known open problem in the product and the architecture with its severity, and measurable goals for the next phase.

Each item names the gap, the change, and how success would be measured. They are ordered by how much they would improve a reviewer's ability to trust and check the system's output.

| # | Gap today | Change | How it would be measured |
| :-: | :--- | :--- | :--- |
| 1 | Signals and research come from model memory, not sources | Retrieve real pages (search API or the existing Playwright helpers), store chunks with URL and date in Postgres with `pgvector`, and link every claim in the brief and draft to its evidence | Share of draft claims with supporting evidence, judged by an NLI model or model-as-judge calibrated against hand-labelled claims |
| 2 | Reviewer edits overwrite the model draft, so human judgement is lost | Store original and final text, edit distance, review time and a fixed set of rejection reasons | Median edit rate and review time per prompt or model version; rejection reasons by category |
| 3 | Memory is a flat event log read by recency | Separate episodic (what happened), semantic (facts with source and validity dates) and preference (reviewer style from past edits) memory, retrieved by relevance | Edit rate on drafts that use preference memory against drafts that don't |
| 4 | Reply classification has no evaluation set | Labelled replies covering sarcasm, mixed intent, negation and code-mixed text; compare keyword rules with a model classifier | Per-class precision and recall with confidence intervals; the cost of each error type (a missed opt-out is worse than a missed interest) |
| 5 | Small evaluation sets reported as single numbers | Confidence intervals on every rate; a "would this metric fail if the model were absent?" check for each new metric | Every reported number carries its interval and sample size |
| 6 | Outage detection depends on someone reading the report | Alert on fallback rate above a threshold; a startup check that makes one real model call | Time from model failure to alert |

### Status on the research branch

These next steps are being built on `phase-2-research` (not merged): **2** is done (original and final text, edit distance, review time and rejection reason codes, reported per prompt and model version); **6** is done (a startup model check and a fallback-rate alert, plus deferral of queued runs during outages); **1** is mostly done (a crawler and news search filling an evidence store, signals that must quote a stored page verbatim, cited draft sentences and a claim verifier that agreed with labels 96.5% of the time on 200 pairs and passed none of 118 bad claims as supported). Items 3–5 are not started.

### The central research question

> **Does showing per-claim provenance help reviewers catch false AI claims, and at what cost in review time?**

LeadFlow already has most of the apparatus: generated drafts, a review screen, stored provenance and a trace. A study would plant known false claims in drafts, show reviewers either drafts with per-claim sources or drafts without, and measure:

- **detection rate** of planted false claims,
- **review time** per draft,
- **calibration**: whether reviewers' confidence tracks the actual accuracy of what they approve.

The expected tension is that provenance improves detection but slows review, and that a confident-looking source may increase trust in claims it does not actually support. Measuring that trade-off is the next step for a system whose purpose is to keep a person meaningfully in charge.

---

## 14. Target architecture (proposed)

> **Status: proposal (14.1–14.14) refined into the adopted design in [14.0](#140-adopted-design-code-supervised-orchestratorworker); being built in phases on the research branch ([14.15](#1415-migration-path-from-today)).** Sections 1–11 describe the running system: a fixed six-stage pipeline in which the model never chooses an action and a person approves every send. This section describes how LeadFlow becomes an **autonomous, goal-driven, multi-step agent**: one that plans a campaign, carries it out over days, reacts to what happens, and learns from the results. It also sets out the controls that make that autonomy safe to grant. Every component answers a gap recorded in [section 11](#11-boundaries-and-known-limits) or [section 13](#13-open-questions-and-next-steps).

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
| Writer | Evaluator–optimizer (generator) | Numbered facts, preference examples, approved angle | ≤ 2 revisions | Sentences with roles and fact ids, ≤ 120 words (the research branch's `outreach-v3`) |
| Verifier | Evaluator–optimizer (judge), clean context | Claims and cited fact text only, today's date | Single pass, temperature 0 | Per-claim verdict and reason; code may only lower it (the research branch's `verifier-v1`) |
| Reply extractor | Routing / action selector | One reply, after deterministic opt-out rules | Single pass | Intent, confidence, evidence span, structured fields; it can only add caution |

Prospect discovery filters, the sequencer, the scheduler, memory consolidation, the reply keyword classifier, a Thompson-sampling bandit over pre-approved arms, and the post-campaign review job are deterministic code.

**What changes from the proposal in 14.1–14.14.** Thirteen of its sixteen elements stay, most tightened. *Changed:* ten agents become five model workers and code services; re-planning happens only on code triggers using aggregate numbers, and reflection only proposes playbook changes for approval. *Deferred:* the temporal knowledge graph, replaced for now by bi-temporal `facts` columns in Postgres. *Tightened:* the Planner sees only trusted inputs; tools carry capability tokens with argument constraints and disallowed tools are hidden; the policy engine starts as TypeScript rules with a decision log and encodes email compliance; promotion gates use 95% confidence lower bounds and shadow agreement; durable execution extends the existing queue with a step journal (a DBOS spike is the alternative; Temporal only if needed); the campaign goal sets volume and budget, never targeting or claims. *Added before any autonomy:* compliance and deliverability rules, cost metering, authentication and multi-tenancy, version pinning of in-flight plans, and OpenTelemetry GenAI tracing. *Not added:* A2A, debate agents, role crews and group chat.

**Shared state (new tables, one writer each).** `campaign_goals`, `campaign_plans`, `plan_steps` (Planner, via the validator); `step_journal` (runtime; built on the research branch); `events` (webhooks, UI, metric jobs; they wake waiting steps); `facts` (runtime, after the quote check; bi-temporal); `claims` (Writer → Verifier → code); `policy_decisions` (policy engine); `autonomy_grants` (autonomy manager, with human acceptance); `tool_calls` and `cost_ledger` (tool gateway; `model_calls` is the model half, built on the research branch); `bandit_arms` (bandit allocator).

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

The adopted plan: **harden the runtime first; autonomy comes last, behind measured gates.** Each phase starts only when the previous phase's gate passes. Status is as of 2 December 2026; everything after `main` is on the `phase-2-research` branch.

| Phase | Status | Builds | Exit gate |
| :-- | :--- | :--- | :--- |
| Foundation | **On `main`** | Six-stage pipeline, rules and scoring, leased queue, review and send state machine, provenance, qualification suites | — |
| Trust layer (G1–G3) | **Built on the research branch** | Review data; crawler and news evidence store; quote-checked signals; cited drafts; claim verifier; outage deferral | Verifier ≥ 90% agreement, ≤ 2% false "supported": met (96.5%, 0 of 118) |
| 0 · Harden the runtime (G5, G7) | **Built on the research branch; gate met so far** | Step journal and resume at the failed step; cost ledger and per-run budget; OpenTelemetry GenAI tracing; version stamps | 0 restarts from stage 1 in 7 days; 100% of calls costed and traced |
| 1 · Research and retrieval (G4, G2) | **In progress on the research branch** | Hybrid retrieval (keywords + embeddings, rank fusion); bounded research worker with quarantined reading | Evidenced signals from 77% (recent) to 80%; verifier false-"supported" ≤ 1% |
| 2 · Policy and suppression (G6) | Planned | Policy engine with email compliance rules, global suppression list, one-click unsubscribe | Every send has a policy decision; unsubscribes honoured within 48 h |
| 3 · Campaign runtime (A0, A1) | Planned | Plan DAG and validator; timers and event wake-ups; trusted-input Planner; reply routing; kill switches | 0 duplicate sends in crash drills; 0 tool-flow changes in red-team |
| 4 · Evaluation (G8) | Planned | Provenance reviewer study; trajectory evals; replay as a regression harness | Pre-registered effect reported |
| 5 · Earned autonomy A2 | Planned | Shadow mode, then promotion for low-risk classes; bandit over approved arms | Gates met at a 95% lower bound; demotion tested |

**What does not change, at any phase:** qualification and scoring stay deterministic; opt-outs are handled by rules, immediately and globally; the policy engine and autonomy manager sit outside the model and have the last word; targeting changes are always a human decision; every external action is either approved by a person or allowed by an autonomy grant that was earned on measured evidence and can be revoked automatically; and one switch stops everything. The target design gives the agent far more freedom to act, and makes that freedom something the system has to keep earning.
