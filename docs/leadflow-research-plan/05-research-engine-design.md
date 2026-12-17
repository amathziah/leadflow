# 05 · Research engine design

Scope: everything between "a company to research" and "a set of verified facts with evidence". Builds on the research branch's evidence store ([01](01-repository-audit.md) §2).

---

## 1. Source discovery

| Source | How it is found | Already built? | Priority |
|---|---|---|---|
| Company website (about, product, pricing, customers) | Sitemap and feeds first, then on-page links ranked by path keywords | 🔬 `discovery.ts` | P0 |
| Careers / job postings | Careers paths and JSON-LD `JobPosting` on the company site | 🔬 source type `JOB_POSTING` | P0 (hiring signals) |
| Company blog / press releases | Feeds; JSON-LD `NewsArticle`, `PressRelease` | 🔬 | P0 |
| Third-party news | Search provider (grounding today) with a code relevance check | 🔬 `newsSearch.ts`, `newsRelevance.ts` | P0 |
| Leadership / team pages | Site links matching team/leadership paths | 🟠 links only | P1 (decision makers) |
| Public reports and PDFs | Links ending `.pdf` from investor or press pages | ⚪ | P2 |
| Public registries and APIs (e.g. company registries) | Per-jurisdiction adapters | ⚪ | P3: high value, but jurisdiction-specific; build one only for a target market |
| Discovery of new companies (no domain yet) | Provider: Exa Websets or Parallel FindAll | ⚪ | P2: trial behind an interface |

**Source priority rule (code):** first-party structured (JSON-LD) > first-party page > reputable third-party news > other third-party > search snippet. **Snippets are never evidence**: they only propose URLs, which are then fetched and stored (already the rule in `newsSearch.ts`).

## 2. Entity resolution

| Problem | Rule |
|---|---|
| Canonical identity | `Company` is keyed by `(orgId, domain)` on `main`. Canonical domain = registrable domain (eTLD+1) after following redirects of the home page; store `canonicalDomain` and the redirect chain |
| Aliases and rebrands | `company_aliases(companyId, alias, kind: NAME/DOMAIN/LEGAL_NAME/FORMER, evidenceChunkId, validFrom, validTo)`. A rebrand is an alias with an end date, backed by evidence |
| Parent / subsidiary | `company_relations(parentId, childId, kind, evidenceChunkId)`; never inferred by a model without a quote |
| Geography | `country` from first-party evidence (imprint, contact page, JSON-LD `address`) beats model estimates; keep both, labelled |
| News relevance | Existing check: article must name the company and its domain or an alias; add a check for alias collisions (e.g. "Ramp" vs. ramps), measured in the golden set |
| Duplicate companies | Unique `(orgId, canonicalDomain)`; on import, an alias hit merges into the existing company instead of creating one |
| Duplicate people | Unique `(companyId, normalisedName, roleFamily)`; emails are never guessed |

Accuracy target and test: [08](08-evaluation-framework.md) metric M8.

## 3. Extraction

| Content | Method | Status |
|---|---|---|
| Static HTML | Fetch → readable text (`htmlText.ts`) → chunk with offsets | 🔬 |
| JavaScript pages | Only when the static text is too short: locked-down Playwright (`renderer.ts`) | 🔬 |
| Structured data | JSON-LD types, dates (`datePublished`, `dateModified`), canonical URL | 🔬 |
| PDF | Text extraction with page numbers kept as offsets; size and page limits | ⚪ |
| Metadata | `publishedAt`, `modifiedAt`, `fetchedAt`, HTTP status, `contentHash`, publisher | 🔬 |
| Chunking | Offset-preserving chunks with a **context header** (company, page type, title, path, date) embedded alongside | 🔬 |

**Quality check:** benchmark `htmlText.ts` against Trafilatura output on 50 stored pages (an offline script; no runtime dependency). Target: ≥ 0.90 token-level F1 against hand-cleaned text.

## 4. Evidence model

Three levels: what was fetched, what was said, and what we believe.

```mermaid
erDiagram
    EvidenceDocument ||--o{ EvidenceChunk : "split into"
    EvidenceChunk ||--o{ FactEvidence : "quoted by"
    CompanyFact ||--o{ FactEvidence : "supported by"
    CompanyFact ||--o{ ClaimCheck : "checked in"
    CompanySignal }o--|| EvidenceChunk : "quotes"
    Report ||--o{ ReportClaim : contains
    ReportClaim ||--o{ ClaimCheck : "verified by"
```

Each **fact** records:

| Field | Meaning |
|---|---|
| `subject`, `predicate`, `value` (typed) | e.g. Company · headcount · 730 |
| `quote` + `evidenceChunkId` + `charStart/charEnd` | Verbatim span, code-checked |
| `sourceUrl`, `sourceType`, `publisher` | Denormalised for display |
| `publishedAt` | When the source was published |
| `retrievedAt` | When LeadFlow fetched it |
| `eventAt` | When the fact happened (e.g. the funding date), if stated |
| `validFrom`, `validTo` | The **valid-time** interval (bi-temporal) |
| `recordedAt`, `supersededAt` | The **transaction-time** interval |
| `status` | `VERIFIED`, `ESTIMATE` (model or provider, no quote), `CONTRADICTED`, `OUTDATED`, `UNVERIFIED` |
| `extractionMethod` | `jsonld`, `rule`, `model:<model>@<promptVersion>`, `provider:<name>` |
| `confidence` | Only for model or provider outputs; never displayed as a fact's truth |

**Invariant (enforced in code and tested):** a fact with `status = VERIFIED` must have at least one evidence span whose text contains the quote after whitespace, case and quote-mark normalisation. Numbers and dates in `value` must appear in the quote. An `ESTIMATE` can never be promoted to `VERIFIED` without new evidence: there is no update path that flips the status without inserting a `FactEvidence` row.

## 5. Hard cases

| Case | Handling |
|---|---|
| **Conflicting claims** (e.g. headcount 450 vs 730) | Keep both facts; the resolver ranks by source priority, then `publishedAt`, then `retrievedAt`. The report shows the conflict when the values differ by more than a threshold (e.g. 20%) or when two first-party sources disagree |
| **Outdated information** | Per-predicate freshness windows in code (e.g. recent event 180 days, headcount 730 days, as already in `researchChecklist.ts`). Past the window → `OUTDATED`, shown with its age |
| **Undated sources** | Allowed for non-temporal facts, marked "undated"; never used for "recent" claims |
| **Duplicate sources** | Exact: `contentHash`. Near-duplicate (syndicated news): shingle or MinHash similarity over normalised text; keep the earliest publisher as canonical and link the rest as `syndicatedFrom` |
| **Syndicated news** | Counts as **one** source for corroboration |
| **Unsupported claims** | Removed from reports, or rewritten as a gap ("could not confirm X") |
| **Missing evidence** | First-class output: `ResearchGap(item, reason, attempts)` |
| **Temporal change** (new CFO replaces old) | The old fact gets `validTo = new.eventAt`; history kept; reports show current facts and, when relevant, the change as a signal |
| **Retired pages** | Kept, excluded from search (already built); facts citing them remain but are flagged when re-research fails to re-confirm them |

## 6. Research budgets

| Budget | Default | Enforced by |
|---|---|---|
| Rounds per company | Scaled by lead score (already `stepBudgetForScore`), max 8 | Worker loop |
| Pages fetched per company per run | 25 | Tool gateway |
| Search queries per company per run | 3 | Tool gateway |
| Model cost per company per run | $0.15 (initial; set from benchmark p90) | Model gateway (`assertWithinBudget`) |
| Re-research interval | 30 days unless a signal triggers it | Planner |

The budget values are **initial guesses** to be calibrated on the golden set ([08](08-evaluation-framework.md)).
