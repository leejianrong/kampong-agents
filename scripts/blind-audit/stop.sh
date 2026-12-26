#!/usr/bin/env bash
# Stop what start.sh started (by pid) and lift the isolation lock.
run="$(realpath -m "${1:?usage: stop.sh <run-dir>}")"
rm -f ~/.claude/hooks/state/blind-audit.lock "$(dirname "$0")/.port"
for p in driver app; do [ -f "$run/$p.pid" ] && kill "$(cat "$run/$p.pid")" 2>/dev/null || true; done
echo "blind audit stopped"
