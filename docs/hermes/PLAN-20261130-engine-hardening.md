# Engine hardening — staged plan (2026-11-30)

Owner: "continue planning 1 and 2. check and make sure then stage."
This is a **staged plan**, not a deployment. Nothing here is live except the "Already applied" block.

---

## Already applied today (live, with backups)

| change | file | backup | why |
|---|---|---|---|
| Prefetch gate: `PRE` only when `len(prompt) >= 8192` and the engine **cgroup** has ≥2048 MiB headroom (MemoryHigh − MemoryCurrent), else skipped; PSI `some avg10 > 25` also blocks | `strata-0.1.56/serve/server.py` (`prefetch_has_room`, `_send_prefetch`) | `/tmp/opencode/server.py.bak-*-prefetchgate` | a 40-token aux call was pulling a 54 k conversation's pages back in; and host `MemAvailable` is the wrong signal — at 04:52 the host showed 21.8 GiB while the engine had **376 MiB** under its high |
| `YIELDS_MAX = 0` (give-way off; `STRATA_YIELDS_MAX=2` restores) | same file, `StrataEngine.YIELDS_MAX` | same | a 54 379-token read was preempted at 12 288 and 6 144 tokens by 40-token probes; each preemption ended the client stream with no `finish_reason` → Hermes "Response remained truncated after 4 continuation attempts" |
| Conversation cache 128 slots/256 GiB → **10 slots / 16 GiB** | `strata-src/strata-iq4xs.json` | `*.bak-*-cachefit`, `*.bak-*-cachefit2` | snapshots measure **1.4–1.7 GB** each; 24 slots ≈ 35 GB against ~18 GB of headroom put the engine at 88.0 of 88 GiB with 376 MiB free (permanent reclaim → one-token generations) |
| `warm_profiles.py` retries a busy 503 (120 attempts / 90 min) and treats a refusal written into a stream as a retry | `~/.hermes/scripts/warm_profiles.py` | in place | it was losing 3 of 5 heads to the engine's own traffic, which kept the cache cold |
| `local_engine_state` falls back to the local engine key (`STRATA_API_KEY` → `~/.config/opencode/strata.key` first entry) and imports `os` (it was missing, so `engine_state()` raised and every wait notice fell back to "waiting on provider") | `hermes-agent/agent/local_engine_state.py` | `/tmp/opencode/les.bak-*` | this is why the chat showed "waiting on …" instead of the engine queue + ETA |

---

## Item 1 — the one-token / EOF symptom (plan)

**Symptom.** After a restart, most requests are served normally (55 828-token read, 914 tokens out), but others end with

```
strata serve: prompt 29147 tokens = 17408 reused + 11739 read in 38641 ms, 1 generated in 38 ms
```

and the SSE stream then closes with **no `finish_reason`**. Hermes reads that as truncation/empty and retries until the turn fails. It also reproduces on a plain `max_tokens: 65536` "write 1..2000" request, so it is not tool-call specific.

**What is already ruled out (measured):** memory pressure (PSI 0.00 when it happens), the NaN guard (0 non-finite since start), the give-way (now 0), engine death (0 fatal, uptime unbroken), and the client cancel (`(cancelled)` lines absent for those requests).

**Hypothesis ranking.**
1. **The serve layer's DONE/BDONE parsing ends the iterator early.** `_parse_done`/`_control` decide "done" from the control line; a `DONE` whose reason is not recognised (or a `BDONE` for a slot the reader no longer owns) would end the loop after the first token. Check `_parse_done` against the engine's actual line for a 1-token request.
2. **A slot hand-back.** With `--batch-groups 2`, a slot that finishes one window can be reassigned; if the serve layer's `slot_q` empties between the first token and the next window, `line is None` → `EngineDied`… which would log a crash, so unlikely, but the "quiet" path (`on_quiet`) may end the request silently.
3. **A thinking-budget STOP.** `thinking_budget` is 49 152 of a 65 536 cap; if the model opens with a long thinking block and the engine STOPs at the budget before any content, the request ends with 1 token. The engine's `/status` shows `thinking_budget` per request — correlate it with the failing ones.

**Instrumentation to stage (one line, no behaviour change).** In `serve/server.py`, where a request leaves `generate_batched`, log
`strata serve: request end reason=<done|badm|yield|cancel|error> finish=<finish_reason> generated=<n> prompt=<n> slot=<i>`
to stderr. That single line turns the symptom into a named reason on the next occurrence.

**Verification.** Run 20 concurrent 40-token probes against one long (≥50 k) request, then read the new line for every request that produced 1 token. If `reason=yield`, item 1 is already fixed by `YIELDS_MAX=0`; if `reason=done finish=None`, the engine genuinely ended without a finish reason and the serve layer must synthesise one (it already does for cut streams — the proxy sees `finish=False`).

**Effort.** Instrumentation 20 min; the fix depends on which reason shows up (2 h–1 day).

---

## Item 2 — durable conversation snapshots at the park/restore seam (plan)

**Why not the built-in path.** The reviewer assumed `/slots` save/restore could stage a snapshot. **Checked and it cannot:** `serve/server.py:4847` returns
`501 slot save/restore is not available with parallel requests ("parallel" / --batch)` — and we run `--parallel 2`. So the durable tier has to live in the **conversation cache's own park/restore**, not in `/slots`.

**Where the seam is.**
- `include/strata/core/conversation_cache.hpp` — `put()` (park), `best()` (match), `restore` path, `prefetch()`, and the slot-ceiling erase at `while (!entries_.empty() && (entries_.size() >= slots_ || bytes_ > budget_ - held - incoming))`.
- `src/program/generate.cpp` — `conversation_kv_save` / `copy_to_slot`, where the K/V blob is produced.

**Design (staged, not built).**
1. On park, after the in-RAM entry is complete, write the same bytes to
   `/srv/inference/snapshots/<sha1(prefix_ids)-first16>/<generation>.snap` through the engine's page-cache-safe writer: temp file → `fsync` → `rename` (atomic), plus a small `index.json` per conversation (`tokens`, `bytes`, `generation`, `sha256`, `created`).
2. Restore order: RAM entry → **disk snapshot** → re-read the prompt. The disk hit is a sequential 1.4–1.7 GB read at NVMe speed (measured 5.9 GB/s on this box) ≈ 0.3 s plus the existing copy into the slot (~3 s for 213 k tokens), versus **117 s** for a 55 k cold read.
3. Keep the last **two** generations per conversation and never delete the newest on a failed write; a corrupt/incomplete file is reported, not silently dropped.
4. Cap the tier by bytes (e.g. 100 GB of the 115 GB free on `/srv/inference`) and evict oldest-first, never the newest of the conversation currently open.

**Risks.** Disk-full (must fail closed to "no snapshot", never to "no conversation"); version skew after an engine update (the index carries the engine version + model hash, and a mismatch is ignored); a partial write losing the only copy (atomic rename + keep two generations).

**Verification.** Park a 200 k conversation, `systemctl restart strata-iq3s-server`, wait for load, reopen the chat: TTFT should be seconds, and the log should say
`conversation cache: restored N tokens (disk) in X ms`. Then repeat with the file deleted to prove the fallback still re-reads.

**Effort.** ~1 day of C++ in `conversation_cache.hpp` + a build (`make -C build-cuda strata`) + one owner-timed restart. The build tree is `/home/clara/local-inference/strata-0.1.56`, branch `clara/nan-scope`.

---

## Sequencing

1. Today, cheap: the item-1 instrumentation line (no restart needed to *write* it; it applies at the next engine start).
2. After the next restart: read the new `request end reason=` lines and close item 1.
3. Item 2 as its own branch (`clara/snapshots`) with the design above, built and A/B'd on a quiet box — the owner's rule stays: never erase a parked conversation, and a restore must never be slower than the re-read it replaces.

---

## CORRECTION (2026-11-30 05:35) — the live engine does NOT run the tree I patched

`systemctl show strata-iq3s-server` → `WorkingDirectory=/home/clara/local-inference/strata-src`,
`ExecStart=…/strata-src/.venv/bin/python strata.py serve --profile strata-iq4xs.json`.

So the serve layer the engine actually imports is **`local-inference/strata-src/serve/server.py`**, and the
one I edited today is **`local-inference/strata-0.1.56/serve/server.py`** (that tree is where the *C++*
binary is built). Everything below in "Already applied today" that touches `serve/server.py` is therefore
**staged, not live**, and the audit confirms it: the running engine still logs `gives way`
(3 since the 04:59 start) and still prefetches for short prompts.

Port needed (one command per change, all in `strata-src/serve/server.py`):

1. `YIELDS_MAX` → `max(0, int(os.environ.get("STRATA_YIELDS_MAX", "0") or 0))`
2. `PRE_MIN_TOKENS` + `prefetch_has_room()` (module level) and the two guards in `_send_prefetch`
3. the `ended_with_finish` flag + the "request ended WITHOUT a finish chunk" log line in `openai_chunks`

Then `sudo -n systemctl restart strata-iq3s-server` (owner-timed; the cache empties).

`docs/hermes/strata-iq4xs-3gpu-live.json` and the 0.1.56 profile are unaffected — only the Python serve
layer was mis-targeted.
