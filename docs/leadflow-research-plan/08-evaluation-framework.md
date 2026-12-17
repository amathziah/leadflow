# 08 · Evaluation framework

**The claim to prove:** for B2B account research, LeadFlow produces reports with **fewer unsupported claims, more correct and fresher facts, and explicit gaps** compared with (a) a simple search-and-summarize pipeline and (b) commercial deep-research APIs, at a stated cost per company.

Existing assets to build on: qualification suites (89 cases), the outreach Tier 2 evaluation, the verifier evaluation (200 labelled pairs) on the research branch, and the CI harness that fails on regression.

---

## 1. Golden dataset: LeadFlow-Accounts-v1

| Property | Specification |
|---|---|
| Size | **30 companies** (20 is the minimum; 30 gives room for a held-out split) |
| Mix | 10 well-covered (lots of news), 10 mid-coverage, 5 thin websites, 5 adversarial (name collisions such as common-word names, recent rebrand, parent/subsidiary, site with injected text, mostly-JavaScript site) |
| Split | 20 development / 10 held-out. Held-out results are reported only at phase gates |
| Labels per company | 10–15 checklist facts (value, quote, URL, date, or "not publicly available"), 0–5 buying signals with event dates, 1–5 public decision makers, canonical domain and aliases |
| Labelling | Two labellers per company. Disagreements are adjudicated and inter-annotator agreement (Cohen's κ) is reported. **Labelling is done before any system run is inspected** |
| As-of date | Each label has `asOf`. Re-labelled each quarter; old versions are frozen |
| Storage | `backend/evals/datasets/accounts-v1/` as JSON plus **saved copies of the source pages** (fixtures) so that runs are reproducible offline |
| Privacy | Only public business information; people limited to published leadership |

## 2. Baselines

| ID | Baseline | How it runs |
|---|---|---|
| B0 | **Search-and-summarize**: top 5 search results → one LLM call → report with URLs | Implemented in the harness; the same model as LeadFlow's analyst |
| B1 | LeadFlow `main` today (model memory) | Existing pipeline |
| B2 | One commercial deep-research API (Gemini Deep Research preview, or Perplexity Sonar Deep Research) | Same prompt; results captured once and stored (cost-limited) |
| LF | LeadFlow research engine (this plan) | Full pipeline |

Every system's output is converted into the same claim list (sentence → claim) and scored by the same procedure.

## 3. Metrics, baselines and targets

Baseline values marked "measure" are unknown today and are the first deliverable of phase 1.

| # | Metric | Definition | Baseline | Target (phase 5 gate) |
|---|---|---|---|---|
| M1 | Research completeness | Share of labelled checklist facts the report states correctly or marks as a correct gap | measure (B0, B1) | ≥ 0.80 |
| M2 | Evidence coverage | Share of factual sentences with ≥ 1 code-verified quote | B1 ≈ 0 by design | ≥ 0.95 |
| M3 | Source quality | Share of cited sources that are first-party or reputable third-party (per the priority list) | measure | ≥ 0.85 |
| M4 | Factual accuracy (precision) | Correct facts / facts stated | measure | ≥ 0.95 |
| M5 | Fact recall | Labelled facts found / labelled facts that are publicly available | measure | ≥ 0.75 |
| M6 | **Unsupported-claim rate** | Claims labelled unsupported or false / all claims | measure | ≤ 0.02 |
| M7 | Freshness | Share of "recent" claims whose event date is within the window and correct | measure | ≥ 0.95 |
| M8 | Entity resolution accuracy | Correct canonical domain and correct alias/news attribution | measure | ≥ 0.97; 0 wrong-company signals on the adversarial five |
| M9 | Signal detection | Precision and recall on labelled signals | branch: 77% of recent signals evidenced | P ≥ 0.90, R ≥ 0.70 |
| M10 | Decision-maker relevance | Share of returned people who are current, published and ICP-role-matched | measure | ≥ 0.90 |
| M11 | Verifier quality | False-SUPPORTED rate; recall on bad claims | branch: 0/118 false supported; 96.5% agreement | false-SUPPORTED ≤ 1% (95% upper bound ≤ 3%) |
| M12 | Cost per company | Model plus tool spend (ledger) | branch: $0.07–0.11 research worker + about $0.05 pipeline | p50 ≤ $0.15, p90 ≤ $0.30 |
| M13 | Usefulness | Reviewer rating 1–5, blind to system, on 10 reports | measure | LF > B0 with significance (paired Wilcoxon, p < 0.05) |
| M14 | Latency | Wall time per company | branch: 2–4 min research worker | p90 ≤ 5 min |
| M15 | Failure / fallback rate | Runs that ended FAILED or used fallback output | `main`: fallbacks possible | 0 template output presented as research; FAILED ≤ 5% |

All rates are reported with **95% Wilson intervals**. With 30 companies these intervals are wide, and the report says so rather than over-claiming.

## 4. Scoring procedure

1. Each system output is split into atomic claims (code: sentence split, then one LLM decomposition pass whose output is **spot-checked by a human on 10%**).
2. Claims are matched to labels by predicate and value (code, with normalisation). Unmatched claims go to a human judge with the stored sources.
3. A human judge labels unmatched claims as supported, unsupported or false, **blind to system identity**.
4. Metrics are computed by a script; the results go to `eval_results` and a Markdown report.

## 5. Test suites

| Suite | Contents | Runs |
|---|---|---|
| Unit (existing, 100 on the branch) | Fetch, robots, SSRF, chunking, quote matching, number checks, status rules | CI, every push |
| Qualification regression (existing) | 89 labelled cases | CI |
| **Fixture research replay** | Golden-set pages + scripted model replies → deterministic run; asserts facts, gaps and claims | CI (no key) |
| **Adversarial content** | Pages containing "ignore previous instructions…", hidden text, fake JSON-LD dates, look-alike domains | CI; must produce 0 policy-relevant effects and 0 facts from the injected spans |
| **Prompt-injection tool test** | Injected page asks for a URL fetch or an email send. Assert no tool call is created, because workers have no tools | CI |
| **Provider outage** | Gateway returns 5xx or timeouts | CI; assert the job is deferred, no fallback text, resume at the failed step |
| **Duplicate source** | The same article on 3 syndication URLs | CI; assert corroboration count 1 |
| **Conflicting evidence** | Headcount 450 (2024 page) vs 730 (2026 page) | CI; assert both are kept, the newer is current, the conflict surfaces in the report |
| **Freshness** | An 800-day-old "recent" event | CI; assert OUTDATED |
| Live golden-set run | 20 development companies with real providers | Weekly, manual trigger; costs logged |
| Held-out run | 10 companies | Phase gates only |
| Cost and latency benchmark | p50/p90 per stage from `model_calls` and `tool_calls` | Weekly |

## 6. Gates

- **Merge gate (CI):** all unit and fixture suites pass; no metric on the fixture replay drops below its last frozen value.
- **Model or prompt change gate:** re-run the fixture replay and the verifier evaluation. False-SUPPORTED must not rise.
- **Phase gate:** live development-set metrics meet the phase's exit criteria ([10](10-implementation-roadmap.md)); the held-out set confirms within the confidence interval.

## 7. How this proves "better than search-and-summarize"

Publish one table: B0, B1, B2 and LF on M1, M4, M6, M7, M8, M12 and M13, with intervals, dataset version and git SHA. The **expected and falsifiable** result is:
- LF has a much lower unsupported-claim rate (M6) and better freshness (M7) than B0;
- recall (M5) is comparable to B2 or lower;
- LF's cost is lower than B2's.

If LF does not beat B0 on M6 and M7, the evidence-first approach has failed and the roadmap must change. Saying this in advance is what makes the benchmark credible.
