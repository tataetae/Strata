#!/usr/bin/env bash
# Apply the staged batch tuning to the Strata engine.
#
# STAGED, NOT APPLIED (owner, 2026-11-06: "stage 2 4 5", with no restart).
# The engine reads its profile once at start, so this only takes effect on a restart.
#
#   ./apply-batch-tuning.sh               # install + restart + wait for loaded
#   ./apply-batch-tuning.sh --no-restart  # install the profile only
#
# Changes, from the two-slot shape:
#   --batch-groups 1 -> 2   one slot per group, so the two slots pipeline instead of sharing one
#                           serial group. Only valid because 2 divides into 2; with three slots this
#                           silently collapsed to ONE group and halved throughput, so do not reuse
#                           this number when --parallel is odd.
#   --prompt-cache 6 -> 8   one more checkpoint per slot; helps revisits only, costs ~118 MB each.
#   --spec 6 -> 8           widest verify window the engine offers. NOTE: drafts_offered reads 0 in
#                           this shape (piped MTP is off), so expect no measurable effect — this is
#                           staged because the owner asked for it, not because it is expected to pay.
#
# Undo: the live profile is copied to strata-iq3_xxs.json.bak-batch<stamp> first.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
staged="$here/strata-iq3_xxs.json.batch-tuned"
live="$root/strata-iq3_xxs.json"
stamp=$(date +%Y%m%d-%H%M%S)

[ -f "$staged" ] || { echo "staged profile missing: $staged" >&2; exit 1; }
python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$staged" \
    || { echo "staged profile is not valid JSON" >&2; exit 1; }

cp -a "$live" "$live.bak-batch$stamp"
cp -a "$staged" "$live"
echo "installed batch-tuned profile (backup: $live.bak-batch$stamp)"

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
d = json.load(sys.stdin); e = d.get("engine") or {}; h = d.get("hardware") or {}
print("slots=%s groups=%s spec=%s prompt-cache=%s expert=%s MiB VRAM %.1f/%.1f GiB"
      % (e.get("batch_slots"), e.get("batch_groups"), e.get("spec"),
         e.get("prompt_cache"), e.get("expert_cache_mib"),
         h.get("gpu_mem_used", 0) / 1073741824, h.get("gpu_mem_total", 0) / 1073741824))'
echo "compare against the 34-39 tok/s median this shape had before the change"
