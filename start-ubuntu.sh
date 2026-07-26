#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$project_dir"

if [[ ! -x ".venv/bin/python" ]]; then
  echo "尚未完成安装，请先执行 ./setup-ubuntu.sh"
  exit 1
fi

export HF_HOME="${HF_HOME:-$project_dir/.cache/huggingface}"
mkdir -p "$HF_HOME"

echo "听见英语已启动：http://127.0.0.1:8765"
echo "按 Ctrl+C 可停止。第一次转写会先下载本地模型。"
echo "模型缓存：$HF_HOME"

exec .venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8765
