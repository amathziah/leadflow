# 09 · Security and reliability

## 1. Threat model (summary)

| Asset | Threat | Primary control |
|---|---|---|
| Sending reputation, recipients | An agent sends unwanted or false email | Only the runtime sends; policy engine + human approval; suppression list |
| Internal network | SSRF via imported domains or redirects | `assertPublicUrl` on every hop (built on the research branch) |
| Model behaviour | Indirect prompt injection from fetched pages | Workers have no tools; content is data; outputs are schema-validated and code-checked |
| Tenant data | Cross-tenant reads | Auth + org scoping in every query + Postgres row-level security (RLS) |
| Secrets | API key leakage | Server-side only; secrets manager; key scoping; redaction in logs |
| Third-party sites | Over-crawling, ToS violations | robots.txt, rate limits, identification, no login-walled sources |
| Personal data | Over-collection, retention | Public business data only; no guessed emails; retention limits; deletion path |

Prompt injection is ranked first (LLM01) in OWASP's LLM Top 10. The 2025 edition separates direct and indirect injection and recommends least privilege and human approval for high-impact actions ([OWASP Top 10 for LLMs 2025 summary](https://www.hackerone.com/ai/owasp-top-10-llms-2025); [Wiz practitioner guide](https://www.wiz.io/academy/ai-security/owasp-llm-top-10)). These are secondary summaries; check the official text at owasp.org.

## 2. Prompt injection and untrusted content

Design rules, from strongest to weakest:

1. **No capability to abuse.** Model workers have **no tools**. They cannot fetch, search, write to the database or send. Code chooses every step (already true of the research worker).
2. **Outputs are data, not commands.** Worker output is parsed by Zod into fixed types. Free text never becomes a URL to fetch, a query to run or a recipient.
3. **Quotes are checked in code.** An injected instruction cannot make a fact `VERIFIED` without a verbatim span; numbers and dates must appear in it.
4. **Verifier in a clean context** sees only the claim and the cited text.
5. **Content labelling** in prompts ("the following is untrusted page text"). Useful, but **not relied upon**. Prompt instructions alone are not a reliable defence.
6. **Policy is out of reach.** Autonomy levels, suppression, volume and targeting live in code and config that no worker output can change.

Tests: [08](08-evaluation-framework.md) §5 adversarial and tool-injection suites.

## 3. Tool permission boundaries

| Step | Allowed tools (code) | Never |
|---|---|---|
| plan | DB read | network |
| discover | search provider, sitemap/feed fetch | email, DB writes outside crawl tables |
| fetch/render | HTTP GET via fetcher; renderer (scripts and XHR only) | POST, credentials, cookies |
| read / analyse / verify | none (model call only) | everything |
| send | email gateway, **only** with `policyDecision=ALLOW` + human approval id + idempotency key | — |

Implemented as a `ToolGateway` that receives the current step and rejects tools not on that step's list. Each call is logged in `tool_calls`.

## 4. SSRF and unsafe URLs

Already built on the research branch (`urlSafety.ts`, `fetcher.ts`, `renderer.ts`): http(s) only; ports 80/443; no credentials in URLs; internal host names refused; DNS resolution with **all** addresses checked against private, loopback, link-local, multicast and documentation ranges (IPv4 and IPv6, including IPv4-mapped); redirects followed by code, each hop re-checked; the renderer re-checks every sub-request.

**Remaining gap:** DNS rebinding between the check and the connect. Fix: connect to the resolved, checked IP (a custom `lookup` in the HTTP agent) so that the address checked is the address used.

## 5. Crawling ethics and compliance

- **robots.txt** per RFC 9309 (built): a 5xx means disallow; `Crawl-delay` honoured.
- An identifying `User-Agent` with a contact URL. **No user-agent rotation** (delete `browserService.ts` on `main`).
- No login-walled or paywalled sources; no CAPTCHA solving.
- Per-host concurrency 1; a global fetch rate cap.
- Website terms: keep a per-domain denylist for sites whose terms forbid automated access.

## 6. Email compliance and suppression (phase 7)

From Google's sender guidelines ([guidelines](https://support.google.com/a/answer/81126); [FAQ](https://support.google.com/a/answer/14229414), accessed 2026-12-16):
- Authenticate with SPF, DKIM and DMARC.
- Keep the user-reported spam rate below 0.1%, and never reach 0.3%.
- Senders of more than 5,000 messages a day must support **one-click unsubscribe (RFC 8058)** on marketing messages and honour unsubscribes within 48 hours.

LeadFlow rules (code):
- **Suppression check** before research spend, before drafting, before approval and before sending. Matched by email, domain or person; entries are never deleted.
- Unsubscribe link plus `List-Unsubscribe` and `List-Unsubscribe-Post` headers on every cold email (best practice even below 5,000 a day).
- An opt-out reply (rules, as today) writes a suppression **in the same transaction** as marking the lead `LOST`.
- Volume caps per mailbox with a ramp; stop on a bounce or complaint threshold.
- Jurisdiction rules (CAN-SPAM, UK PECR, GDPR legitimate interest) are encoded as policy rules **after legal review**. This plan does not give legal advice.

## 7. Authentication, authorisation, multi-tenancy

| Requirement | Design |
|---|---|
| Authentication | An OIDC provider (hosted) for users; session cookies (HttpOnly, SameSite=Lax); service tokens for CI |
| Authorisation | Roles: `OWNER`, `ADMIN`, `REVIEWER`, `VIEWER`. **Only REVIEWER+ approve**; only ADMIN changes policy and ICP |
| Tenant scoping | Every table with business data has `orgId` (most already do). A Prisma client extension injects `orgId` filters, **and** Postgres RLS policies use `current_setting('app.org_id')` as the backstop |
| Worker context | Each job carries `orgId`; the worker sets the RLS setting per transaction |
| Audit | `audit_logs` (exists) for approvals, policy changes, suppressions, exports, deletions |

## 8. Secrets and data protection

- Secrets come from the environment via a secrets manager in deployment. `.env` is for local use only and is never committed (already in `.gitignore`; keep it so).
- Provider keys are **per environment**, with spend limits set at the provider.
- Log redaction: API keys, emails and full page text never go to logs; traces carry ids, not content.
- Data retention: [07](07-database-design.md) §4. Deletion on request covers people, drafts and replies; suppression tombstones are kept as hashes.

## 9. Reliability

| Concern | Existing | Add |
|---|---|---|
| Durable steps, resume | Queue + step journal (research branch) | Merge to `main` |
| Idempotency | Job keys; email `sentAt` claim | Idempotency key on tool calls with side effects (only send) |
| Concurrency | `SKIP LOCKED`, per-process concurrency | Per-host fetch semaphore; per-provider concurrency limits |
| Retries | Backoff with jitter, DLQ after 3 | Separate classes: transient (retry), outage (defer), invalid output (one repair, then fail), policy (never retry) |
| Rate limits | — | Token bucket per provider in Postgres (a row per provider and window), not Redis |
| Timeouts | Per fetch and model call | A per-run wall-clock cap |
| Provider fallback | Outage → defer | Per-purpose fallback model (not for the verifier → writer family) |
| Caching | Conditional GET; content hash | Search-result cache 24 h; skip re-reading unchanged chunks |
| Cost | Ledger + per-run budget (branch) | Per-org daily budget; alert at 80% |
| Observability | OpenTelemetry spans (branch) | Dashboards: cost per company, fallback rate, false-SUPPORTED trend, queue lag |
| Versioning | `promptVersion` on calls (branch) | Prompts in versioned files; config snapshots per run (`research_runs.versions`) |
| Migrations | None | `prisma migrate`, reviewed in PRs, a backward-compatible expand/contract pattern |
| Time | UTC fix on the branch | Merge; test with a non-UTC database in CI |
