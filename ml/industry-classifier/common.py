"""
Shared data and splits for every industry model (TF-IDF, embeddings, ModernBERT),
so they are trained and tested on exactly the same companies.

Three disjoint sets of YC companies:

- website set:  never trained on. Their live homepages are fetched
                (backend/evals/fetchWebsitePages.ts) and every model, and Gemini,
                is scored on that real website text. It is the 25 companies of
                data/yc-sample-25.csv plus the companies make_split.py draws.
- test set:     20% of the rest, stratified by industry: accuracy on YC's own
                descriptions.
- train set:    the remaining 80%. Models that need a validation set for early
                stopping take it from here, never from the test set.
"""

import csv
import json
import os
import sys
from pathlib import Path

from sklearn.model_selection import train_test_split

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
# Overridable so the same scripts run on a cloud GPU (see kaggle/).
DATA_DIR = Path(os.environ.get("LEADFLOW_DATA_DIR", ROOT / "data"))
DATA = DATA_DIR / "yc-companies-raw.json"
SAMPLE_25 = DATA_DIR / "yc-sample-25.csv"
WEBSITE_COMPANIES = DATA_DIR / "website-eval-companies.json"
WEBSITE_PAGES = DATA_DIR / "website-eval-pages.json"
MODEL_DIR = ROOT / "backend" / "models"

SEED = 7
TEST_SHARE = 0.2
# Below this confidence the backend reports the industry as unknown, so an ICP
# rule's "if unknown" setting decides instead of a guess.
THRESHOLD = 0.6
THRESHOLDS = [0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
# Characters of page text a model reads after the title and description (as in
# backend/src/modules/companies/industryFromWebsite.ts).
PAGE_START_CHARS = 1500


def domain_of(url):
    return (url or "").lower().split("://")[-1].removeprefix("www.").split("/")[0]


def full_text(c):
    return f"{c.get('one_liner') or ''}. {c.get('long_description') or ''}".strip(". ").strip()


def short_text(c):
    return c.get("one_liner") or ""


def page_text(page):
    """The text a model reads from a homepage: title, description, then the start of the page."""
    parts = [page.get("title"), page.get("description"), (page.get("text") or "")[:PAGE_START_CHARS]]
    return ". ".join(p for p in parts if p)


def all_companies():
    """Every usable YC company, once: has an industry other than Unspecified and some description."""
    if not DATA.exists():
        sys.exit(f"Missing {DATA}. Download https://yc-oss.github.io/api/companies/all.json to that path.")
    rows = json.loads(DATA.read_text())
    seen, out = set(), []
    for c in rows:
        if not c.get("industry") or c["industry"] == "Unspecified":
            continue
        if not (c.get("one_liner") or c.get("long_description")):
            continue
        key = domain_of(c.get("website")) or (c.get("name") or "").lower()
        if key and key not in seen:
            seen.add(key)
            out.append(c)
    return out


def website_domains():
    """Domains of the website set; must exist (run make_split.py first)."""
    domains = set()
    if SAMPLE_25.exists():
        with SAMPLE_25.open() as f:
            domains |= {domain_of(r["Domain"]) for r in csv.DictReader(f)}
    if not WEBSITE_COMPANIES.exists():
        sys.exit(f"Missing {WEBSITE_COMPANIES}. Run ml/industry-classifier/make_split.py first.")
    domains |= {c["domain"] for c in json.loads(WEBSITE_COMPANIES.read_text())}
    return domains


def splits():
    """(train, test): YC companies outside the website set, split 80/20 by industry."""
    held = website_domains()
    pool = [c for c in all_companies() if domain_of(c.get("website")) not in held]
    return train_test_split(pool, test_size=TEST_SHARE, random_state=SEED, stratify=[c["industry"] for c in pool])


def website_eval():
    """[(page_text, label, name)] for the website set's fetched homepages."""
    if not WEBSITE_PAGES.exists():
        sys.exit(f"Missing {WEBSITE_PAGES}. Run `npm run evals:industry:fetch` in backend/ first.")
    pages = json.loads(WEBSITE_PAGES.read_text())
    return [(page_text(p), p["industry"], p["name"]) for p in pages if p.get("ok") and page_text(p).strip()]


RUNS = Path(os.environ.get("LEADFLOW_RUNS_DIR", HERE / "runs"))


def save_predictions(model_name, classes, test_proba, website_proba, meta):
    """Write a model's probabilities on the test and website sets for compare.py."""
    import numpy as np

    out = RUNS / model_name
    out.mkdir(parents=True, exist_ok=True)
    payload = {
        "model": model_name,
        "classes": list(classes),
        "test": np.asarray(test_proba).round(6).tolist(),
        "website": np.asarray(website_proba).round(6).tolist(),
        **meta,
    }
    (out / "predictions.json").write_text(json.dumps(payload))
    return out


def device():
    """The training device: an NVIDIA GPU when there is one (cloud), else the CPU."""
    import torch

    return "cuda" if torch.cuda.is_available() else "cpu"
