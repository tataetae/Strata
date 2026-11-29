#!/usr/bin/env python3
"""The in-flight request registry behind the clamp proxy.

Every request Hermes sends to the engine passes the proxy, so the proxy is the one
place that can say WHICH chat is waiting and WHICH is generating. Each entry:

    sent_at      when the request went upstream
    first_byte   when the engine's response started (None = still reading/queued)
    finished_at  when the response ended

States shown to the dashboard:
    reading     sent upstream, no first byte yet - the engine is still reading the
                prompt, or the request is waiting for admission
    generating  the engine is producing tokens for it
"""
from __future__ import annotations

import threading
import time
from typing import Any

MAX_ENTRIES = 64
ENTRY_TTL_S = 900.0


class RequestRegistry:
    def __init__(self, ttl_s: float = ENTRY_TTL_S):
        self.ttl_s = ttl_s
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] = {}
        self._seq = 0

    def _prune(self, now: float) -> None:
        stale = [key for key, entry in self._entries.items()
                 if now - entry["sent_at"] > self.ttl_s]
        for key in stale:
            self._entries.pop(key, None)
        if len(self._entries) > MAX_ENTRIES:
            oldest = sorted(self._entries.items(), key=lambda kv: kv[1]["sent_at"])
            for key, _ in oldest[:len(self._entries) - MAX_ENTRIES]:
                self._entries.pop(key, None)

    def begin(self, session: dict[str, Any] | None, prompt_tokens: int,
              model: str = "") -> str:
        now = time.time()
        with self._lock:
            self._seq += 1
            key = "r%d" % self._seq
            self._entries[key] = {
                "key": key,
                "session_id": (session or {}).get("session_id"),
                "profile": (session or {}).get("profile"),
                "title": (session or {}).get("title"),
                "preview": (session or {}).get("preview"),
                "source": (session or {}).get("source"),
                "message_count": (session or {}).get("message_count"),
                # the session's own phase, for the queue's tag
                "phase": (session or {}).get("phase"),
                "prompt_tokens": prompt_tokens,
                # the engine's own split for THIS request: how much of the prompt it reused
                # from the conversation cache and how much it had to read fresh
                "prompt_total": None,
                "reused_tokens": None,
                "new_tokens": None,
                "model": model,
                "sent_at": now,
                "first_byte_at": None,
                "finished_at": None,
            }
            self._prune(now)
            return key

    def progress(self, key: str, total: int, reused: int, processed: int = 0) -> None:
        """The engine's prompt-progress for this request: the total, the reused part and the
        part it had to read fresh.  The engine sends this while it reads a long prompt, so it
        is the only per-request answer to "how much of this chat was cached?"."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return
            try:
                total = int(total)
                reused = int(reused)
            except (TypeError, ValueError):
                return
            entry["prompt_total"] = total
            entry["reused_tokens"] = reused
            entry["new_tokens"] = max(0, total - reused)

    def first_byte(self, key: str) -> None:
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry["first_byte_at"] is None:
                entry["first_byte_at"] = time.time()

    def finish(self, key: str) -> None:
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None:
                entry["finished_at"] = time.time()

    def view(self) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._prune(now)
            entries = [dict(e) for e in self._entries.values()]
        reading, generating = [], []
        for entry in entries:
            if entry["finished_at"]:
                continue
            item = {
                "session_id": entry["session_id"],
                "profile": entry["profile"],
                "title": entry["title"] or "(untitled)",
                "preview": (entry["preview"] or "")[:160],
                "source": entry["source"],
                "message_count": entry["message_count"],
                "prompt_tokens": entry["prompt_tokens"],
                "prompt_total": entry.get("prompt_total"),
                "reused_tokens": entry.get("reused_tokens"),
                "new_tokens": entry.get("new_tokens"),
                "model": entry["model"],
                "phase": entry.get("phase") or "",
                "for_s": round(now - entry["sent_at"], 1),
            }
            if entry["first_byte_at"] is None:
                reading.append(item)
            else:
                item["generating_for_s"] = round(now - entry["first_byte_at"], 1)
                generating.append(item)
        reading.sort(key=lambda i: -i["for_s"])
        generating.sort(key=lambda i: -i["generating_for_s"])
        return {"reading": reading, "generating": generating}
