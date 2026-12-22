"""
Draw the website set: YC companies whose live homepages every model is scored
on, and which no model is trained on. Stratified by industry, so the set has
the directory's own mix. Writes data/website-eval-companies.json.

Run once, from the repo root:  python3 ml/industry-classifier/make_split.py
Re-running gives the same draw (fixed seed); change the seed only on purpose,
because every model must then be retrained.
"""

import csv
import json

from sklearn.model_selection import train_test_split

from common import SAMPLE_25, WEBSITE_COMPANIES, all_companies, domain_of

DRAW = 260   # some homepages will refuse or fail; about 200 should remain
SEED = 11

sample = set()
if SAMPLE_25.exists():
    with SAMPLE_25.open() as f:
        sample = {domain_of(r["Domain"]) for r in csv.DictReader(f)}

pool = [c for c in all_companies() if domain_of(c.get("website")) and domain_of(c.get("website")) not in sample]
_, drawn = train_test_split(pool, test_size=DRAW, random_state=SEED, stratify=[c["industry"] for c in pool])

# The 25 sample companies are part of the website set too (their labels from the raw data).
by_domain = {domain_of(c.get("website")): c for c in all_companies()}
drawn += [by_domain[d] for d in sorted(sample) if d in by_domain]

out = [{"name": c["name"], "domain": domain_of(c["website"]), "industry": c["industry"]} for c in drawn]
WEBSITE_COMPANIES.write_text(json.dumps(out, indent=1))
print(f"{len(out)} companies -> {WEBSITE_COMPANIES}")
