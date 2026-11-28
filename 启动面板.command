#!/bin/bash
# TickFlow 多市场量化工作台 —— 一键启动（macOS 双击运行）
# 行为：已在运行则直接打开浏览器；未运行则后台启动后端并等待就绪后打开浏览器。

set -u
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT=3018
URL="http://localhost:${PORT}"
LOG="$BASE_DIR/data/server.out"

mkdir -p "$BASE_DIR/data"

if lsof -nP -iTCP:${PORT} -sTCP:LISTEN >/dev/null 2>&1; then
  echo "服务已在运行：${URL}"
  open "$URL"
  exit 0
fi

echo "启动 TickFlow ..."
cd "$BASE_DIR/backend" || exit 1
nohup uv run --no-sync uvicorn app.main:app --host 0.0.0.0 --port ${PORT} >> "$LOG" 2>&1 &

for i in $(seq 1 40); do
  sleep 1
  if curl -s -o /dev/null "http://127.0.0.1:${PORT}/"; then
    echo "已就绪：${URL}"
    open "$URL"
    exit 0
  fi
done

echo "启动超时，请查看日志：$LOG"
read -r -p "按回车关闭窗口" _
exit 1
