#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$project_dir"

if ! command -v python3 >/dev/null 2>&1; then
  echo "没有找到 Python 3，请先安装 Python 3.10 或更高版本。"
  exit 1
fi

python3 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/pip install -r requirements.txt

echo "安装完成。以后执行 ./start-ubuntu.sh 即可启动。"
