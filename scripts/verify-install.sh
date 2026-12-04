#!/usr/bin/env bash
# Checks a running Kampong install from the outside (KAM-320): the same view a customer and an uptime monitor have.
# It reads only: no account is created and nothing is written. For the full smoke flow (which signs up two test
# tenants, so use it on a fresh install only) set SMOKE=1.
#
#   scripts/verify-install.sh https://kampong.abangai.dev
#   SMOKE=1 scripts/verify-install.sh https://kampong.example.com
#
# Exits non-zero on the first failed check. WARN lines are things to look at, not failures.
set -uo pipefail
cd "$(dirname "$0")/.."

BASE="${1:-${BASE_URL:-}}"
[ -n "$BASE" ] || { echo "usage: scripts/verify-install.sh https://your-host" >&2; exit 2; }
BASE="${BASE%/}"
fail=0
ok() { printf 'ok    %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; fail=1; }
warn() { printf 'WARN  %s\n' "$*"; }

body="$(mktemp)"; trap 'rm -f "$body"' EXIT
code() { curl -sS -o "$body" -w '%{http_code}' --max-time 15 "$@" 2>/dev/null || echo 000; }

case "$BASE" in
  https://*) ok "address is https" ;;
  *) warn "address is not https: a public install must be" ;;
esac

c="$(code "$BASE/healthz")"
if [ "$c" = 200 ] && grep -q '"status":"ok"' "$body"; then ok "/healthz answers"; else bad "/healthz: HTTP $c"; fi

# The preview label is what makes the service honest about having no SLA (ADR-0066).
if grep -q '"previewNotice"' "$body"; then ok "the preview notice is set: $(sed -n 's/.*"previewNotice":"\([^"]*\)".*/\1/p' "$body")"
else bad "no previewNotice on /healthz (set previewNotice in the values file)"; fi

c="$(code "$BASE/readyz")"
if [ "$c" = 200 ]; then ok "/readyz answers: the database is reachable"; else bad "/readyz: HTTP $c (503 means the database is down)"; fi

c="$(code "$BASE/")"
if [ "$c" = 200 ] && grep -qi '<html' "$body"; then ok "the app is served at /"; else bad "/: HTTP $c, expected the app"; fi

c="$(code "$BASE/.well-known/security.txt")"
if [ "$c" = 200 ]; then ok "security.txt is served"; else warn "security.txt: HTTP $c (set security.contact in the values file)"; fi

# Not signed in: an API route must refuse, not answer.
c="$(code "$BASE/api/specs")"
case "$c" in 401|403) ok "an API route refuses an anonymous caller (HTTP $c)" ;; *) bad "/api/specs answered HTTP $c to an anonymous caller" ;; esac

# The webhook address must be built from the public origin, not a cluster-internal one.
c="$(code -X POST -H 'content-type: application/json' -d '{}' "$BASE/hooks/w/00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000")"
case "$c" in 404|401|403) ok "an unknown webhook address is refused (HTTP $c)" ;; *) warn "unknown webhook returned HTTP $c" ;; esac

if [ "${SMOKE:-0}" = 1 ]; then
  echo "running the smoke flow (creates two test tenants)"
  BASE_URL="$BASE" node e2e/hosted-smoke/smoke.mjs || fail=1
fi

[ "$fail" = 0 ] && echo "verify-install: passed" || { echo "verify-install: FAILED" >&2; exit 1; }
