#!/usr/bin/env bash
# start pnpm dev (backend --watch + frontend vite) in background, logs to logs/dev.log
cd "$(dirname "$0")/.."
mkdir -p logs
echo "[DEV START] launching pnpm dev..."
if ! command -v pnpm >/dev/null 2>&1; then echo "[DEV START] ERROR: pnpm not found"; exit 1; fi
# kill previous if any
bash "$(dirname "$0")/stop_dev.sh" >/dev/null 2>&1 || true
# Use stdbuf for line-buffered logs so background console output appears immediately in logs
if command -v stdbuf >/dev/null 2>&1; then
  nohup stdbuf -oL -eL pnpm dev > logs/dev.log 2> logs/dev.err.log &
else
  nohup pnpm dev > logs/dev.log 2> logs/dev.err.log &
fi
PID=$!
echo $PID > logs/dev.pid
# Ensure log file is created and has content
sleep 0.5
echo "[DEV START] pid $PID logs: logs/dev.log / logs/dev.err.log / pid logs/dev.pid (unbuffered)"
# Check the .env PORT only - 5002 may be another (portable) instance, not this dev server.
ENV_PORT=$(sed -n 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*//p' .env 2>/dev/null | tail -1 | tr -d '\r"')
PORT_VALUE=${ENV_PORT:-5001}
for i in {1..90}; do
  sleep 1
  if curl -sf -m 3 "http://127.0.0.1:${PORT_VALUE}/api/health" >/dev/null 2>&1; then
    echo "[DEV START] backend healthy - http://127.0.0.1:${PORT_VALUE}"
    FRONT_OK=0
    for j in {1..60}; do
      if curl -sf -m 2 "http://127.0.0.1:5173/" >/dev/null 2>&1; then FRONT_OK=1; break; fi
      sleep 1
    done
    if [ "$FRONT_OK" = 1 ]; then
      echo "[DEV START] frontend ready - http://127.0.0.1:5173"
    else
      echo "[DEV START] frontend (5173) not ready yet - check logs/dev.log"
    fi
    echo "[DEV START] ports: webui=http://127.0.0.1:${PORT_VALUE} frontend=http://127.0.0.1:5173" >> logs/dev.log
    echo "[DEV START] ports: webui http://127.0.0.1:${PORT_VALUE} / frontend http://127.0.0.1:5173"
    exit 0
  fi
done
echo "[DEV START] backend NOT healthy on http://127.0.0.1:${PORT_VALUE} - check logs/dev.log"
echo "[DEV START] NOTE: http://127.0.0.1:5002 may be another running instance (portable), not this dev server."
