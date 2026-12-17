# 01 · Repository audit

**Audited:** 16 December 2026 · **Method:** source code read on both branches with `git show` and `git grep` (no checkout, no database or config changes). Documentation was used only as a list of claims to check.

**Branches audited**

| Branch | Head | Relation |
|---|---|---|
| `main` | `f64647c` | 9 commits not on `phase-2-research`; `origin/main` is at `6d5737d` (local `main` is 10 commits ahead, unpushed) |
| `phase-2-research` | `fef06c0` | 23 commits not on `main`; 92 files differ (+9,363 / −1,535 lines) |
| `interview-docs-main` | `6d5737d` | Worktree at `../leadflow-main`; documentation only |
| `backup/*` | — | Two backup branches from history rewrites; not audited |

Status labels used throughout this plan:

- **✅ Implemented and tested:** code exists and an automated test or evaluation exercises it.
- **🟡 Implemented, lightly tested:** code exists; tested by hand or only partly by automation.
- **🟠 Partial:** some of the described behaviour exists.
- **⚪ Planned:** described in docs, not in code.
- **🔬 Branch-only:** exists only on `phase-2-research`.
- **⚫ Dead code:** in the tree but unreachable from the running app.

---

## 1. System as it runs on `main`

```mermaid
flowchart LR
    UI["React 19 + Vite UI"] -->|REST, 25 endpoints| API["Express 4 API (TypeScript)"]
    API --> DB[("PostgreSQL via Prisma 5")]
    API -->|enqueue| Q[("job_queue_items")]
    W["QueueWorker in each API process"] -->|claim: FOR UPDATE SKIP LOCKED| Q
    W --> P["6-stage pipeline"]
    P -->|4 stages| G["Gemini (gemini-flash-latest)"]
    API -->|approved only| SMTP["Nodemailer SMTP"]
```

| Area | What the code shows | Status |
|---|---|---|
| Stack | Express 4, TypeScript via `tsx`, Prisma 5, Zod, Winston, Helmet; React 19, Vite, Tailwind 4 | — |
| Size | about 6,400 lines of backend TypeScript; about 3,200 lines of frontend | — |
| Stage 1 qualification | Pure rules, four checks, word-aware matching (`qualificationService.ts`) | ✅ 89 labelled cases (27 adversarial) in CI |
| Stage 2 enrichment | One Gemini JSON call; fills only empty fields; provenance in `enrichment_records` labelled "Model estimate … no live web lookup" | 🟡 |
| Stage 3 signals | Gemini proposes signals from **model memory**; marked unverified | 🟡 not evidence-backed |
| Stage 4 scoring | Rules, formula `v2.0.0`, six weighted factors | 🟡 no dedicated test suite on `main` |
| Stage 5 research | Four "tools" called in a fixed order (three DB reads plus one Gemini call answering from memory), then one synthesis call validated with Zod. Tagged `v2.0.0-react`, but it is **not a ReAct loop** | 🟡 label is misleading |
| Stage 6 outreach | Gemini at temperature 0.3, grounded on a seller profile; deterministic fallback template | ✅ Tier 2 outreach evaluation (local only, 5–10 drafts) |
| Seller profile | `organizations.settings.sellerProfile`; *Your offer* panel in ICP Studio | 🟡 tested by hand on 2 Dec |
| Review gate | `DRAFT → REVIEW → APPROVED → SENT`; `REJECTED`, `FAILED`, `SUPERSEDED`; one open draft per lead | 🟡 tested by hand; no automated test |
| Email dispatch | Claim `sentAt`, send over SMTP, then mark `SENT` (at most once) | 🟡 |
| Reply handling | Rules-based (no model): regex intent, opt-out marks lead `LOST` | 🟠 no suppression list |
| Queue | Leases (60 s, renewed every 20 s), fenced writes, backoff with jitter, dead-letter after 3 attempts, SHA-256 idempotency key with unique constraint | ✅ stress test in CI against real Postgres |
| Re-runs | `enqueuePipelineRun` deduplicates in-flight work only | 🟡 |
| Auth / tenancy | Organisation and user tables exist; **no authentication middleware**; seeded default workspace | ⚪ |
| Migrations | `schema.prisma` only; CI and dev use `prisma db push`; **no migration history** | ⚪ |

### Model call sites on `main`

`generateContent` is called directly in four modules: `enrichmentService`, `signalEngine`, `researchAgentService` and `personalizationService`. No call goes through a gateway, so on `main` there is **no cost ledger, no token accounting and no per-run budget**.

### SDK risk

`backend/package.json` pins `@google/generative-ai ^0.11.0`. Google's repository for that package says all support ended on **30 November 2025**, and recommends `@google/genai` ([deprecated repo](https://github.com/google-gemini/deprecated-generative-ai-js), accessed 2026-12-16). Both branches depend on an unsupported SDK.

---

## 2. What `phase-2-research` adds (verified in code)

| Capability | Files | Status |
|---|---|---|
| Evidence store: documents, chunks, crawl targets | `modules/evidence/evidenceService.ts` (719 lines); Prisma models `EvidenceDocument`, `EvidenceChunk`, `CrawlTarget` | 🔬 ✅ unit tests |
| Polite fetcher: robots.txt (RFC 9309 rules), conditional requests (ETag / If-Modified-Since), backoff, size limits | `fetcher.ts`, `robots.ts` | 🔬 ✅ |
| SSRF guard: http(s) only, ports 80/443, DNS resolved and private ranges refused, every redirect hop re-checked | `urlSafety.ts` | 🔬 ✅ |
| Discovery: sitemaps and feeds before links | `discovery.ts` | 🔬 ✅ |
| JavaScript rendering in a locked-down Playwright Chromium (no cookies, scripts and XHR only, every request re-checked) | `renderer.ts` | 🔬 ✅ |
| News beyond the company's site via Gemini Google Search grounding; a code check that each article is about the company | `newsSearch.ts`, `newsRelevance.ts` | 🔬 ✅ |
| JSON-LD dates and canonical URLs; gone pages retired, not deleted | `htmlText.ts`, `evidenceService.ts` | 🔬 ✅ |
| Signals must quote a stored page verbatim | `companies/signalEvidence.ts` | 🔬 ✅ |
| Drafts cite facts per sentence; a model verifier judges each claim; code can only lower a verdict; number checks | `outreach/draftClaims.ts`, `claimVerifier.ts` | 🔬 ✅ 200-pair evaluation |
| Model gateway: every call costed (dated price table), traced, budgeted | `runtime/modelGateway.ts`, `modelPrices.ts` | 🔬 ✅ |
| Step journal: resume at the failed stage | `runtime/stepJournal.ts`, model `StepJournal` | 🔬 ✅ stress suite |
| OpenTelemetry spans | `shared/telemetry.ts` | 🔬 🟡 |
| Hybrid retrieval: Postgres full text (`ts_rank_cd`) plus embeddings, merged with reciprocal-rank fusion | `retrieval.ts`, `embeddings.ts`, `evidenceService.hybridSearch` | 🔬 🟡 |
| Bounded research worker: checklist, quarantined reads, code checks quotes, web search for gaps, explicit gaps | `research/researchWorker.ts`, `researchChecklist.ts` | 🔬 🟠 tested on 3 companies |
| Reviewer-edit capture and rejection reasons | `outreach/reviewMetrics.ts` | 🔬 🟡 too few real reviews |
| Model-outage alerting; outages defer jobs instead of falling back | `health/modelHealthService.ts`, `shared/dependencyErrors.ts` | 🔬 ✅ |
| Automated tests | 100 unit tests (`node --test`), queue stress suite, qualification, outreach and verifier evaluations | 🔬 |

**Important implementation detail.** Embeddings are stored as Postgres `Float[]`, and nearest-neighbour search is computed **in application memory** over all of a company's chunks (`retrieval.ts: nearest`). The schema comment says "Postgres arrays, not pgvector, until the database has the extension". This is fine at hundreds of chunks per company, but it does not scale to cross-company search.

---

## 3. Dead code and unused schema on `main`

| Item | Evidence | Risk |
|---|---|---|
| `integrations/browser/browserService.ts`, `somGrounding.ts`, `pageSetup.ts` | No import outside `integrations/`. The service rotates user-agent strings and scrapes Bing result pages | ⚫ Compliance risk: automated SERP scraping with rotated user agents conflicts with the project's own "polite crawler" principle and likely with search-engine terms. **Delete it.** |
| `integrations/storage/supabaseStorage.ts` and `@supabase/supabase-js` | Used only by the dead browser service | ⚫ Delete with it |
| Prisma models `Workflow`, `ExecutionLog`, `EvidenceSource`, `ChatMessage` | No `prisma.<model>` call on either branch | ⚫ Remove in a migration, or document as reserved |
| Prisma model `Campaign` | No call on either branch | ⚪ Planned; keep |
| `ws` dependency | No WebSocket server in `server.ts` | ⚫ Probably unused; verify and remove |

---

## 4. Documentation versus implementation

| Claim (where) | Reality (code) | Action |
|---|---|---|
| Research stage is "ReAct" (`agentVersion: 'v2.0.0-react'` on `main`) | Fixed tool order, no loop | Rename the version tag; the docs already admit it |
| "Phase 1 is uncommitted at the time of writing" (`docs/PHASE-PROGRESS.md`, research branch) | Committed as `fef06c0` | Update the report |
| "pgvector" in the target design (`ARCHITECTURE.md` on `main`, §14 table) | `Float[]` with in-memory cosine on the research branch | Either install pgvector or say "planned" |
| Price table: `gemini-3.8-flash` from `2026-01-01` at $0.75/$3.75 per 1M tokens, rising to $1.50/$7.50 from 2027-01-01 (`modelPrices.ts`) | Source recorded as "third-party price aggregators". Search results on 2026-12-16 show conflicting promotional and post-promotional rates ([Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)) | Verify against Google's page before any cost claim. The project report already flags this |
| Search grounding at $14 per 1,000 queries (`modelPrices.ts`) | Consistent with the current Gemini API pricing page ([pricing](https://ai.google.dev/gemini-api/docs/pricing), accessed 2026-12-16) | — |
| Resume bullet "0.22 ms p99 latency" | Latest report: 0.28 ms (baseline), 0.48 ms (combined), cold | Update the resume |
| Resume bullet "20 labelled cases, 5 adversarial" | 89 cases, 27 adversarial | Update the resume |
| Overview PDF and `PROJECT-GUIDE.md` describe the seller profile and supersede logic | Present on local `main` only; `origin/main` is behind | Push or say "local" |

---

## 5. Technical debt, ranked

| # | Debt | Why it matters | Severity |
|---|---|---|---|
| D1 | **Two diverging trunks.** `main` has 9 commits (re-run, supersede, seller profile, UI) that overlap in purpose with research-branch commits `3d9e7cf` (re-runs, duplicate drafts) and `c5d0c6e` / `b48c56e` (funnel counts). Each branch has its own database (`leadflow_main` vs `leadflow`) | Every week of divergence raises merge cost; the best engineering lives on the branch nobody runs | **Critical** |
| D2 | No migrations (`db push` only) | Cannot evolve a real database safely; merging the branches requires a schema reconciliation anyway | High |
| D3 | Unsupported Gemini SDK | Security and API-compatibility risk | High |
| D4 | No authentication, no tenant scoping | Blocks any external user | High (before customers) |
| D5 | Facts from model memory on `main` | The product's core claim is untrue on the default branch | High (resolved by merging D1) |
| D6 | Dead scraping code | Compliance and reputational risk; confuses reviewers | Medium |
| D7 | Queue assumes a UTC database session on `main` | Silent stall in other time zones (fixed on the research branch, commit `624b710`) | Medium |
| D8 | In-memory vector search | Fine now; blocks cross-company discovery | Low now, Medium later |
| D9 | `minScoreThreshold` stored but not enforced; enrichment never re-qualifies; no suppression list; cold draft after a reply | Product correctness gaps | Medium |
| D10 | Hand-labelled evaluation sets written by the author | Guards against regressions; proves nothing about real-world accuracy | Medium |

---

## 6. Audit conclusion

- **Main** is a well-engineered prototype. The queue, rules and evaluation discipline are above typical portfolio level. Its AI stages, however, produce **unverifiable text**.
- **phase-2-research** contains the real product: evidence, verification, cost and resume. It is unmerged, its database is separate, and its newest work was tested on three companies.
- **No rewrite is justified.** The architecture is sound; the problem is integration and measurement. The first phase of the roadmap ([10](10-implementation-roadmap.md)) is therefore *reconcile the branches*, not *add agents*.
