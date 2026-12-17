# 02 · Competitive analysis

**Accessed:** all sources 16 December 2026. **Rule:** for each product, *documented* lists only what the vendor's public pages state. *Inference* marks our reading. Internal architectures of commercial products are **not** described, because they are not public.

---

## 1. Summary matrix

| Product | Category | Evidence / citations (documented) | API | Fit for LeadFlow |
|---|---|---|---|---|
| Clay / Claygent | GTM data platform with a web-research agent in spreadsheet columns | "Full reasoning trace for each agent decision" | Platform, not a research API | **Competitor**, not a component |
| OpenAI Deep Research | Long-running research model via the Responses API | Returns intermediate steps (searches, reasoning) | Yes; status of `o3-deep-research` uncertain | **Baseline** for evaluation |
| Gemini Deep Research | Agent via the Interactions API (beta / preview) | Collaborative planning mode; background runs | Yes, preview | **Baseline**; same vendor as today |
| Perplexity Sonar Deep Research | Research model API | Citations in responses | Yes; migration to an "Agent API" reported | **Baseline** |
| Exa | Neural search API; Websets for lists | Search results with URLs and contents | Yes | **Candidate component** (discovery) |
| Parallel | Search, Task and FindAll APIs | "Basis": per-field citations, rationale, calibrated confidence | Yes | **Candidate component** (discovery, enrichment) |
| Open-source deep-research frameworks | GPT Researcher, LangChain Open Deep Research | Cited reports | Self-hosted | **Reference designs** |
| Open-source AI SDRs | OpenGTM, oneshot-gtm, Jason AI, Account Research Agent, Subreach, AgentSDR | Varies; best: code-verified quotes | Self-hosted | **Pattern source** |

---

## 2. Products

### 2.1 Clay and Claygent

**Documented**
- Claygent is "an AI web researcher" that searches the internet, navigates websites and collects information ([Clay docs](https://docs.clay.com/en/articles/9672362-claygent-ai-web-researcher-with-artificial-intelligence)).
- It runs as a column in a Clay table: inputs, instructions, structured output. The product page says it comes with "a full reasoning trace for each agent decision" ([clay.com/claygent](https://www.clay.com/claygent)).
- **Navigator** is a model option for multi-hop research involving forms, logins, visual content and pagination ([Claygent Navigator](https://clay.com/blog/introducing-claygent-navigator)).
- Pricing (as of March 2026) splits into **Data Credits** (data and AI, including Claygent) and **Actions** (platform operations) ([Clay pricing blog](https://www.clay.com/blog/introducing-clays-new-pricing); [clay.com/pricing](https://clay.com/pricing)). Third-party summaries list Launch at $185/month and Growth at $495/month; **verify on Clay's page**.

**Inference**
- Clay's moat is **distribution of data providers** (a marketplace with waterfall enrichment) and the **table UX**, not verified research. Its trace shows *what the agent did*. It does not document a check that each output value is supported by a quoted source.

**Differentiation for LeadFlow:** do not compete on data breadth. Compete on **verified claims, freshness and explicit gaps**, measured on a public benchmark.

### 2.2 OpenAI Deep Research (API)

**Documented**
- Available through the Responses API with models `o3-deep-research` and `o4-mini-deep-research`; tools include web search, code interpreter and MCP ([guide](https://developers.openai.com/api/docs/guides/deep-research); [model page](https://developers.openai.com/api/docs/models/o3-deep-research)).
- The API returns intermediate steps (reasoning, web-search calls, code execution) ([cookbook](https://developers.openai.com/cookbook/examples/deep_research_api/introduction_to_deep_research_api)).
- **Status caution:** one rendering of the model page labels `o3-deep-research` "Shut down", and a localized page marks its snapshot deprecated. Check the live status before use.

**Inference:** a general-purpose, long-running (minutes) research engine. It is opaque about source selection, and the cost per run is high relative to LeadFlow's target. It makes a **useful baseline**, not a dependency.

### 2.3 Gemini Deep Research (Interactions API)

**Documented**
- Accessed through the **Interactions API** by passing an `agent` instead of a `model`. The API is in beta and "subject to breaking changes" ([Interactions overview](https://ai.google.dev/gemini-api/docs/interactions/interactions-overview); [Deep Research agent](https://ai.google.dev/gemini-api/docs/interactions/deep-research.md.txt)).
- Agents listed include `deep-research-preview-04-2026` and `deep-research-max-preview-04-2026`. `agent_config` supports a **collaborative planning** mode that returns a plan for confirmation, and `background=true` for long tasks.

**Inference:** this is the lowest-friction baseline because LeadFlow already uses Gemini keys. Because it is a preview, building the product on it would import breaking changes.

### 2.4 Perplexity Sonar Deep Research

**Documented**
- The official pricing page lists Sonar Deep Research at $2 per 1M input and $8 per 1M output tokens, with additional meters ([pricing](https://docs.perplexity.ai/getting-started/pricing)).
- Third-party sources describe a $5 per 1,000 searches meter and say Perplexity is steering new builds to an Agent API ([OpenRouter listing](https://openrouter.ai/perplexity/sonar-deep-research)). **Treat these as unverified.**

**Inference:** a good second baseline. Its citation quality is a known reference point for buyers.

### 2.5 Exa

**Documented**
- A search API plus **Websets**, which builds "verified, enriched lists of companies, people or pages". Websets usage-based pricing is listed as "$0.10 / ACU + $5 / 1k searches" ([Exa pricing](https://exa.ai/pricing); [pricing reference](https://exa.ai/docs/reference/pricing); [Websets FAQ](https://exa.ai/docs/websets/faq)).
- Third-party sources disagree on whether Websets shares the API credit balance. The official FAQ says it charges against team credits.

**Inference:** strong fit for **company discovery from an ICP description** (product vision item 1), which is the hardest thing for LeadFlow to build itself.

### 2.6 Parallel

**Documented**
- Task API outputs include **Basis**: citations, rationale and calibrated confidence. Per-element citations for array fields need the beta header `parallel-beta: field-basis-2025-11-25` ([Basis guide](https://docs.parallel.ai/task-api/guides/access-research-basis.md); [glossary](https://docs.parallel.ai/getting-started/glossary)).
- **FindAll** is an asynchronous entity-discovery API. Each candidate is evaluated against `match_conditions` by Task runs, and per-condition basis is attached ([FindAll docs](https://docs.parallel.ai/findall-api/findall-api); [launch post](https://parallel.ai/blog/introducing-findall-api)).
- A Source Policy is available for the Task and Search APIs.

**Inference:** FindAll's *match conditions with per-condition evidence* map almost one-to-one onto LeadFlow's ICP checks. This is the closest commercial analogue to LeadFlow's evidence-first idea, which is both a **threat and a candidate component**.

### 2.7 Open-source research frameworks

| Project | Documented | Use for LeadFlow |
|---|---|---|
| [GPT Researcher](https://github.com/assafelovic/gpt-researcher) | Multi-agent research over web and local documents with cited reports; MCP sources | Reference for report structure |
| [LangChain Open Deep Research](https://github.com/langchain-ai/open_deep_research) | Configurable research agent across providers, search tools and MCP. Its own docs warn that a full benchmark run can cost about $20–$100 (via a [third-party guide](https://www.digitalapplied.com/blog/open-source-deep-research-agents-2026-guide)) | Baseline implementation and LangGraph reference |
| Surveys: [Deep Research survey (arXiv 2506.12594)](https://arxiv.org/html/2506.12594v1), [Deep Research Agents (arXiv 2506.18096)](https://arxiv.org/html/2506.18096v2) | Taxonomies of planning, retrieval and reporting | Evaluation vocabulary |

### 2.8 Open-source AI SDR and account-research projects

Read from their READMEs on 16 December 2026; not code audits.

| Project | Pattern worth adopting |
|---|---|
| [noahcoker2-ctrl/account-research-agent](https://github.com/noahcoker2-ctrl/account-research-agent) | Labelled source chunks; word-for-word quote checks; number checks; "unverified yes → unclear"; fit score computed in code; offline fixtures |
| [debpalash/OpenGTM](https://github.com/debpalash/OpenGTM) | Enrichment waterfall with cost preview and a one-row test |
| [oneshot-agent/oneshot-gtm](https://github.com/oneshot-agent/oneshot-gtm) | Finders with spend caps; mailbox ramp; first touch never asks for a meeting; signed spend receipts |
| [reply-team/jason-ai](https://github.com/reply-team/jason-ai) | Do-not-contact list that never relaxes; append-only journal; critic role |
| [Samyrrrrrr990/openleads](https://github.com/Samyrrrrrr990/openleads) | ICP inferred from your own site with quotes; email provenance labels (found / pattern / guessed) |
| [niihhhall/subreach](https://github.com/niihhhall/subreach) | Intent-based sourcing; compliance check before review; keyless mock mode |
| [filip-michalsky/SalesGPT](https://github.com/filip-michalsky/SalesGPT) | Conversation-stage awareness |

---

## 3. Where LeadFlow can and cannot win

| Dimension | Incumbents | LeadFlow's realistic position |
|---|---|---|
| Data breadth (contacts, firmographics) | Clay marketplace, Apollo-style databases | **Cannot win.** Integrate; don't build |
| Entity discovery from a description | Exa Websets, Parallel FindAll | **Cannot win on recall.** Use one as a component |
| General deep research | OpenAI, Gemini, Perplexity | **Cannot win on breadth.** Use them as baselines |
| **Per-claim verification with code-checked quotes** | Parallel documents per-field basis; others document citations or traces | **Can win**, especially on transparency of *why a claim is unsupported* and on public, reproducible measurement |
| **Freshness and temporal correctness** (event dates, staleness rules, retired pages) | Not prominently documented by the products above | **Can win**; partly built (180-day rule, retired pages) |
| **Explicit gaps** ("could not confirm X because Y") | Not prominently documented | **Can win**; built on the research branch |
| Human-gated outreach with deterministic policy | Most AI SDRs emphasise autonomy | **Differentiates in trust, not volume** |

**Challenge to the product vision.** Items 1 (discover companies) and 4 (discover decision-makers) are commodity capabilities that funded vendors already sell. Building them in-house would consume the roadmap and still lose. LeadFlow should **source candidates from a provider and spend its effort on verification, freshness and reporting**, where it is measurably better.
