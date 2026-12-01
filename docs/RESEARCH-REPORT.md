# LeadFlow AI — Research Report

**Status of the system, open problems and goals for the next phase**

**Date:** 30 November 2026 · **Applies to:** `main` at the time of writing · **Companion documents:** [ARCHITECTURE.md](../ARCHITECTURE.md), [evaluation report](../backend/evals/REPORT.md), [silent-outage postmortem](POSTMORTEM-silent-model-outage.md)

---

## 1. Summary

LeadFlow turns a list of companies into qualified, scored prospects with a research brief and an outreach draft, and a person reviews every draft before anything is sent. Rules make the decisions (qualification, scoring, review and send state); a language model writes and estimates.

**What is solid today.** Deterministic qualification passes all 89 hand-labelled cases, including 27 built to trick it. The live Gemini pipeline produced 5 of 5 drafts from the model, with no fallbacks and every draft reusing its evidence. The job queue can now run on several servers: in a stress test with 200 jobs it ran about 13× the single-worker throughput with no job run twice, even when one worker was killed mid-run. Every AI stage records whether its output came from the model or from a fallback, and why.

**What is not solved.** The model's "facts" about a company come from its own memory, not from sources anyone can open, so the system cannot yet show *why* a claim in a draft is true. A failed pipeline restarts from the beginning and can leave partial records. There is no login, no inbox for replies, and no alert when the model stops working. The evaluation sets are small and written by the author. And the dashboard's **Qualified** count reads 0 even when 10 leads have passed qualification.

**Next phase.** Make claims checkable (store evidence, add a verifier), make the pipeline resumable, and capture reviewer edits as data. These are the first five phases of the target architecture in [ARCHITECTURE.md section 14](../ARCHITECTURE.md#14-target-architecture-proposed), the foundations any later autonomy depends on. Measurable targets are in [section 7](#7-goals-for-the-next-phase).

---

## 2. Scope and method

The findings come from four sources, all dated 30 November 2026 unless stated otherwise.

| Source | What it covers |
| :--- | :--- |
| Code audit | A full read of the backend (November 2026), recorded in [ARCHITECTURE.md §12.3](../ARCHITECTURE.md#123-the-november-2026-audit), plus the issues found while preparing this report |
| Evaluation suite (`npm run evals`) | Tier 1: deterministic qualification, no network or key. Tier 2: model-written outreach, scored on model output only |
| Queue stress test (`npm run test:queue`) | Real worker processes against PostgreSQL, including a worker killed with `SIGKILL` |
| Live end-to-end run | Leads imported through the API with a working Gemini key; stage-by-stage provenance read from the agent trace |

Every number below was produced by code in this repository and can be reproduced with the commands in [section 10](#10-how-to-reproduce).

---

## 3. Current results

### 3.1 Deterministic ICP qualification (Tier 1)

| Suite | Cases | Adversarial | Accuracy | Precision | Recall | Status |
| :--- | :-: | :-: | :-: | :-: | :-: | :--- |
| Baseline (frozen) | 20 | 5 | 100% | 100% | 100% | Passing in CI |
| Extended | 69 | 22 | 100% | 100% | 100% | Passing in CI |
| **Combined** | **89** | **27** | **100%** | **100%** | **100%** | CI fails on any regression |

**How these were reached.** Each suite was labelled before it was run, and each first run failed:

| Suite | First run | Main causes | After fixes |
| :--- | :--- | :--- | :--- |
| Baseline | Precision 64% (4 of 18 cases wrong) | Substring matching (`Agriculture Software` accepted as `Software`, `Executive Assistant to the CEO` as `CEO`); blank country and role fields passing | 100% on 20 cases |
| Extended | Accuracy 60.9%, precision 72.7%, recall 43.2% (27 of 69 wrong) | Punctuation (`Co-Founder`, `U.S.`); missing synonyms (`Vice President of Finance`, `AU`, `Scotland`); `International` read as `intern`; `Former CFO` and `Product Owner` accepted; bare `Infrastructure` and `B2B` accepted | 100% on 69 cases |

**Latency.** The original matcher measured **0.22 ms p99** on the baseline suite. The current matcher does more work per lead; its first call costs about **0.25–0.45 ms** (p99 on a cold, single pass), and later calls take **under 0.05 ms**. A first attempt at the fixes cost about 0.6 ms, because each phrase test compiled a regex; replacing those with plain string matching recovered most of it.

### 3.2 Model-written outreach (Tier 2)

Measured on 30 November 2026 with a live Gemini key (`gemini-flash-latest`):

| Metric | Value |
| :--- | :-: |
| Drafts produced | 5 |
| Fell back to the template | 0% |
| Hard failures | 0% |
| Signal grounding (draft reuses distinctive terms from its signals) | 100% |
| Filler-phrase rate | 0% |
| Placeholder leaks (`{{company}}`, `[First Name]`) | 0% |
| Mean length | 96.8 words |

These numbers are honest but weak evidence; see [section 8](#8-limits-of-these-results).

### 3.3 Job queue under load and failure

200 jobs, each taking 10–40 ms, run by real worker processes against PostgreSQL:

| Phase | Setup | Throughput | Duplicate runs | Notes |
| :--- | :--- | :-: | :-: | :--- |
| Baseline | 1 process × 1 slot | ~31–33 jobs/s | 0 | The old deployment shape |
| Scaled | 4 processes × 4 slots; one joins mid-run | ~380–450 jobs/s (**12–13.7×**) | 0 | 10–12 jobs were running when the late worker joined |
| Faults | 4 × 4; 10% of jobs fail once; one worker killed with `SIGKILL` | ~51 jobs/s | 0 | 20 retried, each after at least its backoff; 4 recovered from the killed worker after its leases lapsed |
| Previous design | Old recovery rule, same test | — | **12** | Re-queued every running job whenever a worker started |

The stress test runs with the database session in a non-UTC time zone. An earlier version of the worker compared UTC timestamps with local `now()` in SQL; CI's UTC runners hid it. West of UTC no job ran at all; east of UTC retry backoff was skipped (retries after ~0.4 s instead of ≥ 3 s, which is why an earlier run of the faults phase measured ~65 jobs/s). Fixed, and the test now checks both.

### 3.4 End-to-end run

A lead imported with title `Vice President of Finance`, country `U.S.A.` and industry `Computer Software` qualified (the old matcher rejected all three forms) and ran all six stages. With the Gemini key set, enrichment, signal detection, research and drafting all reported `generatedBy: llm`. A lead titled `Former CFO` was disqualified with the reason *"describes a position the contact no longer holds"*, shown in the UI's agent trace. CI passes all three jobs: typecheck and evals, the queue stress test against PostgreSQL, and the frontend build.

---

## 4. Problems found and fixed

These are closed; they are listed because they explain the current design.

| Problem | How it showed | Fix |
| :--- | :--- | :--- |
| **Silent model outage** | Google retired a hardcoded model; every call returned 404 for weeks while the API returned 200 and the eval reported a perfect score, because it was scoring the fallback template | Provenance on every stage (`generatedBy`, `fallbackReason`); evals score model output only; model names are environment-overridable aliases ([postmortem](POSTMORTEM-silent-model-outage.md)) |
| Substring qualification | Wrong leads accepted, right leads rejected | Token- and phrase-aware matching; 89-case suite in CI |
| Reply classifier read "not interested" as interest | Declines treated as interest | Opt-out, then decline, then interest; whole-phrase rules |
| Scoring ignored the ICP; reasons were boilerplate | Every lead got the same "+8 timing" | Formula `v2.0.0`: measured against the ICP, reasons quote evidence |
| Model memory labelled as web search | "Grounded Web Search (LinkedIn / Crunchbase)" on guesses | Labelled as model estimates; signals marked unverified |
| Double send possible | Two clicks could send the same email | Conditional claim on `sentAt` |
| `SENT` recorded before delivery | A failed SMTP send could still be marked sent | Status set only after the SMTP server accepts |
| Queue unsafe on several servers | A starting instance re-ran jobs running elsewhere (12 duplicates measured) | `SKIP LOCKED` claims, renewed leases, fenced outcome writes |
| A skipped Tier 2 run erased real results | Running evals without a key overwrote the report with "skipped" | The last real measurement is carried forward with its date |

---

## 5. Open problems in the product

Severity: **High** means it can mislead a user or cause a wrong action; **Medium** means it wastes effort or loses data; **Low** means it is cosmetic or a matter of upkeep.

| # | Problem | Evidence | Impact | Severity |
| :-: | :--- | :--- | :--- | :-: |
| P1 | **Company facts and signals come from model memory, not sources.** | Signal and research stages call the model with no retrieval; the `evidence_sources` table is unused | A draft can state something false or out of date, and the reviewer has nothing to check it against. Signals are labelled "unverified", but the label does not tell the reviewer *which* sentence is risky | High |
| P2 | **Dashboard "Qualified" count and filter show 0.** | `LeadPipelinePage.tsx` counts only leads whose status is exactly `QUALIFIED`; leads that pass move straight on to later statuses. Locally: 10 leads passed, the card shows 0 | The funnel looks broken; users cannot list everyone who passed | Medium |
| P3 | **"Run pipeline" can silently do nothing.** | Pipeline jobs use an idempotency key bucketed by the hour; a second run within the hour returns the earlier completed job. There is no "force re-run" | A user who fixes data and re-runs sees no change and no explanation | Medium |
| P4 | **Re-running a pipeline creates another draft.** | Each run adds a new message; earlier drafts are not superseded | Duplicate drafts in the review queue | Medium |
| P5 | **Replies must be entered through the API.** | No inbox connection; reply text is posted to `/leads/:id/response` | The reply-triage stage depends on manual work, so follow-ups are slow or missed | Medium |
| P6 | **Reviewer edits overwrite the model's draft.** | Only the final text is stored | The most useful learning signal (what a person changed, and why) is lost | Medium |
| P7 | **No login or tenant isolation.** | No authentication; organisation fields do not scope queries | Must not be exposed publicly; single workspace only | High (if deployed) |
| P8 | **Email only; delivery is unconfirmed.** | SMTP acceptance is a hand-off; bounces and complaints are not processed | Bad addresses keep being contacted; there is no deliverability data | Medium |

---

## 6. Open problems in the architecture

| # | Problem | Evidence | Impact | Severity |
| :-: | :--- | :--- | :--- | :-: |
| A1 | **The pipeline is not resumable.** | A retry re-runs all six stages; stage writes are not wrapped in transactions | A failure in stage 5 repeats paid model calls for stages 2–4 and can leave partial records that the retry adds to | High |
| A2 | **No alert when the model fails.** | Fallbacks are recorded, but nothing watches the fallback rate | The silent-outage failure mode is now *visible* but still not *noticed* until someone looks | High |
| A3 | **Queue metrics are per-process and in memory.** | `retries`, `leadsProcessed` and average latency live in each process and reset on restart | With several instances (now supported) the queue dashboard shows one instance's numbers as if they were the whole system's | Medium |
| A4 | **No cost or token tracking.** | Model calls are not metered | Cost per lead and per meeting cannot be measured or capped; needed before any autonomy | Medium |
| A5 | **Each API process also runs a worker.** | Worker and HTTP server share a process | Long model calls compete with API requests; no independent scaling or autoscaling of workers | Medium |
| A6 | **The reply classifier is keyword rules with no test set.** | No labelled reply data | Sarcasm, mixed intent and other languages can be misread; a missed opt-out is a real harm | Medium |
| A7 | **Dead code paths.** | `src/integrations/browser/` (including a 1,100-line browser service) is not called by the pipeline | Maintenance cost and confusion about what the system actually does; but it is also the natural starting point for evidence retrieval (P1) | Low |
| A8 | **Cold-start cost of qualification rose.** | First-call p99 went from 0.22 ms to about 0.25–0.45 ms after the correctness fixes | Negligible in practice (warm calls are under 0.05 ms), but it no longer matches the published 0.22 ms figure | Low |
| A9 | **Upkeep.** | CI actions target Node 20, which GitHub is retiring; `tests/` and `evals/` are outside `tsconfig`, so `npm run typecheck` does not check them | Future CI breakage; type errors in tests found only at runtime | Low |

---

## 7. Goals for the next phase

The next phase builds the foundations that every later capability needs: claims a reviewer can check, a pipeline that survives failure, and data about how people review. It covers phases 1–5 of the migration path in [ARCHITECTURE.md §14.15](../ARCHITECTURE.md#1415-migration-path-from-today), preceded by quick fixes. Targets are proposals, to be confirmed once baseline measurements exist.

### 7.1 Quick fixes (about two weeks)

| Goal | Fixes | Done when |
| :--- | :--- | :--- |
| Correct funnel counts | P2 | "Qualified" counts every lead that passed qualification; a test covers each status |
| Explicit re-run | P3, P4 | "Run pipeline" offers *re-run*, which bypasses the hourly key and supersedes the earlier draft |
| Shared queue metrics | A3 | Retries, throughput and latency are computed from the database, identical on every instance |
| Fallback alert | A2 | An alert fires within 15 minutes of the fallback rate passing 20%; a startup check makes one real model call |
| Upkeep | A9 | CI actions upgraded; tests and evals type-checked in CI |

### 7.2 Phase goals and success measures

| # | Goal | Addresses | Success measure (target) |
| :-: | :--- | :--- | :--- |
| G1 | **Capture review data**: keep the original and final text, edit distance, review time and a fixed set of rejection reasons | P6 | Edit rate and review time reported per prompt and model version |
| G2 | **Store evidence**: fetch real pages (search API or the existing Playwright helpers), keep chunks with URL and date, and retrieve them with pgvector plus full-text search | P1, A7 | ≥ 80% of signals linked to a stored source a reviewer can open |
| G3 | **Verify claims**: a separate verifier marks each sentence in a draft as supported, unsupported or contradicted by its evidence, shown per claim in the review screen | P1 | ≥ 90% agreement with human labels on 200 claim–evidence pairs; false "supported" ≤ 2% |
| G4 | **Research with tools**: a budgeted research loop that stops when a checklist of required facts is covered, and reports gaps instead of guessing | P1 | Fact recall on a hand-checked company set; cost per lead within budget |
| G5 | **Resumable pipeline**: checkpoint each stage on the existing leased queue; wrap each stage's writes in a transaction | A1 | A retry resumes at the failed stage; no partial records in a fault-injection test |
| G6 | **Policy engine and suppression list**: one global opt-out and do-not-contact list, checked before every send; a kill switch | P8, A6 | Red-team suite (opt-out replies, suppressed contacts) passes with zero violations |
| G7 | **Meter cost**: tokens and paid API calls per stage, per lead and per campaign | A4 | Cost per lead visible; a budget cap stops a run |
| G8 | **Stronger evaluation**: Tier 2 on ≥ 50 drafts from a fixed, labelled company set (no demo or test data); 95% confidence intervals on every rate; a 300-reply labelled set for reply triage | §8 | Every reported rate has its interval and sample size; missed opt-outs = 0 on the reply set |

### 7.3 Progress so far

Built on the `phase-2-research` branch since this report was written. Details are in [ARCHITECTURE.md §5](../ARCHITECTURE.md#5-evidence-and-provenance); the phase plan to the final goal is in [§14.15–14.16](../ARCHITECTURE.md#1415-migration-path-from-today).

| Goal | Status | Measured |
| :-: | :--- | :--- |
| G1 | Done: original text, edit distance, review time and rejection reasons are stored per prompt and model version, and reported in the analytics screen | Too few real reviews yet to report rates |
| G2 | Partly done: company web pages are found from sitemaps, feeds and links, fetched politely (conditional re-fetches, backoff when a site asks, a headless browser only for pages that need JavaScript), chunked and searchable; signals must quote a stored page, and code checks the quote is verbatim. News beyond the company's own site comes from Google Search grounding, with each article fetched, checked for relevance and stored. Not built: vector search | 47 of 83 signals (57%) quote a stored page, and 75% of those from the last 30 days, against the 80% target; 74 pages stored for 8 companies. For Ramp, news search stored 4 articles and every new signal was evidenced. Older signals and sites that block crawlers remain unverified |
| G3 | Done: every draft sentence cites the facts it rests on, a separate verifier judges each claim against those facts, and the review screen shows each verdict, reason and source | 200 labelled pairs, two runs: 96.5% and 95.5% agreement, 0 of 118 unsupported or contradicted claims passed as supported ([VERIFIER-REPORT.md](../backend/evals/VERIFIER-REPORT.md)). Author-labelled; an independent labeller is still needed |

| G5, G7 | Done in Phase 0 of the adopted multi-agent plan: a step journal makes retries resume at the failed stage; every model call goes through one gateway that records tokens, cost, versions and its OpenTelemetry trace, and a per-run budget stops a run | Gate met so far: 0 restarts from stage 1, 16 of 16 calls costed and traced; a pipeline run costs about $0.04–0.05; a live server restart mid-run resumed at stage 3 |
| G4, G6, G8 | Not started | — |

**Next:** the adopted plan's Phase 1, research and retrieval (G4 with quarantined page reading; finishing G2 with `pgvector` hybrid retrieval), then Phase 2, policy and suppression (G6) ([ARCHITECTURE.md §13 and §14.15](../ARCHITECTURE.md#1415-migration-path-from-today)).

**Out of scope for this phase:** any autonomy above "a person approves each send". Autonomous sending is planned for later phases and depends on G1–G8 existing and being measured ([ARCHITECTURE.md §14.2](../ARCHITECTURE.md#142-what-autonomous-means-here-and-what-it-does-not)).

---

## 8. Limits of these results

The numbers in [section 3](#3-current-results) are real, but each has limits a reader should know:

- **Author-written labels.** Both qualification suites were written and labelled by the project author against one pinned ICP. They guard against regressions in rules this codebase owns; they do not measure accuracy on real lead data.
- **100% on 89 cases is not 100% in general.** The extended suite went from 43% to 100% recall because its failures were fixed; the next unseen set will likely find new failures, which is the point of building it.
- **Tier 2 is a small, convenience sample.** Five drafts were scored, drawn from leads in a local development database, including demo companies and one test company created for this report. No confidence interval is meaningful at n = 5.
- **Grounding is lexical.** "100% grounding" means each draft reuses distinctive words from its signals. It does not mean the signals, or the draft's claims, are true. Problem P1 is exactly this gap.
- **Stress-test jobs are synthetic.** They sleep for 10–40 ms. The test proves correctness under concurrency and crashes; real pipeline jobs take seconds to minutes and are bound by model latency, so the 13× figure describes queue overhead, not end-to-end lead throughput.
- **Latency is machine-dependent.** p99 over 20 single-pass calls is effectively the slowest call and varies between runs.

---

## 9. Research questions for the next phase

1. **Does per-claim provenance help reviewers catch false AI claims, and at what cost in review time?** Plant known false claims in drafts; show reviewers drafts with and without per-claim sources; measure detection rate, review time and whether their confidence tracks actual accuracy. This needs G1–G3. (Also stated in [ARCHITECTURE.md §13](../ARCHITECTURE.md#the-central-research-question).)
2. **Can a verifier's verdicts be trusted enough to gate sending?** Measure agreement with human labels and, above all, the rate of false "supported" verdicts. This decides whether verification can ever replace a person's check for routine drafts.
3. **Do reviewer edits, fed back as examples, reduce future edits?** Compare edit rates on drafts written with and without retrieved edit examples (needs G1).
4. **What is the cost per qualified, verified draft**, and how does it change when research uses tools instead of model memory (needs G4, G7)?

---

## 10. How to reproduce

```bash
cd backend

# Tier 1 needs nothing; Tier 2 needs DATABASE_URL and GEMINI_API_KEY in .env
npm run evals                         # writes evals/REPORT.md

# Queue stress test against a disposable database (its name must contain "test")
DATABASE_URL=postgresql://<user>@localhost:5432/leadflow_queue_test npx prisma db push
DATABASE_URL=postgresql://<user>@localhost:5432/leadflow_queue_test npm run test:queue

# Run the app (see README): backend on :4000, frontend on :5173
npm run dev
```
