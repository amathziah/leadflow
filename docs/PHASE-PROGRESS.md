# LeadFlow AI — Research Phase Progress Report

**Date:** 2 December 2026 · **Branch:** `phase-2-research` (not merged into `main`, which stays the stable version) · **Full design:** [ARCHITECTURE.md](../ARCHITECTURE.md)

---

## 1. Summary

LeadFlow qualifies B2B prospects, researches them and drafts outreach that a person approves before anything is sent. This phase set out to make its output **checkable**: every claim should point at a source a reviewer can open, and the system should never pass off a failure as a result.

- **Done: the trust layer.** LeadFlow now crawls each company's website and the news about it, stores the pages, and only accepts a signal if its quote is found word for word on a stored page. Drafts cite their facts sentence by sentence, and a separate verifier judges every claim (96.5% agreement with labels; none of 118 bad claims passed as supported).
- **Done: a hardened runtime** (Phase 0 of the adopted multi-agent plan). A failed or interrupted run now resumes at the stage that did not finish, and every model call is costed and traced. Its exit gate is met so far: 0 restarts from stage 1, 152 of 152 model calls costed and traced.
- **In progress: research and retrieval** (Phase 1). Hybrid search (keywords plus meaning) and a bounded research worker that confirms facts from sources and reports what it could not confirm. Built and tested live; not yet committed.
- **Next:** finish Phase 1's gate, then compliance and suppression, a campaign runtime, a reviewer study, and only then earned autonomy.

---

## 2. Where this phase started

At the start of the phase LeadFlow ran a fixed six-stage pipeline (qualify, enrich, signals, score, research, draft) with a person approving every send. Its weak point was where its facts came from: **signals and research came from the model's memory**, so a draft could state something no one could check. Earlier, a retired model version had made every AI stage fall back to templates for weeks while the dashboards looked healthy; that failure shaped the rule this phase follows: *the system must not be able to quietly pretend to work.*

---

## 3. What is done

### 3.1 The trust layer: evidence and verification (goals G1–G3)

| Goal | What was built | Result |
| :--- | :--- | :--- |
| G1 Review data | Each draft keeps the generated text beside the approved text; edit distance, review time and a fixed set of rejection reasons are stored and reported per prompt and model version | In place; too few real reviews yet to report rates |
| G2 Evidence store | A polite website crawler: sitemaps and feeds before links, conditional re-fetches, backoff when a site asks, a locked-down browser for pages that need JavaScript, page dates from structured data, gone pages retired rather than deleted. News beyond the company's site through Google Search grounding, with a code check that each article is really about the company | 97 pages stored for 8 companies; on mercury.com a re-crawl downloaded 0.1 MB instead of 4.6 MB |
| G2 Evidenced signals | Signals must quote a stored page; code checks the quote appears verbatim | 61% of all signals and **77% of recent ones** quote a stored page (target 80%) |
| G3 Verified claims | Drafts cite numbered facts per sentence; a second model judges each claim as supported, unsupported or contradicted; code can only lower a verdict | On 200 labelled pairs: **96.5% / 95.5%** agreement in two runs; **0 of 118** bad claims passed as supported |

Two reliability fixes came out of real incidents: when a laptop slept mid-run, four leads finished on templates and looked researched, so **queued runs now pause and retry during outages instead of falling back**; and a CI failure exposed a worker that could run a job after being stopped, now fixed.

### 3.2 Phase 0: a hardened runtime (goals G5, G7) — built, gate met so far

| Piece | What it does |
| :--- | :--- |
| Step journal | Every pipeline stage records its output, the prompt and model versions behind it, and its cost. A retry skips finished stages and **resumes at the one that failed**. Live test: the backend was restarted while a run was at stage 3; the job came back and resumed at stage 3. |
| Model gateway and cost ledger | All model calls go through one function (a test fails otherwise). Each call records tokens, including the model's hidden "thinking" tokens, cost from a dated price table, the model that answered, the prompt version and a trace ID. A per-run budget stops a run that overspends. |
| Tracing | OpenTelemetry spans for each run, stage, model call and web request, exportable to any tracing backend. |
| Visible in the app | The lead panel shows each stage's model calls, tokens, cost and prompt versions, and each run's total. |

**Exit gate:** 0 restarts from stage 1 in 7 days, and 100% of model calls costed and traced. **Status:** met so far (0 restarts; 152 of 152 calls costed and traced); the 7-day window is still running.

**What it revealed:** the claim verifier was the most expensive call in a run (about 5,500 output tokens, almost all hidden thinking, for a one-claim draft), and a full pipeline run cost about **$0.04–0.05** before the research worker.

### 3.3 Phase 1: research and retrieval (goals G4, G2) — in progress

**Hybrid retrieval.** Each stored passage is embedded with a short header saying where it comes from (company, kind of page, title, date). Searches combine keyword ranking (good for names and numbers) with semantic ranking (good for paraphrases), merged by reciprocal-rank fusion. Indexing Ramp's 98 passages cost under half a cent.

**The research worker** replaces the old research tool that answered from model memory. It works through a checklist (what the company does, headcount, a recent event, the contact's role):

1. search the stored passages;
2. read them in **quarantine**: a tool-less model call that may only return a typed answer and a verbatim quote, which code checks against the passage;
3. web-search the gaps, store the pages that are about the company, and read again;
4. stop when the checklist is covered or the budget, scaled by lead score, is spent;
5. return confirmed facts with quotes, and **explicit gaps with reasons** instead of guesses.

Code, not the model, chooses each step; this keeps page text from steering the agent, the plan's prompt-injection principle.

| Company (lead score) | Confirmed | Not confirmed, and why | Rounds | Cost |
| :--- | :--- | :--- | :-: | :-: |
| Ramp (85) | What it does; headcount (730, undated source); a recent event (October 2026 product launch, TechCrunch) | Contact's role: a test contact, on no website | 8/8 | $0.09 |
| Retool (75) | What it does; headcount (447) | Recent event: newest found was 888 days old, refused by the 180-day rule; contact's role | 5/5 | $0.07 |
| Mercury (85) | What it does | Headcount not stated; newest event 1,228 days old; contact's role | 8/8 | $0.11 |

**Cost findings.** Telling the model to use little hidden reasoning on extraction reads gave the same answers with no thinking tokens, about 10 times faster (1.6 s instead of 19.7 s). Grounded web searches are now the largest spend: **$0.52 of the $0.85** recorded so far (61%), an upper bound because the plan's free search allowance is not netted off.

---

## 4. The numbers today

| Measure | Value |
| :--- | :--- |
| Signals that quote a stored page | 61% of all; 77% of the last 30 days (target 80%) |
| Pages stored | 97, for 8 companies, of which 27 are third-party news |
| Claim verifier agreement with labels | 96.5% and 95.5%; 0 false "supported" of 118 |
| Model calls costed and traced | 152 of 152 |
| Restarts from stage 1 | 0 |
| Pipeline run cost (before the research worker) | about $0.04–0.05 |
| Research worker cost per lead | about $0.07–0.11, and 2–4 minutes |
| Automated tests | 100 unit tests; a queue stress suite against real Postgres (crashes, leases, resume, budget, outage deferral); qualification, outreach and verifier evaluations |
| Commits on the branch ahead of `main` | 22 committed, plus Phase 1 work in progress |

---

## 5. What the phase taught

| What happened | Change |
| :--- | :--- |
| A sleeping laptop made four leads finish on templates that looked like research | Outages pause and retry; they never become output |
| The first browser renderer let a redirect skip the address checks | Redirects are followed by code, every hop checked |
| Search by company name returned pages about planets and ramps | A code check that an article is about the company |
| An undated old signal outranked a verified new one in scoring | Verified first, then dated, newest first |
| The verifier and web searches dominated cost, invisibly | Every call is now costed; the expensive ones are known |
| Requiring a date for every research fact refused good, undated facts | Only "recent" facts must be dated; others are marked undated for the reviewer |

The common lesson: **each layer that makes output more trustworthy adds a new way to look trustworthy while being wrong**, so each needs its own check and a test that can fail.

---

## 6. What comes next

### 6.1 Finishing Phase 1

| Step | Why |
| :--- | :--- |
| Show research findings and gaps (with quotes and sources) in the lead panel; commit Phase 1 | Reviewers need to see what was confirmed and what was not |
| Cut cost: low hidden reasoning for the verifier if its evaluation shows no loss; fewer, better-targeted web searches; skip web search when stored pages suffice | Research and web search now cost more than the rest of the pipeline |
| Re-run the verifier evaluation | Gate: false "supported" 1% or less |
| Raise evidenced signals from 77% to 80% of recent ones; merge near-duplicate signals; add a reranker | Gate: evidenced signals 80% |
| Hold the Phase 0 gate for the full 7 days | The plan starts each phase only when the previous gate holds |

### 6.2 The roadmap to the final goal

```mermaid
flowchart LR
    T["Trust layer<br/>✓ done"] --> P0["Phase 0<br/>Hardened runtime<br/>✓ gate met so far"]
    P0 --> P1["Phase 1<br/>Research and retrieval<br/>◐ in progress"]
    P1 --> P2["Phase 2<br/>Policy and suppression"]
    P2 --> P3["Phase 3<br/>Campaign runtime"]
    P3 --> P4["Phase 4<br/>Evaluation and<br/>reviewer study"]
    P4 --> P5["Phase 5<br/>Earned autonomy"]
    P5 --> G(["Final goal"])
```

| Phase | Builds | Exit gate |
| :--- | :--- | :--- |
| **2 · Policy and suppression** (G6) | A policy engine with email compliance rules (Gmail and Yahoo sender rules, CAN-SPAM, UK PECR), a global suppression list, one-click unsubscribe; two weeks in shadow, then enforced | Every send has a policy decision; unsubscribes honoured within 48 hours |
| **3 · Campaign runtime** | Campaign plans from a fixed set of step types, checked by a validator; timers and event wake-ups; reply routing; kill switches; every send still approved by a person | No duplicate sends in crash drills; no injected text changes what runs |
| **4 · Evaluation** (G8) | A study of whether per-claim sources help reviewers catch false claims, and at what cost in review time; replay of past runs as a regression test | Pre-registered result reported; confidence intervals on every rate |
| **5 · Earned autonomy** | Low-risk actions may run without per-item approval once they pass measured gates on their own traffic, and are demoted automatically when a safety metric turns | Gates met at a 95% lower bound; demotion proven in drills |

### 6.3 The final goal

A person states an objective, for example *"10 meetings with finance leaders at UK and US mid-market FinTech companies this quarter, at most 40 emails a day, budget $300"*. LeadFlow plans and runs the campaign: it finds and qualifies companies, researches them from stored sources, writes outreach whose every claim is verified, sends within policy, follows up, handles replies, and reports. **It acts on its own only where it has earned that right with measured evidence, and loses it automatically when the evidence turns.** The objective sets volume and budget only; targeting stays a human decision, and what may be claimed is decided by the verifier and the policy engine.

---

## 7. Limits to keep in mind

- **Prices are provisional.** Model and search prices come from third-party aggregators until checked against Google's own page; grounded-search cost is an upper bound.
- **Small samples.** The research worker was tested on three companies; evaluation labels are the author's own; there are too few real reviews to report review rates.
- **Not yet atomic.** A crash inside a stage repeats that stage (never earlier ones).
- **No authentication** or multi-tenant isolation yet; required before any autonomy.
- **Phase 1 is uncommitted** at the time of writing; Phase 0 and everything before it are on the `phase-2-research` branch with CI passing.
