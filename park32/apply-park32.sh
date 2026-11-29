#!/usr/bin/env bash
# Apply the staged 32-slot conversation cache to the Strata engine.
#
# STAGED, NOT APPLIED (owner, 2026-11-03). The engine reads its profile once at start, so this
# only takes effect on a service restart. Run it when you are ready; it backs up the live profile,
# swaps in the staged one, restarts, and prints the resulting shape.
#
#   ./apply-park32.sh              # apply + restart
#   ./apply-park32.sh --no-restart # install the profile only (restart later by hand)
#
# Undo: the live profile is copied to strata-iq3_xxs.json.bak-park<stamp> first; copy it back and
# restart the same way.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
staged="$here/strata-iq3_xxs.json.park32"
live="$root/strata-iq3_xxs.json"
stamp=$(date +%Y%m%d-%H%M%S)

[ -f "$staged" ] || { echo "staged profile missing: $staged" >&2; exit 1; }
python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$staged" \
    || { echo "staged profile is not valid JSON" >&2; exit 1; }

cp -a "$live" "$live.bak-park$stamp"
cp -a "$staged" "$live"
echo "installed 32-slot profile (backup: $live.bak-park$stamp)"

if [ "${1:-}" = "--no-restart" ]; then
    echo "profile installed only; restart strata-iq3s-server to load it"
    exit 0
fi

sudo systemctl restart strata-iq3s-server
for _ in $(seq 1 80); do
    if curl -sS -m 4 http://127.0.0.1:8080/health 2>/dev/null | grep -q '"loaded": *true'; then
        echo "engine loaded"
        break
    fi
    sleep 6
done

curl -sS -m 15 -H "Authorization: Bearer $(cat "$HOME/.config/opencode/strata.key")" \
     http://127.0.0.1:8080/metrics \
  | python3 -c '
import json, sys
d = json.load(sys.stdin); c = d.get("conversation_cache") or {}
print("park cache: %s/%s slots, %.2f GiB held" % (c.get("parked"), c.get("slots"), (c.get("bytes") or 0) / 1073741824))'
echo "watch for 10 min: PSI memory full, engine VmSwap, decode tok/s"
