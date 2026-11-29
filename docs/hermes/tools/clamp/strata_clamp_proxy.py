#!/usr/bin/env python3
"""Cap requested output length between Hermes and the Strata engine.

Hermes derives max_tokens from the remaining context each turn (observed 210k-227k against a
262k window), and there is no single config key that bounds it. This proxy sits on 8081 in
front of the engine on 8080 and rewrites an oversized cap, streaming everything else through
untouched.

    Hermes  ->  :8081 (this)  ->  :8080 (strata)

Set MAX_OUTPUT_TOKENS=0 to disable clamping. Only JSON request bodies are inspected; SSE
responses are relayed byte for byte, so streaming, keepalives and cancellation behave exactly
as before.
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from typing import Optional
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from strata_queue_index import SessionIndex
    from strata_queue_registry import RequestRegistry
    INDEX = SessionIndex()
    REGISTRY = RequestRegistry()
except Exception:                                    # the queue view is optional
    INDEX = None
    REGISTRY = None

UPSTREAM = os.environ.get("STRATA_UPSTREAM", "http://127.0.0.1:8080")
LISTEN_PORT = int(os.environ.get("CLAMP_LISTEN_PORT", "8081"))
# A restarting engine REFUSES the socket for 2-4 min while it reloads ~40 GiB of experts. Without a
# retry here, every restart became a 502 to the caller: measured 2026-11-11, 502s clustered exactly on
# the restart minutes (13:47, 13:52) and nowhere else, and the desktop showed "The AI service had a
# problem - custom returned a server error" for a turn that would have succeeded a minute later.
CONNECT_RETRY_SECONDS = float(os.environ.get("STRATA_CONNECT_RETRY_SECONDS", "300") or 0)


def _is_connect_refused(exc: BaseException) -> bool:
    """True only when the socket was never established (engine not listening yet)."""
    if isinstance(exc, ConnectionRefusedError):
        return True
    return isinstance(getattr(exc, "reason", None), ConnectionRefusedError)
CAP = int(os.environ.get("MAX_OUTPUT_TOKENS", "16384") or 0)
_HOP = {"host", "content-length", "connection", "keep-alive", "transfer-encoding", "upgrade"}


def clamp_body(raw: bytes) -> tuple[bytes, int | None, int | None]:
    """Return (body, before, after). Only /v1/* JSON bodies are touched."""
    if not CAP or not raw:
        return raw, None, None
    try:
        body = json.loads(raw)
    except Exception:
        return raw, None, None
    if not isinstance(body, dict):
        return raw, None, None
    before = after = None
    keys = ("max_tokens", "max_completion_tokens")
    for key in keys:
        value = body.get(key)
        if isinstance(value, int) and value > CAP:
            before = value if before is None else before
            body[key] = CAP
            after = CAP
    if after is None:
        # Hermes often sends no cap at all, and the engine then sizes one from the remaining
        # context (observed 210k-250k). Inject the ceiling so the turn cannot run for hours.
        if not any(isinstance(body.get(k), int) for k in keys):
            body["max_tokens"] = CAP
            before, after = None, CAP
        else:
            return raw, None, None
    return json.dumps(body).encode(), before, after



# The per-profile PREFIX capture: the system message and the tools of the last request each
# profile sent.  That prefix is the conversation's shared head - the engine's conversation cache is
# keyed by the token prefix, so a prefix that has been read once is reused by every later session of
# that profile.  It is what a warm-up needs to rebuild the cache after an engine restart.
PREFIX: dict = {}
PREFIX_MAX = 64 * 1024 * 1024     # the bytes kept per profile
CAPTURE_DIR = "/home/clara/.hermes/state/prefix_captures"
_PREFIX_LOCK = threading.Lock()


SESSION_HEAD: dict = {}
SESSION_HEAD_MAX = 8 * 1024 * 1024


def engine_api_key() -> str:
    """The engine's bearer key (the first of a comma-separated list), for the warm hint.

    The engine's /v1/prefetch is behind the same key as the rest of its API, so the hint has to
    carry it.
    """
    value = os.environ.get("STRATA_API_KEY") or ""
    if not value:
        try:
            with open("/home/clara/.config/opencode/strata.key", "r") as handle:
                value = handle.read().strip()
        except OSError:
            value = ""
    for part in str(value).split(","):
        part = part.strip()
        if part:
            return part
    return ""


def capture_session_head(raw: bytes, session_id: str) -> None:
    """Keep this conversation's head: its system message, its tools and its FIRST user message.

    The engine's conversation cache is keyed by the token prefix, and a parked conversation's
    prefix is the rendered head + the transcript.  The head alone identifies it: the engine
    matches the longest common prefix, so a hint carrying the head and the first message finds
    the parked copy.

    This is what makes a SESSION SWITCH fast: the user opens a chat, the head goes to the
    engine, the engine pages the parked copy back in WHILE THE USER READS, and the next turn is
    a RAM-speed copy (0.2-3 s) instead of a cold read (2-3 minutes measured).

    Never raises.
    """
    if not session_id:
        return
    try:
        body = json.loads(raw)
        if not isinstance(body, dict):
            return
        messages = body.get("messages")
        if not isinstance(messages, list):
            return
        system = None
        first_user = None
        for m in messages:
            if not isinstance(m, dict):
                continue
            if m.get("role") == "system" and system is None:
                system = m
            elif m.get("role") == "user" and first_user is None:
                first_user = m
        if system is None or first_user is None:
            return
        head = dict(body)
        # the first user message, shortened: the hint only needs the prefix to match on
        content = first_user.get("content")
        if isinstance(content, str):
            first_user = {"role": "user", "content": content[:4000]}
        elif isinstance(content, list):
            first_user = {"role": "user", "content": content[:8]}
        head["messages"] = [system, first_user]
        head["max_tokens"] = 1
        head["temperature"] = 0
        head.pop("stream", None)
        blob = json.dumps(head, sort_keys=True)
        if len(blob) > SESSION_HEAD_MAX:
            return
        with _PREFIX_LOCK:
            SESSION_HEAD[session_id] = blob
    except Exception:
        return


def capture_prefix(raw: bytes, profile: str) -> None:
    """Keep a REPLAYABLE copy of this profile's request head; never raises.

    The whole request body is kept, with the conversation reduced to the system message plus a
    one-word placeholder user message, and max_tokens set to 1.  Replaying that body reproduces the
    engine's chat template EXACTLY - the same system message, the same tools, the same reasoning
    effort - so the token prefix is the conversation's real shared head.  The engine's conversation
    cache is keyed by that prefix: once it has been read, every later session of the profile reuses
    it (a warm start), and a warm-up after an engine restart rebuilds it.
    """
    if not profile:
        return
    try:
        body = json.loads(raw)
        if not isinstance(body, dict):
            return
        messages = body.get("messages")
        if not isinstance(messages, list):
            return
        system = None
        for m in messages:
            if isinstance(m, dict) and m.get("role") == "system":
                system = m
                break
        if system is None:
            return
        head = dict(body)
        head["messages"] = [system, {"role": "user", "content": "warm"}]
        head["max_tokens"] = 1
        head["temperature"] = 0
        head.pop("stream", None)
        blob = json.dumps(head, sort_keys=True)
        if len(blob) > PREFIX_MAX:
            return
        with _PREFIX_LOCK:
            PREFIX[profile] = blob
        # and on disk, so the warm-up (a separate process) can read it
        try:
            d = CAPTURE_DIR
            os.makedirs(d, exist_ok=True)
            path = os.path.join(d, re.sub(r"[^A-Za-z0-9_.-]", "_", profile) + ".json")
            tmp = path + ".tmp"
            with open(tmp, "w") as fh:
                fh.write(blob)
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except Exception:
            pass
    except Exception:
        return


def prefix_captures() -> dict:
    """The captured prefixes, per profile."""
    with _PREFIX_LOCK:
        return dict(PREFIX)

class ProgressScanner:
    """Finds the engine's prompt-progress chunk in the SSE stream the proxy relays.

    The engine sends ``{"prompt_progress": {"total": N, "cache": N, "processed": N}}`` while it
    reads a long prompt: the total, the part it reused from the conversation cache and the part it
    had to read fresh.  That is the only per-request answer to "how much of this chat was cached?",
    so the proxy records it against the request it belongs to.
    """

    def __init__(self) -> None:
        self._buffer = ""

    def feed(self, text: str) -> Optional[dict]:
        """The progress payload in this piece of the stream, or None."""
        self._buffer += text
        if len(self._buffer) > 1 << 20:
            self._buffer = self._buffer[-65536:]
        found = None
        while "\n" in self._buffer:
            line, self._buffer = self._buffer.split("\n", 1)
            line = line.strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload or payload == "[DONE]" or '"prompt_progress"' not in payload:
                continue
            try:
                chunk = json.loads(payload)
            except ValueError:
                continue
            progress = chunk.get("prompt_progress")
            if isinstance(progress, dict):
                found = progress
        return found


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "StrataClamp/1.0"

    def log_message(self, fmt: str, *args) -> None:
        if os.environ.get("CLAMP_VERBOSE"):
            sys.stderr.write("clamp: " + (fmt % args) + "\n")

    @staticmethod
    def _engine_state() -> dict:
        """The engine's own view of the queue: how many requests wait for a slot, what the slots
        hold, and how far each prompt read has got.  The engine publishes it on /metrics; the clamp
        proxy already sits between Hermes and the engine, so it is the natural place to hand it on
        (the dashboard and the phone read this endpoint)."""
        try:
            key = open(os.path.expanduser("~/.config/opencode/strata.key")).read().strip()
            req = urllib.request.Request(UPSTREAM + "/metrics",
                                         headers={"Authorization": "Bearer " + key})
            with urllib.request.urlopen(req, timeout=5) as resp:
                d = json.loads(resp.read().decode())
        except Exception:
            return {}
        live = d.get("live") or {}
        engine = d.get("engine") or {}
        cache = d.get("conversation_cache") or {}
        return {
            "state": live.get("state"),
            "running": live.get("running"),
            "waiting": live.get("waiting"),
            "outside_slots": live.get("outside_slots"),
            "slots_total": engine.get("batch_slots"),
            "expert_slots": engine.get("expert_slots"),
            "chunk": engine.get("prefill_cap"),
            "ctx": engine.get("max_context"),
            "kv": engine.get("kv"),
            "slots": [{"slot": s.get("slot"), "state": s.get("state"),
                       "read": s.get("prompt_read"), "total": s.get("prompt_tokens"),
                       "elapsed_s": s.get("elapsed_s")} for s in (live.get("slots") or [])],
            # the cache: what it gave back, so a cold read is visible as such
            "cache": {
                "enabled": cache.get("enabled"),
                "budget_mib": cache.get("budget_mib"),
                "slots": cache.get("slots"),
                "parked": cache.get("parked"),
                "bytes": cache.get("bytes"),
                "evictions": cache.get("evictions"),
                "requests": cache.get("requests"),
                "requests_reused": cache.get("requests_reused"),
                "reused_tokens": cache.get("reused_tokens"),
                "prompt_tokens": cache.get("prompt_tokens"),
            },
        }

    @staticmethod
    def _tag(phase: str, in_flight: bool) -> str:
        """The chat's phase, as a short tag for the queue.

        The engine knows whether a request is reading or decoding; Hermes knows what the agent is
        doing with it (compressing the context, running a tool, waiting for the first token). The
        queue shows both, because they answer different questions: the engine's view says how long
        the model will take, Hermes's says why the chat is waiting at all.
        """
        p = (phase or "").strip()
        low = p.lower()
        if "compress" in low:
            return "compressing context"
        if "tool" in low or "command running" in low:
            return "running a tool"
        if "model reading the prompt" in low:
            return "reading the prompt"
        if "receiving stream response" in low:
            return "generating"
        if "waiting for stream response" in low or "waiting for provider" in low:
            return "waiting for the model"
        if "starting" in low:
            return "starting"
        if "compaction" in low or "summary" in low:
            return "compressing context"
        return "waiting for the model" if in_flight else "queued"

    def _queue_view(self) -> None:
        """GET /queue - who is waiting and who is generating, by chat title."""
        view = REGISTRY.view() if REGISTRY else {"reading": [], "generating": []}
        view.setdefault("status", "healthy" if REGISTRY else "unavailable")
        view["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        # the rows are oldest-first, so a row's position IS its place in the queue: how many
        # requests are ahead of that chat.
        for index, item in enumerate(view.get("reading") or []):
            item["tag"] = self._tag(item.get("phase") or "", True)
            item["position"] = index + 1
        for item in view.get("generating") or []:
            item["tag"] = self._tag(item.get("phase") or "", False)
        view["queue_depth"] = len(view.get("reading") or [])
        view["engine"] = self._engine_state()
        view["prefixes"] = {p: len(b) for p, b in prefix_captures().items()}
        body = json.dumps(view, default=str).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    @staticmethod
    def _identify(raw: bytes) -> tuple[dict | None, int, str]:
        """(session, prompt_tokens, model) for a chat request; never raises."""
        try:
            body = json.loads(raw)
            if not isinstance(body, dict):
                return None, 0, ""
            model = body.get("model") if isinstance(body.get("model"), str) else ""
            messages = body.get("messages")
            prompt_tokens = 0
            if isinstance(messages, list):
                # rough: the engine reports the real number; this is only a hint
                prompt_tokens = sum(len(str(m.get("content") or "")) for m in messages)
                prompt_tokens = max(0, prompt_tokens // 4)
            first_user = ""
            if isinstance(messages, list):
                for message in messages:
                    if isinstance(message, dict) and message.get("role") == "user":
                        content = message.get("content")
                        if isinstance(content, str):
                            first_user = content
                        elif isinstance(content, list):
                            first_user = " ".join(
                                str(part.get("text") or "") for part in content
                                if isinstance(part, dict))
                        break
            session = INDEX.lookup(first_user) if (INDEX and first_user) else None
            return session, prompt_tokens, model
        except Exception:
            return None, 0, ""

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _warm(self, raw: bytes) -> None:
        """POST /warm - warm a conversation in the engine, without running it.

        The engine's conversation cache holds the parked copies; a copy that was paged out to the
        NVMe swap costs 10-40 s to read back, and one that was never parked costs a 2-3 minute
        cold read.  When the user OPENS a conversation, its head goes to the engine here, and the
        engine pages the parked copy back in while the user reads.  The next turn is then a
        RAM-speed copy.

        Best effort: it never fails the caller.
        """
        session_id = ""
        try:
            body = json.loads(raw) if raw else {}
            if isinstance(body, dict):
                session_id = str(body.get("session_id") or "")
        except Exception:
            body = {}
        with _PREFIX_LOCK:
            head = SESSION_HEAD.get(session_id)
        if not head:
            self._json(200, {"ok": False, "reason": "no head captured for this conversation yet"})
            return
        try:
            headers = {"Content-Type": "application/json", "User-Agent": "HermesClampProxy/1.0"}
            key = engine_api_key()
            if key:
                headers["Authorization"] = "Bearer " + key
            request = urllib.request.Request(UPSTREAM + "/v1/prefetch", data=head.encode(),
                                            headers=headers, method="POST")
            with urllib.request.urlopen(request, timeout=20) as response:
                answer = json.loads(response.read(65536) or b"{}")
        except Exception as exc:
            self._json(200, {"ok": False, "reason": str(exc)[:160]})
            return
        self._json(200, {"ok": bool(answer.get("ok")), "tokens": answer.get("tokens"),
                         "session_id": session_id})

    def _relay(self) -> None:
        if self.command == "GET" and self.path.rstrip("/") in ("/queue", "/__queue"):
            self._queue_view()
            return
        if self.command == "POST" and self.path.rstrip("/") in ("/warm", "/__warm"):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            self._warm(raw)
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        session = None
        prompt_tokens = 0
        model = ""
        reg_key = None
        if raw and self.path.startswith(("/v1/chat", "/v1/completions", "/v1/messages", "/v1/responses")):
            raw, before, after = clamp_body(raw)
            if after is not None:
                sys.stderr.write("clamp: max_tokens %s -> %s on %s\n" % (before if before is not None else "absent", after, self.path))
                sys.stderr.flush()
            if REGISTRY is not None:
                session, prompt_tokens, model = self._identify(raw)
                capture_prefix(raw, (session or {}).get("profile") or "")
                if session and session.get("session_id"):
                    capture_session_head(raw, str(session.get("session_id")))
                reg_key = REGISTRY.begin(session, prompt_tokens, model)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in _HOP}
        req = urllib.request.Request(UPSTREAM + self.path, data=raw or None,
                                     headers=headers, method=self.command)
        resp = None
        last_error = None
        deadline = time.time() + max(CONNECT_RETRY_SECONDS, 0.0)
        try:
            while True:
                try:
                    resp = urllib.request.urlopen(req, timeout=3600)
                    break
                except urllib.error.HTTPError as exc:  # relay engine errors verbatim
                    resp = exc
                    break
                except Exception as exc:  # upstream down or not listening yet
                    last_error = exc
                    remaining = deadline - time.time()
                    if not _is_connect_refused(exc) or remaining <= 0:
                        break
                    sys.stderr.write("clamp: engine not listening yet, retrying (%.0fs left): %s\n"
                                     % (remaining, exc))
                    sys.stderr.flush()
                    time.sleep(min(2.0, max(0.2, remaining)))
        except Exception as exc:  # unexpected: never leave the caller without a response
            last_error = exc
            resp = None
        if resp is None:
            body = json.dumps({"error": {"message": (
                f"engine not ready after {int(CONNECT_RETRY_SECONDS)}s "
                f"(it reloads its expert cache on start): {last_error}")}}).encode()
            self.send_response(503)
            self.send_header("Retry-After", "30")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            if reg_key:
                REGISTRY.finish(reg_key)
            return

        self.send_response(resp.status)
        for key, value in resp.headers.items():
            if key.lower() not in _HOP:
                self.send_header(key, value)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            scanner = ProgressScanner() if reg_key else None
            while True:
                chunk = resp.read(8192)
                if not chunk:
                    break
                if reg_key:
                    REGISTRY.first_byte(reg_key)
                    if scanner is not None:
                        progress = scanner.feed(chunk.decode("utf-8", "replace"))
                        # The engine publishes ONE prompt read for the whole engine and flags the
                        # chunk when that read is not this request's ("global": true).  A foreign
                        # read's split is another chat's, so it is never recorded here.
                        if progress and not progress.get("global"):
                            REGISTRY.progress(reg_key, progress.get("total") or 0,
                                              progress.get("cache") or 0,
                                              progress.get("processed") or 0)
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # client hung up; the engine sees its own cancel
        finally:
            if reg_key:
                REGISTRY.finish(reg_key)

    do_GET = _relay
    do_POST = _relay


if __name__ == "__main__":
    if INDEX is not None:
        INDEX.start()
    srv = ThreadingHTTPServer(("127.0.0.1", LISTEN_PORT), Handler)
    sys.stderr.write(f"strata-clamp listening on {LISTEN_PORT} -> {UPSTREAM}, cap={CAP or 'off'}\n")
    if INDEX is not None:
        sys.stderr.write("clamp: queue view on GET /queue (%s)\n" % json.dumps(INDEX.stats()))
    sys.stderr.flush()
    srv.serve_forever()
