"""
Option A: a modern sentence-embedding model turns text into a vector, and a
logistic-regression head is trained on those vectors.

The embedding models are the BGE v1.5 family (BAAI), which also exist as ONNX
models for transformers.js, so the backend can compute the same vectors in
Node with no API call. The head's regularisation is chosen on a validation
slice of the training set; the test and website sets are scored once.

Run from ml/industry-classifier/ with the venv:
    .venv/bin/python train_embeddings.py [small|base ...]
Writes runs/emb-<size>/ (head.json and predictions.json).
"""

import json
import sys
import time

import numpy as np
from sentence_transformers import SentenceTransformer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import train_test_split

from common import RUNS, SEED, device, full_text, save_predictions, short_text, splits, website_eval

MODELS = {"small": "BAAI/bge-small-en-v1.5", "base": "BAAI/bge-base-en-v1.5"}
MAX_LEN = 512


def run(size):
    name = MODELS[size]
    encoder = SentenceTransformer(name, device=device())
    encoder.max_seq_length = MAX_LEN
    embed = lambda texts: encoder.encode(texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)

    train, test = splits()
    fit, val = train_test_split(train, test_size=0.1, random_state=SEED, stratify=[c["industry"] for c in train])
    started = time.time()
    # Each company twice, as its full description and its one-liner, as for the other models.
    def pairs(companies):
        texts = [full_text(c) for c in companies] + [short_text(c) for c in companies if short_text(c)]
        labels = [c["industry"] for c in companies] + [c["industry"] for c in companies if short_text(c)]
        return texts, labels

    fit_x, fit_y = pairs(fit)
    fit_e = embed(fit_x)
    val_e, val_y = embed([full_text(c) for c in val]), [c["industry"] for c in val]
    embed_seconds = time.time() - started

    best = None
    for C in [0.5, 1, 2, 4, 8, 16]:
        head = LogisticRegression(C=C, max_iter=5000, class_weight="balanced").fit(fit_e, fit_y)
        acc = float((head.predict(val_e) == np.array(val_y)).mean())
        print(f"  {size} C={C}: val accuracy {acc:.4f}", flush=True)
        if best is None or acc > best[0]:
            best = (acc, C)

    # Refit on the whole training set (fit + validation) with the chosen C.
    val_x, val_pairs_y = pairs(val)
    head = LogisticRegression(C=best[1], max_iter=5000, class_weight="balanced").fit(
        np.vstack([fit_e, embed(val_x)]), fit_y + val_pairs_y
    )
    train_seconds = time.time() - started

    site = website_eval()
    t0 = time.time()
    site_e = embed([t for t, _, _ in site])
    per_page_ms = (time.time() - t0) / len(site) * 1000  # batched, on the training device
    out = save_predictions(
        f"emb-{size}", head.classes_,
        head.predict_proba(embed([full_text(c) for c in test])),
        head.predict_proba(site_e),
        {"label": f"{name.split('/')[1]} embeddings + logistic regression", "base": name, "C": best[1],
         "valAccuracy": round(best[0], 4), "trainSeconds": round(train_seconds, 1),
         "embedSeconds": round(embed_seconds, 1), "msPerPage": round(per_page_ms, 1), "device": device()},
    )
    (out / "head.json").write_text(json.dumps({
        "kind": "embedding-logreg", "encoder": name, "normalize": True, "maxLength": MAX_LEN,
        "classes": list(head.classes_), "coef": head.coef_.round(7).tolist(), "intercept": head.intercept_.round(7).tolist(),
    }))
    print(f"{size}: C={best[1]} val {best[0]:.4f}; {train_seconds / 60:.1f} min; {per_page_ms:.0f} ms/page on {device()}", flush=True)


for size in sys.argv[1:] or ["small", "base"]:
    run(size)
