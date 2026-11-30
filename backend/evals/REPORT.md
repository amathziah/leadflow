# LeadFlow — Evaluation Report

Generated: 2026-11-30T10:28:54.826Z

Every number below is computed at run time by `npm run evals`. Metrics that
could not be measured are reported as `n/a` or `skipped`, never estimated.

## Tier 1 — Deterministic ICP qualification

Pure function, no database, no network, no API key. Runs in CI on every push.

- ICP under test: Mid-market B2B software, English-speaking markets
- **Baseline:** 20 hand-labelled cases (5 adversarial). Frozen original set; the published 20-case result.
- **Extended:** 69 hand-labelled cases (22 adversarial). Real-world label variants and adversarial near-misses.
- **Combined:** 89 hand-labelled cases (27 adversarial). Both sets together.

| Metric | Baseline | Extended | Combined |
| :--- | :--- | :--- | :--- |
| Cases | 20 | 69 | 89 |
| Adversarial cases | 5 | 22 | 27 |
| Accuracy | 100.0% | 100.0% | 100.0% |
| Precision | 100.0% | 100.0% | 100.0% |
| Recall | 100.0% | 100.0% | 100.0% |
| F1 | 1.000 | 1.000 | 1.000 |
| True / false positives | 9 / 0 | 37 / 0 | 46 / 0 |
| True / false negatives | 11 / 0 | 32 / 0 | 43 / 0 |
| Latency p50 | 0.0304ms | 0.0125ms | 0.0094ms |
| Latency p90 | 0.1032ms | 0.0230ms | 0.0147ms |
| Latency p99 | 0.2663ms | 0.3888ms | 0.0249ms |

Latency is one cold, single-threaded pass per case, so p99 is close to the
slowest call and varies by machine and by run.

_No failing cases._

## Tier 2 — Generated outreach quality

Requires a database with signal-bearing leads and a real `GEMINI_API_KEY`.

> **Carried forward.** Not re-measured in this run: GEMINI_API_KEY is not configured; outreach generation cannot run. The figures below are from the last run that had a database and API key (2026-10-30T17:19:40.671Z).

_Measured: 2026-10-30T17:19:40.671Z_

| Metric | Value |
| :--- | :--- |
| Drafts produced | 4 |
| Fell back to deterministic template | 0.0% |
| Hard failures | 0.0% |

Quality metrics below cover genuine model output only (n=4).
Scoring the fallback template would measure a hand-written string rather
than the system generating anything.

| Metric | Value |
| :--- | :--- |
| Signal grounding rate | 100.0% |
| Fluff rate | 0.0% |
| Placeholder leak rate | 0.0% |
| Mean word count | 91.3 |

## Methodology and limitations

- **Labels are human judgements.** Tier 1 labels say what a careful reviewer
  would decide for the pinned ICP, not what the implementation returns. Each
  suite was labelled before it was run, and is meant to be able to fail.
- **Baseline history.** On its first run the baseline suite surfaced four
  precision defects (substring industry matching, substring role matching,
  and blank country/role auto-passing), taking precision from 0.64 to 1.00.
- **Extended history.** Run against the engine as it stood, the extended
  suite scored 60.9% accuracy, 72.7% precision and 43.2% recall (27 of 69
  cases wrong). The causes: punctuation breaking matches ("Co-Founder",
  "U.S."), missing title and country synonyms ("Vice President of Finance",
  "AU", "Scotland"), a substring blocklist that read "International" as
  "intern", past and advisory titles accepted ("Former CFO", "Advisor to the
  CEO", "Product Owner"), and an over-broad narrower-label rule that accepted
  bare "Infrastructure" and "B2B". All were fixed in the engine, not by
  relabelling.
- **Latency history.** The original engine measured 0.22 ms p99 on the
  baseline suite. The extended-suite fixes added title, country and label
  handling, and first measured about 0.6 ms because they compiled a regex
  per phrase test. Replacing those with plain string matching brought the
  cold baseline p99 to roughly 0.25-0.45 ms on the same machine; nearly all
  of it is the very first call compiling the larger matcher. Warm calls are
  well under 0.05 ms.
- **Small dataset.** Both suites are author-written cases. They guard
  against regressions in rules this codebase owns; they are not a claim about
  real-world lead quality.
- **Grounding is lexical.** Tier 2 checks that generated copy reuses
  distinctive terms from the signals it was given. That detects copy which
  ignores its evidence; it does not verify the claims are true.
- **No model-quality claim.** None of these numbers measure the underlying
  LLM. They measure this system: its rules, its prompts, its plumbing.
