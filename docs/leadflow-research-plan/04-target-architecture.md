# 04 · Target architecture

**Principle:** code decides what is allowed and what happens next. Models read, extract, judge and write inside typed contracts. Every factual output points at stored evidence or is labelled as an estimate or a gap.

This design **extends** the code-supervised orchestrator–worker design already adopted in `ARCHITECTURE.md` §14 on the research branch. It does not replace it. Differences are listed in §6.

---

## 1. Layers

```mermaid
flowchart TB
    subgraph Human["Human"]
        H1["Objective + ICP"]
        H2["Review inbox<br/>(claims, gaps, drafts)"]
        H3["Kill switch, audit"]
    end
    subgraph Control["Control plane — deterministic code"]
        C1["Research planner<br/>(rules: checklist + budget)"]
        C2["Policy engine<br/>(suppression, volume, compliance)"]
        C3["Qualification + scoring rules"]
    end
    subgraph Exec["Execution — existing Postgres queue"]
        E1["Job queue<br/>(leases, fencing, idempotency)"]
        E2["Step journal<br/>(resume, versions, cost)"]
        E3["Tool gateway<br/>(search, fetch, render)"]
        E4["Model gateway<br/>(budget, routing, ledger)"]
    end
    subgraph Workers["Model workers — narrow, typed"]
        W1["Reader / extractor"]
        W2["Analyst / writer"]
        W3["Verifier"]
    end
    subgraph Knowledge["Knowledge — PostgreSQL"]
        K1[("Evidence: documents, chunks")]
        K2[("Facts and signals<br/>(bi-temporal, verified)")]
        K3[("Reports, claims, gaps")]
    end
    subgraph Eval["Evaluation"]
        V1["Golden set + baselines"]
        V2["Online metrics"]
    end
    Human --> Control --> Exec --> Workers
    Workers --> Knowledge
    Exec --> Knowledge
    Knowledge --> Human
    Exec --> Eval
    Eval -->|gates| Control
```

| Layer | Owns | Key rule |
|---|---|---|
| Human | Objectives, ICP, approvals, the kill switch | Targeting and sending are human decisions until autonomy is earned |
| Control (code) | What to research, what is allowed, qualification and scoring | Never delegated to a model |
| Execution | Durable steps, retries, budgets, tool and model mediation | Reuses the existing queue; no new infrastructure |
| Workers (model) | Reading, extraction, analysis, writing, verdicts | No tools that change the world; outputs are typed and validated |
| Knowledge | Evidence and derived facts | Every fact carries evidence ids or an explicit "estimate" label |
| Evaluation | Benchmarks and gates | Model or prompt changes re-run the gates |

---

## 2. Main workflow: research one company

```mermaid
sequenceDiagram
    autonumber
    participant U as Reviewer
    participant API as API
    participant Q as Queue + journal
    participant P as Planner (code)
    participant T as Tool gateway
    participant R as Reader (model)
    participant V as Verifier (model)
    participant A as Analyst (model)
    participant DB as Postgres
    U->>API: Research acme.com
    API->>Q: enqueue RESEARCH_COMPANY (idempotent)
    Q->>P: run step "plan"
    P->>DB: existing facts + freshness
    P-->>Q: checklist of missing or stale facts, budget
    loop until checklist covered or budget spent
        Q->>T: discover sources (sitemap, feeds, search provider)
        T->>DB: store documents + chunks (robots, SSRF, dedupe)
        Q->>DB: hybrid search per checklist item
        Q->>R: passages → typed fact + verbatim quote (no tools)
        R-->>Q: candidate facts
        Q->>DB: code checks quote, number, date, entity
    end
    Q->>A: verified facts → report sections, signals, hypotheses
    A-->>Q: report with fact ids per sentence
    Q->>V: each claim + cited text only
    V-->>Q: SUPPORTED / CONTRADICTED / INSUFFICIENT / OUTDATED
    Q->>DB: report, claims, gaps, costs
    DB-->>U: report with evidence, gaps and cost
```

---

## 3. Lead lifecycle around research

```mermaid
flowchart LR
    S["Sources<br/>CSV · provider discovery"] --> G{"Identity + suppression gate<br/>(code)"}
    G -- suppressed / duplicate --> X(["stop, no spend"])
    G --> QF{"Qualification rules<br/>(code)"}
    QF -- fail --> X2(["disqualified with reason"])
    QF --> RS["Research run<br/>(§2)"]
    RS --> RQ{"Re-qualify on<br/>verified facts"}
    RQ -- fail --> X2
    RQ --> SC["Score (code)<br/>+ evidence coverage"]
    SC --> PL["Contact plan<br/>(stage-aware)"]
    PL --> D["Draft (cites facts)"] --> VR["Verify claims"] --> PO{"Policy engine"} --> HR["Human approval"] --> SEND["Send gateway"]
    SEND --> RP["Replies (rules first)"] --> PL
```

Changes from today: **re-qualify after research** (fixes the enrichment gap); **suppression before any spend**; **stage-aware drafting** (no cold draft after a reply).

---

## 4. Component responsibilities

| Component | Kind | Exists? | Notes |
|---|---|---|---|
| Queue, leases, fencing, idempotency | Code | ✅ `main` and research | Unchanged |
| Step journal and resume | Code | 🔬 research | Merge to `main` |
| Model gateway (budget, ledger, routing) | Code | 🔬 research | Add a per-purpose fallback model |
| Tool gateway | Code | 🟠 fetcher, renderer and news exist; no single gateway object | Create one: each step declares its allowed tools |
| Research planner | **Code** | 🟠 `researchChecklist.ts` | Extend into checklists per objective, with freshness |
| Discovery | Code + provider | 🟠 sitemap, feeds, grounding | Add a `SearchProvider` interface |
| Entity resolver | Code | ⚪ | Domain canonicalisation, aliases ([05](05-research-engine-design.md)) |
| Reader / extractor | Model | 🔬 quarantined reads | Generalise beyond 4 checklist fields |
| Analyst / writer | Model | 🟠 the research brief on `main` (from memory) | Rewrite to consume verified facts only |
| Verifier | Model + code rules | 🔬 claim verifier | Add OUTDATED and date checks |
| Policy engine | Code | ⚪ | [09](09-security-and-reliability.md) |
| Evaluation harness | Code | ✅ qualification, outreach and verifier evaluations | Add a company golden set and baselines ([08](08-evaluation-framework.md)) |

---

## 5. Non-goals

- No autonomous sending in this plan's horizon (approval level A1 stays).
- No contact-data business: LeadFlow will not compile or guess personal emails.
- No multi-agent chat, debate agents or agent-to-agent protocols.
- No separate microservices; one deployable plus Postgres until measurements demand otherwise.

## 6. Differences from the research branch's §14 design

| §14 design | This plan | Why |
|---|---|---|
| Five model workers (Planner, Research, Writer, Verifier, Reply extractor) | **Three** model workers (Reader, Analyst/Writer, Verifier); planner and reply handling in code | The planner's choices are rule-expressible; fewer model roles mean fewer injection surfaces and lower cost |
| Campaign runtime as phase 3 | Deferred to phase 10 | No customers yet; research quality is the unproven claim |
| Bi-temporal facts "deferred" | **Required** in phase 5 | Freshness is a differentiator ([02](02-competitive-analysis.md) §3) |
