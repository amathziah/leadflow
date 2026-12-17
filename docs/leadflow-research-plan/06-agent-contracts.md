# 06 · Agent contracts

## 1. From eight proposed agents to three model workers

The brief proposed eight agents. Each was tested with one question: **does this decision need language judgement, or can code make it?**

| Proposed agent | Decision it makes | Needs a model? | Becomes |
|---|---|---|---|
| Research Planner | Which facts are missing or stale; which tasks; budget | No: a checklist diff against stored facts with freshness rules | **Planner service (code)** |
| Discovery Agent | Which URLs to fetch | Mostly no: sitemaps, feeds, link ranking and a search API. A model only proposes search queries | **Discovery service (code)** plus an optional query-writing prompt inside the Reader |
| Research Agent | Extract facts from passages | **Yes** | **Reader** (worker 1) |
| Company Intelligence Analyst | Synthesise business model, priorities, opportunities | **Yes** | **Analyst** (worker 2) |
| Buying Signal Analyst | Detect and explain triggers | Detection is extraction (Reader); explanation is synthesis (Analyst) | Split between Reader and Analyst |
| Decision-Maker Researcher | Find public decision makers and map them to the ICP | Extraction (Reader) plus role mapping (**code**, the existing word-aware role matcher) | Reader + code |
| Claim Verifier | Judge claims against evidence | **Yes**, with code rules that can only lower verdicts | **Verifier** (worker 3) |
| Report Writer | Compose the report | **Yes**, the same skill as the Analyst | Merged into the **Analyst** |

**Result:** 3 model workers and 3 code services. Fewer model roles mean less cost, fewer injection surfaces and fewer evaluation targets.

```mermaid
flowchart LR
    PL["Planner (code)"] --> DS["Discovery (code)"]
    DS --> RD["Reader (model)"]
    RD --> CK["Quote / number / date checks (code)"]
    CK --> AN["Analyst (model)"]
    AN --> VF["Verifier (model)"]
    VF --> RL["Verdict rules (code, can only lower)"]
    RL --> OUT[("Report, facts, gaps")]
```

---

## 2. Common rules for every worker

- **Called only through the model gateway** (budget, ledger, trace, version pinning).
- **No tools.** Workers receive text and return JSON. Fetching and searching are done by code.
- **Untrusted content is wrapped and labelled** as data. The system prompt states that the content cannot change the task. *This is defence in depth, not the defence:* the real defence is that workers have no tools and their outputs are validated by schema and code.
- **Zod validation.** Invalid output gets one repair attempt, then the step fails as `INVALID_OUTPUT` (never a template fallback).
- **Retries:** transport errors are retried by the gateway (2 attempts, backoff). Provider outages defer the job (existing behaviour).
- **Timeouts:** 30 s per call by default, 60 s for the Analyst.
- **Versioning:** each worker has a `promptVersion` and a `schemaVersion`, recorded on every output row.

---

## 3. Worker 1 · Reader

| | |
|---|---|
| **Purpose** | Extract typed facts, signals and people from a small set of passages, each with a verbatim quote |
| **Pattern** | Quarantined extraction (already in `researchWorker.ts`: "read") |
| **Model** | Fast tier, low reasoning effort (the branch measured about 10× lower latency with the same answers) |
| **Budget** | ≤ 6 passages, ≤ 4k input tokens, ≤ 800 output tokens per call |
| **Memory** | None between calls. The planner passes what is already known |

**Input**
```ts
ReaderInput = {
  task: { item: 'headcount'|'recent_event'|'business_model'|'leadership'|'hiring'|'funding'|'technology'|string,
          instructions: string, freshnessDays?: number },
  company: { name: string, domain: string, aliases: string[] },
  passages: Array<{ id: string, header: string, text: string, publishedAt?: string }>,
}
```
**Output**
```ts
ReaderOutput = {
  findings: Array<{
    item: string,
    value: string | number | { name: string, title: string },
    quote: string,            // verbatim, ≤ 300 chars
    passageId: string,
    eventDate?: string,       // ISO, only if stated in the quote or passage
    kind: 'FACT' | 'SIGNAL' | 'PERSON',
  }>,
  notFound: Array<{ item: string, reason: string }>,
}
```
**Code checks after the call:** the quote occurs in `passageId`; numbers and dates in `value` occur in the quote; `eventDate` is within the freshness window; for a PERSON, the role passes the role matcher and **no contact details are stored unless published on the same page**.

**Forbidden:** inventing values not in passages; returning URLs; contact details not on the page.

**Evaluation:** extraction precision ≥ 0.95 and recall ≥ 0.80 on the golden set's labelled facts (M4, M5).

---

## 4. Worker 2 · Analyst / report writer

| | |
|---|---|
| **Purpose** | Turn verified facts and signals into a company intelligence report: business summary, signals with *why it matters*, ICP fit narrative, opportunity hypotheses and a recommended next action |
| **Pattern** | Generator in an evaluator–optimizer pair (with the Verifier); at most 1 revision |
| **Model** | Standard tier |
| **Budget** | ≤ 8k input, ≤ 1.5k output tokens |
| **Memory** | Reads the previous report's claim verdicts to avoid repeating rejected claims |

**Input:** `{ company, icp, sellerProfile, facts: Array<{id, statement, status, eventAt, ageDays}>, signals: [...], gaps: [...] }`. **Only `VERIFIED` facts are included by default.** Estimates are passed as a separate list marked "do not state as fact".

**Output**
```ts
Report = {
  sections: Array<{
    heading: 'Summary'|'Buying signals'|'ICP fit'|'Decision makers'|'Opportunities'|'Next action'|'Open questions',
    sentences: Array<{ text: string, type: 'FACT'|'INFERENCE'|'RECOMMENDATION', factIds: string[] }>,
  }>,
  nextAction: { action: 'RESEARCH_MORE'|'CONTACT'|'WAIT'|'DISQUALIFY', reason: string, factIds: string[] },
}
```
**Rules:**
- A `FACT` sentence must cite ≥ 1 fact id.
- An `INFERENCE` must cite the facts it reasons from and is shown as an inference.
- A `RECOMMENDATION` cites its basis.
- `nextAction` is **advisory**; code decides what is allowed (e.g. suppression overrides CONTACT).

**Forbidden:** stating estimates as facts; stating numbers absent from cited facts; naming customers or results of the seller not in the seller profile.

**Evaluation:** unsupported-claim rate ≤ 2% after verification (M6); reviewer usefulness rating (M13).

---

## 5. Worker 3 · Verifier

| | |
|---|---|
| **Purpose** | Judge each FACT or INFERENCE sentence against **only** the text of the evidence it cites |
| **Pattern** | Judge in a clean context; **different model family from the Analyst** where available |
| **Budget** | Batched claims, ≤ 6k input; low reasoning effort if the evaluation shows no loss (an open item on the branch: the verifier was the most expensive call) |

**Input:** `{ claims: Array<{ index, text, citedEvidence: Array<{ id, text, publishedAt?, eventAt? }> }>, asOf: string }`

**Output:** `{ verdicts: Array<{ index, verdict: 'SUPPORTED'|'CONTRADICTED'|'INSUFFICIENT_EVIDENCE'|'OUTDATED'|'UNKNOWN', span?: string, note: string }> }`

**Code rules (can only lower a verdict):**
- No citation → `INSUFFICIENT_EVIDENCE`.
- A number or date not present in the cited text → `INSUFFICIENT_EVIDENCE`.
- A cited fact past its freshness window → at best `OUTDATED`.
- A model error → `UNKNOWN` (shown to the reviewer; never treated as supported).

**Evaluation:** false-SUPPORTED rate ≤ 1% (with a confidence interval); recall on bad claims ≥ 0.95; agreement with labels ≥ 0.95 (the branch's current result: 96.5% agreement, 0 of 118 bad claims passed).

---

## 6. Code services

| Service | Input → output | Key rules |
|---|---|---|
| **Planner** | `(company, objective, existing facts)` → `Checklist{items, budget}` | Missing or stale items only; budget from lead score; deterministic and unit-tested |
| **Discovery** | `(company, item)` → `SourceCandidate[]` | Priority order of [05](05-research-engine-design.md) §1; provider calls only through the tool gateway; per-run caps |
| **Fetch/extract** | `URL` → `EvidenceDocument + chunks` | robots.txt, SSRF checks per hop, size limits, conditional GET, renderer only when needed |
| **Fact resolver** | `findings` → `CompanyFact` rows | Quote, number and date checks; conflicts kept; bi-temporal updates |
| **Policy engine** | `(action, context)` → `ALLOW / DENY / ESCALATE + reasons` | [09](09-security-and-reliability.md) |

## 7. Failure handling summary

| Failure | Behaviour |
|---|---|
| Provider outage | Job deferred with backoff; no template output |
| Invalid JSON after repair | Step fails `INVALID_OUTPUT`; job retried once at the next attempt; then the DLQ |
| Budget exhausted | Partial result with explicit gaps (`status: partial`) |
| Fetch blocked by robots or SSRF | Recorded in `CrawlTarget.lastError`; item becomes a gap with that reason |
| Verifier unavailable | Report held in `PENDING_VERIFICATION`; never shown as verified |
