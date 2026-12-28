"""Syzygy endgame tablebase client (local 3-5 pieces + Lichess API up to 7 pieces).

ChessLab v7.0:
- Uses local Syzygy files when present via `python-chess.syzygy`.
- Falls back cleanly to Lichess Tablebase API (<= 7 pieces) with timeout, in-memory cache,
  and HTTP 429 rate-limit circuit breaker.
- Always non-fatal: returns None with honest status reason on unavailable/timeout.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional, Tuple


def count_pieces_in_fen(fen: str) -> int:
    board_part = str(fen or "").strip().split()[0]
    return sum(1 for ch in board_part if ch.isalpha())


class SyzygyClient:
    """Unified local + Lichess Tablebase lookup client with safe timeout & rate-limit protection."""

    def __init__(
        self,
        local_dir: Optional[str] = None,
        timeout_sec: float = 2.0,
        allow_network: bool = True,
        enabled: bool = True,
    ) -> None:
        self.enabled = bool(enabled)
        self.timeout_sec = max(0.5, float(timeout_sec))
        self.allow_network = bool(allow_network)
        self._cache: Dict[str, Optional[Dict[str, Any]]] = {}
        self._rate_limit_until: float = 0.0
        self._local_tb: Any = None
        if self.enabled and local_dir and Path(local_dir).is_dir():
            try:
                import chess.syzygy  # type: ignore
                self._local_tb = chess.syzygy.open_tablebase(local_dir)
            except Exception:
                self._local_tb = None

    def close(self) -> None:
        if self._local_tb is not None:
            try:
                self._local_tb.close()
            except Exception:
                pass
            self._local_tb = None

    def lookup(self, fen: str) -> Tuple[Optional[Dict[str, Any]], str]:
        if not self.enabled:
            return None, "disabled"
        piece_count = count_pieces_in_fen(fen)
        if piece_count > 7:
            return None, "too_many_pieces"

        norm_key = " ".join(str(fen).strip().split()[:4])
        if norm_key in self._cache:
            hit = self._cache[norm_key]
            return (dict(hit) if hit else None), ("cache_hit" if hit else "cache_miss")

        # 1. Local Syzygy (3-5 pieces typically, zero network latency)
        if self._local_tb is not None:
            try:
                import chess  # type: ignore
                board = chess.Board(fen)
                wdl = self._local_tb.probe_wdl(board)
                dtz = self._local_tb.probe_dtz(board)
                cat = (
                    "win" if wdl > 1 else
                    "cursed-win" if wdl == 1 else
                    "draw" if wdl == 0 else
                    "blessed-loss" if wdl == -1 else
                    "loss"
                )
                data = {
                    "source": "syzygy-local",
                    "category": cat,
                    "wdl": int(wdl),
                    "dtz": int(dtz) if dtz is not None else None,
                    "dtm": None,
                    "bestMove": None,
                    "pieces": piece_count,
                }
                self._cache[norm_key] = data
                return dict(data), "local_hit"
            except Exception:
                pass

        # 2. Lichess Tablebase API (<= 7 pieces)
        if not self.allow_network:
            return None, "network_disabled"
        now = time.monotonic()
        if now < self._rate_limit_until:
            return None, "rate_limited_backoff"

        encoded = urllib.parse.quote(fen, safe="")
        url = f"https://tablebase.lichess.ovh/standard?fen={encoded}"
        req = urllib.request.Request(url, headers={"User-Agent": "ChessLab/7.0"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                raw = json.loads(resp.read().decode("utf-8", errors="replace"))
            moves = raw.get("moves") or []
            best_uci = moves[0].get("uci") if moves else None
            data = {
                "source": "lichess-tablebase-api",
                "category": raw.get("category"),
                "wdl": None,
                "dtz": raw.get("dtz"),
                "dtm": raw.get("dtm"),
                "bestMove": best_uci,
                "pieces": piece_count,
            }
            self._cache[norm_key] = data
            return dict(data), "api_hit"
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                self._rate_limit_until = time.monotonic() + 30.0
                return None, "rate_limited_429"
            if exc.code == 404:
                self._cache[norm_key] = None
                return None, "not_found"
            return None, f"http_{exc.code}"
        except Exception:
            return None, "timeout_or_error"
