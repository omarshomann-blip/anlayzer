"""Strict EPD-normalized persistent position evaluation cache.

ChessLab v7.0:
- Cache key binds normalized EPD (board + turn + castling + en-passant, ignoring move counters),
  exact engineVersion, nnueId, multiPV, sorted settings hash, and target depth.
- NEVER returns a shallow, stale, or different-engine/NNUE result when a deeper search is requested.
- Tracks exact hit/miss/stale-reject telemetry.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional, Tuple


def normalize_epd(fen: str) -> str:
    """Return normalized EPD (first 4 FEN fields: piece placement, turn, castling, en-passant)."""
    parts = str(fen or "").strip().split()
    if len(parts) < 4:
        return str(fen or "").strip()
    return " ".join(parts[:4])


def build_settings_hash(settings: Optional[Dict[str, Any]]) -> str:
    if not settings:
        return "default"
    canonical = json.dumps(settings, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:12]


def build_cache_key(
    fen: str,
    engine_version: str,
    nnue_id: str,
    multipv: int,
    target_depth: int,
    settings: Optional[Dict[str, Any]] = None,
) -> str:
    epd = normalize_epd(fen)
    s_hash = build_settings_hash(settings)
    raw = f"{epd}|eng={engine_version}|nnue={nnue_id}|mpv={int(multipv)}|cfg={s_hash}|d={int(target_depth)}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class PositionCache:
    """Thread-safe bounded position cache with optional JSONL persistence."""

    def __init__(
        self,
        path: Optional[Path] = None,
        max_entries: int = 50000,
        enabled: bool = True,
    ) -> None:
        self.path = path
        self.max_entries = max(100, int(max_entries))
        self.enabled = bool(enabled)
        self._lock = threading.Lock()
        self._store: Dict[str, Dict[str, Any]] = {}
        self.hits = 0
        self.misses = 0
        self.rejected_shallow = 0
        self.rejected_engine = 0
        if self.enabled and self.path and self.path.is_file():
            self._load()

    def _load(self) -> None:
        assert self.path is not None
        try:
            with self.path.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    k = rec.get("key")
                    val = rec.get("value")
                    if isinstance(k, str) and isinstance(val, dict):
                        self._store[k] = val
                        if len(self._store) >= self.max_entries:
                            break
        except OSError:
            pass

    def get(
        self,
        fen: str,
        engine_version: str,
        nnue_id: str,
        multipv: int,
        min_depth: int,
        settings: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        if not self.enabled:
            self.misses += 1
            return None
        key = build_cache_key(fen, engine_version, nnue_id, multipv, min_depth, settings)
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                self.misses += 1
                return None
            if (
                str(entry.get("engineVersion") or "") != str(engine_version)
                or str(entry.get("nnueId") or "") != str(nnue_id)
                or int(entry.get("multiPV") or 0) < int(multipv)
            ):
                self.rejected_engine += 1
                self.misses += 1
                return None
            cached_depth = int(entry.get("depth") or 0)
            if cached_depth < int(min_depth):
                self.rejected_shallow += 1
                self.misses += 1
                return None
            self.hits += 1
            return dict(entry)

    def put(
        self,
        fen: str,
        engine_version: str,
        nnue_id: str,
        multipv: int,
        target_depth: int,
        value: Dict[str, Any],
        settings: Optional[Dict[str, Any]] = None,
    ) -> str:
        if not self.enabled:
            return ""
        key = build_cache_key(fen, engine_version, nnue_id, multipv, target_depth, settings)
        record = {
            "key": key,
            "epd": normalize_epd(fen),
            "engineVersion": str(engine_version),
            "nnueId": str(nnue_id),
            "multiPV": int(multipv),
            "targetDepth": int(target_depth),
            "depth": int(value.get("depth") or 0),
            "bestMove": value.get("bestMove"),
            "eval": value.get("eval"),
            "mate": value.get("mate"),
            "lines": value.get("lines") or [],
            "timeMs": value.get("timeMs"),
            "nps": value.get("nps"),
            "storedAt": int(time.time()),
        }
        with self._lock:
            if len(self._store) >= self.max_entries and key not in self._store:
                oldest_key = next(iter(self._store))
                self._store.pop(oldest_key, None)
            self._store[key] = record
        return key

    def save(self) -> None:
        if not self.enabled or not self.path:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            with self._lock:
                snapshot = list(self._store.items())
            with tmp.open("w", encoding="utf-8") as fh:
                for k, v in snapshot:
                    fh.write(json.dumps({"key": k, "value": v}, separators=(",", ":"), ensure_ascii=True) + "\n")
            os.replace(tmp, self.path)
        except OSError:
            pass

    def stats(self) -> Dict[str, Any]:
        total = self.hits + self.misses
        return {
            "enabled": self.enabled,
            "entries": len(self._store),
            "hits": self.hits,
            "misses": self.misses,
            "hitRate": round(self.hits / total, 4) if total > 0 else 0.0,
            "rejectedShallow": self.rejected_shallow,
            "rejectedEngineMismatch": self.rejected_engine,
        }


def build_sensitivity_sample(
    depth: int,
    eval_cp: Optional[float],
    mate: Optional[int],
    best_move: Optional[str],
    time_ms: Optional[float],
    engine_version: str,
) -> Dict[str, Any]:
    return {
        "depth": int(depth),
        "evalCp": round(float(eval_cp), 1) if eval_cp is not None else None,
        "mate": int(mate) if mate is not None else None,
        "bestMove": str(best_move) if best_move else None,
        "timeMs": round(float(time_ms), 1) if time_ms is not None else None,
        "engineVersion": str(engine_version),
    }


def extract_complexity_features(
    lines: list[Dict[str, Any]],
    legal_moves_count: int,
    sensitivity_trace: Optional[list[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Compute numeric position complexity features (no uncalibrated human win probability)."""
    cp_vals = []
    for ln in lines[:4]:
        if ln.get("mateWhite") is not None:
            m = int(ln["mateWhite"])
            cp_vals.append(1000.0 if m > 0 else -1000.0)
        elif ln.get("cpWhite") is not None:
            cp_vals.append(max(-1000.0, min(1000.0, float(ln["cpWhite"]))))

    pv_gap_12 = abs(cp_vals[0] - cp_vals[1]) if len(cp_vals) >= 2 else None
    pv_gap_13 = abs(cp_vals[0] - cp_vals[2]) if len(cp_vals) >= 3 else None
    strong_replies = 0
    if cp_vals:
        top = cp_vals[0]
        strong_replies = sum(1 for v in cp_vals if abs(top - v) <= 50.0)

    eval_stability = None
    best_move_flipped = False
    if sensitivity_trace and len(sensitivity_trace) >= 2:
        t_evals = [float(s["evalCp"]) for s in sensitivity_trace if s.get("evalCp") is not None]
        if len(t_evals) >= 2:
            eval_stability = round(max(t_evals) - min(t_evals), 1)
        b_moves = {s.get("bestMove") for s in sensitivity_trace if s.get("bestMove")}
        best_move_flipped = len(b_moves) > 1

    return {
        "pvGap12Cp": round(pv_gap_12, 1) if pv_gap_12 is not None else None,
        "pvGap13Cp": round(pv_gap_13, 1) if pv_gap_13 is not None else None,
        "strongRepliesCount": strong_replies,
        "branchingFactor": int(legal_moves_count),
        "evalSwingAcrossDepthsCp": eval_stability,
        "bestMoveFlippedAcrossDepths": best_move_flipped,
    }


def classify_confidence(
    depth: int,
    elapsed_ms: float,
    engine_version: str,
    best_move_flipped: bool = False,
    eval_swing_cp: Optional[float] = None,
    used_cache: bool = False,
) -> Dict[str, Any]:
    """Return structured high/medium/low confidence indicator bound to depth/time/engine."""
    swing = float(eval_swing_cp or 0.0)
    if depth >= 22 and not best_move_flipped and swing < 45.0:
        level = "high"
    elif depth >= 16 and swing < 120.0:
        level = "medium"
    else:
        level = "low"
    return {
        "level": level,
        "depth": int(depth),
        "timeMs": round(float(elapsed_ms), 1),
        "engineVersion": str(engine_version),
        "usedCache": bool(used_cache),
    }


def load_tuned_params(repo_root: Optional[Path] = None) -> Dict[str, Any]:
    """Load root `tuned_params.json` when present and `enabled=True`; return empty dict otherwise."""
    base = repo_root or Path(__file__).resolve().parents[2]
    path = base / "tuned_params.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("enabled") is True:
            return data
    except Exception:
        pass
    return {}
