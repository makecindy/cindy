#!/usr/bin/env bash

set -e

kill_existing() {
  taskkill //F //FI "WINDOWTITLE eq *electron-forge*" 2>/dev/null || true
  taskkill //F //IM electron.exe 2>/dev/null || true

  local port="${PORT:-3333}"
  local pid
  pid=$(netstat -ano 2>/dev/null | grep ":${port} " | grep LISTENING | awk '{print $5}' | head -1)
  if [ -n "$pid" ] && [ "$pid" != "0" ]; then
    taskkill //F //PID "$pid" 2>/dev/null || true
  fi

  sleep 1
}

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Killing existing processes..."
kill_existing

echo "==> Starting server..."
pnpm --filter server dev &
SERVER_PID=$!

sleep 2

echo "==> Starting desktop..."
pnpm --filter desktop dev &
DESKTOP_PID=$!

echo ""
echo "==> Both running. Press Ctrl+C to stop all."
echo "    Server PID: $SERVER_PID"
echo "    Desktop PID: $DESKTOP_PID"

trap 'echo "==> Stopping..."; kill $SERVER_PID $DESKTOP_PID 2>/dev/null; exit 0' INT TERM

wait
