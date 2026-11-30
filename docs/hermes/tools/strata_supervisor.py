#!/usr/bin/env python3
"""Engine supervisor: every 30 min, check the local engine and fix what it safely can.

Goal (owner): "real world" from 06:00 BKK - no slow cold prefill, no production bugs.  This runs
read-mostly: it never restarts the engine (a restart empties the RAM-only conversation cache and
every chat goes cold again); it flags that instead.  It DOES fix the one mechanical bug we found:
failure-artifact assistant turns ("Your request was not processed", "This turn did not complete",
"...delivery was interrupted") that poison the model into echoing them.  It also re-warms the
profiles' prefixes if the cache has gone cold.

WHERE THE NUMBERS COME FROM
  * the clamp proxy's /queue (fast, always answers) for the engine's live state;
  * the engine's own log for the cache counters and the reuse ratio - NOT /metrics, which queues
    behind the engine's control lines when the box is saturated and can take minutes (measured
    2026-11-29: a 40 s call did not return).

Writes one JSON line per pass to logs/strata-supervisor.jsonl; anomalies also appended to
logs/strata-supervisor.md.
"""
from __future__ import annotations

import glob
import json
import os
import re
import sqlite3
import subprocess
import time
import urllib.request

KEYFILE = "/home/clara/.config/opencode/strata.key"
ENGINE = "http://127.0.0.1:8080"
QUEUE = "http://127.0.0.1:8081/queue"
LOG = "/home/clara/logs/strata-supervisor.jsonl"
MD = "/home/clara/logs/strata-supervisor.md"
HOME = "/home/clara/.hermes"
ENGINE_LOG = "/home/clara/local-inference/strata-src/strata-iq4xs.log"
CHILD_PAT = "engine/strata --serve"

ARTIFACTS = (
    "Your request was not processed%",
    "This turn did not complete%",
    "An automated delivery was interrupted%",
    "%delivery was interrupted%",
)


def _key() -> str:
    try:
        return open(KEYFILE).read().strip().split(",")[0].strip()
    except OSError:
        return ""


def _get(url: str, key: str = "", timeout: float = 5.0):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key} if key else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except Exception:
        return None


def _log_tail(bytes_back: int = 600 * 1024) -> str:
    try:
        with open(ENGINE_LOG, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - bytes_back))
            return fh.read().decode("utf-8", "replace")
    except OSError:
        return ""


_RE_READ = re.compile(r"prompt (\d+) tokens = (\d+) reused \+ (\d+)")
_RE_PARKED = re.compile(r"conversation cache: parked \d+ tokens.*?parked=(\d+) bytes=(\d+) evictions=(\d+)")
_RE_RESTORE = re.compile(r"restored (\d+) tokens \((\w+)\) in ([\d.]+) ms")
_RE_FATAL = re.compile(r"fatal signal (\d+) at (0x[0-9a-f]+)")


def _log_state(lines: int = 60) -> dict:
    """Reuse ratio, the cache's own counters, the last restore, and the crash/NaN counters.

    The counters are counted from the LAST engine start, not from the top of the file: the wrapper
    appends across restarts, so a cumulative count says nothing about the build that is running now.
    """
    data = _log_tail()
    cut = data.rfind("engine started")
    cur = data[cut:] if cut > 0 else data
    out: dict = {"reused": 0, "total": 0, "reads": 0, "parked": None, "bytes": None,
                 "evictions": None, "last_restore_ms": None, "last_restore_kind": None,
                 "fatal_signals": cur.count("fatal signal"), "nan_since_start": cur.count("non-finite logits")}
    seen = 0
    for line in reversed(data.splitlines()):
        m = _RE_READ.search(line)
        if m:
            out["total"] += int(m.group(1))
            out["reused"] += int(m.group(2))
            seen += 1
            if seen >= lines:
                break
    out["reads"] = seen
    # first (newest) park line carries the live counters
    for line in reversed(data.splitlines()):
        m = _RE_PARKED.search(line)
        if m:
            out["parked"] = int(m.group(1))
            out["bytes"] = int(m.group(2))
            out["evictions"] = int(m.group(3))
            break
    for line in reversed(data.splitlines()):
        m = _RE_RESTORE.search(line)
        if m:
            out["last_restore_kind"] = m.group(2)
            out["last_restore_ms"] = float(m.group(3))
            break
    return out


def _child_uptime_min() -> float | None:
    try:
        pids = subprocess.run(["pgrep", "-f", CHILD_PAT], capture_output=True, text=True, timeout=10).stdout.split()
    except Exception:
        return None
    if not pids:
        return None
    try:
        stat = open("/proc/%s/stat" % pids[0]).read()
        ticks = int(stat.rsplit(")", 1)[1].split()[19])
        btime = next(int(l.split()[1]) for l in open("/proc/stat") if l.startswith("btime"))
        return (time.time() - (btime + ticks / os.sysconf("SC_CLK_TCK"))) / 60.0
    except Exception:
        return None


def _mem_available_mib() -> int | None:
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except OSError:
        pass
    return None


def _botchats() -> list[tuple[str, str]]:
    """(profile_home, bot_chat_session_id) for every profile with an active Bot Chat."""
    homes = [HOME] + sorted(glob.glob(os.path.join(HOME, "profiles", "*")))
    out = []
    for home in homes:
        db = os.path.join(home, "state.db")
        if not os.path.exists(db):
            continue
        try:
            c = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
            row = c.execute("SELECT id FROM sessions WHERE lower(title)='bot chat' AND archived=0 "
                            "ORDER BY last_activity_at DESC LIMIT 1").fetchone()
            c.close()
            if row:
                out.append((home, row[0]))
        except Exception:
            continue
    return out


def clean_artifacts(profile_home: str, sid: str) -> int:
    db = os.path.join(profile_home, "state.db")
    try:
        c = sqlite3.connect(db)
        total = 0
        for pat in ARTIFACTS:
            total += c.execute(
                "UPDATE messages SET active=0, compacted=1 WHERE session_id=? AND active=1 "
                "AND role='assistant' AND content LIKE ?", (sid, pat)).rowcount
        c.commit()
        c.close()
        return total
    except Exception:
        return 0


def main() -> int:
    key = _key()
    now = time.time()
    rec: dict = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))}

    svc = {u: subprocess.run(["systemctl", "is-active", u], capture_output=True, text=True).stdout.strip()
           for u in ("strata-iq3s-server", "strata-clamp-proxy", "hermes-gateway", "hermes-hindsight")}
    rec["services"] = svc

    health = _get(ENGINE + "/health", timeout=6)
    rec["engine_loaded"] = bool(health and health.get("loaded"))

    queue = _get(QUEUE, timeout=5) or {}
    eng = queue.get("engine") or {}
    rec["queue_depth"] = queue.get("queue_depth")
    rec["in_flight"] = queue.get("in_flight")
    rec["engine_state"] = eng.get("state")
    rec["busy_slots"] = eng.get("busy_slots")
    rec["slots_total"] = eng.get("slots_total")
    rec["expert_slots"] = eng.get("expert_slots")
    rec["chunk"] = eng.get("chunk")
    rec["prefill_tok_s"] = eng.get("prefill_tok_s_mean")

    log = _log_state()
    rec["reuse_pct"] = round(100.0 * log["reused"] / log["total"], 1) if log["total"] else None
    rec["reads"] = log["reads"]
    rec["cache_parked"] = log["parked"]
    rec["cache_evictions"] = log["evictions"]
    rec["last_restore_ms"] = log["last_restore_ms"]
    rec["nan_since_start"] = log["nan_since_start"]
    rec["uptime_min"] = round(_child_uptime_min() or 0, 1)
    rec["mem_available_mib"] = _mem_available_mib()

    # fatal-signal delta (baseline on disk)
    fatal = log["fatal_signals"]
    base_file = "/home/clara/logs/.supervisor_fatal_base"
    try:
        base = int(open(base_file).read().strip())
    except (OSError, ValueError):
        base = fatal
    if fatal < base:
        # the wrapper starts a fresh log per engine start, so a restart resets the counter
        base = fatal
    rec["fatal_signals"] = fatal
    rec["fatal_delta"] = max(0, fatal - base)
    try:
        open(base_file, "w").write(str(fatal))
    except OSError:
        pass

    alerts = []
    if not rec["engine_loaded"]:
        alerts.append("engine not loaded")
    if rec["uptime_min"] and rec["uptime_min"] < 10:
        alerts.append("engine child restarted %.0f min ago (the conversation cache is cold)" % rec["uptime_min"])
    if rec.get("nan_since_start"):
        alerts.append("non-finite logits x%d since the engine start (the #879 guard drops state)"
                      % rec["nan_since_start"])
    if rec["fatal_delta"] > 0:
        alerts.append("%d new fatal signal(s)" % rec["fatal_delta"])
    if isinstance(rec.get("cache_evictions"), int) and rec["cache_evictions"] > 0:
        alerts.append("conversation-cache evictions=%d (a parked chat was erased)" % rec["cache_evictions"])
    if isinstance(rec.get("queue_depth"), int) and rec["queue_depth"] > 8:
        alerts.append("queue depth %d (saturated)" % rec["queue_depth"])
    if rec.get("reuse_pct") is not None and rec["reads"] >= 5 and rec["reuse_pct"] < 60:
        alerts.append("prompt reuse only %.0f%% (cold cache)" % rec["reuse_pct"])
    if rec.get("mem_available_mib") is not None and rec["mem_available_mib"] < 3000:
        alerts.append("host MemAvailable %d MiB" % rec["mem_available_mib"])
    if svc.get("strata-clamp-proxy") != "active":
        alerts.append("clamp proxy down")
    if svc.get("hermes-hindsight") != "active":
        alerts.append("hindsight down")

    # fix 1: strip failure-artifact turns from every active Bot Chat
    cleaned = 0
    for home, sid in _botchats():
        cleaned += clean_artifacts(home, sid)
    rec["artifacts_cleaned"] = cleaned

    # fix 2: re-warm when the cache really is cold and the engine is idle-ish
    warmed = None
    cold = rec.get("reuse_pct") is not None and rec["reads"] >= 5 and rec["reuse_pct"] < 75
    idle_enough = (rec.get("in_flight") or 0) <= (rec.get("slots_total") or 2)
    if cold and rec["engine_loaded"] and idle_enough:
        try:
            p = subprocess.run(["/usr/bin/python3", "/home/clara/.hermes/scripts/warm_profiles.py", "--force"],
                               capture_output=True, timeout=1200, text=True)
            warmed = p.returncode == 0
            rec["warm_note"] = (p.stdout or "").strip().splitlines()[-1][:120] if p.stdout else ""
        except Exception:
            warmed = False
    rec["warmed"] = warmed

    rec["alerts"] = alerts
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, "a") as f:
        f.write(json.dumps(rec) + "\n")
    if alerts or cleaned or warmed:
        with open(MD, "a") as f:
            f.write('- %s  ' % rec["ts"] + ("; ".join(alerts) if alerts else "ok")
                    + ('  | cleaned %d artifact turn(s)' % cleaned if cleaned else "")
                    + ("  | re-warmed the prefixes" if warmed else "") + "\n")
    print(json.dumps(rec))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
