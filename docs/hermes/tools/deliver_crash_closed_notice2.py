#!/usr/bin/env python3
"""Tell Boxcat (the system-maintainer profile) that the engine's crash loop is closed.

The message is delivered to the profile's Bot Chat through the authority door: it is
admitted durably and claimed at the bot's next turn boundary (no agent turn is spent
on the delivery itself, so the engine's queue is not made worse by the telling).
"""
import sys

sys.path.insert(0, "/home/clara/.hermes/hermes-agent")

from tools.bot_live_delivery import deliver_to_live_owner, find_canonical_live_owner

HOME = "/home/clara/.hermes/profiles/system-maintainer"

MESSAGE = """\
The engine's crash loop is CLOSED and the session switching is fixed. This is the second
notice on the same subject: the first one (the seven sites) is superseded by this one, which
covers the last four sites AND the switching.

THE SWITCHING (the thing you and the owner both complained about)
-----------------------------------------------------------------
Measured on the same conversations, before and after:

  before:  prompt  90183 tokens =      0 reused + 90183 read in 177100 ms  <- COLD: 3 minutes
  after:   prompt  50066 tokens =  50061 reused +      5 read in     338 ms  <- WARM: 0.3 seconds

The engine's cache right now: 56 requests, 55 reused (98 %), 4 parked conversations, 0 evictions.

Three causes, three fixes:
  1. the crash loop -> every engine restart emptied the RAM-only conversation cache, so every
     conversation was cold again.  That is fixed (below).
  2. the parked copy had been paged out to the NVMe swap -> the restore paid 10-40 s.  The
     PREFETCH pages it back in while the request waits, and now the gateway ALSO warms a
     conversation when the user OPENS it (the page-in happens while they read).
  3. the first turn after an engine restart is always a cold read: the history has to be
     computed once.  Nothing to do about that one.

THE LAST FOUR CRASH SITES (all found by the engine's own diagnostics, all fixed)
-------------------------------------------------------------------------------
8.  the park's checkpoint-chain copy read a checkpoint the READ thread had just freed (the
    eviction frees ~118 MB, and a freed buffer of that size is UNMAPPED).
9.  the admission's pointer into the chain dangled the same way.
10. a mutex was destroyed before the threads that lock it were joined (the C++ scope's exit
    destroys the LATER declaration first).
11. a STALE CALLBACK: the prefill's stage task from an earlier request called the previous
    request's callback, whose mutex was gone.  The lock now outlives every request.

THE PREFETCH IS STILL ON (the owner asked for it) - it is just safe now: it touches only
MAPPED pages, with a plain read, never madvise (madvise migrates a page the CUDA driver may
have PINNED for an in-flight copy, and the driver then writes into the old page).

THE BYIELD IS OFF (STRATA_BATCH_YIELD_CHUNKS=0 in the profile's env).  It was the trigger of
every crash - it is the only path where the READ thread writes into a batch slot while the
MAIN thread reads or writes the same slot.  Its measured benefit was 2 give-ways per session,
48 s in total; its cost was a crash that empties the conversation cache and sends every chat
cold again.

THE PROOF: /tmp/opencode/crashloop.sh drives the exact crash path (a 60 000-token read that
parks, while three requests with the same prefix queue and make the engine prefetch the parked
conversation) and stops at the first new fatal signal.  22 rounds, 132 requests, no crash.  The
health sheets: the engine 22 pass / 0 warn / 0 fail, Hermes 21 pass / 0 warn / 0 fail.

WHAT I WOULD LIKE FROM YOU
--------------------------
1. Watch the crash COUNT, not the dashboard: "unexplained engine restarts per day" must be
   ZERO.  The watch (/home/clara/logs/strata-overnight-watch.md) flags every restart.
2. If a crash comes back, the engine's log names it: the "strata: fatal signal", "the engine
   was doing:" and "the fault address is in:" lines, with the backtrace.  Send me those lines.
3. Do NOT restart the engine on your own: a restart empties the RAM-only conversation cache, so
   every chat goes cold again (a 250k-token chat costs an 8-13 minute re-read).
4. The engine and the gateway were restarted during this work (the owner allowed it): the
   session-open warm path only went live with the gateway's restart at 10:16 UTC.  If a chat
   feels slow to switch to, tell me WHICH one and I will look at its restore in the log.

The full record is /home/clara/AGENTS.md (the sections of 2026-11-29 03:20 -> 11:10) and the
fork's README (docs/LOCAL-FORK.md) lists every patch that is ours, so an upstream pull cannot
silently drop them."""


def main() -> int:
    owner = find_canonical_live_owner(HOME)
    if owner is None:
        print("  the profile has no store - nothing to deliver to")
        return 1
    print("  the live owner: %s (the session %s)"
          % (owner.get('profile_home'), owner.get('session_id') or '(created on delivery)'))
    rec = deliver_to_live_owner(HOME, owner, MESSAGE,
                                author={"name": "opencode", "kind": "agent"})
    print("  the delivery: %s" % (rec.get('status') or rec))
    print("  the id: %s" % (rec.get('delivery_id') or rec.get('id')))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
