# LeadFlow Intelligence: research and architecture plan

**Date:** 16 December 2026 · **Scope:** research and planning only. No application code, configuration or database state was changed. · **Branches inspected:** `main` (`f64647c`), `phase-2-research` (`fef06c0`).

> **Status, 17 December 2026: a dated record.** This plan describes the repository as it stood on 16 December 2026. Since then: the trunks were merged (`phase-2-research` into `main`, the plan's first move); the four fixed ICP checks were replaced by **rules the customer defines**, with no built-in targets, enrichment followed by a re-check, and a person's fit decision for what stays unknown (this closes D9's "enrichment never re-qualifies"); and scoring moved to `v3.0.0`, built on the same rules. Statements below about branches, the four checks and formula `v2.0.0` describe that earlier state. For the system as it is now, see [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Executive summary

LeadFlow has **two products in one repository**:
- On `main`: a reliable pipeline with good engineering hygiene (leased Postgres queue, deterministic rules, CI evaluations) whose AI stages state facts **from model memory**.
- On `phase-2-research` (unmerged, 23 commits): an evidence store, polite crawler, SSRF protection, code-checked quotes, a claim verifier, a cost ledger and resumable runs. This is the product the vision describes.

The plan's first move is therefore **not** new agents. It is **merging the trunks** and **building a benchmark** that can prove or disprove the evidence-first approach against a search-and-summarize baseline and a commercial deep-research API.

The differentiation is not the number of agents. It is **verified claims, freshness and explicit gaps, measured publicly**. Discovery of companies and contacts is a commodity that Exa, Parallel and Clay already sell; LeadFlow should buy it and spend its effort on verification.

## Deliverables

| # | Document | What it answers |
|---|---|---|
| 01 | [Repository audit](01-repository-audit.md) | What exists, at what maturity; doc-vs-code contradictions; debt |
| 02 | [Competitive analysis](02-competitive-analysis.md) | Clay, OpenAI, Gemini and Perplexity deep research, Exa, Parallel, open source; where LeadFlow can win |
| 03 | [Technology evaluation](03-technology-evaluation.md) | Search, crawling, orchestration, retrieval, LLMs: adopt / retain / trial / avoid |
| 04 | [Target architecture](04-target-architecture.md) | Layers, main workflow, lead lifecycle |
| 05 | [Research engine design](05-research-engine-design.md) | Sources, entity resolution, extraction, evidence model, conflicts, freshness |
| 06 | [Agent contracts](06-agent-contracts.md) | 8 proposed agents → 3 model workers + code services; schemas, budgets, failures |
| 07 | [Database design](07-database-design.md) | Minimum schema changes; reuse map; retention; migration order |
| 08 | [Evaluation framework](08-evaluation-framework.md) | Golden set, baselines, 15 metrics with targets, test suites, gates |
| 09 | [Security and reliability](09-security-and-reliability.md) | Injection, tool boundaries, SSRF, crawling ethics, email compliance, auth, tenancy |
| 10 | [Implementation roadmap](10-implementation-roadmap.md) | 10 phases with DoD and exit criteria; build now / wait / never |
| 11 | [Architecture decisions](11-architecture-decisions.md) | ADR-001 to ADR-010 |

**Evidence conventions.** Code claims were checked in source. External facts cite URLs accessed on 16 December 2026; prices are indicative and some sources conflict (noted where so). Recommendations are labelled as such.

---

## Final executive recommendation

**1. What is LeadFlow's current technical maturity?**
- `main` is an **advanced prototype**. It is reliable plumbing and good tests around its rules, but its AI output can't be checked, and it has no auth or migrations.
- `phase-2-research` is an **early alpha of the real product**. Its evidence and verification are measured (for example 0 of 118 bad claims passed the verifier), but the research worker was tried on only 3 companies.
- Neither branch is ready for customers.

**2. What is its strongest engineering capability?**
Engineering discipline around **failure honesty**:
- the leased, fenced Postgres queue, tested under SIGKILL
- the rule that outages defer work instead of producing template "research"
- code that can only *lower* a model's verdict
- the SSRF-safe crawler that honours robots.txt

**3. What is its biggest architectural weakness?**
**The diverged trunks.** The default branch makes claims from model memory, while the trustworthy version sits unmerged with its own database. Close behind: no migration history and an unsupported Gemini SDK (support ended 30 Nov 2025).

**4. Which three features create the greatest differentiation?**
1. **Verified intelligence reports.** Every factual sentence is either supported by a code-checked quote or removed, with an inspectable verdict.
2. **Temporal correctness.** Event dates, freshness windows, OUTDATED verdicts, conflicting values shown, history kept (bi-temporal facts).
3. **Explicit gaps and a published benchmark.** "Could not confirm X because Y", plus a reproducible comparison against search-and-summarize and a commercial deep-research API.

**5. Which technologies should we adopt, retain or avoid?**

| Decision | Technologies |
|---|---|
| **Retain** | Postgres queue + step journal; fetcher, robots and renderer; Postgres FTS + RRF; Zod; Gemini behind the model gateway |
| **Adopt** | `@google/genai`; Prisma migrations; a `SearchProvider` interface; pgvector when triggered; OIDC + RLS before external users |
| **Trial** | Exa or Parallel for discovery; Tavily for general search; Claude as the verifier; a reranker if retrieval misses |
| **Avoid** | LangGraph (for now), Kafka, Redis, a separate vector DB, Firecrawl as the default crawler, SERP scraping (delete the existing Bing scraper), deep-research APIs as the core engine, autonomous sending |

**6. What is the ideal first end-to-end research workflow?**
- **Input:** one company domain and the objective "account brief".
- **Steps:**
  1. entity resolution (canonical domain, aliases)
  2. the planner's checklist of about 10 facts
  3. own-site crawl and three capped search queries
  4. Reader extraction with quotes
  5. code checks
  6. the fact resolver (conflicts, freshness)
  7. Analyst report
  8. Verifier
- **Output:** a report showing facts, inferences, the recommendation, gaps and cost, ready for human review.
- **Measurement:** run on the 20-company development set against B0, B1 and B2.

**7. What should we build in the next 30 days?**

| Week | Work |
|---|---|
| 1 | Reconcile the branches (ADR-001); baseline migration; delete dead code; SDK migration |
| 2 | Label the golden set (20 dev + 10 held-out companies, two labellers); build baseline B0 |
| 3 | `research_runs`, `tool_calls`, tool gateway; fixture-replay harness in CI; measure B0, B1 and the current branch |
| 4 | `company_facts` + `fact_evidence`; minimal report view with claims and gaps; first benchmark table (even if unflattering) |

**8. What would make this a standout AI engineering portfolio project?**
A **public, reproducible benchmark** where LeadFlow beats search-and-summarize on unsupported-claim rate and freshness, with confidence intervals, saved fixtures and a one-command offline replay. Add to that:
- a write-up of the failure stories (the silent outage, the crawler redirect bypass, the injected-page tests)
- the cost ledger showing dollars per verified fact

Agents are common; **measured trust** is rare.

**9. What would be required before exposing it to real customers?**
- authentication, roles, tenant isolation with RLS, and a cross-tenant test suite
- a suppression list and one-click unsubscribe, plus sender authentication
- a policy engine in enforcement mode
- a migration history and backups
- secrets management and log redaction
- retention and deletion procedures
- an SSRF and auth penetration test
- legal review of crawling and email rules for each target jurisdiction
- a held-out benchmark result that meets the phase-5 gate

**10. What is the single highest-priority engineering task?**
**Merge `phase-2-research` into `main`, with a baseline Prisma migration and a green CI on one database.** Every later phase depends on it, and until it is done, the default branch contradicts the product's central claim.

---

### Challenges to the original vision

- **Vision items 1 and 4 (discovering companies and decision makers):** buy these capabilities rather than build them. They are commodities, and competing on them would consume the roadmap.
- **Vision item 9 (learning from outcomes):** this needs volume LeadFlow doesn't have. Plan for reviewer-edit learning first; reply-rate learning will be statistically meaningless below hundreds of sends per signal type.
- **"Multi-agent" framing:** reviewers and buyers will judge LeadFlow on verified accuracy per dollar, not on agent count. Three narrow model workers inside a code-supervised runtime are a stronger design than eight agents.
