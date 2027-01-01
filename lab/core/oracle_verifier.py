"""Two-pass deterministic Stockfish oracle verifier & numeric/Arabic consistency auditor.

ChessLab v8.0:
- Pass 1: Fast sweep (`MultiPV=3`, sweepDepth/nodes from config).
- Pass 2: Adaptive deepening (`MultiPV=4`, deepDepth/nodes) on critical swings, sacrifices,
  heavy captures, promotions, en passant, castling, checks, mates, repetition/50-move,
  horizon traps, and analyzer disagreements.
- Strictly separates `Win% / Expected Points` from capped CP (never allows mate jumps like Δ=+938.69).
- Audits Arabic explanation text against concrete numeric/SAN values.
- Tags lower oracle depth/node-budget comparisons as `inconclusive_depth` outside defects.
"""

from __future__ import annotations

import io
import math
import os
import re
import shutil
import sys
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .storage import classify_root_family, redact_secrets


DEFAULT_MATE_CAP_CP = 1000
DEFAULT_WIN_SCALE = 0.00368208  # Standard Lichess/Chess.com logistic scale

CANONICAL_EXPECTED_CLASSES = frozenset({
    "best",
    "excellent",
    "good",
    "inaccuracy",
    "mistake",
    "blunder",
    "miss",
    "forced",
    "book",
    "brilliant",
    "great",
})
CANONICAL_EXPECTED_MATE_EVENTS = frozenset({
    "allowed_mate",
    "missed_mate",
    "lost_mate_to_position",
    "delayed_mate",
    "slower_mate",
})
_CANONICAL_RANGE_RE = re.compile(r"^\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\]$")
_CANONICAL_MATE_TOKEN_RE = re.compile(r"^M-?\d+$", re.IGNORECASE)
_CANONICAL_NUMERIC_FIELDS = frozenset({"evalDiffCp", "cpLoss", "delta", "cpLossCapped", "evalBefore", "evalAfter"})


def is_canonical_expected(value: Any, field: Optional[str] = None) -> bool:
    """Return True strictly when `expected` uses a canonical class, mate event, M# token, or capped range."""
    if value is None:
        return False
    raw = str(value).strip()
    if not raw:
        return False
    low = raw.lower()
    if low in CANONICAL_EXPECTED_CLASSES or low in CANONICAL_EXPECTED_MATE_EVENTS:
        return True
    if _CANONICAL_MATE_TOKEN_RE.match(raw):
        return True
    if _CANONICAL_RANGE_RE.match(raw):
        return True
    if field in _CANONICAL_NUMERIC_FIELDS:
        try:
            f = float(raw)
            return math.isfinite(f) and abs(f) <= 4000.0
        except ValueError:
            return False
    if raw == "valid_pgn" and field == "pgn":
        return True
    return False


def sanitize_expected_value(
    value: Any,
    field: Optional[str] = None,
    mate_cap: int = DEFAULT_MATE_CAP_CP,
) -> Optional[str]:
    """Return normalized canonical expected string or None if free-text/invented."""
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    low = raw.lower()
    if low in CANONICAL_EXPECTED_CLASSES or low in CANONICAL_EXPECTED_MATE_EVENTS:
        return low
    if _CANONICAL_MATE_TOKEN_RE.match(raw):
        return f"M{raw[1:]}"
    if _CANONICAL_RANGE_RE.match(raw):
        return re.sub(r"\s+", "", raw)
    if field in _CANONICAL_NUMERIC_FIELDS:
        if low.startswith("bounded"):
            return f"[-{mate_cap * 2},{mate_cap * 2}]"
        try:
            f = float(raw)
            if math.isfinite(f) and abs(f) <= float(mate_cap) * 4.0:
                return str(round(f, 2))
        except ValueError:
            return None
    if raw == "valid_pgn" and field == "pgn":
        return "valid_pgn"
    return None

_ARABIC_BLUNDER_WORDS = ("فادح", "كارث", "انهيار", "أضاع المباراة", "أفقد الفوز", "خطأ فادح")
_ARABIC_MATE_RE = re.compile(r"(?:مات\s*في|كش\s*مات\s*في|M)\s*(\d+)", re.IGNORECASE)
_ARABIC_EVAL_RE = re.compile(r"([+\-−]\d+(?:\.\d{1,2})?)")


def cap_cp(cp: Optional[float], mate_cap: int = DEFAULT_MATE_CAP_CP) -> float:
    """Clamp centipawns strictly to [-mate_cap, +mate_cap] so mate scores never distort deltas."""
    if cp is None or not math.isfinite(float(cp)):
        return 0.0
    val = float(cp)
    return max(-float(mate_cap), min(float(mate_cap), val))


def win_prob_from_score(
    cp: Optional[float] = None,
    mate: Optional[int] = None,
    scale: float = DEFAULT_WIN_SCALE,
) -> float:
    """Convert centipawn or mate score to bounded Expected Points / Win probability [0.0, 1.0]."""
    if mate is not None:
        if mate > 0:
            return 1.0
        if mate < 0:
            return 0.0
        return 0.5
    if cp is None or not math.isfinite(float(cp)):
        return 0.5
    clamped = max(-4000.0, min(4000.0, float(cp)))
    return 1.0 / (1.0 + math.exp(-scale * clamped))


def compute_safe_delta(
    before_cp: Optional[float],
    before_mate: Optional[int],
    after_cp: Optional[float],
    after_mate: Optional[int],
    mate_cap: int = DEFAULT_MATE_CAP_CP,
    scale: float = DEFAULT_WIN_SCALE,
    delayed_min_delta: int = 4,
    is_best: Optional[bool] = None,
) -> Dict[str, Any]:
    """Compute strictly separated capped CP loss and Win%/EP loss (never unbounded mate jumps)."""
    wb = win_prob_from_score(before_cp, before_mate, scale=scale)
    wa = win_prob_from_score(after_cp, after_mate, scale=scale)
    win_loss = max(0.0, min(1.0, wb - wa))

    eff_before = float(mate_cap) if (before_mate is not None and before_mate > 0) else (
        -float(mate_cap) if (before_mate is not None and before_mate < 0) else cap_cp(before_cp, mate_cap)
    )
    eff_after = float(mate_cap) if (after_mate is not None and after_mate > 0) else (
        -float(mate_cap) if (after_mate is not None and after_mate < 0) else cap_cp(after_cp, mate_cap)
    )
    cp_loss = max(0.0, min(2.0 * float(mate_cap), eff_before - eff_after))

    mate_event: Optional[str] = None
    if before_mate is not None and before_mate > 0:
        if after_mate is not None and after_mate < 0:
            mate_event = "allowed_mate"
        elif after_mate is None:
            if wa <= 0.65:
                mate_event = "missed_mate"
            elif win_loss >= 0.07 or cp_loss >= 150.0 or wa < 0.90:
                mate_event = "lost_mate_to_position"
            else:
                # Horizon-shifted forced mate in a still-crushing winning position (e.g. D-7A5D4AB2)
                mate_event = "slower_mate"
        elif after_mate == 0:
            mate_event = None
        elif after_mate > before_mate:
            # Unified with scripts/analyze_pgn.py resolve_canonical_mate_info:
            # delta >= delayed_min_delta (4) -> delayed_mate; delta 1..3 -> slower_mate.
            delta = int(after_mate) - int(before_mate)
            if delta >= int(delayed_min_delta):
                mate_event = "delayed_mate"
            elif delta >= 1:
                mate_event = "slower_mate"
    elif before_mate is not None and before_mate < 0:
        # D-D01AE79C fix: facing forced mate against.
        # Faster forced mate against (|after| < |before|) is ALWAYS allowed_mate.
        # Any move disagreeing with oracleBestSan (is_best=False) while remaining in
        # forced mate against must NEVER report mateEvent=None.
        if after_mate is not None and after_mate < 0:
            if abs(int(after_mate)) < abs(int(before_mate)) or is_best is False:
                mate_event = "allowed_mate"
    elif before_mate is None and after_mate is not None and after_mate < 0:
        mate_event = "allowed_mate"

    return {
        "winBefore": round(wb, 4),
        "winAfter": round(wa, 4),
        "winLoss": round(win_loss, 4),
        "cpBeforeCapped": round(eff_before, 1),
        "cpAfterCapped": round(eff_after, 1),
        "cpLossCapped": round(cp_loss, 1),
        "mateEvent": mate_event,
    }


def _load_tuned_oracle_thresholds() -> Tuple[Dict[str, float], float, int]:
    """Load unified thresholds/winScale/mateCap from root `tuned_params.json` when enabled."""
    from pathlib import Path
    import json as _json

    tp_path = Path(__file__).resolve().parents[2] / "tuned_params.json"
    if not tp_path.is_file():
        return {}, DEFAULT_WIN_SCALE, DEFAULT_MATE_CAP_CP
    try:
        tp = _json.loads(tp_path.read_text(encoding="utf-8"))
    except Exception:
        return {}, DEFAULT_WIN_SCALE, DEFAULT_MATE_CAP_CP
    if not isinstance(tp, dict) or tp.get("enabled") is not True:
        return {}, DEFAULT_WIN_SCALE, DEFAULT_MATE_CAP_CP
    win_scale = float(tp.get("winProbScale") or DEFAULT_WIN_SCALE)
    mate_cap = int(tp.get("mateScoreCapCp") or DEFAULT_MATE_CAP_CP)
    std = ((tp.get("thresholds") or {}).get("standard")) or {}
    if not isinstance(std, dict):
        return {}, win_scale, mate_cap
    mapped = {
        "bestMaxWinLoss": float(std.get("bestMaxWinLoss", 0.0)) / 100.0,
        "excellentMaxWinLoss": float(std.get("excellentMaxWinLoss", 3.5)) / 100.0,
        "goodMaxWinLoss": float(std.get("goodMaxWinLoss", std.get("inaccuracyMinWinLoss", 5.0))) / 100.0,
        "inaccuracyMaxWinLoss": float(std.get("mistakeMinWinLoss", 13.0)) / 100.0,
        "mistakeMaxWinLoss": float(std.get("blunderMinWinLoss", 20.0)) / 100.0,
        "inaccuracyMinCpLoss": float(std.get("inaccuracyMinCpLoss", 100.0)),
        "mistakeMinCpLoss": float(std.get("mistakeMinCpLoss", 150.0)),
        "subWinLossCpInaccuracyFloor": float(std.get("subWinLossCpInaccuracyFloor", 4.0)) / 100.0,
        "subWinLossCpMistakeFloor": float(std.get("subWinLossCpMistakeFloor", 7.0)) / 100.0,
    }
    return mapped, win_scale, mate_cap


def classify_from_win_loss(
    win_loss: float,
    mate_event: Optional[str],
    is_best: bool = False,
    is_book: bool = False,
    is_forced: bool = False,
    is_legal_draw_hold: bool = False,
    thresholds: Optional[Dict[str, float]] = None,
    cp_loss: Optional[float] = None,
    before_mate: Optional[int] = None,
    after_mate: Optional[int] = None,
) -> str:
    """Deterministic classification from unified Win% + CP loss with legal exemptions."""
    if is_book:
        return "book"
    if is_forced:
        return "forced"
    tuned_map, _, _ = _load_tuned_oracle_thresholds()
    t = {**tuned_map, **(thresholds or {})}
    best_max = float(t.get("bestMaxWinLoss", 0.0))
    exc_max = float(t.get("excellentMaxWinLoss", 0.035))
    good_max = float(t.get("goodMaxWinLoss", 0.05))
    inacc_max = float(t.get("inaccuracyMaxWinLoss", 0.13))
    mist_max = float(t.get("mistakeMaxWinLoss", 0.20))
    inacc_min_cp = float(t.get("inaccuracyMinCpLoss", 100.0))
    mist_min_cp = float(t.get("mistakeMinCpLoss", 150.0))
    sub_inacc_floor = float(t.get("subWinLossCpInaccuracyFloor", 0.04))
    sub_mist_floor = float(t.get("subWinLossCpMistakeFloor", 0.07))
    cp_val = float(cp_loss) if cp_loss is not None else 0.0

    # Only honor legal draw holds when Win% loss is actually small; never mask a blunder (e.g. D-971D546A)
    if is_legal_draw_hold and mate_event is None and win_loss <= good_max:
        return "best" if is_best else "good"
    # D-45E46FBC fix: the #1 engine move is NEVER a blunder/miss even if deeper search sees mate against
    if is_best:
        return "best"
    if mate_event == "allowed_mate":
        return "blunder"
    if mate_event in ("missed_mate", "lost_mate_to_position"):
        return "miss"
    # D-25E5B3AD fix: a non-best move with `delayed_mate` (disagreeing with oracleBestSan) is NEVER `best`
    if mate_event == "delayed_mate":
        return "inaccuracy"

    # D-D01AE79C & analyze_pgn.py parity:
    # - A non-best move with slower_mate is NEVER best (matches analyze_pgn.py).
    # - A non-best move facing forced mate against is NEVER best.
    facing_forced_mate_against = (
        (before_mate is not None and before_mate < 0)
        or (after_mate is not None and after_mate < 0)
    )
    if mate_event == "slower_mate":
        if win_loss >= mist_max:
            return "blunder"
        if win_loss >= inacc_max or (cp_val >= mist_min_cp and win_loss >= sub_mist_floor):
            return "mistake"
        if win_loss >= good_max or (cp_val >= inacc_min_cp and win_loss >= sub_inacc_floor):
            return "inaccuracy"
        return "excellent" if win_loss <= exc_max else "good"
    if facing_forced_mate_against:
        return "blunder" if win_loss >= mist_max else ("mistake" if win_loss >= inacc_max else "good")

    if win_loss <= best_max and cp_val <= 0.0:
        return "best" if win_loss == 0.0 else "excellent"
    if win_loss >= mist_max:
        return "blunder"
    if win_loss >= inacc_max or (cp_val >= mist_min_cp and win_loss >= sub_mist_floor):
        return "mistake"
    if win_loss >= good_max or (cp_val >= inacc_min_cp and win_loss >= sub_inacc_floor):
        return "inaccuracy"
    if win_loss <= exc_max:
        return "excellent"
    return "good"


def compute_caps_and_metrics(moves: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """Compute CAPS-like accuracy, ACPL, critical accuracy, and horizon-protected ratio."""
    if not moves:
        return {
            "caps": None,
            "acpl": None,
            "criticalAccuracy": None,
            "horizonProtectedRatio": 0.0,
        }
    move_accs: List[float] = []
    cp_losses: List[float] = []
    crit_accs: List[float] = []
    hp_count = 0
    for mv in moves:
        if mv.get("isBook") or mv.get("isForced"):
            continue
        wl = float(mv.get("winLoss") or 0.0)
        acc = max(0.0, min(100.0, 103.1668 * math.exp(-4.35 * wl) - 3.1669))
        move_accs.append(acc)
        cp_losses.append(float(mv.get("cpLossCapped") or mv.get("cpLoss") or 0.0))
        if mv.get("isCritical"):
            crit_accs.append(acc)
        if mv.get("horizonProtected"):
            hp_count += 1
    if not move_accs:
        return {
            "caps": 100.0,
            "acpl": 0.0,
            "criticalAccuracy": 100.0,
            "horizonProtectedRatio": 0.0,
        }
    return {
        "caps": round(sum(move_accs) / len(move_accs), 2),
        "acpl": round(sum(cp_losses) / len(cp_losses), 1),
        "criticalAccuracy": round(sum(crit_accs) / len(crit_accs), 2) if crit_accs else None,
        "horizonProtectedRatio": round(hp_count / max(1, len(move_accs)), 4),
    }


def _score_to_cp_mate(score_obj: Any, pov_white: bool = True) -> Tuple[Optional[float], Optional[int]]:
    s = score_obj.white() if pov_white else score_obj.black()
    if s.is_mate():
        return None, s.mate()
    val = s.score()
    return (float(val) if val is not None else None), None


def _is_severity_gap(cls_a: str, cls_b: str) -> bool:
    order = {
        "brilliant": 0,
        "great": 0,
        "best": 0,
        "excellent": 0,
        "book": 0,
        "forced": 0,
        "good": 1,
        "inaccuracy": 2,
        "mistake": 3,
        "miss": 4,
        "blunder": 4,
    }
    return abs(order.get(cls_a, 1) - order.get(cls_b, 1)) >= 2


def audit_arabic_text_and_numbers(
    analyzer_result: Dict[str, Any],
    game_id: str,
    mate_cap: int = DEFAULT_MATE_CAP_CP,
) -> List[Dict[str, Any]]:
    """Deterministic auditor comparing numeric metrics vs Arabic explanation text in the report."""
    defects: List[Dict[str, Any]] = []
    moves = analyzer_result.get("moves") or []

    for mv in moves:
        ply = mv.get("ply")
        fen = mv.get("fenBefore") or mv.get("fen")
        cls = str(mv.get("classification") or "")
        wl_raw = mv.get("winLoss")
        cp_raw = mv.get("evalDiffCp")
        explanation = str(mv.get("classificationReasonAr") or mv.get("explanationAr") or "")

        # 1. Detect mate-delta leak (e.g. Δ=+938.69 or > mate_cap*2 cp jumps)
        for fld in ("evalDiffCp", "cpLoss", "delta"):
            v = mv.get(fld)
            if isinstance(v, (int, float)) and math.isfinite(v) and abs(float(v)) > float(mate_cap) * 2.5:
                # Ignore legitimately large capped values only if mateEvent is null and >2500
                defects.append({
                    "fingerprint": f"numeric_unbounded_delta:{fld}",
                    "severity": "blocker",
                    "category": "numeric_integrity",
                    "rootFamily": "numeric_or_sign",
                    "canonicalRule": f"unbounded_delta_{fld}",
                    "affectedFiles": ["scripts/analyze_pgn.py", "src/review/math.ts"],
                    "evidence": {
                        "gameId": game_id,
                        "ply": ply,
                        "san": mv.get("san"),
                        "fen": fen,
                        "field": fld,
                        "actual": v,
                        "expected": f"[-{mate_cap * 2},{mate_cap * 2}]",
                        "ruleCode": mv.get("ruleCode") or mv.get("classificationRuleCode"),
                        "analyzerReasonAr": mv.get("analyzerReasonAr") or explanation or None,
                    },
                    "rootCauseHypothesis": f"حقل {fld} يحتوي قفزة رقمية غير مفصولة عن المات (مثل Δ كبير جداً).",
                })

        # 2. Detect giant eval jumps embedded in Arabic explanation text
        if explanation:
            for match in _ARABIC_EVAL_RE.finditer(explanation):
                try:
                    num = abs(float(match.group(1).replace("−", "-")))
                except ValueError:
                    continue
                if num > 100.0:
                    defects.append({
                        "fingerprint": "arabic_unbounded_eval_delta",
                        "severity": "blocker",
                        "category": "numeric_arabic_mismatch",
                        "rootFamily": "numeric_or_sign",
                        "canonicalRule": "arabic_unbounded_eval_delta",
                        "affectedFiles": ["scripts/analyze_pgn.py"],
                        "evidence": {
                            "gameId": game_id,
                            "ply": ply,
                            "san": mv.get("san"),
                            "fen": fen,
                            "field": "classificationReasonAr",
                            "actual": match.group(0),
                            "expected": f"[-{mate_cap * 2},{mate_cap * 2}]",
                            "ruleCode": mv.get("ruleCode") or mv.get("classificationRuleCode"),
                            "analyzerReasonAr": explanation[:240],
                        },
                        "rootCauseHypothesis": "تسريب فرق تقييم كش مات خام داخل النص العربي بدلاً من نسبة الفوز.",
                    })
                    break

            # 3. Calling a near-zero-loss non-mate move a catastrophic blunder
            if (
                any(w in explanation for w in _ARABIC_BLUNDER_WORDS)
                and isinstance(wl_raw, (int, float))
                and wl_raw <= 0.02
                and mv.get("mateEvent") is None
                and cls not in ("blunder", "miss")
            ):
                canonical_exp = cls if cls in CANONICAL_EXPECTED_CLASSES else "good"
                defects.append({
                    "fingerprint": "arabic_blunder_word_on_safe_move",
                    "severity": "significant",
                    "category": "numeric_arabic_mismatch",
                    "affectedFiles": ["scripts/analyze_pgn.py"],
                    "evidence": {
                        "gameId": game_id,
                        "ply": ply,
                        "san": mv.get("san"),
                        "fen": fen,
                        "field": "classificationReasonAr",
                        "actual": {"classification": cls, "winLoss": wl_raw, "textSnippet": explanation[:120]},
                        "expected": canonical_exp,
                        "analyzerWinLoss": wl_raw,
                        "analyzerCpLoss": cp_raw,
                        "ruleCode": mv.get("ruleCode") or mv.get("classificationRuleCode"),
                        "analyzerReasonAr": explanation[:240],
                    },
                    "rootCauseHypothesis": "الشرح العربي يصف نقلة آمنة بأنها خطأ فادح رغم ضآلة خسارة نسبة الفوز.",
                })

            # 4. Contradiction between mate distance mentioned in Arabic and actual mateEvent/mate
            mate_in_text = _ARABIC_MATE_RE.search(explanation)
            if mate_in_text and mv.get("bestMate") is not None:
                try:
                    mentioned_n = int(mate_in_text.group(1))
                    actual_n = abs(int(mv["bestMate"]))
                    if mentioned_n != actual_n and actual_n <= 15:
                        defects.append({
                            "fingerprint": "arabic_mate_distance_mismatch",
                            "severity": "significant",
                            "category": "numeric_arabic_mismatch",
                            "affectedFiles": ["scripts/analyze_pgn.py"],
                            "evidence": {
                                "gameId": game_id,
                                "ply": ply,
                                "san": mv.get("san"),
                                "fen": fen,
                                "field": "classificationReasonAr",
                                "actual": f"M{mentioned_n}",
                                "expected": f"M{actual_n}",
                                "analyzerMateIn": mv.get("mateIn") if mv.get("mateIn") is not None else mv.get("mateMoves"),
                                "ruleCode": mv.get("ruleCode") or mv.get("classificationRuleCode"),
                                "analyzerReasonAr": explanation[:240],
                            },
                            "rootCauseHypothesis": "عدد نقلات الكش مات المذكور في النص العربي لا يطابق قيمة bestMate.",
                        })
                except Exception:
                    pass

        # 5. Blunder/mistake with literally 0 loss and no mate event
        if (
            cls in ("blunder", "mistake")
            and isinstance(wl_raw, (int, float))
            and wl_raw == 0.0
            and isinstance(cp_raw, (int, float))
            and cp_raw == 0.0
            and mv.get("mateEvent") is None
        ):
            defects.append({
                "fingerprint": "zero_loss_marked_bad",
                "severity": "significant",
                "category": "classification_error",
                "rootFamily": "over_penalize",
                "canonicalRule": "zero_loss_marked_bad",
                "affectedFiles": ["scripts/analyze_pgn.py", "src/review/classifier.ts"],
                "evidence": {
                    "gameId": game_id,
                    "ply": ply,
                    "san": mv.get("san"),
                    "fen": fen,
                    "field": "classification",
                    "actual": {"classification": cls, "winLoss": wl_raw, "evalDiffCp": cp_raw},
                    "expected": "best",
                    "analyzerWinLoss": wl_raw,
                    "analyzerCpLoss": cp_raw,
                    "ruleCode": mv.get("ruleCode") or mv.get("classificationRuleCode"),
                    "analyzerReasonAr": explanation[:240] if explanation else None,
                },
                "rootCauseHypothesis": "تصنيف نقلة بخسارة 0 وبدون تهديد مات على أنها خطأ/خطأ فادح.",
            })

    return defects


def _extract_meta_fields(game_meta: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    if not isinstance(game_meta, dict):
        return {}
    keys = (
        "source",
        "rating",
        "whiteRating",
        "blackRating",
        "timeControl",
        "category",
        "halfmoveClock",
        "ratingBand",
    )
    return {k: game_meta.get(k) for k in keys if game_meta.get(k) is not None}


def _first_present(obj: Dict[str, Any], *keys: str) -> Any:
    for k in keys:
        val = obj.get(k)
        if val is not None:
            return val
    return None


def _to_float_or_none(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def compare_analyzer_with_oracle(
    analyzer_moves: Sequence[Dict[str, Any]],
    oracle_moves: Sequence[Dict[str, Any]],
    game_id: str,
    game_meta: Optional[Dict[str, Any]] = None,
    inconclusive_out: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    """Compare real analyzer move classifications/best moves against deterministic Oracle."""
    defects: List[Dict[str, Any]] = []
    oracle_by_ply = {int(m["ply"]): m for m in oracle_moves if m.get("ply") is not None}
    meta_fields = _extract_meta_fields(game_meta)

    for mv in analyzer_moves:
        ply = mv.get("ply")
        if ply is None or int(ply) not in oracle_by_ply:
            continue
        om = oracle_by_ply[int(ply)]
        a_cls = str(mv.get("classification") or "")
        o_cls_raw = om.get("classification")
        o_eval_status = str(om.get("evaluationStatus") or "valid").strip().lower()
        if o_eval_status != "valid" or not o_cls_raw:
            if inconclusive_out is not None:
                inconclusive_out.append({
                    "gameId": game_id,
                    "ply": int(ply),
                    "san": mv.get("san") or om.get("san"),
                    "status": o_eval_status if o_eval_status != "valid" else "missing_reference_eval",
                    "reason": om.get("inconclusiveReason") or "missing_oracle_classification_or_eval",
                })
            continue
        o_cls = str(o_cls_raw)
        san = str(om.get("san") or mv.get("san") or "").strip()
        best_san = str(om.get("bestSan") or "").strip()
        a_best_san = mv.get("bestMoveSan")
        a_wl = _to_float_or_none(mv.get("winLoss"))
        o_wl = _to_float_or_none(om.get("winLoss"))
        a_cp = _to_float_or_none(mv.get("cpLoss"))
        o_cp = _to_float_or_none(om.get("cpLossCapped"))
        a_wl_pct = a_wl if a_wl is not None else 0.0
        o_wl_pct = (o_wl * 100.0) if (o_wl is not None and o_wl <= 1.0) else (o_wl if o_wl is not None else 0.0)

        # D-262C8B80 fix: strictly align evalBefore/evalAfter sign perspective to White-POV
        # matching scripts/analyze_pgn.py (`evalPerspective: "white"`). Never mix bestCpMover/playedCpMover.
        a_eval_before = _first_present(mv, "cpBeforeWhite", "evalBefore", "bestScoreCpWhite")
        a_eval_after = _first_present(mv, "cpAfterWhite", "evalAfter", "playedMoveScoreCpWhite")
        a_depth = _first_present(mv, "depth", "depthBefore", "pass2Depth", "pass1Depth")
        a_depth_after = _first_present(mv, "depthAfter")
        a_mate_in = _first_present(mv, "mateMoves", "mateIn", "mateBeforeWhite")
        o_eval_before = _first_present(om, "evalBeforeWhite", "evalBefore", "cpBeforeCapped")
        o_eval_after = _first_present(om, "evalAfterWhite", "evalAfter", "cpAfterCapped")
        o_depth = _first_present(om, "depth")
        o_mate_in = _first_present(om, "mateIn")

        # Never record classification_mismatch or tactical_mate_error when oracleDepth < analyzerDepth
        # or oracle node budget < analyzer node budget. Tag outside defects as `inconclusive_depth`.
        a_depth_num = _to_float_or_none(a_depth)
        o_depth_num = _to_float_or_none(o_depth)
        a_nodes_num = _to_float_or_none(_first_present(mv, "nodes", "pass2Nodes", "pass1Nodes"))
        o_nodes_num = _to_float_or_none(_first_present(om, "nodes", "nodeBudget"))
        oracle_depth_low = a_depth_num is not None and o_depth_num is not None and int(o_depth_num) < int(a_depth_num)
        oracle_nodes_low = a_nodes_num is not None and o_nodes_num is not None and float(o_nodes_num) < float(a_nodes_num)
        if oracle_depth_low or oracle_nodes_low:
            if inconclusive_out is not None:
                inconclusive_out.append({
                    "gameId": game_id,
                    "ply": int(ply),
                    "san": san or om.get("san"),
                    "status": "inconclusive_depth",
                    "comparabilityReason": "inconclusive_oracle_depth",
                    "analyzerDepth": a_depth_num,
                    "oracleDepth": o_depth_num,
                    "analyzerNodes": a_nodes_num,
                    "oracleNodes": o_nodes_num,
                })
            continue

        pos_group_key = f"{game_id}:ply{int(ply)}"
        comparability_status = "valid"
        if (a_depth_num is not None and o_depth_num is not None and int(a_depth_num) < int(o_depth_num)):
            comparability_status = "analyzer_shallower_than_oracle"

        if _is_severity_gap(a_cls, o_cls) and not om.get("horizonProtected"):
            sev = "significant"
            # Separate fingerprints so fundamentally different root causes never collide
            if san and best_san and san == best_san and o_cls in ("best", "excellent", "brilliant", "great"):
                fp = f"oracle_best_move_penalized:{a_cls}_vs_{o_cls}"
                divergence_type = "best_move_penalized"
                hyp = (
                    f"النقلة {san} عند ply {ply} مطابقة لأفضل نقلة محرك (oracleBestSan={best_san}، "
                    f"oracleWinLoss={round(o_wl_pct, 2)}%) لكن المحلل أعطاها {a_cls} "
                    f"({round(a_wl_pct, 2)}% / {a_cp if a_cp is not None else 'n/a'}cp، bestMoveSan={a_best_san or 'n/a'})."
                )
            elif san and best_san and san == best_san and o_cls in ("blunder", "mistake", "inaccuracy"):
                fp = f"oracle_best_move_flagged:{a_cls}_vs_{o_cls}"
                divergence_type = "oracle_best_move_flagged"
                hyp = (
                    f"النقلة {san} عند ply {ply} مطابقة لـ oracleBestSan={best_san} لكن المرجع أعطاها {o_cls} "
                    f"مقابل {a_cls} من المحلل — راجع أولوية is_best في oracle_verifier.py أولاً."
                )
            elif abs(a_wl_pct - o_wl_pct) >= 7.0 or (a_cp is not None and o_cp is not None and abs(a_cp - o_cp) >= 90.0):
                fp = f"oracle_eval_gap:{a_cls}_vs_{o_cls}"
                divergence_type = "eval_depth_gap"
                hyp = (
                    f"تباين تقييم/عمق بين المحلل والمرجع للنقلة {san} عند ply {ply}: "
                    f"المحلل ({a_cls}, {round(a_wl_pct, 2)}% / {a_cp if a_cp is not None else 'n/a'}cp, depth={a_depth}) "
                    f"مقابل المرجع ({o_cls}, {round(o_wl_pct, 2)}% / {o_cp if o_cp is not None else 'n/a'}cp, "
                    f"depth={o_depth}, أفضل نقلة: {best_san})."
                )
            else:
                fp = f"oracle_cls_gap:{a_cls}_vs_{o_cls}"
                divergence_type = "classification_threshold_gap"
                hyp = (
                    f"اختلاف تصنيف النقلة {san} عند ply {ply}: المحلل أعطى {a_cls} "
                    f"بينما Oracle العميق أعطى {o_cls} (أفضل نقلة: {best_san})."
                )

            evidence: Dict[str, Any] = {
                "gameId": game_id,
                **meta_fields,
                "positionGroupKey": pos_group_key,
                "comparabilityStatus": comparability_status,
                "ply": int(ply),
                "fen": om.get("fenBefore"),
                "san": san or om.get("san"),
                "field": "classification",
                "actual": a_cls,
                "expected": o_cls,
                "divergenceType": divergence_type,
                "evalPerspective": "white",
                "oracleWinLoss": om.get("winLoss"),
                "oracleCpLossCapped": om.get("cpLossCapped"),
                "oracleEvalBefore": o_eval_before,
                "oracleEvalAfter": o_eval_after,
                "oracleDepth": o_depth,
                "oracleMateEvent": om.get("mateEvent"),
                "oracleMateIn": o_mate_in,
                "oracleHorizonProtected": bool(om.get("horizonProtected")),
                "oracleBestSan": om.get("bestSan"),
                "oraclePv": om.get("pvSan", [])[:5],
                "analyzerEvalBefore": a_eval_before,
                "analyzerEvalAfter": a_eval_after,
                "analyzerDepth": a_depth,
                "analyzerDepthAfter": a_depth_after,
                "analyzerBestSan": a_best_san,
                "analyzerWinLoss": mv.get("winLoss"),
                "analyzerCpLoss": mv.get("cpLoss"),
                "analyzerMateEvent": mv.get("mateEvent"),
                "analyzerMateIn": a_mate_in,
                "ruleCode": _first_present(mv, "ruleCode", "classificationRuleCode"),
                "analyzerReasonAr": _first_present(mv, "analyzerReasonAr", "classificationReasonAr"),
            }
            root_family = classify_root_family(
                category="classification_mismatch",
                canonical_rule=str(divergence_type),
                analyzer_label=a_cls,
                oracle_label=o_cls,
            )
            canonical_rule = str(_first_present(mv, "ruleCode", "classificationRuleCode") or divergence_type)
            defects.append({
                "fingerprint": fp,
                "positionGroupKey": pos_group_key,
                "severity": sev,
                "category": "classification_mismatch",
                "rootFamily": root_family,
                "canonicalRule": canonical_rule,
                "affectedFiles": ["scripts/analyze_pgn.py", "src/review/classifier.ts"],
                "evidence": evidence,
                "rootCauseHypothesis": hyp,
            })

        # Missed mate vs no mateEvent reported
        if om.get("mateEvent") == "allowed_mate" and mv.get("mateEvent") is None and a_cls not in ("blunder", "miss"):
            defects.append({
                "fingerprint": "oracle_missed_allowed_mate",
                "positionGroupKey": pos_group_key,
                "severity": "significant",
                "category": "tactical_mate_error",
                "rootFamily": "missed_forced_mate",
                "canonicalRule": "allowed_mate_missed",
                "affectedFiles": ["scripts/analyze_pgn.py"],
                "evidence": {
                    "gameId": game_id,
                    **meta_fields,
                    "positionGroupKey": pos_group_key,
                    "comparabilityStatus": comparability_status,
                    "ply": int(ply),
                    "fen": om.get("fenBefore"),
                    "san": san or om.get("san"),
                    "field": "mateEvent",
                    "actual": None,
                    "expected": "allowed_mate",
                    "oracleDepth": o_depth,
                    "oracleMateIn": o_mate_in,
                    "analyzerDepth": a_depth,
                    "analyzerMateIn": a_mate_in,
                    "ruleCode": _first_present(mv, "ruleCode", "classificationRuleCode"),
                    "analyzerReasonAr": _first_present(mv, "analyzerReasonAr", "classificationReasonAr"),
                },
                "rootCauseHypothesis": f"المحلل لم يرصد السماح بكش مات قسري للنقلة {san or om.get('san')} عند ply {ply} رصده Oracle العميق.",
            })

    return defects


def _find_stockfish_binary() -> Optional[str]:
    env_path = os.environ.get("STOCKFISH_PATH", "").strip()
    if env_path and os.path.isfile(env_path):
        return env_path
    for candidate in (
        shutil.which("stockfish"),
        "/usr/local/bin/stockfish",
        "/usr/games/stockfish",
        "/usr/bin/stockfish",
    ):
        if candidate and os.path.isfile(candidate):
            return candidate
    return None


def _extract_engine_returncode_and_stderr(engine: Any, exc: BaseException) -> Tuple[Optional[int], str]:
    rc: Optional[int] = None
    stderr_txt = ""
    if engine is not None:
        proc = getattr(engine, "transport", None)
        if proc is None:
            proto = getattr(engine, "protocol", None)
            proc = getattr(proto, "transport", None) if proto is not None else None
        if proc is not None:
            get_rc = getattr(proc, "get_returncode", None)
            if callable(get_rc):
                try:
                    rc = get_rc()
                except Exception:
                    rc = None
            elif hasattr(proc, "returncode"):
                rc = getattr(proc, "returncode", None)
            stderr_obj = getattr(proc, "get_pipe_transport", None)
            if callable(stderr_obj):
                try:
                    err_pipe = stderr_obj(2)
                    if err_pipe is not None and hasattr(err_pipe, "read"):
                        raw = err_pipe.read()
                        stderr_txt = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
                except Exception:
                    pass
            if not stderr_txt:
                direct_err = getattr(proc, "stderr", None)
                if direct_err is not None and callable(getattr(direct_err, "read", None)):
                    try:
                        raw = direct_err.read()
                        stderr_txt = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
                    except Exception:
                        pass
    if rc is None:
        m = re.search(r"exit code:\s*(-?\d+)", str(exc))
        if m:
            try:
                rc = int(m.group(1))
            except ValueError:
                rc = None
    return rc, redact_secrets(stderr_txt).strip()[:600]


def _safe_quit_engine(engine: Any) -> None:
    if engine is None:
        return
    try:
        engine.quit()
    except Exception:
        pass
    try:
        close_fn = getattr(engine, "close", None)
        if callable(close_fn):
            close_fn()
    except Exception:
        pass
    proc = getattr(engine, "transport", None)
    if proc is None:
        proto = getattr(engine, "protocol", None)
        proc = getattr(proto, "transport", None) if proto is not None else None
    if proc is not None:
        for method_name in ("terminate", "kill"):
            fn = getattr(proc, method_name, None)
            if callable(fn):
                try:
                    fn()
                except Exception:
                    pass


def _log_engine_crash(
    *,
    component: str,
    game_id: str,
    ply: Any,
    fen: str,
    last_move: Optional[str],
    sf_path: str,
    threads: int,
    hash_mb: int,
    engine: Any,
    exc: BaseException,
    attempt: str,
) -> None:
    rc, stderr_txt = _extract_engine_returncode_and_stderr(engine, exc)
    print(
        f"[{component}] ENGINE CRASH ({attempt}): {type(exc).__name__}: {exc}\n"
        f"  game_id={game_id} | ply={ply} | last_move={last_move or 'none'}\n"
        f"  fen={fen}\n"
        f"  stockfish_path={sf_path} | Threads={threads} | Hash={hash_mb}MB | returncode={rc}\n"
        f"  stderr={stderr_txt or '<empty>'}",
        file=sys.stderr,
        flush=True,
    )


def _spawn_oracle_engine(sf_path: str, chess_engine_mod: Any, threads: int, hash_mb: int) -> Any:
    eng = chess_engine_mod.SimpleEngine.popen_uci(sf_path)
    eng.configure({"Threads": max(1, int(threads)), "Hash": max(16, int(hash_mb))})
    try:
        proto = getattr(eng, "protocol", None)
        if proto is not None and hasattr(proto, "send_line"):
            proto.send_line("ucinewgame")
        eng.ping()
    except Exception:
        pass
    return eng


def _is_analyzable_board(board: Any) -> bool:
    if board is None:
        return False
    if not board.is_valid():
        return False
    if board.is_game_over(claim_draw=True):
        return False
    return int(board.legal_moves.count()) > 0


def _analyse_with_single_recovery(
    *,
    engine_holder: List[Any],
    cfg_holder: List[Tuple[int, int]],
    board: Any,
    limit: Any,
    multipv: int,
    chess_engine_mod: Any,
    sf_path: str,
    game_id: str,
    ply: Any,
    last_move: Optional[str],
    recovery_used: List[bool],
) -> Any:
    """Run engine.analyse sequentially with board guard and AT MOST one restart (Threads=1, Hash=64)."""
    if not _is_analyzable_board(board):
        return []
    legal_count = max(1, int(board.legal_moves.count()))
    eff_mpv = max(1, min(int(multipv), legal_count))
    fen = board.fen()
    cur_threads, cur_hash = cfg_holder[0]
    engine = engine_holder[0]
    try:
        if engine is None:
            raise chess_engine_mod.EngineTerminatedError("Oracle engine instance is None")
        return engine.analyse(board, limit, multipv=eff_mpv)
    except (chess_engine_mod.EngineTerminatedError, OSError) as exc:
        _log_engine_crash(
            component="oracle_verifier",
            game_id=game_id,
            ply=ply,
            fen=fen,
            last_move=last_move,
            sf_path=sf_path,
            threads=cur_threads,
            hash_mb=cur_hash,
            engine=engine,
            exc=exc,
            attempt="initial",
        )
        _safe_quit_engine(engine)
        engine_holder[0] = None
        if recovery_used[0]:
            raise RuntimeError(
                f"Oracle Stockfish crashed again on {game_id} ply={ply} fen={fen} "
                f"after single recovery retry: {type(exc).__name__}: {exc}"
            ) from exc
        recovery_used[0] = True
        rec_threads, rec_hash = 1, 64
        rec_engine = _spawn_oracle_engine(sf_path, chess_engine_mod, rec_threads, rec_hash)
        engine_holder[0] = rec_engine
        cfg_holder[0] = (rec_threads, rec_hash)
        try:
            return rec_engine.analyse(board, limit, multipv=eff_mpv)
        except (chess_engine_mod.EngineTerminatedError, OSError) as retry_exc:
            _log_engine_crash(
                component="oracle_verifier",
                game_id=game_id,
                ply=ply,
                fen=fen,
                last_move=last_move,
                sf_path=sf_path,
                threads=rec_threads,
                hash_mb=rec_hash,
                engine=rec_engine,
                exc=retry_exc,
                attempt="recovery_retry_1",
            )
            _safe_quit_engine(rec_engine)
            engine_holder[0] = None
            raise RuntimeError(
                f"Oracle Stockfish crashed twice on same position ({game_id} ply={ply} fen={fen}): "
                f"{type(retry_exc).__name__}: {retry_exc}"
            ) from retry_exc


def verify_game_with_oracle(
    pgn_text: str,
    game_id: str,
    analyzer_result: Optional[Dict[str, Any]],
    config: Dict[str, Any],
    game_meta: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Run two-pass deterministic Stockfish verification + numeric/Arabic audit.

    If Stockfish or python-chess is unavailable in a local test container, runs the
    deterministic numeric/Arabic audit honestly and marks `oracleRan: False`.
    """
    oracle_cfg = config.get("oracle") or {}
    tuned_thresholds, tuned_scale, tuned_mate_cap = _load_tuned_oracle_thresholds()
    mate_cap = int(tuned_mate_cap if tuned_thresholds else (oracle_cfg.get("mateScoreCapCp") or DEFAULT_MATE_CAP_CP))
    win_scale = float(tuned_scale if tuned_thresholds else (oracle_cfg.get("winProbScale") or DEFAULT_WIN_SCALE))
    thresholds = {**(oracle_cfg.get("cpLossThresholds") or {}), **tuned_thresholds} if tuned_thresholds else (oracle_cfg.get("cpLossThresholds") or {})
    crit_swing = float(oracle_cfg.get("criticalSwingCp") or 90)
    horizon_diff = float(oracle_cfg.get("horizonTrapDiffCp") or 140)

    defects: List[Dict[str, Any]] = []
    if analyzer_result:
        defects.extend(audit_arabic_text_and_numbers(analyzer_result, game_id, mate_cap=mate_cap))

    sf_path = _find_stockfish_binary()
    if not sf_path:
        return {
            "oracleRan": False,
            "oracleSkipReason": "stockfish binary not installed in runtime",
            "moves": [],
            "metrics": compute_caps_and_metrics([]),
        }, defects

    try:
        import chess  # type: ignore
        import chess.engine  # type: ignore
        import chess.pgn  # type: ignore
    except ImportError:
        return {
            "oracleRan": False,
            "oracleSkipReason": "python-chess not installed in runtime",
            "moves": [],
            "metrics": compute_caps_and_metrics([]),
        }, defects

    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if game is None:
        defects.append({
            "fingerprint": "oracle_pgn_parse_failed",
            "severity": "blocker",
            "category": "pgn_invalid",
            "affectedFiles": ["lab/core/game_factory.py"],
            "evidence": {"gameId": game_id, "field": "pgn", "actual": "unparseable", "expected": "valid_pgn"},
            "rootCauseHypothesis": "تعذر تحليل PGN بواسطة python-chess.",
        })
        return {"oracleRan": False, "oracleSkipReason": "pgn_parse_failed", "moves": [], "metrics": {}}, defects

    env_threads = os.environ.get("STOCKFISH_THREADS", "").strip()
    env_hash = os.environ.get("STOCKFISH_HASH_MB", "").strip()
    threads_cfg = int(env_threads) if env_threads.isdigit() else int(oracle_cfg.get("threads") or 1)
    auto_threads = max(1, min(2, threads_cfg if threads_cfg > 0 else 1))
    hash_mb_raw = int(env_hash) if env_hash.isdigit() else int(oracle_cfg.get("hashMb") or 128)
    hash_mb = max(32, min(256, hash_mb_raw))
    sweep_depth = int(oracle_cfg.get("sweepDepth") or 14)
    sweep_mpv = int(oracle_cfg.get("sweepMultiPv") or 3)
    deep_depth = int(oracle_cfg.get("deepDepth") or 20)
    deep_nodes = int(oracle_cfg.get("deepNodes") or 0)
    deep_mpv = int(oracle_cfg.get("deepMultiPv") or 4)
    runner_cfg = config.get("runner") or {}
    oracle_timeout_sec = max(
        30,
        int(oracle_cfg.get("oracleTimeoutSec") or runner_cfg.get("oracleTimeoutSec") or runner_cfg.get("perGameTimeoutSec") or 180),
    )
    deadline_monotonic = time.monotonic() + float(oracle_timeout_sec)
    oracle_timed_out = False

    analyzer_by_ply = {
        int(m["ply"]): m for m in (analyzer_result or {}).get("moves", []) if m.get("ply") is not None
    }

    engine_holder: List[Any] = [None]
    cfg_holder: List[Tuple[int, int]] = [(auto_threads, hash_mb)]
    recovery_used: List[bool] = [False]
    oracle_moves: List[Dict[str, Any]] = []
    try:
        engine_holder[0] = _spawn_oracle_engine(sf_path, chess.engine, auto_threads, hash_mb)

        board = game.board()
        mainline = list(game.mainline_moves())

        # Pass 1: Fast sweep (sequential, validated board, per-call time cap, single-retry crash recovery)
        sweep_infos: List[List[Dict[str, Any]]] = []
        fens_before: List[str] = []
        prev_uci: Optional[str] = None
        for ply_idx, mv in enumerate(mainline):
            remaining_sec = deadline_monotonic - time.monotonic()
            if remaining_sec <= 0:
                oracle_timed_out = True
                print(
                    f"[oracle_verifier] TIMEOUT in Pass 1 for {game_id} at ply={ply_idx + 1} (limit={oracle_timeout_sec}s)",
                    flush=True,
                )
                break
            fens_before.append(board.fen())
            if not _is_analyzable_board(board):
                sweep_infos.append([])
                break
            cur_sweep_limit = chess.engine.Limit(depth=sweep_depth, time=min(8.0, max(1.0, remaining_sec)))
            info = _analyse_with_single_recovery(
                engine_holder=engine_holder,
                cfg_holder=cfg_holder,
                board=board,
                limit=cur_sweep_limit,
                multipv=sweep_mpv,
                chess_engine_mod=chess.engine,
                sf_path=sf_path,
                game_id=game_id,
                ply=ply_idx + 1,
                last_move=prev_uci,
                recovery_used=recovery_used,
            )
            sweep_infos.append(info if isinstance(info, list) else ([info] if info else []))
            board.push(mv)
            prev_uci = mv.uci()
        final_remaining = deadline_monotonic - time.monotonic()
        final_info = (
            _analyse_with_single_recovery(
                engine_holder=engine_holder,
                cfg_holder=cfg_holder,
                board=board,
                limit=chess.engine.Limit(depth=sweep_depth, time=min(8.0, max(1.0, final_remaining))),
                multipv=1,
                chess_engine_mod=chess.engine,
                sf_path=sf_path,
                game_id=game_id,
                ply=len(mainline),
                last_move=prev_uci,
                recovery_used=recovery_used,
            )
            if (not oracle_timed_out and final_remaining > 0 and _is_analyzable_board(board))
            else []
        )
        final_list = final_info if isinstance(final_info, list) else ([final_info] if final_info else [])

        # Build Pass 1 records and decide Pass 2 adaptive deepening
        board = game.board()
        for ply_idx, mv in enumerate(mainline):
            ply = ply_idx + 1
            if ply_idx >= len(sweep_infos):
                break
            fen_b = board.fen()
            mover_white = board.turn == chess.WHITE
            san = board.san(mv)
            legal_count = board.legal_moves.count()
            is_capture = board.is_capture(mv)
            is_promo = mv.promotion is not None
            is_ep = board.is_en_passant(mv)
            is_castle = board.is_castling(mv)
            is_check = board.gives_check(mv)
            near_fifty = board.halfmove_clock >= 90
            can_claim_fifty = board.can_claim_fifty_moves()

            before_lines = sweep_infos[ply_idx]
            best_line = before_lines[0] if before_lines else None
            best_uci = best_line["pv"][0].uci() if (best_line and best_line.get("pv")) else None
            best_san = board.san(best_line["pv"][0]) if (best_line and best_line.get("pv")) else None
            pv_san: List[str] = []
            if best_line and best_line.get("pv"):
                tmp = board.copy(stack=False)
                for pvm in best_line["pv"][:6]:
                    if pvm in tmp.legal_moves:
                        pv_san.append(tmp.san(pvm))
                        tmp.push(pvm)

            if not (best_line and best_line.get("score") and best_line.get("pv")):
                board.push(mv)
                oracle_moves.append({
                    "ply": ply,
                    "fenBefore": fen_b,
                    "san": san,
                    "playedUci": mv.uci(),
                    "bestUci": None,
                    "bestSan": None,
                    "pvSan": [],
                    "evalBeforeWhite": None,
                    "evalAfterWhite": None,
                    "cpBeforeCapped": None,
                    "cpAfterCapped": None,
                    "cpLossCapped": None,
                    "winLoss": None,
                    "mateEvent": None,
                    "mateIn": None,
                    "classification": None,
                    "evaluationStatus": "inconclusive",
                    "inconclusiveReason": "missing_reference_eval",
                    "depth": 0,
                    "horizonProtected": False,
                })
                continue

            b_cp, b_mate = _score_to_cp_mate(best_line["score"], pov_white=mover_white)
            board.push(mv)
            is_rep = board.is_repetition(3)
            is_legal_draw_hold = bool(is_rep or can_claim_fifty or board.can_claim_fifty_moves())
            is_forced = legal_count == 1

            after_lines = (
                sweep_infos[ply_idx + 1]
                if ply_idx + 1 < len(sweep_infos)
                else final_list
            )
            is_best = best_uci == mv.uci()
            if board.is_checkmate():
                a_cp, a_mate = None, 0
                deltas = {
                    "winBefore": round(win_prob_from_score(b_cp, b_mate, win_scale), 4),
                    "winAfter": 1.0,
                    "winLoss": 0.0,
                    "cpBeforeCapped": round(cap_cp(b_cp, mate_cap), 1),
                    "cpAfterCapped": float(mate_cap),
                    "cpLossCapped": 0.0,
                    "mateEvent": None,
                }
            elif board.is_stalemate() or board.is_insufficient_material() or board.is_seventyfive_moves():
                a_cp, a_mate = 0.0, None
                deltas = compute_safe_delta(
                    b_cp, b_mate, 0.0, None, mate_cap=mate_cap, scale=win_scale, is_best=is_best
                )
            else:
                after_top = after_lines[0] if after_lines else None
                if not (after_top and after_top.get("score")):
                    oracle_moves.append({
                        "ply": ply,
                        "fenBefore": fen_b,
                        "san": san,
                        "playedUci": mv.uci(),
                        "bestUci": best_uci,
                        "bestSan": best_san,
                        "pvSan": pv_san,
                        "evalBeforeWhite": round(b_cp if mover_white else -b_cp, 1),
                        "evalAfterWhite": None,
                        "cpBeforeCapped": round(cap_cp(b_cp, mate_cap), 1),
                        "cpAfterCapped": None,
                        "cpLossCapped": None,
                        "winLoss": None,
                        "mateEvent": None,
                        "mateIn": None,
                        "classification": None,
                        "evaluationStatus": "inconclusive",
                        "inconclusiveReason": "incomplete_search",
                        "depth": int(best_line.get("depth") or sweep_depth),
                        "horizonProtected": False,
                    })
                    continue
                a_cp, a_mate = _score_to_cp_mate(after_top["score"], pov_white=mover_white)
                deltas = compute_safe_delta(
                    b_cp, b_mate, a_cp, a_mate, mate_cap=mate_cap, scale=win_scale, is_best=is_best
                )

            a_mv = analyzer_by_ply.get(ply) or {}
            a_cls = str(a_mv.get("classification") or "")
            a_depth_hint = _to_float_or_none(_first_present(a_mv, "depth", "depthBefore", "pass2Depth", "pass1Depth"))
            p1_cls = classify_from_win_loss(
                deltas["winLoss"],
                deltas["mateEvent"],
                is_best=is_best,
                is_forced=is_forced,
                is_legal_draw_hold=is_legal_draw_hold,
                thresholds=thresholds,
                cp_loss=deltas.get("cpLossCapped"),
                before_mate=b_mate,
                after_mate=a_mate,
            )

            # Decide whether Pass 2 adaptive deepening is warranted
            is_critical = (
                deltas["cpLossCapped"] >= crit_swing
                or deltas["mateEvent"] is not None
                or is_promo
                or is_ep
                or is_castle
                or is_check
                or is_capture
                or is_rep
                or near_fifty
                or (a_cls and _is_severity_gap(a_cls, p1_cls))
            )

            horizon_protected = False
            oracle_depth_used = sweep_depth
            eff_b_cp, eff_b_mate = b_cp, b_mate
            eff_a_cp, eff_a_mate = a_cp, a_mate
            deep_remaining = deadline_monotonic - time.monotonic()
            if is_critical and not board.is_game_over(claim_draw=True) and deep_remaining > 1.0:
                # Match analyzerDepth when analyzer searched deeper than default deep_depth (bounded for safety)
                target_deep = deep_depth
                if a_depth_hint is not None and int(a_depth_hint) > target_deep:
                    target_deep = min(int(a_depth_hint), deep_depth + 4)
                per_call_deep_time = min(15.0, max(1.0, deep_remaining))
                move_deep_limit = (
                    chess.engine.Limit(depth=target_deep, nodes=deep_nodes, time=per_call_deep_time)
                    if deep_nodes > 0 and target_deep == deep_depth
                    else chess.engine.Limit(depth=target_deep, time=per_call_deep_time)
                )
                prev_board = chess.Board(fen_b)
                if not _is_analyzable_board(prev_board):
                    d_lines = []
                else:
                    d_info = _analyse_with_single_recovery(
                        engine_holder=engine_holder,
                        cfg_holder=cfg_holder,
                        board=prev_board,
                        limit=move_deep_limit,
                        multipv=deep_mpv,
                        chess_engine_mod=chess.engine,
                        sf_path=sf_path,
                        game_id=game_id,
                        ply=ply,
                        last_move=mv.uci(),
                        recovery_used=recovery_used,
                    )
                    d_lines = d_info if isinstance(d_info, list) else ([d_info] if d_info else [])
                if d_lines and d_lines[0].get("score"):
                    db_cp, db_mate = _score_to_cp_mate(d_lines[0]["score"], pov_white=mover_white)
                    eff_b_cp, eff_b_mate = db_cp, db_mate
                    oracle_depth_used = int(d_lines[0].get("depth") or target_deep)
                    if d_lines[0].get("pv"):
                        best_uci = d_lines[0]["pv"][0].uci()
                        best_san = prev_board.san(d_lines[0]["pv"][0])
                        is_best = best_uci == mv.uci()
                        pv_san = []
                        tmp = prev_board.copy(stack=False)
                        for pvm in d_lines[0]["pv"][:6]:
                            if pvm in tmp.legal_moves:
                                pv_san.append(tmp.san(pvm))
                                tmp.push(pvm)
                    da_remaining = deadline_monotonic - time.monotonic()
                    if da_remaining <= 1.0:
                        oracle_timed_out = True
                        da_info = []
                    else:
                        da_limit = (
                            chess.engine.Limit(depth=target_deep, nodes=deep_nodes, time=min(15.0, max(1.0, da_remaining)))
                            if deep_nodes > 0 and target_deep == deep_depth
                            else chess.engine.Limit(depth=target_deep, time=min(15.0, max(1.0, da_remaining)))
                        )
                        da_info = _analyse_with_single_recovery(
                            engine_holder=engine_holder,
                            cfg_holder=cfg_holder,
                            board=board,
                            limit=da_limit,
                            multipv=1,
                            chess_engine_mod=chess.engine,
                            sf_path=sf_path,
                            game_id=game_id,
                            ply=ply,
                            last_move=mv.uci(),
                            recovery_used=recovery_used,
                        )
                    da_top = da_info[0] if (isinstance(da_info, list) and da_info) else (da_info if isinstance(da_info, dict) else None)
                    da_cp, da_mate = (
                        _score_to_cp_mate(da_top["score"], pov_white=mover_white)
                        if da_top and da_top.get("score")
                        else (a_cp, a_mate)
                    )
                    eff_a_cp, eff_a_mate = da_cp, da_mate
                    deep_deltas = compute_safe_delta(
                        db_cp, db_mate, da_cp, da_mate, mate_cap=mate_cap, scale=win_scale, is_best=is_best
                    )
                    if abs(deep_deltas["cpLossCapped"] - deltas["cpLossCapped"]) >= horizon_diff:
                        horizon_protected = True
                    deltas = deep_deltas
                    p1_cls = classify_from_win_loss(
                        deltas["winLoss"],
                        deltas["mateEvent"],
                        is_best=is_best,
                        is_forced=is_forced,
                        is_legal_draw_hold=is_legal_draw_hold,
                        thresholds=thresholds,
                        cp_loss=deltas.get("cpLossCapped"),
                        before_mate=db_mate,
                        after_mate=da_mate,
                    )

            # Zero out non-mate residual search noise when played move == #1 engine move
            if is_best and deltas.get("mateEvent") is None:
                deltas = {
                    **deltas,
                    "winLoss": 0.0,
                    "cpLossCapped": 0.0,
                }

            # D-262C8B80 fix: store evalBefore/evalAfter strictly in White-POV to match scripts/analyze_pgn.py
            sign_w = 1.0 if mover_white else -1.0
            eval_before_mover = round(eff_b_cp, 1) if eff_b_cp is not None else deltas.get("cpBeforeCapped")
            eval_after_mover = round(eff_a_cp, 1) if eff_a_cp is not None else deltas.get("cpAfterCapped")
            eval_before_white = round(float(eval_before_mover) * sign_w, 1) if eval_before_mover is not None else None
            eval_after_white = round(float(eval_after_mover) * sign_w, 1) if eval_after_mover is not None else None
            mate_before_white = (int(eff_b_mate) * (1 if mover_white else -1)) if eff_b_mate is not None else None
            mate_after_white = (int(eff_a_mate) * (1 if mover_white else -1)) if eff_a_mate is not None else None

            oracle_moves.append({
                "ply": ply,
                "fenBefore": fen_b,
                "san": san,
                "uci": mv.uci(),
                "bestSan": best_san,
                "bestUci": best_uci,
                "pvSan": pv_san,
                "classification": p1_cls,
                "isBest": is_best,
                "isCritical": is_critical,
                "isForced": is_forced,
                "horizonProtected": horizon_protected,
                "depth": oracle_depth_used,
                "evalPerspective": "white",
                "evalBefore": eval_before_white,
                "evalAfter": eval_after_white,
                "evalBeforeWhite": eval_before_white,
                "evalAfterWhite": eval_after_white,
                "evalBeforeMover": eval_before_mover,
                "evalAfterMover": eval_after_mover,
                "mateBeforeWhite": mate_before_white,
                "mateAfterWhite": mate_after_white,
                "mateIn": eff_a_mate if (eff_a_mate is not None and eff_a_mate != 0) else eff_b_mate,
                **deltas,
            })

        # Also validate game result / winner sanity
        if analyzer_result and oracle_moves:
            defects.extend(
                compare_analyzer_with_oracle(
                    analyzer_result.get("moves") or [],
                    oracle_moves,
                    game_id,
                    game_meta=game_meta,
                )
            )
    finally:
        _safe_quit_engine(engine_holder[0])
        engine_holder[0] = None

    used_threads, used_hash = cfg_holder[0]
    return {
        "oracleRan": True,
        "oracleTimedOut": oracle_timed_out,
        "oracleRecoveredSingleThread": recovery_used[0],
        "threads": used_threads,
        "hashMb": used_hash,
        "sweepDepth": sweep_depth,
        "deepDepth": deep_depth,
        "moves": oracle_moves,
        "metrics": compute_caps_and_metrics(oracle_moves),
    }, defects
