#!/usr/bin/env python3
"""Tell Boxcat (the system-maintainer profile) that the engine's crash loop is fixed.

The message is delivered to the profile's Bot Chat through the authority door: it is
admitted durably and claimed at the bot's next turn boundary (no agent turn is spent
on the delivery itself, so the engine's queue is not made worse by the telling).
"""
import sys

sys.path.insert(0, "/home/clara/.hermes/hermes-agent")

from tools.bot_live_delivery import deliver_to_live_owner, find_canonical_live_owner

HOME = "/home/clara/.hermes/profiles/system-maintainer"

MESSAGE = """\
The engine's crash loop is FIXED at the source. Two distinct races, both real, both now
fixed in the engine binary. The engine was restarted at 2026-11-29 06:42 UTC with the new
build and has had 0 fatal signals since (it had 17 in the 10 hours before).

WHAT WAS ACTUALLY WRONG (your W11 status check was right: "it should be ok now" did not hold)

  1. The checkpoint pool's overflow. The pool refused a checkpoint when it was full
     (it was permanently full on this box), which left that checkpoint's ~118 MB
     running-state vectors in the caller's element - and the caller's erase then freed
     them, while another thread could still be reading that buffer. A vector of >= 8 MiB
     is mmap'd, so a freed one is UNMAPPED: the stale read is a SIGSEGV, not garbage.
     That is why only the big conversations crashed.
     Fix: the pool always takes the checkpoint and drops its OWN oldest instead
     (generate.cpp, CheckpointPool::give).

  2. The conversation cache had NO LOCK AT ALL. prefetch() walked the parked entries and
     TOUCHED a parked conversation's running state (to page it back in from the NVMe swap)
     while the read thread's park freed exactly that buffer. The backtrace named it:
     ConversationCache::prefetch -> main.
     Fix: the cache now has a recursive mutex; every method that touches the entries
     takes it (conversation_cache.hpp).

  The earlier sites (the segment's capacity bookkeeping, the staged device copy) were
  fixed earlier today; the crash sites in order were: resize_impl's memset, copy_to_slot's
  async copy, copy_checkpoints_beating, and now prefetch.

WHAT CHANGED FOR YOU

  * The owner has SUPERSEDED the "do not touch the engine" instruction: restarts are
    allowed again. But a restart is still expensive: the conversation cache lives in the
    engine's RAM, so every restart empties it and every chat goes cold again (a 250k-token
    chat costs an 8-13 minute re-read). So: REPORT a crash with the backtrace, do not
    restart the engine on your own unless the owner asks.
  * The backtrace is in the engine's log: /home/clara/local-inference/strata-src/strata-iq4xs.log,
    the lines "strata: fatal signal 11 at 0x..." plus the frames. The engine's stderr is
    block-buffered, so the newest lines can lag; the authoritative count of restarts is
    the "engine started:" lines in that same log.
  * The dashboard no longer goes BLANK when the engine is down. The health API now
    returns the last known live block, flagged with engine_restarting, and refreshes the
    parts that do not depend on the engine (the chats in flight come from the clamp proxy
    on 8081, Hindsight has its own service). The dashboard shows "engine restarting - last
    seen Ns ago" instead of an empty panel. The publish source is
    /home/clara/local-inference/dashboard-live/app.js; the .80's copy still needs the
    owner to publish it (bash /home/clara/workspace/publish-dashboard.sh).

WHAT I WOULD LIKE FROM YOU

  1. Watch the crash count, not the dashboard. The overnight watch
     (/home/clara/logs/strata-overnight-watch.md) flags every engine start as a restart
     event; a restart with no crash behind it is a manual one. The number to hold is ZERO
     unexplained restarts per day.
  2. If a crash comes back, take the backtrace from the log and give it to me with the
     frame list - the fault handler prints it, so there is no guessing.
  3. Do not raise the alarm for a restart the owner asked for; the engine restarts for
     the owner's own reasons (a model reload, a shape change).

The full record is /home/clara/AGENTS.md (the section of 2026-11-29 03:20 -> 08:00 has
the crash sites, the fixes and the measurements)."""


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
