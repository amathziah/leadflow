# 11 · Architecture decision records

Status values: **Proposed** (awaiting the owner's decision) or **Accepted** (already embodied in code).

---

## ADR-001 · Reconcile `phase-2-research` into `main` before new features
**Status:** Proposed

**Context.** The two branches have diverged: 23 research commits against 9 on `main`, 92 files differ, and each has its own database. Several fixes overlap (re-runs, duplicate drafts, funnel counts). The trust layer exists only on the research branch.

**Options**
1. Keep developing on the research branch and merge later.
2. Merge `main` into the research branch, resolve conflicts, then fast-forward `main`.
3. Cherry-pick research features onto `main` one by one.

**Decision.** Option 2. Resolve conflicts in favour of the research branch's runtime (journal, gateway, UTC-safe queue SQL), keeping `main`'s seller profile, `SUPERSEDED` state and UI layout.

**Trade-offs.** One large, risky merge, against weeks of piecemeal cherry-picks with a lasting risk of divergence.

**Consequences.** It needs a before-and-after end-to-end script and the baseline migration. It ends the per-branch database split.

---

## ADR-002 · Keep the Postgres queue and step journal; do not adopt LangGraph now
**Status:** Proposed (the queue itself is Accepted)

**Context.** The workflow needs durable steps, resume, budgets, human gates and code-chosen control flow. The research branch already has these, tested under crashes.

**Options.** LangGraph JS with a Postgres checkpointer; DBOS Transact; Temporal; the existing queue plus journal.

**Decision.** Extend the existing queue and journal. Spike DBOS only if multi-day timers or fan-out exceed the journal's design.

**Trade-offs.** We give up LangGraph's ecosystem and graph visualisation, and maintain our own runtime code (about 300 lines). In return we avoid a second persistence and retry system, model-routed control flow (an injection surface), and checkpoint growth management.

**Consequences.** Revisit if the planner must become model-driven with many dynamic branches.

---

## ADR-003 · Three model workers plus code services, not eight agents
**Status:** Proposed

**Context.** The brief lists eight agent roles; most of their decisions can be computed.

**Decision.** Reader, Analyst/Writer and Verifier as model workers; Planner, Discovery and Fact resolver as code ([06](06-agent-contracts.md) §1).

**Trade-offs.** Code-based planning is less flexible for unusual objectives, but it is deterministic, testable and resistant to injection.

**Consequences.** New objectives need checklist definitions (code or config). That is acceptable, because objectives are few.

---

## ADR-004 · Workers have no tools; code performs all I/O
**Status:** Accepted (research worker on the branch)

**Context.** Indirect prompt injection from fetched pages (OWASP LLM01).

**Decision.** Model calls receive text and return typed JSON. Fetch, search and send are code. Outputs never become URLs or commands without validation.

**Trade-offs.** Less adaptive research than free tool-calling agents, so somewhat lower recall on unusual companies.

**Consequences.** Recall is measured (M5). If it is too low, add model-*proposed* search queries that code executes with caps.

---

## ADR-005 · Evidence-first facts with bi-temporal records
**Status:** Proposed

**Context.** Facts change (CFOs, headcount), and stale facts are a main failure mode for outreach.

**Options.** Overwrite company columns (today); an append-only event log; bi-temporal fact rows.

**Decision.** `company_facts` with valid-time and transaction-time, a status, and a mandatory evidence link for `VERIFIED` ([07](07-database-design.md)).

**Trade-offs.** More complex queries, mitigated by a current-facts view.

**Consequences.** Company columns become a cache derived from current facts.

---

## ADR-006 · pgvector inside Postgres, adopted on a trigger
**Status:** Proposed

**Context.** Embeddings are `Float[]` with in-memory cosine per company.

**Decision.** Keep this until cross-company retrieval is needed or a company exceeds about 5,000 chunks; then pgvector with HNSW and iterative scans (≥ 0.8.0) for filtered queries.

**Trade-offs.** We postpone a database extension dependency, at the cost of a later backfill migration.

**Consequences.** The golden-set top-k comparison gates the switch.

---

## ADR-007 · Buy discovery, build verification
**Status:** Proposed

**Context.** Entity discovery (vision item 1) is sold by Exa (Websets) and Parallel (FindAll); building it is expensive and unlikely to win.

**Decision.** A `SearchProvider` interface; one provider chosen by recall per dollar on the golden set. Provider output proposes candidates and URLs only. **Provider citations are never accepted as LeadFlow evidence** until the pages are fetched and quoted by LeadFlow's own pipeline.

**Trade-offs.** A vendor cost and dependency, against months of building a search index.

**Consequences.** Recorded as `provider:<name>` in `extractionMethod`; replaceable.

---

## ADR-008 · Writer and verifier from different model families
**Status:** Proposed

**Context.** A verifier from the same model family as the writer may share its blind spots. The verifier is also the costliest call.

**Decision.** Trial a different family for the verifier (e.g. Claude) against the 200-pair set, and adopt it if false-SUPPORTED is no worse and the cost is lower or equal.

**Trade-offs.** A second provider account and its keys.

**Consequences.** Fallback rule: the verifier never falls back to the writer's model; it returns UNKNOWN instead.

---

## ADR-009 · Deep-research APIs are baselines, not the engine
**Status:** Proposed

**Context.** OpenAI, Gemini and Perplexity offer deep-research APIs; some are preview or shutting down.

**Decision.** Use one as baseline B2 in the benchmark; do not build the product on them.

**Trade-offs.** We forgo their recall, in exchange for control, cost and checkable evidence.

**Consequences.** If B2 beats LF on M6 and M7 at similar cost, reconsider (the falsifiable condition of [08](08-evaluation-framework.md) §7).

---

## ADR-010 · Delete the legacy browser scraper
**Status:** Proposed

**Context.** `integrations/browser/browserService.ts` on `main` scrapes Bing with rotated user agents and is not imported anywhere.

**Decision.** Delete it with `supabaseStorage.ts` and the Supabase dependency.

**Consequences.** Removes a compliance risk; reviewers no longer see contradictory crawling policies.
