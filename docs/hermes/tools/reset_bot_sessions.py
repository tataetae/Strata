#!/usr/bin/env python3
"""One-off: strip the poisoned history and give every bot a fresh conversation.

Owner (2026-11-30): "clean all stale conversation. reset all bots poisoned conversations."

What it does, per profile (root + every profile with a state.db):

1. Deactivates the Hermes-authored failure-artifact assistant rows ("Your request was not
   processed", "This turn did not complete", "…delivery was interrupted").  They are display-only
   rows, but they are also what the model echoes back when the history is long.
2. Renames + archives the active ``Bot Chat`` so the title is free and the *next* delivery creates a
   fresh session (``/new`` is refused on a bot chat — this is the supported equivalent).
3. Drops ``compression_locks`` / ``session_turn_leases`` rows that are expired or whose holder pid
   is gone (a dead pid blocks every later compaction with ``lock_skipped``).

Backups are taken first (``*.bak-<stamp>-botreset3`` beside each db).  Dry run with ``--dry-run``.
"""
from __future__ import annotations

import argparse
import glob
import os
import re
import shutil
import sqlite3
import time

HOME = "/home/clara/.hermes"
ARTIFACTS = (
    "Your request was not processed%",
    "This turn did not complete%",
    "An automated delivery was interrupted%",
    "%delivery was interrupted%",
)


def homes() -> list[tuple[str, str]]:
    out = [(HOME, "root")]
    for p in sorted(glob.glob(os.path.join(HOME, "profiles", "*"))):
        if os.path.exists(os.path.join(p, "state.db")):
            out.append((p, os.path.basename(p)))
    return out


def holder_pid(holder: str) -> int | None:
    m = re.search(r"pid=(\d+)", holder or "")
    return int(m.group(1)) if m else None


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    totals = {"artifacts": 0, "botchats": 0, "locks": 0}

    for home, prof in homes():
        db = os.path.join(home, "state.db")
        if not args.dry_run:
            shutil.copy2(db, db + ".bak-%s-botreset3" % stamp)
        c = sqlite3.connect(db)
        art = 0
        for pat in ARTIFACTS:
            art += c.execute("UPDATE messages SET active=0, compacted=1 "
                             "WHERE active=1 AND role='assistant' AND content LIKE ?", (pat,)).rowcount
        bot = c.execute("UPDATE sessions SET archived=1, end_reason='new', ended_at=?, title=? "
                        "WHERE lower(title)='bot chat' AND archived=0",
                        (time.time(), "Bot Chat (reset %s)" % stamp)).rowcount
        locks = 0
        for table, key in (("compression_locks", "session_id"), ("session_turn_leases", "conversation_id")):
            try:
                rows = c.execute("SELECT %s, holder, expires_at FROM %s" % (key, table)).fetchall()
            except sqlite3.Error:
                continue
            for row_key, holder, expires_at in rows:
                pid = holder_pid(holder)
                expired = False
                try:
                    expired = float(expires_at or 0) < time.time()
                except (TypeError, ValueError):
                    expired = True
                if expired or (pid is not None and not alive(pid)):
                    locks += c.execute("DELETE FROM %s WHERE %s=?" % (table, key), (row_key,)).rowcount
        if args.dry_run:
            c.rollback()
        else:
            c.commit()
        c.close()
        totals["artifacts"] += art
        totals["botchats"] += bot
        totals["locks"] += locks
        if art or bot or locks:
            print("  %-20s artifacts=%-3d botchat=%-2d stale_locks=%d" % (prof, art, bot, locks))

    print("  TOTAL artifacts=%d botchats=%d stale_locks=%d%s"
          % (totals["artifacts"], totals["botchats"], totals["locks"],
             "  (DRY RUN)" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
