"""
Runs on Kaggle (GPU), started by push.sh: trains the embedding models and
fine-tunes ModernBERT on the private dataset, then exports ModernBERT to ONNX
so the backend can run it in Node. Everything is written to /kaggle/working,
which push.sh downloads when the run finishes.
"""
import glob
import os
import shutil
import subprocess
import sys

data = os.path.dirname(glob.glob("/kaggle/input/**/yc-companies-raw.json", recursive=True)[0])
code = "/kaggle/working/code"
runs = "/kaggle/working/runs"
os.makedirs(code, exist_ok=True)
for name in ("common.py", "train_embeddings.py", "train_modernbert.py"):
    shutil.copy(os.path.join(data, name), code)
env = {**os.environ, "LEADFLOW_DATA_DIR": data, "LEADFLOW_RUNS_DIR": runs, "TOKENIZERS_PARALLELISM": "false"}


def sh(cmd, check=True):
    print(f"\n$ {cmd}", flush=True)
    return subprocess.run(cmd, shell=True, cwd=code, env=env, check=check)


sh("nvidia-smi --query-gpu=name,memory.total --format=csv", check=False)
sh(f"{sys.executable} -m pip install -q -U 'transformers>=4.48' sentence-transformers")
sh(f"{sys.executable} -u train_embeddings.py small base")
sh(f"{sys.executable} -u train_modernbert.py")
# ONNX export for Node (onnxruntime); a failure here does not lose the training results.
sh(f"{sys.executable} -m pip install -q -U 'optimum[onnx]'", check=False)
sh(f"optimum-cli export onnx --model {runs}/modernbert/best --task text-classification {runs}/modernbert/onnx", check=False)
sh(f"ls -la {runs}/*", check=False)
