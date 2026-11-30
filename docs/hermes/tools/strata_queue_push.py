#!/usr/bin/env python3
"""Push the engine queue view to the owner's phone/desktop via the hermex-push relay.

The dashboard shows it; this sends the same thing to the device. It pushes only when
the set of in-flight chats changes materially, and never more often than every
PUSH_MIN_INTERVAL_S, so the phone is not spammed by a busy box.

The hermex-push plugin owns the relay, the install key and the sealed payload; this
only builds a "reply" banner from the queue view. If the plugin or the relay is not
there, this stays quiet.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.request

HERMES_ROOT = os.environ.get("HERMES_HOME", "/home/clara/.hermes")
PLUGIN_DIR = os.path.join(HERMES_ROOT, "plugins", "hermex-push")
QUEUE_URL = os.environ.get("STRATA_QUEUE_VIEW_URL", "http://127.0.0.1:8081/queue")
POLL_S = float(os.environ.get("QUEUE_PUSH_POLL_S", "15"))
PUSH_MIN_INTERVAL_S = float(os.environ.get("QUEUE_PUSH_MIN_INTERVAL_S", "180"))
LOG = "/tmp/opencode/queue_push.log"

sys.path.insert(0, PLUGIN_DIR)


def log(message: str) -> None:
    try:
        with open(LOG, "a") as fh:
            fh.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), message))
    except OSError:
        pass


def queue_view():
    try:
        with urllib.request.urlopen(QUEUE_URL, timeout=8) as response:
            return json.load(response)
    except Exception:
        return None


def _ordinal(number: int) -> str:
    """1st, 2nd, 3rd, 4th ... 11th, 21st."""
    if 10 <= number % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return "%d%s" % (number, suffix)


def summarise(view) -> str:
    reading = [i for i in (view.get("reading") or []) if i.get("session_id")]
    generating = [i for i in (view.get("generating") or []) if i.get("session_id")]
    if not reading and not generating:
        return ""
    parts = []
    for item in (generating + reading)[:4]:
        title = str(item.get("title") or "(untitled)")
        if len(title) > 54:
            title = title[:53] + "…"
        profile = item.get("profile")
        state = "generating" if item in generating else "waiting"
        # the queue's rows are oldest-first: the position is how many requests are ahead of
        # that chat, which is the number the owner asks for.
        position = item.get("position")
        if item in reading and isinstance(position, int) and position > 0:
            state = "%s, %s in the queue" % (state, _ordinal(position))
        # the estimate the proxy now publishes for every row (the engine's own mean service time
        # x how many requests are ahead), so the banner carries a number, not just "waiting"
        eta = item.get("eta_s")
        if isinstance(eta, (int, float)) and eta >= 30:
            state += ", ~%d min" % max(1, round(eta / 60.0))
        parts.append("[%s] %s (%s)" % (profile or "?", title, state))
    extra = len(reading) + len(generating) - len(parts)
    if extra > 0:
        parts.append("+%d more" % extra)
    return "The model is busy with " + "; ".join(parts)


def relay_url() -> str:
    """The relay URL: the environment first, then the Hermes .env (where the plugin keeps it)."""
    url = os.environ.get("HERMEX_PUSH_RELAY_URL", "")
    if url:
        return url
    try:
        with open(os.path.join(HERMES_ROOT, ".env")) as fh:
            for line in fh:
                if line.startswith("HERMEX_PUSH_RELAY_URL="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def main() -> int:
    try:
        from hermex_push.keys import load_or_create_keys
        from hermex_push.payload import notify_event, preview
        from hermex_push.relay import RelaySender, notify_url
    except Exception as exc:
        log("hermex-push not importable: %s" % exc)
        return 1
    relay = relay_url()
    if not relay:
        log("HERMEX_PUSH_RELAY_URL is not set - nothing to push to")
        return 1
    try:
        keys = load_or_create_keys()
    except Exception as exc:
        log("no install key: %s" % exc)
        return 1
    sender = RelaySender()
    last_text = ""
    last_sent = 0.0
    while True:
        view = queue_view()
        if view:
            text = summarise(view)
            now = time.time()
            if text and text != last_text and (now - last_sent) >= PUSH_MIN_INTERVAL_S:
                try:
                    sealed = preview(title="Clara · engine queue", bot_name="Clara",
                                     profile="clara-ai-server", body=text)
                    event = notify_event(
                        kind="reply", session_id="strata-queue-view",
                        event_ref="queue:%d" % int(now // 60),
                        source="bot", is_subagent=False,
                        keys=keys, preview=sealed, now=now)
                    ok = sender.enqueue(notify_url(relay, keys.install_key), event)
                    log("pushed %s (%s)" % (text[:120], "queued" if ok else "queue full"))
                    if ok:
                        last_sent = now
                        last_text = text
                except Exception as exc:
                    log("push failed: %s" % exc)
        time.sleep(POLL_S)


if __name__ == "__main__":
    sys.exit(main() or 0)
