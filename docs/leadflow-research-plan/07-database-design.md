# 07 · Database design

**Goal:** the minimum schema change that supports verified, temporal facts and reports. Start from the research branch's schema, which already has `EvidenceDocument`, `EvidenceChunk`, `CrawlTarget`, `ModelCall` and `StepJournal`.

**Precondition:** introduce **Prisma migrations** (`prisma migrate`) before any of this. Today both branches use `db push` with no migration history ([01](01-repository-audit.md) D2).

---

## 1. Mapping the proposed entities to what exists

| Proposed entity | Decision | Reason |
|---|---|---|
| ResearchRun | **New** (`research_runs`) | `runId` is currently a bare string spread across journal rows; reports, costs and evaluation need one row to hang from |
| ResearchTask | **Reuse `step_journal`** | Already one row per (job, stage) with status, versions, usage and output; add `stage` values per checklist item |
| ResearchSource | **Reuse `crawl_targets`** | Already URL, discovery path, status and validators |
| ResearchDocument | **Reuse `evidence_documents`** | Add `syndicatedFromId`, `language` |
| EvidenceChunk | **Reuse `evidence_chunks`** | Move the `embedding` column to `vector(768)` when pgvector is adopted |
| CompanyFact | **New** (`company_facts`) + join table `fact_evidence` | The core missing piece: typed, bi-temporal, status-bearing facts |
| CompanySignal | **Extend existing** | Add `factId`, `eventAt`, `status` |
| VerifiedClaim | **New** (`report_claims` + `claim_checks`) | Generalise the draft-claim verification on the branch to reports |
| DecisionMaker | **New** (`people`) | Public business identities only |
| AgentExecution | **Reuse `step_journal`** | — |
| AgentToolCall | **New** (`tool_calls`) | Search, fetch and render calls with cost; `model_calls` covers models only |
| ResearchCost | **Derived** (a view over `model_calls` + `tool_calls`) | No duplicated cost table |
| EvaluationResult | **New** (`eval_results`) | Store benchmark runs for trend and regression checks |
| Legacy `Workflow`, `ExecutionLog`, `EvidenceSource`, `ChatMessage` | **Drop** | Unused on both branches ([01](01-repository-audit.md) §3) |

---

## 2. New and changed tables

### 2.1 `research_runs`
| Field | Type | Notes |
|---|---|---|
| id | uuid | = the existing `runId` |
| orgId, companyId, leadId? | uuid | Tenant scoping |
| objective | text | e.g. `account_brief_v1` |
| status | enum `RUNNING, OK, PARTIAL, FAILED, CANCELLED` | |
| checklist | jsonb | The planner's output (items, budget) |
| budgetUsd, spentUsd | numeric | `spentUsd` is denormalised from the ledger at the end |
| startedAt, finishedAt | timestamptz | |
| versions | jsonb | Prompt, model, rule and schema versions |

Indexes: `(companyId, startedAt desc)`, `(orgId, status)`. Retention: keep indefinitely (small).

### 2.2 `company_facts`
| Field | Type | Notes |
|---|---|---|
| id | uuid | |
| orgId, companyId | uuid | |
| predicate | text | Controlled vocabulary: `headcount`, `hq_country`, `business_model`, `funding_event`, `leadership_change`, `hiring`, `technology`, `product_launch`, … |
| valueJson | jsonb | Typed by predicate (validated by Zod in code) |
| statement | text | A human-readable sentence |
| status | enum `VERIFIED, ESTIMATE, UNVERIFIED, CONTRADICTED, OUTDATED` | |
| extractionMethod | text | `jsonld`, `rule`, `model:…@…`, `provider:…` |
| confidence | real, null | Model or provider confidence only |
| eventAt | timestamptz, null | When it happened |
| validFrom, validTo | timestamptz, null | Valid time |
| recordedAt, supersededAt | timestamptz | Transaction time; a supersede inserts a new row |
| runId | uuid | Producing run |

Constraints:
- `CHECK (status <> 'VERIFIED' OR EXISTS fact_evidence)` is enforced in the service layer plus a nightly integrity query. Postgres cannot check this across tables without a trigger; **add a trigger** if a bypass is ever found.
- Current-fact uniqueness: a partial unique index on `(companyId, predicate, md5(valueJson::text)) WHERE supersededAt IS NULL`.

Indexes: `(companyId, predicate) WHERE supersededAt IS NULL`, `(companyId, eventAt desc)`.

### 2.3 `fact_evidence`
| Field | Notes |
|---|---|
| factId, chunkId | Composite PK |
| quote, charStart, charEnd | Verbatim span, offsets into the document text |
| checkedAt, checkVersion | When the code check ran, and which version |

### 2.4 `company_signals` (extend)
Add `factId` (FK, nullable during migration), `eventAt`, `status` (mirrors the fact). The branch's existing `evidenceChunkId` stays.

### 2.5 `reports`, `report_claims`, `claim_checks`
| Table | Key fields |
|---|---|
| reports | id, runId, companyId, `schemaVersion`, `status (DRAFT, PENDING_VERIFICATION, READY, SUPERSEDED)`, `body jsonb`, `coverage` (share of checklist items covered), createdAt |
| report_claims | id, reportId, sectionKey, ordinal, text, `type (FACT, INFERENCE, RECOMMENDATION)`, `factIds uuid[]` |
| claim_checks | id, claimId (report or draft claim), verdict enum, verifierModel, verifierVersion, codeRuleApplied text, span, createdAt |

Unique: one `READY` report per `(companyId)` at a time (partial unique index), mirroring "one open draft per lead".

### 2.6 `people`
| Field | Notes |
|---|---|
| id, orgId, companyId | |
| fullName, title, roleFamily | `roleFamily` comes from the code role matcher |
| sourceFactId | The leadership fact that names them (required) |
| publishedEmail, publishedProfileUrl | **Only** if present on the cited page; otherwise null. No guessing |
| status | `ACTIVE`, `FORMER` (from a later fact), `SUPPRESSED` |

Unique `(companyId, lower(fullName), roleFamily)`. Retention: delete on request (data-subject requests); suppressed people keep a hashed tombstone in `suppressions`.

### 2.7 `tool_calls`
`id, runId, jobId, stage, tool ('search'|'fetch'|'render'|'provider:<name>'), target (URL or query hash), ok, httpStatus, costUsd, units, durationMs, traceId, createdAt`. Indexes `(runId)`, `(createdAt)`. Retention: 90 days of detail, then aggregated.

### 2.8 `suppressions` (policy, phase 7)
`id, orgId, kind ('EMAIL'|'DOMAIN'|'PERSON'), valueHash, reason, source ('OPT_OUT'|'BOUNCE'|'COMPLAINT'|'MANUAL'), createdAt`. Unique `(orgId, kind, valueHash)`. **Never deleted.** Stores hashes so that a deletion request does not remove the opt-out.

### 2.9 `eval_results`
`id, suite, datasetVersion, gitSha, metric, value, ciLow, ciHigh, n, config jsonb, createdAt`. Index `(suite, metric, createdAt)`.

---

## 3. Views

- `research_costs` = `model_calls` ∪ `tool_calls`, grouped by run.
- `company_current_facts` = `company_facts WHERE supersededAt IS NULL AND status IN ('VERIFIED','ESTIMATE')`.

## 4. Retention summary

| Data | Retention |
|---|---|
| Evidence document text | 365 days after last citation, then text dropped (hash, URL and dates kept) |
| Chunks / embeddings | With their document |
| Facts, claims, checks, reports | Indefinite (audit) |
| Model and tool call detail | 90 days detail, aggregates kept |
| People | Until deleted on request or the company is deleted; suppression tombstones kept |

## 5. Migration order

1. Baseline migration from the merged schema (after branch reconciliation).
2. Drop legacy unused tables.
3. Add `research_runs`, `tool_calls`, `eval_results` (no behaviour change).
4. Add `company_facts` + `fact_evidence`; backfill from existing verified signals and research-worker facts.
5. Add reports and claim tables; switch the research brief to write them.
6. Add `people` and `suppressions` (phases 6–7).
7. pgvector: `CREATE EXTENSION vector`; add a `vector(768)` column; backfill from `Float[]`; build an HNSW index; drop the array column after a comparison query shows identical top-k results on the golden set.
