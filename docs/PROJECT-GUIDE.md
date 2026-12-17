# LeadFlow AI — Project Guide

A guide to explaining LeadFlow: what it does, how it is built, the decisions behind it, the numbers that back it, and what is in progress. Sections 1–9 describe the `main` branch. Section 10 covers the research branch (`phase-2-research`), which is not merged. The full design is in [ARCHITECTURE.md](../ARCHITECTURE.md).

---

## 1. The pitch

**30 seconds.** LeadFlow is an AI sales-prospecting pipeline. It takes a list of companies and contacts, qualifies each against an ideal customer profile, scores them, researches the good ones, and writes a personalised outreach email, which a person approves before anything is sent. The design rule is that code makes every decision that can be computed, the model only writes text, and the system can never quietly pass off a failure as a result.

**2 minutes.** Add:

- **Architecture:** a React and TypeScript front end, an Express and TypeScript API, PostgreSQL through Prisma, and Google Gemini for the text work. A job queue lives in Postgres itself, so several API processes can share it with no extra infrastructure.
- **Pipeline:** six stages per lead. Qualification and scoring are pure, deterministic functions; enrichment, signal detection, the research brief and the draft are model calls with schema checks and visible fallbacks.
- **Trust:** every model stage records whether the model or a fallback produced its output, a drafted email can be sent only after a person approves it, and it is marked sent only after the mail server accepts it.
- **Evidence:** an evaluation suite built to fail first (precision went from 64% to 100% after fixing what it found), a queue stress test with real worker processes and a killed worker (zero duplicate runs, about 13× throughput on 16 slots), and a postmortem of a silent model outage that shaped the design.

---

## 2. The problem

Sales teams spend hours deciding which companies fit, finding a reason to reach out now, and writing a first message. AI tools speed that up but introduce two risks: **confident but unchecked claims** in an email a real person receives, and **silent failure**, where a broken model call returns template text that looks like work. LeadFlow is built around controlling both.

---

## 3. Architecture

```mermaid
flowchart LR
    UI["React + TypeScript UI<br/>(Vite)"] -->|REST /api| API["Express API"]
    API --> Modules["Domain modules<br/>qualify · score · enrich · signals<br/>research · outreach · replies"]
    API -->|enqueue| Queue[("job_queue_items<br/>(Postgres)")]
    Worker["Queue worker<br/>in each API process"] -->|SKIP LOCKED claim + lease| Queue
    Worker --> Modules
    Modules --> DB[("PostgreSQL via Prisma")]
    Modules -->|text work| Gemini["Gemini API"]
    Modules -->|approved sends only| SMTP["SMTP"]
```

| Layer | Technology | Notes |
| :--- | :--- | :--- |
| Front end | React 19, TypeScript, Vite, Tailwind | Lead intelligence, review queue, reply triage, ICP studio, analytics |
| API | Node.js, Express, TypeScript | Helmet, CORS, request logging; `{ success, data }` responses |
| Data | PostgreSQL, Prisma | Relational model with JSON fields for evidence and explanations |
| Queue | Postgres table, `FOR UPDATE SKIP LOCKED` | No Redis or broker; leases, fenced writes, idempotency keys |
| Models | Google Gemini via `@google/generative-ai` | Model names are aliases (`gemini-flash-latest`), overridable by environment |
| Delivery | Nodemailer over SMTP | Optional; without it, dispatch refuses rather than pretending to send |
| Evaluation | Custom harness in `backend/evals`, GitHub Actions CI | Qualification suites, outreach quality, queue stress test |

---

## 4. The pipeline, stage by stage

| # | Stage | Kind | What it does | If it fails |
| :-: | :--- | :--- | :--- | :--- |
| 1 | ICP qualification | Rules | Four checks (industry, size, country, role), token-aware, each with a stored reason | The lead is disqualified and the run stops before any model spend |
| 2 | Enrichment | Model | Fills only empty company fields, labelled as model estimates | Keeps the imported data; records the fallback |
| 3 | Signal detection | Model | Up to five buying signals of known types; unknown types are dropped | No signals; recorded |
| 4 | Scoring | Rules | Formula `v2.0.0`: six factors against the active ICP, each with a reason quoting its evidence; unknown data scores 0 | The job retries |
| 5 | Research brief | Tools + model | Four tools run in a fixed order (profile, signals, history, a model lookup), then one model call; output must pass a schema | Template brief from stored data |
| 6 | Outreach draft | Model | A personalised email under 120 words from the signals and brief | A template that quotes stored signals and never invents facts |

After the pipeline: **human review** (approve, edit, or reject with a written reason), **dispatch** (only approved drafts; marked `SENT` only after SMTP accepts), and **reply triage** (keyword rules ordered opt-out → decline → interest, then the lead is re-scored).

---

## 5. Key design decisions

| Decision | Why | Trade-off |
| :--- | :--- | :--- |
| **Rules for decisions, the model for text** | Qualification and scoring must be explainable and testable; a model's score cannot be audited | Rules need maintaining as real-world forms appear (the extended suite found 27 of them) |
| **Visible fallbacks** (`generatedBy`, `fallbackReason`) | A fallback is correct behaviour; a fallback that looks like success is a bug | More fields and UI to maintain |
| **Postgres as the queue** | One database to run; jobs survive restarts; `SKIP LOCKED` lets workers claim without blocking | Throughput bounded by Postgres, ample at this scale |
| **Leases and fenced writes** | A slow or dead worker cannot overwrite the result of the worker that took over | More states to test, hence the stress test |
| **Human approval before every send** | Email is irreversible and reputational | Throughput limited by reviewers; autonomy is the research branch's long-term goal, earned with measured gates |
| **Send first, then mark sent** | Never record a send that did not happen | A crash between the two needs the dispatch claim to prevent double sends |
| **Model aliases, not pinned versions** | A retired pinned model silently broke every AI stage for weeks | Less reproducibility unless pinned through the environment |

---

## 6. Numbers you can quote

| Claim | Value | Source |
| :--- | :--- | :--- |
| Qualification suites | 89 author-labelled cases (20 baseline, 69 extended, 27 adversarial in total); precision, recall and F1 all 1.0 | `backend/evals/REPORT.md` |
| Precision before the fixes | 64% on the first 20-case run; 72.7% precision and 43.2% recall on the extended suite before its fixes | README, research report |
| Qualification latency | 0.22 ms p99 originally; about 0.25–0.45 ms cold p99 after the extra matching, under 0.05 ms warm | `REPORT.md` |
| Queue stress test | 200 jobs, 4 processes × 4 slots: about 13× single-worker throughput, 0 duplicate runs, jobs from a `SIGKILL`ed worker recovered; the old design re-ran 12 jobs | CI, `npm run test:queue` |
| Outreach quality (Tier 2) | 5 model drafts: 0% fallback, 100% lexical signal grounding, 0% filler, 0% placeholder leaks | `REPORT.md` |

**State the limits with the numbers:** the labels are the author's own, so they guard against regressions rather than proving real-world accuracy; Tier 2 is 5 drafts and lexical overlap, not fact-checking.

---

## 7. Incidents and what they taught

**The silent model outage.** Google retired the hard-coded `gemini-2.0-flash`. Every model call failed with 404 for weeks, every stage returned its template, the API said `200 OK`, and the first evaluation reported 100% grounding because it was scoring the template. Fix: provenance on every stage, evaluations that score model output only, a separate fallback rate, and model aliases. Lesson: *a metric that cannot tell a working system from a broken one is not a metric.* ([postmortem](POSTMORTEM-silent-model-outage.md))

**The evaluation suite built to fail.** The qualification cases were written from what a careful reviewer would decide, not from what the code returned. The first run failed 4 of 18: `Agriculture Software` matched `Software`, `Executive Assistant to the CEO` matched `CEO`. The extended suite then found 27 more, including `VP Sales, International` rejected for containing "intern".

**The November audit.** A full read of the code found plausible-looking defects that no test covered: `"not interested"` was classified as interest because it contains `"interested"`; scoring gave every lead baseline credit with fixed reasons; a second server instance re-ran jobs still running elsewhere (12 duplicates in the stress test); two clicks could send the same email twice. Each now has a fix and a test.

---

## 8. Likely questions, and answers

**Why not let the model decide qualification or scoring?** Because those decisions must be explainable, consistent and testable. A pure function gives the same answer every time, with a reason per check, and a regression suite can pin it down. The model is good at writing, not at being audited.

**How do you stop the model making things up?** On `main`: signals are labelled as model estimates, the draft prompt forbids filler and placeholders, the fallback never invents facts, and a person approves every email. On the research branch: every signal must quote a stored web page word for word (checked in code), draft sentences cite facts, and a second model judges each claim against its sources.

**Why a Postgres queue instead of Redis or a message broker?** One database to operate, jobs that survive restarts, and `SKIP LOCKED` gives non-blocking claims. Leases plus fenced writes handle crashed or slow workers. A stress test with real processes and a killed worker shows no duplicates.

**What happens if a worker dies mid-job?** Its lease stops being renewed; any worker re-queues jobs whose lease lapsed; the dead worker can no longer record an outcome because writes are fenced on the lease holder. A job that lapses on its last attempt goes to the dead-letter queue, so it cannot loop forever.

**How do you know the system is working?** Every model stage reports whether the model or a fallback produced its output, and the run trace in the UI shows it per stage; evaluations score model output only and report the fallback rate separately. On the research branch, a startup check also makes one real model call and an alert fires when the fallback share passes 20%.

**What was the hardest bug?** The silent outage, because nothing looked wrong. The fix was not a code patch but a principle: make degradation visible and make every metric able to fail.

**What would you do differently?** Build the evaluation and observability first. Both the outage and the audit findings were invisible until there was a way to see them.

**How does it scale?** Several API processes share the queue; `WORKER_CONCURRENCY` sets slots per process. The stress test measured about 13× single-worker throughput on 16 slots. The limits are the model API's rate limits and, much later, one Postgres instance.

**What is not done?** No authentication or multi-tenancy; replies are submitted through the API, not read from an inbox; signals on `main` come from model memory. The research branch addresses the evidence problem; see section 10.

---

## 9. How to demo it

1. `docker compose up -d` (or a local PostgreSQL), then in `backend/`: `npm install`, set `DATABASE_URL` and `GEMINI_API_KEY` in `.env`, and `npm run dev`. In `frontend/`: `npm install` and `npm run dev`; open http://localhost:5173.
2. **Lead intelligence:** import `sample_leads.csv`; open a lead; show the run trace (stage by stage, model or fallback), the score breakdown (each factor with its reason) and a disqualified lead's failed check.
3. **Human review:** open a draft, edit and approve it, or reject it with a reason.
4. **Engineering:** run `npm run evals` (qualification suites, no network needed) and show the queue stress test in CI.

---

## 10. In progress: the research branch

Work after `main` is on the `phase-2-research` branch, deliberately not merged so `main` stays the stable version. It follows a plan to turn LeadFlow, step by step, into a **code-supervised multi-agent system**: a deterministic runtime is the supervisor, a few narrow model workers do the text work, and autonomy is earned per action class with measured gates. What is built there:

| Area | Built | Result so far |
| :--- | :--- | :--- |
| Review data and alerting | The generated text kept beside the approved text, edit distance, review time and fixed rejection reason codes per prompt version; a startup model check and a fallback-rate alert; queued runs pause and retry during outages instead of falling back | Review metrics in the analytics screen; an outage can no longer produce template output that looks researched |
| Evidence store | A polite crawler for each company's site (sitemaps and feeds, conditional re-fetches, backoff, a locked-down browser for JavaScript pages) plus news search through Google Search grounding, with a code check that each article is about the company | 97 pages for 8 companies; a re-crawl downloaded 0.1 MB instead of 4.6 MB |
| Evidenced signals | A signal is accepted only if its quote appears verbatim on a stored page | 77% of recent signals quote a stored page (target 80%) |
| Claim verifier | Drafts cite facts per sentence; a second model judges each claim as supported, unsupported or contradicted | 96.5% agreement on 200 labelled pairs; 0 of 118 bad claims passed as supported |
| Hardened runtime | A step journal (a retry resumes at the failed stage), a cost ledger for every model call with a per-run budget, OpenTelemetry tracing | 0 restarts from stage 1; 152 of 152 calls costed and traced; about $0.04–0.05 per pipeline run |
| Research worker (in progress) | Hybrid search (keywords plus meaning) and a bounded research loop that reads pages in quarantine and reports gaps instead of guessing | Confirmed 1–3 of 4 checklist facts per test company, with reasons for every gap |

The path ahead, in order: finish research and retrieval; a policy engine with email compliance rules and a suppression list; a campaign runtime with every send still approved; a reviewer study on whether per-claim sources help people catch false claims; and only then earned autonomy for low-risk actions. Details: the branch's `ARCHITECTURE.md` and `docs/LeadFlow-Phase-Progress.pdf`.

**Say it precisely:** the research branch is built and tested but not merged; quote its numbers as "on the research branch".
