#!/usr/bin/env bash
# Apply the staged MTP / speculative settings to the Strata engine.
#
# STAGED, NOT APPLIED (owner, 2026-11-05: "stage, I will tell you when to restart").
# The engine reads its profile once at start, so this only takes effect on a restart.
#
#   ./apply-mtp-full.sh              # install + restart + wait for loaded
#   ./apply-mtp-full.sh --no-restart  # install the profile only
#
# What it changes, and why:
#   --mtp-q4 (head) removed   the draft head was 4-bit; full precision should recover draft
#                             acceptance (59% now, 70% on the old build). Costs VRAM — the engine
#                             will shrink the auto-sized expert cache if it needs the room.
#   --spec-min-p 0.5 -> 0.65  stop extending a verify window on weak drafts, so a step costs less
#                             when acceptance is middling.
#
# Undo: the live profile is copied to strata-iq3_xxs.json.bak-mtp<stamp> first.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
staged="$here/strata-iq3_xxs.json.mtp-full"
live="$root/strata-iq3_xxs.json"
stamp=$(date +%Y%m%d-%H%M%S)

[ -f "$staged" ] || { echo "staged profile missing: $staged" >&2; exit 1; }
python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$staged" \
    || { echo "staged profile is not valid JSON" >&2; exit 1; }

cp -a "$live" "$live.bak-mtp$stamp"
cp -a "$staged" "$live"
echo "installed full-precision-draft profile (backup: $live.bak-mtp$stamp)"

if [ "${1:-}" = "--no-restart" ]; then
    echo "profile installed only; restart strata-iq3s-server to load it"
    exit 0
fi

sudo systemctl restart strata-iq3s-server
for _ in $(seq 1 70); do
    if curl -sS -m 4 http://127.0.0.1:8080/health 2>/dev/null | grep -q '"loaded": *true'; then
        echo "engine loaded"
        break
    fi
    sleep 6
done

key=$(cat "$HOME/.config/opencode/strata.key")
curl -sS -m 15 -H "Authorization: Bearer $key" http://127.0.0.1:8080/metrics \
  | python3 -c '
import json, sys
d = json.load(sys.stdin); e = d.get("engine") or {}; h = d.get("hardware") or {}; t = d.get("totals") or {}
do, da = t.get("drafts_offered") or 0, t.get("drafts_accepted") or 0
print("expert cache: %s MiB / %s slots · VRAM %.1f/%.1f GiB · free %s MiB"
      % (e.get("expert_cache_mib"), e.get("expert_slots"),
         h.get("gpu_mem_used", 0) / 1073741824, h.get("gpu_mem_total", 0) / 1073741824,
         e.get("vram_free_mib")))
print("drafts so far: %s accepted of %s (%.0f%%) — judge this after real traffic, not now"
      % (da, do, 100 * da / do if do else 0))'
