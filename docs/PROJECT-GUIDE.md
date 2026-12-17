# LeadFlow AI — Project Guide

A short guide to explaining LeadFlow: what it does, how it is built, the decisions behind it, the numbers that back it, and what comes next. Everything here is on `main` (17 December 2026). The full design is in [ARCHITECTURE.md](../ARCHITECTURE.md); a designed overview is in [LeadFlow-Project-Overview.pdf](LeadFlow-Project-Overview.pdf).

---

## 1. The pitch

**30 seconds.** LeadFlow is an AI sales-prospecting pipeline. A business describes its ideal customer in its own words; LeadFlow turns that into rules, checks every lead against them, scores the ones that fit, researches them from web pages it stores, and writes an outreach email whose every claim cites a source and is fact-checked. A person approves each email before anything is sent. Code makes every decision that can be computed; the model reads and writes, and the system can never quietly pass off a failure as a result.

**2 minutes.** Add:

- **Architecture:** a React and TypeScript front end, an Express and TypeScript API, PostgreSQL through Prisma, and Google Gemini for the text work. The job queue lives in Postgres itself, so several API processes share it with no extra infrastructure.
- **The customer defines the fit:** no built-in targets. Rules are *must have*, *exclude* or *nice to have*, on any field, including columns from the customer's own CSV. A lead with missing data is enriched and re-checked; if it is still unknown, a person decides.
- **Evidence:** a polite crawler and news search fill an evidence store; a signal is accepted only if its quote appears word for word on a stored page; draft sentences cite facts, and a second model judges each claim against its sources.
- **Trust:** every model stage records whether the model or a fallback produced its output; outages pause runs instead of producing template output; every model call is costed and traced, with a budget per run; a retried run resumes at the step that failed.

---

## 2. The problem

Sales teams spend hours deciding which companies fit, finding a reason to reach out now, and writing a first message. AI tools speed that up but bring three risks: **a fit decided by someone else's idea of a good customer**, **confident but unchecked claims** in an email a real person receives, and **silent failure**, where a broken model call returns template text that looks like work. LeadFlow is built to control all three.

---

## 3. Architecture

```mermaid
flowchart LR
    UI["React + TypeScript UI<br/>(Vite)"] -->|REST /api| API["Express API"]
    API --> Modules["Domain modules<br/>ICP rules · qualify · score · enrich<br/>evidence · research · outreach · replies"]
    API -->|enqueue| Queue[("job_queue_items<br/>(Postgres)")]
    Worker["Queue worker<br/>in each API process"] -->|SKIP LOCKED claim + lease| Queue
    Worker --> Modules
    Modules --> DB[("PostgreSQL via Prisma<br/>incl. evidence store")]
    Modules -->|reading, writing, judging| Gemini["Gemini API<br/>+ Search grounding"]
    Modules -->|polite fetch| Web["Company sites, news"]
    Modules -->|approved sends only| SMTP["SMTP"]
```

| Layer | Technology | Notes |
| :--- | :--- | :--- |
| Front end | React 19, TypeScript, Vite, Tailwind 4 | Lead intelligence, review queue, reply triage, ICP Studio, analytics |
| API | Node.js, Express, TypeScript, Zod | `{ success, data }` responses; input validated |
| Data | PostgreSQL, Prisma | Relational model; JSON for rules, evidence and explanations; embeddings as float arrays |
| Queue | Postgres table, `FOR UPDATE SKIP LOCKED` | No Redis or broker; leases, fenced writes, idempotency keys, a step journal for resume |
| Models | Gemini through one model gateway | Every call checked against the run budget, costed in a ledger and traced (OpenTelemetry GenAI spans) |
| Delivery | Nodemailer over SMTP | Optional; without it, dispatch refuses rather than pretending to send |
| Evaluation | `backend/evals`, unit tests, GitHub Actions CI | Matching suites, outreach quality, claim verifier set, queue stress test |

---

## 4. The pipeline, stage by stage

| # | Stage | Kind | What it does | If it fails |
| :-: | :--- | :--- | :--- | :--- |
| 1 | ICP qualification | Rules | Applies the customer's own rules: qualified, not a fit, or needs a person; a reason per rule | Not a fit: the run stops before any model spend. Unknown data: enrich first (stage 2), else wait for a person |
| 2 | Enrichment | Model | Fills only empty company fields, labelled as model estimates; re-checks the fit if stage 1 was waiting | Keeps the imported data; records the fallback |
| 3 | Evidence and signals | Fetch + model + code | Crawls the site and searches news, stores pages; signals must quote a stored page verbatim | No usable pages: signals from model memory, marked unverified |
| 4 | Scoring | Rules | Formula `v3.0.0`: fit with the customer's rules 65, buying signals 25, engagement 10; a row per rule | The job retries |
| 5 | Research | Code-driven loop + model | A bounded worker covers a fact checklist from stored pages and grounded search, quotes checked in code; then one brief | Unconfirmed facts are listed as gaps, never guessed |
| 6 | Draft and fact-check | Model + verifier | Each sentence cites facts; a second model labels each claim supported, unsupported or contradicted | Cited template; claims left *unchecked*, never assumed supported |

After the pipeline: **human review** (approve, edit, or reject with a reason code; each claim's verdict and source on screen), **dispatch** (approved drafts only; `SENT` only after SMTP accepts), and **reply triage** (keyword rules ordered opt-out → decline → interest, then the lead is re-scored).

---

## 5. Key design decisions

| Decision | Why | Trade-off |
| :--- | :--- | :--- |
| **The customer writes the ICP; LeadFlow ships no targets** | Every business sells to a different market; a built-in profile is LeadFlow's guess, not theirs | A new workspace must set rules before anything runs (a model can draft them from a description) |
| **Rules for decisions, the model for text** | Qualification and scoring must be explainable and testable; a model's score cannot be audited | Rules need care as real-world forms appear (the extended suite found 27 of them) |
| **Unknown is not "no"** | A missing field used to fail a good lead; now it is enriched and re-checked, then a person decides | Some leads wait for a human |
| **Claims point at stored sources** | A quote checked in code, and a verifier per claim, make "the model said so" checkable | More model calls; the verifier is the most expensive one |
| **Visible fallbacks; outages defer** | A fallback is correct behaviour; a fallback that looks like success is a bug | More fields and UI to maintain |
| **Postgres as the queue** | One database to run; jobs survive restarts; `SKIP LOCKED` lets workers claim without blocking | Throughput bounded by Postgres, ample at this scale |
| **Human approval before every send** | Email is irreversible and reputational | Throughput limited by reviewers; autonomy is earned later with measured gates |

---

## 6. Numbers you can quote

| Claim | Value | Source |
| :--- | :--- | :--- |
| Matching suites | 89 author-labelled cases (20 baseline, 69 extended, 27 adversarial); precision, recall and F1 all 1.0; the same cases pass when written as customer rules | `backend/evals/REPORT.md`, `tests/unit/icpCriteria.test.ts` |
| Precision before the fixes | 64% on the first 20-case run; 72.7% precision and 43.2% recall on the extended suite before its fixes | `REPORT.md` |
| Unit tests | 120, run in CI | `npm run test:unit` |
| Claim verifier | 96.5% and 95.5% agreement on 200 labelled claim–source pairs; 0 of 118 bad claims passed as supported | `backend/evals/VERIFIER-REPORT.md` |
| Evidenced signals | 57% of all signals, 75% of recent ones quote a stored page (target 80%) | `GET /analytics/evidence` |
| Re-crawl cost | 0.1 MB instead of 4.6 MB with conditional requests | ARCHITECTURE.md §5.2 |
| Cost per pipeline run | about $0.04–0.05, every call costed and traced | `GET /analytics/runtime` |
| Queue stress test | 200 jobs, 4 processes × 4 slots: about 13× single-worker throughput, 0 duplicate runs, a `SIGKILL`ed worker's jobs recovered; the old design re-ran 12 | CI, `npm run test:queue` |

**State the limits with the numbers:** the labels are the author's own, so they guard against regressions rather than proving real-world accuracy; the research worker has been tried on only a few companies.

---

## 7. Incidents and what they taught

**The silent model outage.** Google retired the hard-coded `gemini-2.0-flash`. Every model call failed with 404 for weeks, every stage returned its template, the API said `200 OK`, and the first evaluation reported 100% grounding because it was scoring the template. Fix: provenance on every stage, evaluations that score model output only, model aliases, a startup check and a fallback-rate alert. Lesson: *a metric that cannot tell a working system from a broken one is not a metric.* ([postmortem](POSTMORTEM-silent-model-outage.md))

**The evaluation suite built to fail.** The cases were written from what a careful reviewer would decide, not from what the code returned. The first run failed 4 of 18: `Agriculture Software` matched `Software`, `Executive Assistant to the CEO` matched `CEO`. The extended suite then found 27 more, including `VP Sales, International` rejected for containing "intern".

**The fixed profile.** The default ICP shipped with FinTech and SaaS targets, US and UK, 50–1,000 employees and finance roles, and four fixed checks decided every lead. A dental-software seller could not describe their market, and a lead with one missing field failed even when enrichment could fill it. Fix: rules as data, no built-in targets, enrich-then-recheck, a person for what stays unknown, and scoring from the same rules. Lesson: *a default is a decision; if it decides who gets contacted, the customer should set it.*

**The November audit.** A full read of the code found plausible-looking defects no test covered: `"not interested"` classified as interest; scoring that gave every lead baseline credit; a second server re-running jobs still running elsewhere (12 duplicates); two clicks sending the same email twice. Each now has a fix and a test.

---

## 8. Likely questions, and answers

**How does LeadFlow know who the right customer is?** It doesn't, and it doesn't pretend to. The customer describes their customer; a model drafts rules from that; the person reviews, previews them on existing leads, and saves. From then on, code applies the rules the same way every time.

**Why not let the model decide qualification or scoring?** Those decisions must be explainable, consistent and testable. A pure function gives the same answer every time, with a reason per rule, and a regression suite can pin it down. The model drafts the rules; it never applies them.

**What happens when data is missing?** A must-have with no value does not fail the lead. If enrichment can fill the field, the pipeline enriches and checks again; if not, the lead waits in *Needs fit review* and a person chooses *It's a fit* or *Not a fit*, which is remembered.

**How do you stop the model making things up?** Signals and research facts must quote a stored page word for word (checked in code); draft sentences cite facts; a second model judges each claim against only its cited sources; a number the sources do not contain makes a claim unsupported; and a person sees every verdict before approving.

**Why a Postgres queue instead of Redis?** One database to operate, jobs that survive restarts, and non-blocking claims with `SKIP LOCKED`. Leases plus fenced writes handle crashed or slow workers; a step journal lets a retry resume at the failed stage. A stress test with real processes and a killed worker shows no duplicates.

**How do you know the system is working?** Every model stage reports whether the model or a fallback produced its output; a startup check makes one real call; an alert fires when the fallback share passes 20%; every model call has a cost row and a trace id.

**What would you do differently?** Build evaluation and observability first, and let the customer set the targets from day one.

**What is not done?** No authentication or multi-tenancy; replies are submitted through the API, not read from an inbox; no policy engine or suppression list yet; the research worker needs a larger hand-checked test set.

---

## 9. How to demo it

1. `docker compose up -d` (or a local PostgreSQL), then in `backend/`: `npm install`, set `DATABASE_URL` and `GEMINI_API_KEY` in `.env`, `npx prisma db push`, `npm run dev`. In `frontend/`: `npm install`, `npm run dev`; open http://localhost:5173.
2. **ICP Studio:** describe the customer in a sentence (or *Start from my offer*), click *Draft criteria*, adjust a rule, *Preview on my leads*, then *Save rules*. Fill in *Your offer*.
3. **Lead intelligence:** import `sample_leads.csv`; open a lead; show the run trace (stage by stage, model or fallback), the result of each rule, the score breakdown, and a lead waiting for a fit review.
4. **Human review:** open a draft, show each claim's verdict and source, edit and approve it, or reject it with a reason.
5. **Engineering:** `npm run test:unit`, `npm run evals` (no network needed), and the queue stress test in CI.

---

## 10. What comes next

The plan turns LeadFlow, step by step, into a **code-supervised multi-agent system**: a deterministic runtime supervises a few narrow model workers, and autonomy is earned per action class with measured gates. In order: finish research and retrieval (a reranker, a hand-checked fact set); a policy engine with email compliance rules and a suppression list; a campaign runtime with every send still approved; a reviewer study on whether per-claim sources help people catch false claims; and only then earned autonomy for low-risk actions. Details: [ARCHITECTURE.md](../ARCHITECTURE.md) sections 13 and 14.
