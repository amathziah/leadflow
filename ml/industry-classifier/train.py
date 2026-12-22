"""
Train the industry classifier: company description -> industry.

Input:  data/yc-companies-raw.json (the yc-oss mirror of the YC directory; see ARCHITECTURE.md appendix D)
Output: backend/models/industry-classifier.json   the model, run by the backend in TypeScript
        backend/models/industry-parity.json       Python's predictions on held-out texts,
                                                   used by a unit test to prove the TypeScript
                                                   port gives the same answers
        ml/industry-classifier/REPORT.md          held-out accuracy, by class and by confidence

The shipped model is the one trained on the training split, so the numbers in
the report are the numbers of the model that ships.

Run from the repo root:  python3 ml/industry-classifier/train.py
"""

import json
import random
import time
from collections import Counter
from datetime import date

import numpy as np
import sklearn
from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS, TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report, confusion_matrix

from common import (MODEL_DIR, THRESHOLD, THRESHOLDS, all_companies, full_text, page_text, save_predictions,
                    short_text, splits, website_eval)

REPORT = __import__("pathlib").Path(__file__).resolve().parent / "REPORT.md"

MAX_FEATURES = 10_000
C = 3.0
SIG_DIGITS = 6
SEED = 7


def evaluate(model, vec, companies, text_fn):
    y = np.array([c["industry"] for c in companies])
    proba = model.predict_proba(vec.transform([text_fn(c) for c in companies]))
    top = model.classes_[proba.argmax(1)]
    conf = proba.max(1)
    top2 = np.mean([yy in model.classes_[np.argsort(-p)[:2]] for p, yy in zip(proba, y)])
    by_threshold = []
    for t in THRESHOLDS:
        keep = conf >= t
        by_threshold.append((t, float((top[keep] == y[keep]).mean()) if keep.any() else float("nan"), float(keep.mean())))
    return {
        "accuracy": float((top == y).mean()),
        "top2": float(top2),
        "by_threshold": by_threshold,
        "report": classification_report(y, top, output_dict=True, zero_division=0),
        "confusion": confusion_matrix(y, top, labels=model.classes_),
    }


def rounded(x):
    if x == 0:
        return 0.0
    return float(f"{x:.{SIG_DIGITS}g}")


def main():
    train, test = splits()
    companies = train + test

    # Each training company appears twice, as its full description and as its
    # one-liner alone, so the model also copes with short text.
    texts = [full_text(c) for c in train] + [short_text(c) for c in train]
    labels = [c["industry"] for c in train] * 2

    vec = TfidfVectorizer(
        ngram_range=(1, 2), min_df=2, max_features=MAX_FEATURES, sublinear_tf=True, stop_words="english"
    )
    X = vec.fit_transform(texts)
    started = time.time()
    model = LogisticRegression(C=C, max_iter=5000, class_weight="balanced").fit(X, labels)
    train_seconds = time.time() - started

    site = website_eval()
    save_predictions(
        "tfidf-logreg", model.classes_,
        model.predict_proba(vec.transform([full_text(c) for c in test])),
        model.predict_proba(vec.transform([t for t, _, _ in site])),
        {"label": "TF-IDF + logistic regression", "trainSeconds": round(train_seconds, 1), "sizeMB": None},
    )

    full = evaluate(model, vec, test, full_text)
    short = evaluate(model, vec, [c for c in test if short_text(c)], short_text)

    # ---- export ------------------------------------------------------------
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    vocab = sorted(vec.vocabulary_.items(), key=lambda kv: kv[1])
    exported = {
        "kind": "tfidf-logreg",
        "trainedOn": f"YC directory (yc-oss mirror), {len(train)} companies, seed {SEED}",
        "trainedAt": date.today().isoformat(),
        "sklearn": sklearn.__version__,
        "threshold": THRESHOLD,
        "heldOutAccuracy": round(full["accuracy"], 4),
        "classes": list(model.classes_),
        "stopWords": sorted(ENGLISH_STOP_WORDS),
        "ngramRange": [1, 2],
        "sublinearTf": True,
        "vocabulary": [term for term, _ in vocab],
        "idf": [rounded(v) for v in vec.idf_],
        "coef": [[rounded(v) for v in row] for row in model.coef_],
        "intercept": [rounded(v) for v in model.intercept_],
    }
    (MODEL_DIR / "industry-classifier.json").write_text(json.dumps(exported, separators=(",", ":")))

    rng = random.Random(SEED)
    sample = rng.sample(test, 60)
    parity_texts = [full_text(c) for c in sample[:40]] + [short_text(c) for c in sample[40:] if short_text(c)]
    parity_texts.append("Café payroll APIs for Zürich-based teams — 24/7 support, B2B-ready.")
    parity_proba = model.predict_proba(vec.transform(parity_texts))
    parity = [
        {"text": t, "probabilities": {k: float(p) for k, p in zip(model.classes_, row)}}
        for t, row in zip(parity_texts, parity_proba)
    ]
    (MODEL_DIR / "industry-parity.json").write_text(json.dumps(parity, indent=1))

    # ---- report ------------------------------------------------------------
    counts = Counter(c["industry"] for c in companies)
    lines = [
        "# Industry classifier: evaluation",
        "",
        f"Generated by `ml/industry-classifier/train.py` on {date.today().isoformat()}.",
        "",
        "Predicts a company's industry from a description of what it does. The labels are",
        "the Y Combinator directory's eight top-level industries.",
        "",
        "## Setup",
        "",
        f"- Data: {len(companies):,} YC companies with an industry and a description "
        f"(\"Unspecified\" and duplicate websites removed, and the 285 companies of the",
        "  website set held out: see `common.py` and COMPARISON.md).",
        f"- Split: {len(train):,} train / {len(test):,} test, stratified by industry, seed {SEED}.",
        "  The shipped model is the one trained on the training split.",
        f"- Model: TF-IDF over words and word pairs ({len(vocab):,} features, English stop words removed,",
        f"  sublinear term frequency), then logistic regression (C={C}, class-balanced weights).",
        "- Each training company is used twice: its full description and its one-liner alone.",
        "",
        "## Results on the held-out test set",
        "",
        "| Input | Accuracy | Right answer in top 2 |",
        "| --- | --- | --- |",
        f"| One-liner + long description ({len(test)}) | {full['accuracy']:.1%} | {full['top2']:.1%} |",
        f"| One-liner only | {short['accuracy']:.1%} | {short['top2']:.1%} |",
        "",
        "### Accuracy when the model is allowed to say \"unknown\"",
        "",
        "Coverage is the share of companies the model gives an answer for; the rest are",
        "reported as unknown. The backend uses a threshold of "
        f"**{THRESHOLD}**.",
        "",
        "| Confidence ≥ | Full text: accuracy | Full text: coverage | One-liner: accuracy | One-liner: coverage |",
        "| --- | --- | --- | --- | --- |",
    ]
    for (t, fa, fc), (_, sa, sc) in zip(full["by_threshold"], short["by_threshold"]):
        mark = " **(used)**" if t == THRESHOLD else ""
        lines.append(f"| {t}{mark} | {fa:.1%} | {fc:.1%} | {sa:.1%} | {sc:.1%} |")

    lines += [
        "",
        "### By industry (full text, no threshold)",
        "",
        "| Industry | Companies in data | Precision | Recall | F1 |",
        "| --- | --- | --- | --- | --- |",
    ]
    for cls in model.classes_:
        r = full["report"][cls]
        lines.append(f"| {cls} | {counts[cls]:,} | {r['precision']:.2f} | {r['recall']:.2f} | {r['f1-score']:.2f} |")

    lines += ["", "### Confusion matrix (rows: true, columns: predicted)", ""]
    short_names = [c.split()[0] for c in model.classes_]
    lines.append("| | " + " | ".join(short_names) + " |")
    lines.append("| --- " * (len(short_names) + 1) + "|")
    for cls, row in zip(short_names, full["confusion"]):
        lines.append(f"| **{cls}** | " + " | ".join(str(v) for v in row) + " |")

    lines += [
        "",
        "## Limits",
        "",
        "- **YC's own labels overlap.** \"B2B\" is a market segment, not an industry: a",
        "  company selling software to small shops, or finance software to businesses, can",
        "  fairly be B2B, Consumer or Fintech. The most common errors are B2B vs Consumer",
        "  and B2B vs Fintech (see the matrix), often cases where either label is defensible.",
        "- **Sub-industries were tried and dropped.** In an exploratory run across 50",
        "  sub-industries the same approach reached about 52% accuracy, and at 91% accuracy",
        "  it could answer only about 11% of companies, too few to be useful.",
        "- **Founder-written text.** YC descriptions are short and written by founders;",
        "  website pages are longer and noisier. On 210 live homepages it never saw it",
        "  scored about as well as on descriptions; see COMPARISON.md, which also compares",
        "  it with BGE embeddings, a fine-tuned ModernBERT and Gemini.",
        "- **Taxonomy.** The model answers with YC's eight industries. An ICP rule must",
        "  use those names (for example \"Fintech\", not \"SaaS\") to match its output.",
        "",
    ]
    REPORT.write_text("\n".join(lines))

    print(f"companies={len(companies)} train={len(train)} test={len(test)}")
    print(f"full: acc={full['accuracy']:.3f} top2={full['top2']:.3f}")
    print(f"one-liner: acc={short['accuracy']:.3f} top2={short['top2']:.3f}")
    for t, a, cov in full["by_threshold"]:
        print(f"  conf>={t}: acc={a:.3f} coverage={cov:.3f}")
    size = (MODEL_DIR / "industry-classifier.json").stat().st_size
    print(f"model: {size / 1e6:.2f} MB, {len(vocab)} features, {len(model.classes_)} classes")


if __name__ == "__main__":
    main()
