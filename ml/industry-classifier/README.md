# Industry classifier

Predicts a company's industry (YC's eight top-level industries) from a
description of what it does, without a model call. Trained in Python, run in
the backend in TypeScript (`backend/src/modules/companies/industryClassifier.ts`).

Results:

- [REPORT.md](REPORT.md): about 80% accuracy on held-out YC descriptions, and
  about 89% on the two thirds of companies it is confident about. Below that
  confidence it answers "unknown".
- [WEBSITE-EVAL.md](WEBSITE-EVAL.md): on the live homepages of 22 companies it
  never saw in training, the best guess was right for 19, and 15 of its 17
  confident answers were right.

## Train

Needs Python 3.10+ with `scikit-learn` and `numpy`, and the YC data at
`data/yc-companies-raw.json` (see `data/README.md`). From the repo root:

```bash
python3 ml/industry-classifier/train.py
cd backend && node --import tsx --test tests/unit/industryClassifier.test.ts
npm run evals:industry      # live homepages of data/yc-sample-25.csv; needs network
```

Training takes under a minute and writes:

| File | What it is |
| --- | --- |
| `backend/models/industry-classifier.json` | The model (about 1 MB): vocabulary, IDF weights and coefficients |
| `backend/models/industry-parity.json` | Python's predictions on held-out texts; the unit test checks the TypeScript port against them |
| `ml/industry-classifier/REPORT.md` | Held-out accuracy overall, by industry and by confidence threshold |

The model files are generated from third-party data and are not committed
(`backend/models/` is in `.gitignore`). Without them the backend's
`loadIndustryClassifier()` returns `null` and the model tests are skipped.

## Where it runs

In the pipeline's enrichment stage, when a company has no industry
(`backend/src/modules/companies/industryFromWebsite.ts`). It reads the
homepage's title, meta description and first 1,500 characters: the stored
homepage if the crawl already has it, otherwise a fresh fetch that is stored
as evidence for the crawl to reuse. A confident answer becomes the company's
industry, recorded with the source "Industry classifier (homepage URL)" and
the model's confidence; otherwise the Gemini estimate is used as before. An
industry that came from the import is never replaced.

YC's class "B2B" is stored as "B2B SaaS", so ICP rules written as "SaaS" or
"B2B" match it. With the default "ask me" for an unknown industry,
qualification waits for enrichment and then re-checks the lead, so the
classifier's answer decides the rule.
