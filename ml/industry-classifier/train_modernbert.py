"""
Option B: fine-tune ModernBERT (answerdotai/ModernBERT-base, 149M parameters)
end to end to classify a company description into YC's eight industries.

Same data and splits as every other model (common.py). Early stopping uses a
validation slice of the training set; the test and website sets are only
scored once, at the end, with the best checkpoint.

Runs on a cloud GPU (see kaggle/); on a CPU it is very slow.
Writes runs/modernbert/ (best checkpoint and predictions.json).
"""

import json
import math
import random
import time

import numpy as np
import torch
from sklearn.model_selection import train_test_split
from torch.utils.data import DataLoader
from transformers import AutoModelForSequenceClassification, AutoTokenizer, get_linear_schedule_with_warmup

from common import RUNS, SEED, device as pick_device, full_text, save_predictions, short_text, splits, website_eval

BASE = "answerdotai/ModernBERT-base"
MAX_LEN = 256
BATCH = 16
ACCUMULATE = 1
EPOCHS = 3
LR = 5e-5
WARMUP = 0.06
OUT = RUNS / "modernbert"

random.seed(SEED)
np.random.seed(SEED)
torch.manual_seed(SEED)
device = torch.device(pick_device())
use_amp = device.type == "cuda"  # fp16 mixed precision on the GPU
scaler = torch.amp.GradScaler("cuda", enabled=use_amp)

train, test = splits()
train, val = train_test_split(train, test_size=0.1, random_state=SEED, stratify=[c["industry"] for c in train])
classes = sorted({c["industry"] for c in train})
index = {c: i for i, c in enumerate(classes)}

# As for TF-IDF: each training company twice, as its full description and its one-liner.
examples = [(full_text(c), index[c["industry"]]) for c in train] + [
    (short_text(c), index[c["industry"]]) for c in train if short_text(c)
]
random.shuffle(examples)

# Class-balanced loss, as class_weight="balanced" does for logistic regression.
counts = np.bincount([y for _, y in examples], minlength=len(classes))
weights = torch.tensor(len(examples) / (len(classes) * counts), dtype=torch.float32, device=device)

tokenizer = AutoTokenizer.from_pretrained(BASE)
model = AutoModelForSequenceClassification.from_pretrained(
    BASE, num_labels=len(classes), id2label=dict(enumerate(classes)), label2id=index
).to(device)


def collate(batch):
    enc = tokenizer([t for t, _ in batch], truncation=True, max_length=MAX_LEN, padding=True, return_tensors="pt")
    enc["labels"] = torch.tensor([y for _, y in batch])
    return enc


@torch.no_grad()
def predict(texts, batch=16):
    model.eval()
    out = []
    for i in range(0, len(texts), batch):
        enc = tokenizer(texts[i:i + batch], truncation=True, max_length=MAX_LEN, padding=True, return_tensors="pt").to(device)
        with torch.autocast(device.type, dtype=torch.float16, enabled=use_amp):
            logits = model(**enc).logits
        out.append(torch.softmax(logits.float(), -1).cpu().numpy())
    return np.concatenate(out)


loader = DataLoader(examples, batch_size=BATCH, shuffle=True, collate_fn=collate)
steps = math.ceil(len(loader) / ACCUMULATE) * EPOCHS
optimizer = torch.optim.AdamW(model.parameters(), lr=LR, weight_decay=0.01)
schedule = get_linear_schedule_with_warmup(optimizer, int(WARMUP * steps), steps)
loss_fn = torch.nn.CrossEntropyLoss(weight=weights)

val_texts, val_y = [full_text(c) for c in val], np.array([index[c["industry"]] for c in val])
best, history, started = -1.0, [], time.time()
for epoch in range(EPOCHS):
    model.train()
    running = 0.0
    for step, batch in enumerate(loader, 1):
        batch = batch.to(device)
        labels = batch.pop("labels")
        with torch.autocast(device.type, dtype=torch.float16, enabled=use_amp):
            logits = model(**batch).logits
        loss = loss_fn(logits.float(), labels) / ACCUMULATE
        scaler.scale(loss).backward()
        running += loss.item() * ACCUMULATE
        if step % ACCUMULATE == 0 or step == len(loader):
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            schedule.step()
            optimizer.zero_grad()
        if step % 200 == 0:
            print(f"epoch {epoch + 1} step {step}/{len(loader)} loss {running / step:.4f} "
                  f"({(time.time() - started) / 60:.1f} min)", flush=True)
    acc = float((predict(val_texts).argmax(1) == val_y).mean())
    history.append({"epoch": epoch + 1, "trainLoss": round(running / len(loader), 4), "valAccuracy": round(acc, 4)})
    print(f"epoch {epoch + 1}: val accuracy {acc:.4f}", flush=True)
    if acc > best:
        best = acc
        model.save_pretrained(OUT / "best")
        tokenizer.save_pretrained(OUT / "best")

train_seconds = time.time() - started
model = AutoModelForSequenceClassification.from_pretrained(OUT / "best").to(device)
site = website_eval()
t0 = time.time()
site_proba = predict([t for t, _, _ in site])
ms_per_page = (time.time() - t0) / len(site) * 1000
save_predictions(
    "modernbert", classes,
    predict([full_text(c) for c in test]),
    site_proba,
    {"label": "ModernBERT-base, fine-tuned", "trainSeconds": round(train_seconds, 1), "history": history,
     "msPerPage": round(ms_per_page, 1), "device": device.type,
     "base": BASE, "maxLen": MAX_LEN, "epochs": EPOCHS, "lr": LR},
)
(OUT / "history.json").write_text(json.dumps(history, indent=1))
print(f"done in {train_seconds / 60:.1f} min; best val accuracy {best:.4f}")
