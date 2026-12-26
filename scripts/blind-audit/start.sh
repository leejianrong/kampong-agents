#!/usr/bin/env bash
# Start a blind UX audit session: a fresh blank workspace, the app, the browser driver, and the isolation lock.
# Usage: scripts/blind-audit/start.sh <run-dir>     Stop with: scripts/blind-audit/stop.sh <run-dir>
set -euo pipefail
cd "$(dirname "$0")/../.."
here="$PWD/scripts/blind-audit"
run="$(realpath -m "${1:?usage: start.sh <run-dir>}")"
mkdir -p "$run/workspace" "$run/report" "$run/shots"

app_port="$(node scripts/pick-port.mjs 4400)"
# An empty environment, as scripts/try.sh does, so the app proves it needs no keys.
env -i PATH="$PATH" HOME="$HOME" node packages/cli/dist/cli.js dev "$run/workspace" --port "$app_port" >"$run/app.log" 2>&1 &
echo $! >"$run/app.pid"
drv_port="$(node scripts/pick-port.mjs $((app_port + 1)))"
for _ in $(seq 40); do curl -sf "http://127.0.0.1:$app_port/" >/dev/null && break; sleep 0.5; done
node "$here/server.mjs" "http://127.0.0.1:$app_port/" "$run" "$drv_port" >"$run/driver.log" 2>&1 &
echo $! >"$run/driver.pid"
echo "$drv_port" >"$here/.port"
sleep 3

mkdir -p ~/.claude/hooks/state
printf '{"run_dir":"%s","drv":"%s"}\n' "$run" "$here/drv" >~/.claude/hooks/state/blind-audit.lock
echo "blind audit ready: app :$app_port, driver :$drv_port, run dir $run"
echo "auditor command: $here/drv"
