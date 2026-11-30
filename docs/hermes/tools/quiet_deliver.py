#!/usr/bin/env python3
"""Deliver one message to a Hermes bot chat, but only once the local engine is genuinely quiet.

Why: the owner asked for the p14 / ISPSoft handover to be nudged when the engine is quiet.  Handing
a bot a message starts an agent turn, which is a 55-90 k-token prompt on a 2-slot engine - so the
nudge must wait until nothing else is in flight, otherwise it queues behind live work and makes the
very latency it was meant to avoid.

Quiet = two consecutive /queue samples 45 s apart with in_flight <= 1 and no busy slot.  It gives up
after --max-wait minutes and reports that it did not send, rather than dumping the message onto a
saturated box.

usage: quiet_deliver.py --profile root --message-file /tmp/opencode/note.txt [--max-wait 240]
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request

sys.path.insert(0, "/home/clara/.hermes/hermes-agent")
QUEUE = "http://127.0.0.1:8081/queue"


def _quiet() -> bool:
    try:
        with urllib.request.urlopen(QUEUE, timeout=6) as r:
            d = json.loads(r.read().decode())
    except Exception:
        return False
    eng = d.get("engine") or {}
    return (d.get("in_flight") or 0) <= 1 and (eng.get("busy_slots") or 0) == 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", default="root")
    ap.add_argument("--message-file", required=True)
    ap.add_argument("--max-wait", type=int, default=240, help="minutes")
    args = ap.parse_args()

    text = open(args.message_file).read().strip()
    home = "/home/clara/.hermes" if args.profile in ("root", "") else \
        "/home/clara/.hermes/profiles/%s" % args.profile
    deadline = time.time() + args.max_wait * 60

    from tools.bot_live_delivery import deliver_to_live_owner, find_canonical_live_owner

    while time.time() < deadline:
        if _quiet():
            time.sleep(45)
            if _quiet():
                owner = find_canonical_live_owner(home)
                if not owner:
                    print(json.dumps({"sent": False, "reason": "no live owner session"}))
                    return 1
                r = deliver_to_live_owner(home, owner, text,
                                          author={"name": "opencode-supervisor", "kind": "agent"})
                print(json.dumps({"sent": True, "status": (r or {}).get("status"),
                                  "session": (r or {}).get("session_id"),
                                  "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}))
                return 0
        time.sleep(30)

    print(json.dumps({"sent": False, "reason": "engine never went quiet within %d min" % args.max_wait,
                      "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
