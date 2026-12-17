# 03 · Technology evaluation

**Accessed:** 16 December 2026. Prices change often and several sources conflict. Every price here is **indicative** and must be checked on the vendor page before budgeting. Where only third-party figures were found, they are marked *(3rd-party)*.

Selection rule: **choose by measured performance on LeadFlow's own benchmark** ([08](08-evaluation-framework.md)), not by popularity. The tables below decide *what to trial*, not *what to buy*.

---

## 1. Search and discovery

| Option | What it offers (documented) | Price signal | Strengths | Limits | Verdict |
|---|---|---|---|---|---|
| **Gemini Google Search grounding** (in use on the research branch) | Search through the model; sources returned with the answer | $14 per 1,000 search queries after a monthly free allowance for Gemini 3 models ([Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing)) | Already integrated; Google index quality | Results arrive through a model call; less control over queries and filters; grounded search was **61% of research-worker spend** in the branch's measurements | **Retain** for news gaps; cap it |
| **Exa** | Search API; Websets for entity lists | Websets $0.10/ACU + $5 per 1k searches ([Exa pricing](https://exa.ai/pricing)) | Semantic company discovery from a description | Credit accounting differs by plan | **Trial** for discovery |
| **Parallel** | Search, Task (with Basis citations), FindAll (entity discovery with match conditions) | See [docs.parallel.ai](https://docs.parallel.ai/) | Per-field citations and calibrated confidence; FindAll maps onto ICP checks | Another vendor dependency; must not replace LeadFlow's own verification | **Trial** for discovery |
| **Tavily** | Search 1–2 credits; Extract, Map and Crawl on the same credit pool; 1,000 free credits a month ([Tavily credits](https://docs.tavily.com/guides/api-credits)) | About $0.008/credit pay-as-you-go *(3rd-party)* | Cheap and simple; built for agents | General search; one shared pool across endpoints | **Trial** as a cheap general search |
| **SerpApi** | Structured Google results (including News) | $25/month for 1,000 searches up to $275 for 30,000 ([SerpApi pricing](https://serpapi.com/pricing)) | Exact SERP structure | Scrapes search engines (legal posture is the vendor's); per-search cost high at volume | **Avoid** unless SERP structure is required |
| In-house SERP scraping (`browserService.ts` on `main`) | Bing scraping with rotated user agents | — | — | Terms and reputational risk; brittle | **Delete** |

**Recommendation:** put one `SearchProvider` interface in front of grounding plus **one** trial provider (Exa or Parallel for discovery, Tavily for general queries). Pick by **recall of known events on the golden set per dollar**.

---

## 2. Crawling and extraction

| Option | Fit | Verdict |
|---|---|---|
| **Existing fetcher + robots + renderer** (research branch) | Node, robots.txt, conditional GET, SSRF checks on every hop, locked-down Playwright. It encodes exactly the policies LeadFlow needs | **Retain.** It is the strongest piece of the research branch |
| **Playwright** | Already used, and sandboxed by the renderer | **Retain** only for pages that need JavaScript |
| **Firecrawl** | Hosted scrape/crawl; 1 credit per page, +4 for JSON extraction; a prompt-injection check add-on is listed ([Firecrawl billing](https://docs.firecrawl.dev/billing)). Official robots.txt behaviour was **not found** in documentation | **Avoid as the default.** It would bypass LeadFlow's own robots and SSRF policy. Consider only as a fallback for hard sites, behind the same policy checks |
| **Crawl4AI** | Python, Apache-2.0, markdown output with "fit" filtering ([repo](https://github.com/unclecode/crawl4ai)) | **Avoid.** It would add a Python service to a Node stack for capability already present |
| **Trafilatura** | Python main-text extraction; about 0.90 F-score on its own benchmark for v1.2.2 ([evaluation](https://trafilatura.readthedocs.io/en/latest/evaluation.html)) | **Use as an offline benchmark reference** for the in-house `htmlText.ts`, not as a dependency |
| **BeautifulSoup** | Python HTML parsing | Not relevant to a Node backend |
| **PDF extraction** | Not researched in depth here | **Open question:** evaluate a Node PDF text library against 10 real investor/annual-report PDFs before choosing |

---

## 3. Agent orchestration

| Option | What it gives | Cost to LeadFlow | Verdict |
|---|---|---|---|
| **Existing Postgres queue + step journal** (research branch) | Leases, fencing, idempotency, resume at the failed stage, cost ledger, traces; tested under SIGKILL | Already built | **Retain and extend** |
| **LangGraph JS** | Graph runtime; a checkpointer for durable execution; `@langchain/langgraph-checkpoint-postgres` ([durable execution](https://docs.langchain.com/oss/javascript/langgraph/durable-execution); [checkpointers](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)) | A **second** persistence and retry system alongside the queue; checkpoints grow and need pruning; the team must learn graph semantics | **Do not adopt now** (see ADR-002) |
| **DBOS Transact (TS)** | Durable workflows checkpointed in Postgres; decorators for workflows and steps; Prisma supported ([repo](https://github.com/dbos-inc/dbos-transact-ts)) | Would replace the custom step journal | **Spike only if** the step journal fails a requirement (multi-day timers, fan-out) |
| Temporal | Full workflow engine | A new cluster to run | **Avoid** at this scale |

**Why not LangGraph.** LeadFlow's control flow is deliberately **code-chosen**: the research worker's steps are picked by code, not the model, to blunt prompt injection. LangGraph's value is in model-routed graphs and human-in-the-loop interrupts. LeadFlow already has the interrupt (the review gate) and does not want the model routing. Revisit if the research planner becomes model-driven with more than about 5 dynamic branches.

---

## 4. Retrieval

| Option | Notes | Verdict |
|---|---|---|
| Postgres full-text search (`ts_rank_cd`) | Already in use; good for names, numbers and exact phrases | **Retain** |
| **pgvector** | HNSW index; since 0.8.0, iterative index scans fix filtered queries returning too few rows (`hnsw.iterative_scan`, `max_scan_tuples`) ([Crunchy Data](https://www.crunchydata.com/blog/hybrid-vector-search); [AWS on 0.8.0](https://aws.amazon.com/blogs/database/supercharging-vector-search-performance-and-relevance-with-pgvector-0-8-0-on-amazon-aurora-postgresql)) | **Adopt** when the first cross-company query is needed, or when any company exceeds about 5,000 chunks. Until then the in-memory approach is acceptable |
| Hybrid with RRF | Rank-only fusion, no score calibration; already implemented | **Retain** |
| Rerankers | Cohere bills per search unit (1 query + up to 100 docs); Voyage and Jina bill per token. Jina's current rerankers are listed CC BY-NC (commercial licence needed) *(3rd-party)* ([comparison](https://apicostcalc.com/cohere-vs-voyage-vs-jina-rerank-cost-calculator.html)) | **Trial** only if the golden set shows retrieval misses; cheapest first |
| Separate vector database | — | **Avoid**; no capability gap |

---

## 5. LLM providers and routing

| Provider | Documented signals | Role |
|---|---|---|
| **Gemini** | Current Flash models listed on the pricing page with promotional rates through 31 Dec 2026; grounding $14/1k queries ([pricing](https://ai.google.dev/gemini-api/docs/pricing)). **SDK `@google/generative-ai` support ended 30 Nov 2025** ([repo](https://github.com/google-gemini/deprecated-generative-ai-js)) | **Retain as primary**; migrate to `@google/genai` |
| **Anthropic Claude** | Web search $10 per 1,000 searches; **web fetch at no extra cost beyond tokens** ([pricing](https://docs.claude.com/en/docs/about-claude/pricing); [web search launch](https://www.anthropic.com/news/web-search-api)). Current per-token prices on the official page (sources conflict) | **Secondary**, for the verifier (a different model family from the writer reduces correlated errors) |
| **OpenAI** | Deep research models via the Responses API ([guide](https://developers.openai.com/api/docs/guides/deep-research)) | **Baseline only** |

**Routing policy (proposed)**
1. All calls go through the research branch's `modelGateway` (one function, enforced by a test).
2. Each `purpose` (read, verify, write, classify) has a **primary and a fallback model**, pinned by version in config. Every row records `requestedModel`, the `model` that answered and `promptVersion`.
3. **Writer and verifier use different model families.** The fallback for the verifier must not be the writer's model.
4. An outage **defers** jobs. It never substitutes template output for research (already the rule on the research branch).
5. Any change of model or prompt version resets the evaluation gates ([08](08-evaluation-framework.md)).

---

## 6. Adopt / retain / avoid

| Adopt | Retain | Trial | Avoid |
|---|---|---|---|
| `@google/genai` SDK; pgvector (when triggered); a `SearchProvider` interface; Prisma migrations; auth (see [09](09-security-and-reliability.md)) | Postgres queue + step journal; fetcher, robots and renderer; Postgres FTS + RRF; Zod contracts; Gemini as primary; the model gateway | Exa or Parallel for discovery; Tavily for general search; Claude as verifier; a reranker | LangGraph (for now), Kafka, Redis, a separate vector DB, Firecrawl as default, SERP scraping, Deep Research APIs as the core engine |
