#!/usr/bin/env bash
# Daily change check and, when the dashboard was refreshed, a full harvest of the NYC Foodscape
# Navigator. Driven by ~/Library/LaunchAgents/nyc.betanyc.foodscape-harvest.plist (ops/README.md).
# Same pattern as the BetaNYC workspace's scripts/mcp_refresh_local_cron.sh:
#   1. dated banner on stdout (the LaunchAgent appends it to ~/Library/Logs/betanyc-foodscape-harvest.log);
#   2. runs harvester/harvest.py into $FOODSCAPE_DATA_ROOT (default ~/Data/nyc-foodscape);
#      unchanged dashboard = 1 request and exit 0;
#   3. writes a one-line status, "YYYY-MM-DD HH:MM | <exit code> | <summary>", to
#      ~/Library/Logs/betanyc-foodscape-harvest.last;
#   4. best-effort POSTs the result to Home Assistant, URL read from
#      ~/.config/betanyc/foodscape-harvest-ha-webhook.url (FOODSCAPE_WEBHOOK_FILE overrides).
#      No file, an empty file, or HA down is logged, never fatal.
# Harvester exit codes: 0 done or unchanged, 3 schema drift (stopped), 4 blocked, 5 finished with failures.
set -u

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${FOODSCAPE_DATA_ROOT:-$HOME/Data/nyc-foodscape}"
STATE_FILE="${FOODSCAPE_STATE_FILE:-$HOME/Library/Logs/betanyc-foodscape-harvest.last}"
RUN_TS="$(date '+%Y-%m-%d %H:%M')"

echo ""
echo "=== run $RUN_TS ==="
echo "    repo: $REPO"
echo "    data: $ROOT"

OUT="$(python3 -I "$REPO/harvester/harvest.py" --out "$ROOT" 2>&1)"
RC=$?
echo "$OUT"

case "$RC" in
  0) if printf '%s' "$OUT" | grep -q '^unchanged since'; then SUMMARY="unchanged"
     else SUMMARY="$(printf '%s\n' "$OUT" | grep '^done:' | tail -1)"; fi ;;
  3) SUMMARY="SCHEMA DRIFT: stopped, see schema-drift.txt in today's run folder" ;;
  4) SUMMARY="BLOCKED: $(printf '%s\n' "$OUT" | grep '^STOP' | tail -1)" ;;
  5) SUMMARY="finished with failures: $(printf '%s\n' "$OUT" | grep '^done:' | tail -1)" ;;
  *) SUMMARY="ERROR: $(printf '%s\n' "$OUT" | tail -1)" ;;
esac

mkdir -p "$(dirname "$STATE_FILE")"
printf '%s | %s | %s\n' "$RUN_TS" "$RC" "$SUMMARY" > "$STATE_FILE"
echo "    state -> $STATE_FILE"

WEBHOOK_FILE="${FOODSCAPE_WEBHOOK_FILE:-$HOME/.config/betanyc/foodscape-harvest-ha-webhook.url}"
URL="$(tr -d '[:space:]' < "$WEBHOOK_FILE" 2>/dev/null || true)"
json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/\\t/g'; }
if [[ -z "$URL" ]]; then
  echo "    HA webhook: no URL in $WEBHOOK_FILE, skipped"
elif curl -fsS -m 10 --retry 3 --retry-delay 2 -o /dev/null -X POST \
       -H 'Content-Type: application/json' \
       -d "{\"date\":\"$RUN_TS\",\"rc\":$RC,\"summary\":\"$(json_escape "$SUMMARY")\",\"job\":\"foodscape-harvest\"}" \
       "$URL"; then
  echo "    HA webhook: POST ok"
else
  echo "    HA webhook: POST FAILED (HA down or wrong URL)"
fi

exit "$RC"
