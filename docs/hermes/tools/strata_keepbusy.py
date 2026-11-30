#!/usr/bin/env python3
"""Keep the local engine usefully busy in the background, without ever competing with the owner.

Owner (2026-11-29): "please try to make it busy (maybe some hindsight operations) tonight ...
I don't want surprise bug on production."

So this does the one kind of background work that is both useful and *safe* here: it puts the day's
durable findings into the Hindsight bank, ONE memory at a time, and only when the engine has been
genuinely idle for two consecutive samples.  Hindsight's LLM traffic goes through the priority gate
(:8082), which itself holds Hindsight back while any chat request is in flight - two independent
gates, so a chat turn never waits behind this.

It never touches the engine's config, never restarts anything, never runs an agent turn.

Run from a user timer every 20 minutes; it no-ops outside the overnight window and when the engine
is busy.  State (which memory is next) lives in keptbusy_state.json, so a restart never repeats one.
"""
from __future__ import annotations

import json
import os
import time
import urllib.request

MEMORIES = "/home/clara/.hermes/state/keepbusy_memories.json"
STATE = "/home/clara/.hermes/state/keepbusy_state.json"
LOG = "/home/clara/logs/strata-keepbusy.jsonl"
QUEUE = "http://127.0.0.1:8081/queue"
RETAIN = "http://127.0.0.1:8888/v1/default/banks/hermes/memories"
RECOVER = "http://127.0.0.1:8888/v1/default/banks/hermes/consolidation/recover"
STATS = "http://127.0.0.1:8888/v1/default/banks/hermes/stats"

# The overnight window, in UTC.  Production starts 23:00 UTC (06:00 Bangkok) and runs to about
# 15:00 UTC; this stops well before it so nothing new is queued when the owner arrives.
WINDOW_START_HOUR = 14.75      # 14:45 UTC
WINDOW_END_HOUR = 22.5         # 22:30 UTC


def _get(url: str, timeout: float = 8.0):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except Exception:
        return None


def _log(rec: dict) -> None:
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, "a") as f:
        f.write(json.dumps(rec) + "\n")
    print(json.dumps(rec))


def _idle() -> bool:
    """The engine counts as idle only when NOTHING is in flight and no slot is busy."""
    a = _get(QUEUE)
    if not a:
        return False
    e = a.get("engine") or {}
    if (a.get("in_flight") or 0) > 0 or (e.get("busy_slots") or 0) > 0:
        return False
    time.sleep(20)
    b = _get(QUEUE)
    if not b:
        return False
    e2 = b.get("engine") or {}
    return (b.get("in_flight") or 0) == 0 and (e2.get("busy_slots") or 0) == 0


def main() -> int:
    now = time.gmtime()
    hour = now.tm_hour + now.tm_min / 60.0
    if not (WINDOW_START_HOUR <= hour <= WINDOW_END_HOUR):
        return 0

    try:
        memories = json.load(open(MEMORIES))
    except Exception:
        return 0
    try:
        st = json.load(open(STATE))
    except Exception:
        st = {"next": 0, "done": 0, "failed": 0}
    nxt = int(st.get("next", 0))
    if nxt >= len(memories):
        return 0  # everything is in the bank

    stats = _get(STATS) or {}
    if (stats.get("pending_operations") or 0) > 0:
        _log({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", now), "skip": "hindsight has a pending operation"})
        return 0

    # One-time: the bank carries failed consolidations from the era when the proxy relayed the
    # engine's transient 503s and the extractor returned empty content.  Re-queue them once, while
    # the engine is idle; the worker drains them through the priority gate like any other Hindsight
    # traffic, so a chat turn never waits behind them.
    if not st.get("recovered") and (stats.get("failed_consolidation") or 0) > 0:
        if not _idle():
            _log({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", now), "skip": "engine not idle (recover pending)"})
            return 0
        ok, note = False, ""
        try:
            req = urllib.request.Request(RECOVER, data=b"{}",
                                        headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=180) as r:
                ok = r.status < 400
                note = r.read().decode()[:200]
        except Exception as exc:
            note = "%s: %s" % (type(exc).__name__, exc)
        st["recovered"] = True
        json.dump(st, open(STATE, "w"), indent=1)
        _log({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", now), "recover": ok, "note": note[:200],
              "failed_before": stats.get("failed_consolidation")})
        return 0

    if not _idle():
        _log({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", now), "skip": "engine not idle"})
        return 0

    text = memories[nxt]
    body = json.dumps({"items": [{"content": text}]}).encode()
    req = urllib.request.Request(RETAIN, data=body, headers={"Content-Type": "application/json"}, method="POST")
    t0 = time.time()
    ok, note = False, ""
    try:
        with urllib.request.urlopen(req, timeout=1500) as r:
            payload = r.read().decode()[:300]
            ok = r.status < 400
            note = payload
    except Exception as exc:  # a slow retain is not a failure of the memory, but do not skip past it blindly
        note = "%s: %s" % (type(exc).__name__, exc)
    took = round(time.time() - t0, 1)

    if ok:
        st["next"] = nxt + 1
        st["done"] = int(st.get("done", 0)) + 1
    else:
        st["failed"] = int(st.get("failed", 0)) + 1
        # three strikes on the same memory: move on, the bank is not the place for it tonight
        if int(st["failed"]) % 3 == 0:
            st["next"] = nxt + 1
    st["last_ts"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    st["last_seconds"] = took
    json.dump(st, open(STATE, "w"), indent=1)

    _log({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", now), "index": nxt, "ok": ok,
          "seconds": took, "chars": len(text), "note": note[:200]})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
