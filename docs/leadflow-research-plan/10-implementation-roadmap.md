# 10 · Implementation roadmap

**Ordering principle:** dependency first, then risk. A phase starts when the previous phase's exit criteria are met. Phases 9 and 10 are deliberately last: the unproven claim is research quality, not scale or autonomy.

```mermaid
flowchart LR
    P1["1 · Audit + stabilise<br/>(merge trunks)"] --> P2["2 · Evidence store<br/>on main"]
    P2 --> P3["3 · Discovery +<br/>extraction"]
    P3 --> P4["4 · Planner +<br/>research worker"]
    P4 --> P5["5 · Verification +<br/>reports"]
    P5 --> P6["6 · Company + signal<br/>intelligence"]
    P1 --> P8a["8a · Golden set +<br/>baselines"]
    P8a --> P4
    P6 --> P7["7 · Policy, suppression,<br/>contact lifecycle"]
    P7 --> P8["8b · Outcome learning"]
    P8 --> P9["9 · Security +<br/>multi-tenancy"]
    P9 --> P10["10 · Campaign<br/>orchestration"]
```

Evaluation work (8a) starts **in parallel with phase 2**, because phases 4–6 are gated on it.

---

## Phase 1 · Repository audit and stabilisation

| | |
|---|---|
| **Objective** | One trunk, migrations, a supported SDK, no dead code |
| **Features** | None user-visible |
| **Backend** | Reconcile `phase-2-research` with `main`: rebase or merge, resolving overlapping fixes (re-runs `3d9e7cf` vs `enqueuePipelineRun`; funnel counts; drafts superseded). Keep `main`'s seller profile and `SUPERSEDED` state. Migrate to `@google/genai` through the model gateway (one place). Delete `integrations/browser/*`, `supabaseStorage.ts` and unused dependencies |
| **Frontend** | Merge `LeadDossier` and run-trace changes from both branches |
| **Database** | Merged schema → **baseline Prisma migration**; drop `Workflow`, `ExecutionLog`, `EvidenceSource`, `ChatMessage`; one database per environment (retire the per-branch database split) |
| **APIs** | Unchanged (25 + research-branch endpoints) |
| **Agents** | None |
| **Tests** | All 100 unit tests + queue stress + evaluations green on the merged trunk; CI also runs against a non-UTC database |
| **Dependencies** | Decision on merge strategy (ADR-001) |
| **Risks** | Behaviour conflicts hidden by green tests → mitigate with a manual end-to-end script on 3 known companies before and after |
| **Definition of done** | `main` contains the evidence store, verifier, gateway and journal; `phase-2-research` is closed |
| **Exit criteria** | CI green 5 consecutive days; 0 direct `generateContent` calls outside the gateway (test-enforced); migration history exists; the end-to-end script produces evidenced signals for 3/3 companies |

## Phase 2 · Research infrastructure and evidence store (consolidation)

| | |
|---|---|
| **Objective** | Make the evidence store the only source of facts on `main` |
| **Features** | Evidence-backed signals by default; "estimate" labels everywhere a model guessed |
| **Backend** | `research_runs`, `tool_calls`; `ToolGateway` with per-step allowlists; DNS-rebinding fix (connect to the checked IP); per-host fetch semaphore; search-result cache |
| **Frontend** | The lead view's signal section shows quote, source and date; estimates visibly marked |
| **Database** | Phase 3 of the migration order ([07](07-database-design.md) §5) |
| **Agents** | None new |
| **Tests** | Tool-allowlist tests; rebinding test; cost-ledger completeness test |
| **Dependencies** | Phase 1 |
| **Risks** | Crawl cost and time → per-run caps |
| **DoD / exit** | 100% of model and tool calls costed; ≥ 80% of recent signals evidenced (the branch's open gate); 0 unlabelled model estimates in the UI |

## Phase 3 · Multi-source discovery and extraction

| | |
|---|---|
| **Objective** | Find the right pages for each checklist item, including PDFs and careers pages |
| **Features** | `SearchProvider` interface (grounding + one trial provider); PDF extraction; leadership/team page detection; near-duplicate and syndication detection; canonical domain and aliases (entity resolution v1) |
| **Backend** | `discovery.ts` extensions; `company_aliases`; MinHash dedupe; a PDF extractor with page offsets |
| **Frontend** | Source explorer (list of documents with type, date and status) |
| **Database** | `company_aliases`, `syndicatedFromId` |
| **Agents** | None (code only) |
| **Tests** | Duplicate-source, syndication and look-alike-domain suites; extractor F1 against Trafilatura reference ≥ 0.90 on 50 pages |
| **Dependencies** | Phase 2; provider trial accounts |
| **Risks** | Provider lock-in → interface + bake-off on the golden set |
| **Exit** | M8 entity resolution ≥ 0.95 on the dev set; provider chosen by recall per dollar with a written comparison |

## Phase 4 · Research planner and bounded research worker

| | |
|---|---|
| **Objective** | Generalise the branch's 4-field worker into checklist-driven research for any objective |
| **Features** | Planner (code) with freshness rules; Reader worker contract ([06](06-agent-contracts.md) §3); explicit gaps; per-run budgets |
| **Backend** | `researchChecklist.ts` → objective-based checklists; `company_facts` + `fact_evidence`; the fact resolver with conflict handling |
| **Frontend** | Research progress (checklist items: covered / gap / in progress) |
| **Database** | Migration step 4 |
| **Agents** | Reader |
| **Tests** | Fixture replay on the golden set; conflict and freshness suites |
| **Dependencies** | Phases 3 and 8a (golden set exists, baselines B0/B1 measured) |
| **Risks** | Cost growth → budget per run; low reasoning effort for reads |
| **Exit** | Dev set: M1 ≥ 0.70, M4 ≥ 0.95, M12 p50 ≤ $0.15 |

## Phase 5 · Claim verification and intelligence reports

| | |
|---|---|
| **Objective** | A company intelligence report in which every factual sentence is verified or removed |
| **Features** | Analyst worker; Verifier extended with `OUTDATED` and date rules; FACT / INFERENCE / RECOMMENDATION separation; next-action recommendation (advisory) |
| **Backend** | `reports`, `report_claims`, `claim_checks`; verifier on a different model family (trial) |
| **Frontend** | Report view with claim-level evidence popovers, verdict badges and gaps |
| **Agents** | Analyst, Verifier |
| **Tests** | Verifier evaluation (extend 200 → 400 pairs including OUTDATED); report fixture replay |
| **Exit** | Dev set: M6 ≤ 0.02, M11 false-SUPPORTED ≤ 1%; **held-out set confirms**; benchmark table vs B0 and B2 published ([08](08-evaluation-framework.md) §7) |

## Phase 6 · Company and buying-signal intelligence

| | |
|---|---|
| **Objective** | Signals that are correct, fresh and explained; public decision makers |
| **Features** | Signal taxonomy (hiring, funding, expansion, leadership change, technology adoption, product launch) with event dates; "why it matters" linked to ICP and seller profile; decision makers from leadership pages; re-qualify and re-score on verified facts; evidence coverage next to the score |
| **Database** | Extend `company_signals`; `people` |
| **Tests** | Signal P/R on labelled signals; decision-maker relevance |
| **Exit** | M9 P ≥ 0.90, R ≥ 0.70; M10 ≥ 0.90; `minScoreThreshold` enforced |

## Phase 7 · Policy, suppression and contact lifecycle

| | |
|---|---|
| **Objective** | Make contacting people safe by construction |
| **Features** | `suppressions`; policy engine (ALLOW / DENY / ESCALATE with reasons, shadow mode then enforce); one-click unsubscribe + List-Unsubscribe headers; contact plans with conversation stage; no cold draft after a reply; mailbox ramp and caps |
| **Tests** | Policy unit tests; suppression enforced at 4 points; opt-out → suppression in one transaction |
| **Exit** | 100% of sends carry a policy decision; 0 sends to suppressed addresses in a 2-week shadow run; unsubscribe honoured < 48 h |

## Phase 8 · Evaluation (8a) and outcome learning (8b)

| | |
|---|---|
| **8a (starts with phase 2)** | Golden set v1 (30 companies, two labellers); baselines B0, B1, B2; fixture replay in CI; `eval_results` |
| **8b (after phase 7)** | Outcome ledger: reviewer edits, approvals without edits, replies by signal type and source; **proposals only** (weights, re-research intervals) with human approval |
| **Exit 8a** | κ ≥ 0.7 between labellers; baseline table measured |
| **Exit 8b** | Reply-rate-by-signal report with intervals; no automatic weight change |

## Phase 9 · Production security and multi-tenancy

| | |
|---|---|
| **Objective** | Safe to put in front of external users |
| **Features** | OIDC auth, roles, org scoping + RLS, per-org budgets, secrets manager, retention jobs, deletion requests, audit coverage, a dependency and secret scan in CI |
| **Exit** | Cross-tenant test suite (every endpoint, two orgs) with 0 leaks; external penetration test of the SSRF and auth surfaces; documented incident runbook |

## Phase 10 · Goal-oriented campaign orchestration

| | |
|---|---|
| **Objective** | Multi-step campaigns from an objective, with every send still approved |
| **Features** | Plans from a fixed step vocabulary, a validator, timers, kill switches; earned autonomy only per action class with measured gates |
| **Exit** | Crash drills: 0 duplicate sends; injected text never changes a plan |
| **Note** | **Do not start without paying users.** It is the most complex phase and the least differentiated |

---

## Build now / wait / do not build

| Build now (phases 1–2, 8a) | Wait (phases 6–10) | Do not build |
|---|---|---|
| Merge the trunks; migrations; SDK migration; delete dead code; golden set + baselines; tool gateway; `research_runs` and `tool_calls` | Decision makers; contact lifecycle; outcome learning; auth (before any external user); campaigns | Own SERP scraping; a contact-data database or guessed emails; LangGraph or Temporal migration; Kafka or Redis; separate vector DB; 8 independent agents; autonomous sending; debate or multi-agent chat |
