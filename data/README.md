# Real company data for testing

These CSV files list real companies from the public Y Combinator directory,
taken from the community mirror at <https://yc-oss.github.io/api/companies/all.json>
(fetched 2026-12-21). They are in LeadFlow's import format and are not committed
(`data/*.csv` is in `.gitignore`).

| File | Rows | What it is |
| --- | --- | --- |
| `yc-sample-25.csv` | 25 | A mix chosen to exercise qualification: 8 US fintech companies with 50–1,000 people, 8 B2B companies of that size, 5 from other industries, and 4 very small B2B/fintech companies. |
| `yc-companies-all.csv` | 4,249 | Every active or public company with a website and team size. |
| `yc-companies-raw.json` | 6,423 | The mirror's raw JSON, with descriptions, industries and tags. Training data for `ml/industry-classifier`. |

Columns are `Company Name, Domain, Industry, Employees, Country, City`.
`Industry` is YC's industry and sub-industry, such as `Fintech - Payments`.
`Employees` is the team size YC lists. `City` and `Country` come from the first location.

There are no contacts. Each row imports as a company lead with a placeholder
contact, so no personal data is stored, and the pipeline researches the
company's real website.

**Cost:** importing in the app queues the full pipeline for every new lead,
at about $0.03–0.12 in model calls per lead. Import the 25-row sample, not the
full file.
