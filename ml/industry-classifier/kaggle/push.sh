#!/usr/bin/env bash
# Train the industry models on a Kaggle GPU instead of this machine.
#   1. uploads data/ files and the training scripts as a PRIVATE Kaggle dataset
#   2. pushes run.py as a PRIVATE GPU notebook that trains on it
#   3. waits for it, then downloads runs/ into ml/industry-classifier/runs/
# Needs the kaggle CLI signed in (~/.kaggle). Usage: ml/industry-classifier/kaggle/push.sh
set -euo pipefail
cd "$(dirname "$0")/.."
USER_NAME=$(kaggle config view 2>/dev/null | awk '/username:/ {print $3}')
DATASET="$USER_NAME/leadflow-industry-data"
KERNEL="$USER_NAME/leadflow-industry-training"
STAGE=$(mktemp -d)

mkdir -p "$STAGE/data" "$STAGE/kernel"
cp ../../data/yc-companies-raw.json ../../data/yc-sample-25.csv \
   ../../data/website-eval-companies.json ../../data/website-eval-pages.json \
   common.py train_embeddings.py train_modernbert.py "$STAGE/data/"
cat > "$STAGE/data/dataset-metadata.json" <<JSON
{"title": "leadflow-industry-data", "id": "$DATASET", "licenses": [{"name": "other"}]}
JSON
if kaggle datasets status "$DATASET" >/dev/null 2>&1; then
  kaggle datasets version -p "$STAGE/data" -m "update" --quiet
else
  kaggle datasets create -p "$STAGE/data" --quiet   # private unless --public is given
fi
echo "waiting for the dataset to be ready..."
until [ "$(kaggle datasets status "$DATASET" 2>/dev/null | tail -1)" = "ready" ]; do sleep 10; done

cp kaggle/run.py "$STAGE/kernel/"
cat > "$STAGE/kernel/kernel-metadata.json" <<JSON
{"id": "$KERNEL", "title": "leadflow-industry-training", "code_file": "run.py", "language": "python",
 "kernel_type": "script", "is_private": true, "enable_gpu": true, "enable_internet": true,
 "dataset_sources": ["$DATASET"]}
JSON
kaggle kernels push -p "$STAGE/kernel"
echo "pushed $KERNEL"
