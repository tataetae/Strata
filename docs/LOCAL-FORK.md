# Clara's local fork of Strata — what is OURS, and what breaks if it is lost

**Read this before pulling upstream.** This file lists every patch that is **ours** (not in
`origin/main` at the time of writing), what each one does, the measured effect, and what
breaks if an upstream merge drops it. The upstream tree is 6 000+ commits ahead of the
0.1.56 tree this box runs, so a `git pull` will happily overwrite the work below — the
list is here so that a merge can be checked against it.

*Written 2026-11-29, on `clara-ai-server` (4× RTX 3060, the engine at `/srv/inference`).*
*The full operational record is `docs/hermes/AGENTS.md`.*

---

## 1. Which tree produces what (this is the confusing part)

The live engine is **a mix of two checkouts**. Both live on this box, and both are pushed
to `github.com/tataetae/Strata`:

| tree on the box | branch on the fork | what it is |
|---|---|---|
| `/home/clara/local-inference/strata-0.1.56` | **`clara/nan-scope`** | **the engine's C++ source of record** (the 0.1.56 tree + our C++ patches). The live binary is built here: `make -C build-cuda strata`. |
| `/home/clara/local-inference/strata-src` | **`clara/hermes-state`** | **the serve layer** (Python), the profiles, the deployed binary (`engine/strata`), the Hermes tooling and this documentation. |
| — | `clara/prefill-main` | the **staged** port of upstream PR #269 (`--prefill-main`). **Not live** — it fails on this box (see §4). |
| — | `clara/engine-0.1.56` | the 0.1.56 base with the first round of our patches (before the crash fixes). Superseded by `clara/nan-scope`. |

The systemd unit runs the serve layer from `strata-src` and the binary it spawns is
`strata-src/engine/strata` — **a copy** of `strata-0.1.56/build-cuda/strata`. Deploying a
new build therefore means: build in `strata-0.1.56`, copy the binary into `strata-src/engine/`
(through a temp name + `mv`, the file is busy while the engine runs), then restart the unit.

---

## 2. The C++ patches (the engine binary) — branch `clara/nan-scope`

Each row: the commit, what it does, the measured effect, and **what breaks without it**.

| commit | what it is | measured | without it |
|---|---|---|---|
| `ffa80d7` (the 0.1.56 import) | the fork's local patches on 0.1.56: `STRATA_PARK_SWAP_GIB` (the park counts **free swap** as admission headroom), `STRATA_PW_WITH_BATCH=1`, `STRATA_IQ_MT_MIN=1`, the `STRATA_SPEC_ADAPT_*` knobs, the `--kv int8` K/V support, the `q8_1_finite` IQ clamps | the swap-backed parking is what lets the cache hold 30+ conversations on 88 GiB of RAM | the cache refuses to park ("skip parking: RAM floor") → every turn is a cold re-read (8–13 min for a 250k chat) |
| `74fd955f3` (also in this repo) | `STRATA_PARK_SWAP_GIB` in the serve tree — the same knob on the Python side | — | the same |
| `bb2d198` | **the wait after a tool call**: the prompt-progress chunks (the SSE `prompt_progress`), the queue view in the progress chunk, and the `PRE` control line + the conversation prefetch | the bot's wait notice went from "watchdog: 900 s" to a live read percentage + the queue depth | Hermes cannot tell "reading a 250k prompt" from "the endpoint died" — the 900 s stale watchdog killed **120 turns = 30 h** of wall time |
| `fad800d` + `310fab2` | the prefetch's answer goes to **stderr** (stdout is the engine's control channel) | — | the prefetch's answer corrupts the control stream |
| `456d2b9` | the prefetch matches on the **common prefix**, not an exact one | — | the hint carries 4 096 tokens and the parked entry's ids include the generated ones → an exact match never fires |
| `c9cfcd9` | the conversation cache keeps **both** copies of an appended conversation (`drop_superseded_keeping_richer`) | the park is no longer refused ("not parked before its overwrite") | the conversation's newer state is LOST → **a full re-read every turn** |
| `daf8e7d` | the parked snapshots ask for **TRANSPARENT** huge pages | the page-in is 2 MiB-granular | a 4 KiB-scattered page-in: 240–440 MB/s instead of the device's 1.1 GB/s |
| `2a9a870` | the parking partition is **huge-page backed**: the segments are their own 2 MiB-aligned anonymous mappings with `MADV_HUGEPAGE`, and the engine pins glibc's mmap threshold to 8 MiB | `MADV_HUGEPAGE` only works on a 2 MiB-**aligned** range: with `malloc` the address was unaligned, the madvise failed and the heap measured **0.3 %** huge pages; with the aligned mmap the same region measured **16 384 kB** | the swap-out/in moves 4 KiB units → a 213k-token conversation takes **26–31 s** to restore |
| `604fe2f` | **#879 scoped**: a *prompt-window* non-finite no longer wipes every parked conversation (it keeps the parked conversations and the idle slots' prefixes, and drops only the request's own state) | the guard used to drop the whole cache: **52 parked conversations (110 GiB) in one event**, 174 Hindsight API errors and 131 cancelled prompt legs overnight | one bad window empties the cache → every chat goes cold |
| `ad2d537` | the **staged device copy** must be complete before its buffer is unmapped (the `cudaDeviceSynchronize()` moved **inside** the copy loop) | — | **SIGSEGV** in `copy_to_slot`/`copy_from_slot` |
| `a85f8c1` | the **segment's capacity bookkeeping**: the growth may not outrun the mapping, and a fill never goes past it | — | **SIGSEGV** (a WRITE into an unmapped page) in `ConversationBuffer::resize_impl`'s memset |
| `45e7225` | the **checkpoint pool always takes the checkpoint** and drops its *own* oldest. Upstream still refuses it: `if (free_.size() < cap_) free_.push_back(...)` — the refused checkpoint's ~118 MB vectors stay in the caller's element and the caller's `erase` frees them **under a reader** | the pool was **permanently full** on this box (the cap is 2; `STRATA_CKPT_POOL_READY=4` raises it to 4) | **SIGSEGV** in `copy_checkpoints_beating` → `copy_beating` (upstream still has this bug) |
| `8ef43cc` | the **conversation cache gets a mutex** (`std::recursive_mutex mu_`; every method that touches `entries_`/`serials_`/`reuse_`/`bytes_` takes it — 33 call sites) | the class had **no lock at all** while the control thread prefetched and the read thread parked | a data race over the parked entries |
| `ec9f7c3` | the prefetch warms the pages with **`madvise(MADV_POPULATE_READ)`**, not a byte-touching loop | `madvise` returns an **error** for a range that is not mapped; a byte-touch of an unmapped page is a **SIGSEGV** | **SIGSEGV** in `ConversationCache::prefetch` (2026-11-29 06:32 and 06:57) — **superseded by `7efd440` below** |
| `1e07a80` | **the checkpoint pool's refill future is owned by ONE thread at a time** (`pool_refill_mu`) | the main thread's park and the **read thread's** park (the BYIELD gives way to a waiting request and parks from the read thread) both **assigned** the same `std::future` — and assigning a future **destroys** the old shared state, so the state was destroyed twice and the waiter inside it faulted in the futex wake | **SIGSEGV** in a mutex unlock, in the read thread, right after a give-way |
| `7efd440` | the prefetch touches **only mapped pages** (`range_is_mapped`, from `/proc/self/maps`) and touches them with a **plain read**, never with `madvise` | `madvise(MADV_POPULATE_READ)` **migrates** the page — and the CUDA driver may have it **pinned** for an in-flight copy, so the driver then writes into the old page | **SIGSEGV** inside `cuMemcpyAsync` (2026-11-29 08:04) |
| `080f1d7` | the **checkpoint chain is locked** (`chain_mu`) and a **yielded slot is claimed** (`BSlot::claimed`) | the chain is written by the main thread (the checkpoint save's `push_back`, which can reallocate it) and read by the read thread (the give-way copies it into the slot); and the give-way left the slot **free** (`active` stays false), so the main thread could admit another request into it | a read of a freed (unmapped) chain buffer; two threads writing one slot's chain |
| `cded68a` | the **park's chain copy** is under the chain's lock | the read thread erases a checkpoint when it is evicted (the eviction frees its ~118 MB — **unmapped**) while the main thread's park copies the chain | a copy of a freed checkpoint: a SIGSEGV |
| `34124f6` | the **admission's chain read** (`best = &checks[i]`) and its copy (`c = *best`) are under the chain's lock | the pointer into the chain dangled when the read thread erased a checkpoint in between | a copy of a freed checkpoint: a SIGSEGV |
| *(the fault handler)* | a **backtrace plus the operation and the mapping**: the handler prints what the engine was doing (`strata/core/crash_note.hpp`) and the mapping the fault address was in | it turned "a crash somewhere" into "the crash is in `cuMemcpyAsync` while the prefetch warmed the entry 0's K/V segment" | a crash is a guess without it |
| `5bad1ae` | **the stage threads' owner (`StageThreads ckpt_threads`) is declared BEFORE the mutexes they use** (`part_mu`, `part_at`) | the scope's exit destroys the later declaration first, so the mutex was destroyed **before** the threads were joined → a thread unlocked a destroyed mutex | **SIGSEGV** in a mutex unlock (2026-11-29 09:50) |
| `08642eb` | **`part_mu`, `part_at` and `chain_mu` are function-local STATICS** - they outlive every request | the prefill's stage tasks call the request's `on_stage_chunk` callback, which captures the request's mutex; a task from an EARLIER request can still be running and calls the PREVIOUS request's callback -> a mutex unlock in freed memory | **SIGSEGV** in a mutex unlock, in the read thread (2026-11-29 10:45) |
| *(the fault handler)* | the mapping dump reads the **whole** `/proc/self/maps` (64 KiB was not enough: the engine's maps are bigger, so the dump printed nothing) and prints the nearest mapping **below** the address when it is not mapped at all | it named the crash: "the fault address is NOT mapped; the nearest mapping below it: ... rw-p" - the object was freed | a crash is a guess without it |
| *(the serve layer)* | **`POST /v1/prefetch`** — render + tokenize a conversation's head and send the PRE hint, so a conversation can be warmed **without a request** | it is what makes a **session switch** fast: the page-in happens while the user reads | the switch's next turn is a 2–3 minute cold read |
| `2cabb64` + `6e373e0` + `be4b589` | the **PR #269 port** (`--prefill-main`: one GPU runs the whole prompt) + the PCIe-link ordering, gated on the flag so the decode's card order is untouched | upstream never merged it | **nothing — it is staged, not live** (§4) |

**The shared lesson:** a vector of ≥ 8 MiB is served by `mmap`, so **freeing one unmaps it**.
Every stale read *or write* of a freed big buffer is a **SIGSEGV**, not garbage. That is why
this engine only ever crashed on the **big** conversations (a 250k-token conversation's
checkpoint is ~118 MB) and never on the small ones.

**And the second lesson:** *a kernel call that cannot fault can still break a DMA.* The
CUDA driver pins the host pages of an in-flight copy; `madvise(MADV_POPULATE_READ)` migrates
the page, the driver's reference goes stale, and the engine dies inside `cuMemcpyAsync`.

**The rule this box learned the hard way:** *in C++, the scope's exit destroys the later
declaration first — so anything that JOINS a thread must be declared before everything that
thread touches.* It bit the checkpoint pool's refill future (`1e07a80`) and `part_mu` (`5bad1ae`).

**The give-way is OFF** (`STRATA_BATCH_YIELD_CHUNKS=0` in the live profile's `env` block): it was the
trigger of every crash — the only path where the **read thread** writes into a batch slot while
the **main thread** reads or writes the same slot. Its measured benefit was 2 give-ways per
session (48 s in total) against a crash that empties the RAM-only conversation cache.

**The proof that the loop is closed:** `/tmp/opencode/crashloop.sh` drives the exact crash
path (a 60 000-token read that parks, while three requests with the same prefix queue and make
the engine prefetch the parked conversation) and stops at the first new fatal signal.
**12 rounds, 72 requests: no crash.** The fatal signals stood at 21 and the engine's starts
at 241 for the whole run.

---

## 3. The Python patches (the serve layer) — branch `clara/hermes-state`

| commit | what it is | without it |
|---|---|---|
| `81a61102e` | `STRATA_PW_WITH_BATCH=1`: keeps `--pipeline-windows` for the solo path beside the batch slots | upstream PR #3095 (unmerged); without it the batch slots lose the pipelined window |
| `74fd955f3` | `STRATA_PARK_SWAP_GIB` on the Python side | see §2 |
| `bcca6a244` | the prompt-progress chunks, the queue view and the prefetch (the serve layer's half of `bb2d198`) | the wait notice and the estimate go away |
| `5057c66c1` | the **per-profile warm prefix**: the clamp proxy captures each profile's request head and replays it, so a new session of a profile reads its head **warm** | every new session of a profile re-reads the whole head (20–60 s each) |
| *(the fault handler)* | a **backtrace on a fatal signal** — the crash names its own site | a crash is a silent exit code and a guess |
| *(the health API)* | the health API serves the **last known activity, flagged `engine_restarting`**, with the live fields cleared and the engine-independent parts refreshed | the dashboard's inference panel is **blank** for the whole weight-loading window of every restart — an empty panel cannot be told apart from "the sample failed" |

---

## 4. The prefill work — yes, a lot of it (measured on this box)

The cold read is the felt latency (a 250k-token chat's 8–13 minute read). It is **DRAM-bound**
(the host does 34.9 GB/s at 2133 MT/s) and it is bounded by the expert cache's residency.
These are the levers, in the order they mattered:

| the lever | where it lives | measured | without it |
|---|---|---|---|
| **`--prefill auto`** (the chunk auto-sizer) | the profile's args | **232.5 → 545 tok/s** (+134 %). A leftover `--prefill 1024` in the profile had pinned the prompt chunk at 1 024 tokens for days | the read is **2.3× slower** — this was the single biggest prefill win on the box, and it was a stale flag, not a code change |
| **`--kv-resident 20480`** (the K/V streams to pinned RAM; the freed VRAM becomes expert slots) | the profile's args | expert slots **8 758 → 12 835** (+47 %), the prompt chunk 5 632 → 8 192, the hit rate 0.81–0.88 → **0.956**, the CPU expert time 5.0–5.5 → **2.54 ms**, the decode 40.9 → **60.6** aggregate, a fresh read 57–94 → **233 tok/s** median | the K/V ring eats the VRAM the expert cache wants |
| **`--adapt-async 1` + `STRATA_ADAPT_LAG=2`** | the profile's args + the drop-in | +3 % prefill. **And `--adapt-async 1` is a GUARD**: removing it re-enables `--pipeline-windows 2`, which costs 197 MiB of CUDA0 for a second verifier → the chunk collapses 6 400 → 2 048 → the prefill falls **545 → 245 tok/s** | a **2× prefill regression**, from a flag that looks inert |
| **`--adapt-min-gain 6`** | the profile's args | the adaptive tier's churn stops (96 → 0 swaps/window), the CPU expert time 5.8–8.0 → 5.0–5.5 ms, the window 29–33 → 26.6–27.4 ms | the tier thrashes |
| **`STRATA_SPEC_ADAPT_EVERY=1` + `STRATA_SPEC_ADAPT_WARM=160`** | `arena.conf` | the wall 323 → **316 s** and the decode becomes **even** across the streams (46.8/45.8/45.0 tok/s) instead of a long tail | a long tail: the first stream is much faster than the last |
| **`--prefill-pipe 1`** | the profile's args | the chunks are **pipelined across the four cards** (stage 0 reads chunk 3 while stage 1 reads chunk 2) | the stages wait for each other |
| **`gpu_unlock`** (the kernel module, not a repo change) | the system: `/etc/modprobe.d/`, the initramfs, the GRUB cmdline | **−41 % wall time**, the prefill +17 % — the dense path runs at the full BF16 rate | the dense path runs at half rate. **Never re-blacklist it** (it is measured, not theoretical) |
| **`--prefill-main` (upstream PR #269, ported)** | `clara/prefill-main` (staged) | upstream's own rig: +54 % prefill. **On this box it FAILS**: the main card's 5 GiB expert cache would have to host the prompt buffers for all 48 layers (~23 GiB on a 12 GiB card) → the chunk collapses to ~1 300 tokens → a **2× loss**. The engine exits with *"lending the prompt path its slots failed: prefill: relayout needs borrowed buffers and a chunk of at most 0"* | it is **not live**; the port stays staged for a bigger card |
| **the NVMe tier tuning** (`STRATA_SSD_GBPS=5.9`, `STRATA_IO_PREFETCH=1`, `STRATA_IO_PF_THREADS=12`, `STRATA_FILL_AHEAD=1024`, `STRATA_LOOKAHEAD_K=16`) | `arena.conf` | **no effect while the arena holds the experts in RAM** (the file tier never activates) | it matters the moment the tier activates (an eviction, a VRAM resize) |

**Rejected by measurement — do not retry:** `STRATA_SPLIT_MTP_BATCH=1` (−38 %), `--prefill-pipe 1`
*without* `--adapt-async` (−38 %), `STRATA_SPLIT_OWN=1` (−54 %), `STRATA_PF_FUSED=1` (inert: the
fused int8 prompt kernels are gated to 12.0-class cards with 80+ SMs; a 3060 has 28),
`--pipeline-windows 2` *without* `--adapt-async` (−55 %), 3–4 slots (the chunk collapses:
6 912 → 2 816), `--peer-device` (upstream: 0.77× prefill), `--split-skip-if-fits` (it needs the
experts to fit on one card).

---

## 5. The live shape (no code — the profile + the env)

`/home/clara/local-inference/strata-src/strata-iq4xs.json` + the systemd drop-ins
(`/etc/systemd/system/strata-iq3s-server.service.d/{arena,experiment,90-ckpt,90-sweep-parallel}.conf`).

* **the model** `UD-IQ4_XS`, 4× RTX 3060, `--max-context 524288` with YaRN 2×, `--kv k8v4`
  (the Thai text is unaffected by the K/V format — measured, 0 CJK, 0 U+FFFD, NFC-stable)
* **the slots** `--parallel 2 --batch-groups 2` (1 slot is serial and loses the short-first
  admission, the BYIELD and the priority gate's fairness; 3 slots at 512K context is
  **impossible** on this RAM: the arena pin hangs and PSI hits 63–80 %)
* **the cache** `--conversation-cache-mib 262144` (the byte budget must not bind: at 96 % of a
  64 GiB budget the next park would have **erased** a conversation), `--conversation-cache-slots 128`,
  `--conversation-cache-min-free-mib 0`
* **the env** `STRATA_PARK_SWAP_GIB=256`, `STRATA_CKPT_POOL=1`, `STRATA_CKPT_POOL_READY=4`,
  `STRATA_CKPT_THREADS=1`, `STRATA_CKPT_GATHER=1`, `STRATA_ARENA_PIN_GIB=70`,
  `STRATA_PIPED_MTP=4`, `STRATA_PIPED_CONCURRENT=2`, `STRATA_ADMIT_SHORT_FIRST=2048`,
  `STRATA_PIPED_READ_PIECE=6144`, `STRATA_PIPED_DECODE_MAX_MS=10000`,
  `STRATA_PIPED_DECODE_MIN_MS=3000`, `STRATA_IQ_MT_MIN=1`, `STRATA_SSD_GBPS=5.9`,
  `STRATA_IO_PREFETCH=1`, `STRATA_IO_PF_THREADS=12`, `STRATA_FILL_AHEAD=1024`,
  `STRATA_LOOKAHEAD_K=16`, `STRATA_DECODE_TIMING=1`, `STRATA_PW_WITH_BATCH=1`
* **the cgroup** `MemoryHigh=88 GiB` (the engine's floor is ≈70 GiB — never set it lower; at
  96 GiB the host is left with ~1 GiB), `MemoryMax=136 GiB`
* **the GPU order** `gpu [1,3,2,0]`, `gpu_roles {3:helper, 2:helper, 1:helper, 0:main}` — the
  fastest card **last** (the head and the MTP drafters live there). The engine's own `auto`
  split re-places the stages by free VRAM whatever order the cards are listed in, so the order
  measured no difference (all three orders gave the same 11 297 slots).

---

## 6. The checklist after an upstream pull

1. `git log --oneline origin/main..HEAD` in **both** trees — the count must not drop to 0.
2. The C++ tree: check that §2's commits are still reachable (`git log --oneline clara/nan-scope`).
   If an upstream merge dropped one, re-apply it — upstream's `CheckpointPool::give()` still
   refuses the overflow (a known crash), and upstream's conversation cache still has **no
   mutex** and no prefetch.
3. The serve tree: check §3's commits.
4. Rebuild: `make -C build-cuda strata -j$(nproc)` in `strata-0.1.56`, copy the binary into
   `strata-src/engine/` (temp name + `mv`), `sudo systemctl restart strata-iq3s-server`.
5. **The engine's stderr is block-buffered** — the newest log lines can sit in the buffer for
   minutes. Do not read a missing line as a missing event.
6. The health sheet: `bash /home/clara/logs/health_check.sh` (expect 22 pass / 0 warn / 0 fail).
7. The crash count: `grep -c "fatal signal" /home/clara/local-inference/strata-src/strata-iq4xs.log`
   — **it must not grow**. The overnight watch (`/home/clara/logs/strata-overnight-watch.md`)
   flags every restart and now carries the crash's own backtrace.
