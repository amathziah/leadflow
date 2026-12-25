# LeadFlow AI

LeadFlow turns a list of companies into qualified, researched prospects and fact-checked outreach drafts, and a person approves every message before it is sent.

- **The customer defines the ideal customer profile** as rules (must have, exclude, nice to have, on any field including their own CSV columns). Code applies them to qualify and score every lead, with a reason per rule; LeadFlow ships no built-in targets.
- **Agents do the text work, code makes the decisions.** A fixed six-stage pipeline fills missing company data, applies the rules, gathers evidence from the web, scores the lead, researches it with a bounded worker, and writes a draft whose every claim cites a source and is judged by a different model. Unsupported claims are rewritten, removed or held.
- **Every "no" has a next step.** Weak leads are parked and re-checked, uncertain ones go to a person, and a lead without a confirmed fact gets no draft. Opt-outs and bounces go on a do-not-contact list that nothing overrides.
- **It learns from what happens, with a person deciding.** Connected mailboxes send approved email and read replies; edits, replies and meetings lead to suggested score weights, applied only when approved.
- **It cannot quietly pretend to work.** Every model output records whether the model or a fallback produced it; an outage defers the run instead of finishing on templates; quotes are checked word for word; every model call is costed and traced.

![How the agent works: six stages, the people in the loop, shared services and guardrails](docs/agentic-architecture.svg)

**The full design is in [ARCHITECTURE.md](ARCHITECTURE.md)**: the agentic architecture, each stage's contract, the crawler and evidence chain, the queue, evaluation, known limits, lessons from past failures, the roadmap to an autonomous agent, and reference material (API, configuration, setup, test data).

## Screenshots

| Lead intelligence | Outreach review |
| :---: | :---: |
| ![Lead intelligence](docs/screenshots/lead-intelligence.png) | ![Outreach review](docs/screenshots/outreach-review.png) |
| **Reply triage** | **ICP Studio** |
| ![Reply triage](docs/screenshots/reply-triage.png) | ![ICP Studio](docs/screenshots/icp-studio.png) |
| **Analytics** | |
| ![Analytics](docs/screenshots/sales-analytics.png) | |

## Results so far

| What | Result |
| :--- | :--- |
| ICP matching | 89 labelled cases (27 built to trip the matcher), all passing; CI fails on any regression |
| Claim verifier | Version 1: 95.5–96.5% agreement on 200 labelled claim–source pairs; none of 118 bad claims passed as supported. Version 2, on a stronger model, is not measured yet, so `npm run evals:gate` fails until it is |
| Industry classifier | On 210 unseen live websites, a fine-tuned ModernBERT matched Gemini (80.5% vs 81.0%) and the shipped 1 MB TF-IDF model matched both when answering only when confident (89.8% on 70% of pages) |
| Queue | 4 processes × 4 slots: about 13× single-worker throughput, 0 duplicate runs, a killed worker's jobs recovered |
| Cost | About $0.04–0.07 per full pipeline run, every model call costed and traced |

The matching and verifier labels are the author's own, so those results guard against regressions rather than prove real-world accuracy. Details and limits are in [ARCHITECTURE.md](ARCHITECTURE.md#10-evaluation).

## Run it

```bash
docker compose up -d --wait
cd backend && npm install && cp .env.example .env && npx prisma db push && npm run dev
cd frontend && npm install && npm run dev        # in another terminal; open http://localhost:5173
```

Set `DATABASE_URL` (and `GEMINI_API_KEY`, optional) in `backend/.env`. To try it, import [data/sample-leads.csv](data/sample-leads.csv) on the Leads page. Full setup, configuration and commands: [ARCHITECTURE.md, appendices B–C](ARCHITECTURE.md#appendix-b-configuration).

**Stack:** React 19, React Router 7, TypeScript, Vite, Tailwind 4 · Node.js 20, Express, Zod, Prisma, PostgreSQL 16 · SMTP and IMAP · Gemini · scikit-learn (training only).

## License

[MIT](LICENSE)
