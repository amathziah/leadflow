# LeadFlow AI — Agentic Architecture

**Version:** 2.2 · **Updated:** 30 November 2026 · **Applies to:** `main`, including the November 2026 audit fixes (scoring formula `v2.0.0`), the extended qualification suite, and the leased multi-worker queue

This document describes how LeadFlow is built today. Where the code and an earlier design differ, this document follows the code. Limits are stated next to the feature they affect, and collected again in [section 11](#11-boundaries-and-known-limits). [Section 12](#12-lessons-and-audit-history) records what went wrong and what changed; [section 13](#13-open-questions-and-next-steps) sets out what comes next and how it would be measured; [section 14](#14-target-architecture-proposed) is the proposed target architecture (not yet built).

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

Each item names the gap, the change, and how success would be measured. They are ordered by how much they would improve a reviewer's ability to trust and check the system's output.

| # | Gap today | Change | How it would be measured |
| :-: | :--- | :--- | :--- |
| 1 | Signals and research come from model memory, not sources | Retrieve real pages (search API or the existing Playwright helpers), store chunks with URL and date in Postgres with `pgvector`, and link every claim in the brief and draft to its evidence | Share of draft claims with supporting evidence, judged by an NLI model or model-as-judge calibrated against hand-labelled claims |
| 2 | Reviewer edits overwrite the model draft, so human judgement is lost | Store original and final text, edit distance, review time and a fixed set of rejection reasons | Median edit rate and review time per prompt or model version; rejection reasons by category |
| 3 | Memory is a flat event log read by recency | Separate episodic (what happened), semantic (facts with source and validity dates) and preference (reviewer style from past edits) memory, retrieved by relevance | Edit rate on drafts that use preference memory against drafts that don't |
| 4 | Reply classification has no evaluation set | Labelled replies covering sarcasm, mixed intent, negation and code-mixed text; compare keyword rules with a model classifier | Per-class precision and recall with confidence intervals; the cost of each error type (a missed opt-out is worse than a missed interest) |
| 5 | Small evaluation sets reported as single numbers | Confidence intervals on every rate; a "would this metric fail if the model were absent?" check for each new metric | Every reported number carries its interval and sample size |
| 6 | Outage detection depends on someone reading the report | Alert on fallback rate above a threshold; a startup check that makes one real model call | Time from model failure to alert |

### The central research question

> **Does showing per-claim provenance help reviewers catch false AI claims, and at what cost in review time?**

LeadFlow already has most of the apparatus: generated drafts, a review screen, stored provenance and a trace. A study would plant known false claims in drafts, show reviewers either drafts with per-claim sources or drafts without, and measure:

- **detection rate** of planted false claims,
- **review time** per draft,
- **calibration**: whether reviewers' confidence tracks the actual accuracy of what they approve.

The expected tension is that provenance improves detection but slows review, and that a confident-looking source may increase trust in claims it does not actually support. Measuring that trade-off is the next step for a system whose purpose is to keep a person meaningfully in charge.

---

## 14. Target architecture (proposed)

> **Status: design proposal, not built.** Sections 1–11 describe the running system. This section describes where it goes next and why. Every component below answers a gap recorded in [section 11](#11-boundaries-and-known-limits) or [section 13](#13-open-questions-and-next-steps).

### 14.1 The goal in one sentence

> **Give the agents more freedom to find and write things, and give the human more power to check them.**

Today, safety comes from the model having almost no freedom. That is safe but limited: the model cannot look anything up, so its claims are unverifiable. The target design lets agents research and draft with real autonomy, but surrounds that autonomy with a verifier, an evidence trail for every claim, explicit budgets, and human checkpoints at every action that touches the outside world.

### 14.2 Layered overview

```mermaid
flowchart TB
    subgraph H["① Human layer — every external action"]
        direction LR
        Review["Review workspace<br/>sources per claim, gaps, edits"]
        Study["Study harness<br/>planted claims, timing"]
    end
    subgraph O["② Orchestration layer — deterministic code"]
        direction LR
        Orch["Durable workflow<br/>orchestrator"]
        Rules["Rules<br/>qualify + score"]
        Policy["Policy engine<br/>opt-outs, budgets, send rules"]
    end
    subgraph A["③ Agent layer — bounded autonomy"]
        direction LR
        Research["Research<br/>agent"] --> Writer["Writer<br/>agent"] --> Verifier["Verifier<br/>agent"]
        Triage["Reply triage<br/>agent"]
        MemMgr["Memory<br/>manager"]
    end
    subgraph K["④ Knowledge and memory layer"]
        direction LR
        Evidence[("Evidence<br/>store")]
        Index[("Hybrid index<br/>pgvector + text")]
        Graph[("Temporal<br/>knowledge graph")]
        Mem[("Memory<br/>3 kinds")]
    end
    subgraph E["⑤ Evaluation and observability"]
        direction LR
        Trace["Traces per<br/>agent step"] --> Evals["Offline evals<br/>+ CI gates"]
        Online["Online metrics<br/>edit rate, fallback"]
    end
    H <-->|"drafts with sources ↓ · approvals, edits ↑"| O
    O <-->|"tasks + budgets ↓ · typed results ↑"| A
    A <-->|"retrieve ↓ · evidence, memories ↑"| K
    A -.->|spans| E
    H -.->|review metrics| E
```

| Layer | Owns | Why it is a separate layer |
| :--- | :--- | :--- |
| Human | Every decision with an external effect | Accountability for contacting real people cannot be delegated to a model |
| Orchestration | Order, state, retries, policy | Control flow must be auditable and replayable, so it stays in code |
| Agents | Open-ended search, writing, checking | The only place model judgement adds value |
| Knowledge and memory | Evidence and what the system has learned | Claims must point at something that exists outside the model |
| Rules | Qualification, scoring | Already deterministic, tested and explainable; no reason to change |
| Evaluation | Traces, metrics, gates | A system that can fail silently must be measured continuously |

### 14.3 The agent layer

Five agents, each with one job, a typed contract, its own tools and its own budget. **Agents never call each other directly**; the orchestrator passes typed results between them, so every hand-off is recorded and replayable.

| Agent | Job | Tools | Autonomy | Budget | Output contract |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Research** | Find evidence about the company and contact | web search, page fetch, hybrid retrieval, graph query, stored signals | Chooses which tool to call next and when to stop | ≤ 8 steps, token and time cap | Facts, each with evidence IDs and a confidence |
| **Writer** | Draft outreach from facts only | memory read (reviewer preferences, past edits) | Chooses which facts to use and how to phrase them | 1 draft + ≤ 1 revision | Draft where every sentence lists the facts it uses |
| **Verifier** | Check each claim in the draft against its evidence | evidence store, entailment model | None: judges, never edits | 1 pass | Per-claim verdict: supported / unsupported / contradicted |
| **Reply triage** | Classify a reply and propose the next action | rules classifier, model classifier | Proposes; the orchestrator applies | 1 pass | Intent, confidence, proposed action, evidence span |
| **Memory manager** | Decide what to remember and what to expire | memory store | Writes memory under a fixed policy | Runs after each review | Memory writes with source and expiry |

**Why five narrow agents rather than one general agent:**

- **Separating writing from checking** is the core idea. A model is poor at catching its own unsupported claims in the same pass that produced them; a separate verifier with only the evidence in front of it is not. This mirrors the human editor / fact-checker split.
- **Narrow contracts make each agent testable.** Each has its own eval set (section 14.8). A single general agent can only be evaluated end to end, which hides where it failed.
- **Budgets bound cost and failure.** An agent that hits its budget returns what it has, marked incomplete, rather than looping.

**Rejected alternatives:**

- *Fully autonomous agent that plans the whole pipeline.* Rejected: it would decide whom to contact and when, which is exactly the decision this product keeps with a person.
- *Agents messaging each other freely (chat-style multi-agent).* Rejected: hand-offs become hard to trace, replay and evaluate, and failure attribution is lost.

### 14.4 Research agent: a bounded tool-use loop

```mermaid
stateDiagram-v2
    [*] --> Plan: goal = facts needed for this lead
    Plan --> Act: choose one tool
    Act --> Observe: run tool, store result as evidence
    Observe --> Assess: are required facts covered?
    Assess --> Plan: gaps remain and budget left
    Assess --> Done: required facts covered
    Assess --> Partial: budget exhausted
    Done --> [*]: facts + evidence IDs
    Partial --> [*]: facts + evidence IDs + list of gaps
```

- **Why a loop now, when the current design deliberately has none:** today the model has nothing to search, so a loop would only let it ask itself the same question repeatedly. Once real retrieval exists, choosing what to look up next is genuinely useful, because which page answers "are they hiring finance staff?" depends on what earlier searches found.
- **Why the stop condition is coverage, not the model's say-so:** the orchestrator gives the agent a checklist of required facts (industry, size, recent events, the contact's role). The loop ends when the checklist is covered or the budget runs out, so "done" is checkable.
- **Why "partial" is a first-class outcome:** a gap shown to the reviewer ("could not confirm headcount") is better than a gap filled by a guess. This continues the principle that degradation is visible.

### 14.5 Knowledge layer: evidence, hybrid retrieval, and a temporal graph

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
| **Evidence store as the source of truth** | Every claim must resolve to a stored chunk with URL and date, so a reviewer can open it | Citing URLs only: pages change or disappear, and the reviewer cannot see what the agent saw |
| **pgvector + Postgres full text** | Keeps one database and one process, which the rest of the system already assumes; hybrid search handles both names (keyword) and paraphrase (vector) | A separate vector database: more infrastructure for no capability this scale needs |
| **Knowledge graph with time on every edge** | Sales questions are multi-hop and time-bound: "which of my leads share an investor?", "who led finance *before* the new CFO?" A fact like "Series B" needs a date to decide whether it is still "recent" | Plain RAG only: cannot answer relationship questions, and treats a two-year-old event like news |
| **GraphRAG only for relationship queries** | Graph construction is costly and noisy; use it where it answers something retrieval cannot | GraphRAG everywhere: complexity without measured benefit |

### 14.6 Memory: three kinds, with write and expiry rules

```mermaid
flowchart TB
    subgraph Episodic["Episodic — what happened"]
        E1["Pipeline runs, drafts,<br/>sends, replies"]
    end
    subgraph Semantic["Semantic — what is true"]
        S1["Facts with source,<br/>valid-from, valid-until"]
    end
    subgraph Preference["Preference — what this reviewer wants"]
        P1["Edit pairs, rejection reasons,<br/>style notes"]
    end
    Run["Pipeline events"] --> E1
    Research2["Research agent"] -->|verified facts only| S1
    Rev["Reviewer edits"] --> P1
    S1 -->|expired facts drop out| Retrieval["Relevance-ranked retrieval"]
    E1 --> Retrieval
    P1 --> Retrieval
    Retrieval --> Writer2["Writer agent"]
```

- **Episodic memory** already exists (`lead_memory_items`). The change is retrieving by relevance rather than "latest 10".
- **Semantic memory** stores facts only after the verifier supports them, each with validity dates, so stale facts expire instead of being repeated in outreach.
- **Preference memory** turns reviewer edits into examples: the writer sees the few most relevant before/after pairs from this reviewer. This is personalisation that needs no training and is directly measurable as a falling edit rate.
- **Why explicit write rules:** memory that stores everything also stores mistakes. Only verified facts and human-confirmed edits are written, and every memory item keeps its source, so a bad memory can be traced and removed.

### 14.7 One lead, end to end

```mermaid
sequenceDiagram
    autonumber
    participant O as Orchestrator
    participant Q as Rules
    participant R as Research agent
    participant K as Knowledge layer
    participant W as Writer agent
    participant V as Verifier agent
    participant H as Human reviewer
    participant P as Policy engine
    participant M as Memory manager
    O->>Q: qualify + score
    Q-->>O: pass, score, reasons
    O->>R: required facts checklist + budget
    loop until covered or budget spent
        R->>K: search / retrieve / graph query
        K-->>R: evidence chunks with IDs
    end
    R-->>O: facts with evidence IDs, gaps
    O->>W: facts + reviewer preferences
    W-->>O: draft, each sentence tagged with fact IDs
    O->>V: draft + evidence
    V-->>O: per-claim verdicts
    alt unsupported claims found
        O->>W: revise once, without those claims
        W-->>O: revised draft
        O->>V: re-check
    end
    O->>H: draft, sources per claim, gaps, verifier flags
    H-->>O: approve with edits / reject with reason
    O->>M: store edit pair, reason
    O->>P: request send
    P-->>O: allowed (not opted out, within limits)
```

### 14.8 Evaluation built into every layer

| Level | What is measured | Method |
| :--- | :--- | :--- |
| Rules | Qualification and scoring correctness | Existing labelled suites in CI (unchanged) |
| Research agent | Fact recall against a labelled set; share of facts with evidence; steps and cost per lead | Fixed company set with hand-checked facts |
| Writer agent | Share of sentences backed by a supported fact; filler and placeholder rate | Verifier output + existing pattern checks |
| Verifier agent | Agreement with human claim labels; false "supported" rate (the dangerous error) | Hand-labelled claim/evidence pairs |
| Reply triage | Per-class precision and recall; missed opt-outs weighted highest | Labelled reply set |
| Whole system, online | Edit rate, review time, verifier pass rate, fallback rate | From traces and the review workspace |
| Human outcome | Do reviewers catch planted false claims? Is their trust calibrated? | The study in [section 13](#the-central-research-question) |

**Gates:** a new model, prompt or agent version is promoted only if its offline scores do not drop and every metric passes a "would this fail if the model were absent?" check, the lesson from [12.1](#121-the-silent-model-outage).

### 14.9 Orchestration, policy and safety

| Choice | Why |
| :--- | :--- |
| **Durable workflow orchestration** (per-stage checkpoints on the existing `SKIP LOCKED` queue, or a workflow engine such as Temporal) | Agent runs take minutes and call external services. The queue already survives worker crashes, but a retry restarts the whole pipeline; each step should be resumable and replayable from its recorded inputs. |
| **Policy engine in front of every send** | Opt-outs must hold across all future runs, not just one lead; send-rate limits and "no unsupported claims" become rules the model cannot bypass. |
| **Budgets per agent and per lead** | Caps cost and stops runaway loops; hitting a budget is recorded, not hidden. |
| **Untrusted-content handling** | Fetched web pages are data, never instructions: agents receive page text inside clearly marked evidence blocks, and no tool can send email or change state. This limits prompt injection from a hostile page. |
| **Traces per agent step** (OpenTelemetry-style spans) | Extends today's stage trace to every tool call, so any claim can be traced back to the search that found it. |

### 14.10 Migration path from today

Each phase is useful on its own and keeps every current guarantee.

| Phase | Adds | Builds on | Success measure |
| :-- | :--- | :--- | :--- |
| 1 | Edit capture, rejection reasons, review-time metrics | Review screen, memory log | Edit rate and review time visible per prompt version |
| 2 | Evidence store, fetch, hybrid retrieval | Unused `evidence_sources` table, Playwright helpers | Share of signals with a stored source |
| 3 | Verifier agent and claim-level sources in the review UI | Phase 2 evidence | Verifier agreement with human labels |
| 4 | Research tool-use loop with budgets | Phases 2–3 | Fact recall and cost per lead |
| 5 | Three-part memory with preference retrieval | Phase 1 edit data | Edit rate falls on drafts using preferences |
| 6 | Temporal knowledge graph for relationship queries | Phase 2 extraction | Questions answered that retrieval alone cannot |
| 7 | Reviewer study | Phases 1–3 | Detection rate, review time, calibration |

**What does not change:** qualification and scoring stay deterministic, the orchestrator stays in code, and nothing reaches a prospect without a human approving it. The target design adds capability inside those boundaries; it does not remove them.
