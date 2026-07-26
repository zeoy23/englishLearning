#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$project_dir"

if [[ -f ".env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

if [[ ! -x ".venv/bin/python" ]]; then
  echo "尚未完成安装，请先执行 ./setup-ubuntu.sh"
  exit 1
fi

export HF_HOME="${HF_HOME:-$project_dir/.cache/huggingface}"
mkdir -p "$HF_HOME"

server_host="${TINGJIAN_HOST:-127.0.0.1}"
server_port="${TINGJIAN_PORT:-8765}"

if [[ -z "${TINGJIAN_PASSWORD:-}" ]]; then
  echo "警告：尚未配置 TINGJIAN_PASSWORD，网页只能显示配置提示。"
fi

echo "听见英语已启动：http://$server_host:$server_port"
echo "按 Ctrl+C 可停止。第一次转写会先下载本地模型。"
echo "模型缓存：$HF_HOME"
echo "业务数据：${TINGJIAN_DATA_DIR:-$project_dir/.data}"

exec .venv/bin/python -m uvicorn app:app --host "$server_host" --port "$server_port"
