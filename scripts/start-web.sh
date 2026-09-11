#!/usr/bin/env bash
# Start the DSH Web profile (with the federated Harness plugin installed) and
# print the authenticated entry URL.
#
# Usage:
#   scripts/start-web.sh                      # foreground, port 3080
#   scripts/start-web.sh --background         # detached, logs to .tmp/
#   scripts/start-web.sh --port 3081          # another port
#   scripts/start-web.sh --host 0.0.0.0       # reachable from the LAN
#   scripts/start-web.sh --open               # let dsh open the browser
#
# Environment:
#   DSH_REPO_ROOT  repository root override (defaults to this script's repo)
#   DSH_HOME       passed through when set; unset uses ~/.dsh
set -euo pipefail

REPO_ROOT="${DSH_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
PORT=3080
HOST=""
BACKGROUND=0
OPEN=0

usage() {
  sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      PORT="${2:?--port needs a value}"
      shift 2
      ;;
    --host)
      HOST="${2:?--host needs a value}"
      shift 2
      ;;
    --background|-b)
      BACKGROUND=1
      shift
      ;;
    --open)
      OPEN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "start-web.sh: unknown option $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

cd "$REPO_ROOT"

if [ ! -f apps/cli/lib/bin.js ]; then
  echo "start-web.sh: apps/cli/lib/bin.js is missing — run 'pnpm run build' first" >&2
  exit 1
fi

if [ ! -f plugins/federated-harness/lib/index.js ] || [ ! -f plugins/federated-harness/lib/client.js ]; then
  echo "start-web.sh: the federated Harness plugin is not built — run 'node scripts/build.mjs' in plugins/federated-harness" >&2
  exit 1
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "start-web.sh: port $PORT is already in use:" >&2
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >&2
  echo "stop that process (kill <pid>) or pass --port <other>" >&2
  exit 1
fi

ARGS=(web --port "$PORT")
[ -n "$HOST" ] && ARGS+=(--host "$HOST")
[ "$OPEN" = "0" ] && ARGS+=(--no-open)

# DSH_HOME is intentionally left unset by default so the launcher uses ~/.dsh,
# which is where the federated Harness plugin and the user's models live.
if [ "$BACKGROUND" = "0" ]; then
  exec env -u DSH_HOME node apps/cli/lib/bin.js "${ARGS[@]}"
fi

LOG_DIR="$REPO_ROOT/.tmp"
LOG="$LOG_DIR/dsh-web-$PORT.log"
mkdir -p "$LOG_DIR"

env -u DSH_HOME nohup node apps/cli/lib/bin.js "${ARGS[@]}" >"$LOG" 2>&1 &
PID=$!
# Detach from this shell's job table so closing the terminal does not take the
# server down; nohup already ignores SIGHUP, and disown covers job-control
# shells that would otherwise report the exit.
disown "$PID" 2>/dev/null || true

URL=""
for _ in $(seq 1 60); do
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "start-web.sh: dsh exited during startup; last log lines:" >&2
    tail -n 20 "$LOG" >&2
    exit 1
  fi
  URL=$(grep -oE 'http://[0-9.]+:[0-9]+/\?token=[A-Za-z0-9_-]+' "$LOG" 2>/dev/null | head -1 || true)
  [ -n "$URL" ] && break
  sleep 1
done

if [ -z "$URL" ]; then
  echo "start-web.sh: dsh is running (pid $PID) but no URL appeared in 60s; see $LOG" >&2
  exit 1
fi

# The printed host can be 0.0.0.0 when --host was used; loopback always works.
BROWSER_URL="${URL/0.0.0.0/127.0.0.1}"
echo "dsh web (pid $PID) listening on port $PORT"
echo "log: $LOG"
echo "stop: kill $PID"
echo
echo "$BROWSER_URL"
