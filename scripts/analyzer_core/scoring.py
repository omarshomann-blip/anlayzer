"""analyzer_core.scoring — Score conversion, Win%/expected-points math, accuracy aggregation & Elo estimates.

Mechanically extracted from scripts/analyze_pgn.py (ChessLab v8.0) with ZERO logic,
threshold, formula, or Arabic text changes.
"""

import io
import json
import logging
import math
import os
import platform
import shutil
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
import chess
import chess.engine
import chess.pgn

logging.getLogger("chess.engine").setLevel(logging.ERROR)


def clamp(lo: float, hi: float, val: float) -> float:
    return max(lo, min(hi, val))


def fen_key4(board: chess.Board) -> str:
    return " ".join(board.fen().split()[:4])


def clamp_cp_white(cp_val: Optional[int], mate_val: Optional[int]) -> Optional[int]:
    if mate_val is not None:
        if mate_val > 0:
            return 1000
        if mate_val < 0:
            return -1000
        return 1000 if (cp_val or 0) >= 0 else -1000
    if cp_val is None:
        return None
    return int(clamp(-1000, 1000, float(cp_val)))


def score_to_white_dict(pov_score: chess.engine.PovScore) -> Dict[str, Optional[int]]:
    white = pov_score.white()
    if white.is_mate():
        return {"cp": None, "mate": int(white.mate())}
    cp = white.score(mate_score=10000)
    return {"cp": int(cp) if cp is not None else None, "mate": None}


def mate_to_ordered_cp_white(mate_val: Any) -> Optional[int]:
    """Deterministic distance-ordered numeric eval for forced mate (never flat/None)."""
    if mate_val is None or isinstance(mate_val, bool):
        return None
    try:
        m = int(mate_val)
    except (TypeError, ValueError):
        return None
    if m == 0:
        return 10000
    d = min(999, abs(m))
    return (10000 - d) if m > 0 else (-10000 + d)


def score_dict_to_cp_equiv(score: Dict[str, Optional[int]]) -> Optional[int]:
    mate = score.get("mate")
    cp = score.get("cp")
    if mate is not None:
        if mate == 0:
            return int(cp) if cp is not None else 10000
        return mate_to_ordered_cp_white(mate)
    return int(cp) if cp is not None else None


def white_score_to_win_percent(
    score: Dict[str, Optional[int]],
    perspective_white: bool,
    config: Optional[Dict[str, Any]] = None,
) -> float:
    mate = score.get("mate")
    cp = score.get("cp")
    if mate is not None:
        if mate == 0:
            w = 100.0 if (cp or 0) >= 0 else 0.0
        elif mate > 0:
            w = 100.0
        else:
            w = 0.0
        return w if perspective_white else 100.0 - w

    slope = 0.00368208
    if config:
        slope = float(config.get("accuracy", {}).get("lichess", {}).get("winSlope", slope))
    val_cp = float(cp or 0)
    if not perspective_white:
        val_cp = -val_cp
    clamped_cp = clamp(-4000.0, 4000.0, val_cp)
    raw = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-slope * clamped_cp)) - 1.0)
    return clamp(0.0, 100.0, raw)


def cp_to_win_percent(cp_val: float, config: Optional[Dict[str, Any]] = None) -> float:
    return white_score_to_win_percent({"cp": int(round(cp_val)), "mate": None}, True, config)


def win_white_from_cp(
    cp_val: Optional[float],
    mate_val: Optional[int] = None,
    config: Optional[Dict[str, Any]] = None,
) -> float:
    """Official Lichess win% curve from White's perspective (0..100)."""
    if mate_val is not None:
        if mate_val > 0:
            return 100.0
        if mate_val < 0:
            return 0.0
        return 100.0 if (cp_val or 0.0) >= 0.0 else 0.0
    slope = float(
        (config or DEFAULT_CONFIG).get("accuracy", {}).get("lichess", {}).get("winSlope", 0.00368208)
    )
    val_cp = clamp(-4000.0, 4000.0, float(cp_val or 0.0))
    return clamp(0.0, 100.0, 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-slope * val_cp)) - 1.0))


def move_acc_lichess(win_loss: float, config: Optional[Dict[str, Any]] = None) -> float:
    """Official Lichess move accuracy formula: clamp(103.1668 * exp(-0.04354 * winLoss) - 3.1669, 0, 100)."""
    cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("lichess", {})
    a = float(cfg.get("a", 103.1668))
    b = float(cfg.get("b", -0.04354))
    c = float(cfg.get("c", -3.1669))
    raw = a * math.exp(b * max(0.0, float(win_loss))) + c
    return clamp(0.0, 100.0, raw)


def compute_dynamic_window_size(game_length: int, config: Optional[Dict[str, Any]] = None) -> int:
    """Dynamic volatility rolling window size constrained strictly to [2, 8] based on game length."""
    acc_cfg = (config or DEFAULT_CONFIG).get("accuracy", {})
    w_min = int(acc_cfg.get("dynamicWindowMin", 2))
    w_max = int(acc_cfg.get("dynamicWindowMax", 8))
    est = int(round(max(1, game_length) / 10.0))
    return int(clamp(w_min, w_max, est))


def aggregate_accuracy(
    move_accs: List[float],
    plies: List[int],
    win_white_series: List[float],
    game_length: Optional[int] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Optional[float]]:
    """
    v4.4 rev 406 calibrated accuracy aggregator used identically by Lichess, strict CAPS, and Balanced:
      - Rolling std dev of winWhite in a dynamic window [2..8], clamped to [0.5, 8.0] as weight w_i
      - weightedMean = sum(acc_i * w_i) / sum(w_i)
      - finalAccuracy = clamp(0.65 * weightedMean + 0.35 * rawMean, 0, 100)
      - harmonicMean (floor 10.0) retained purely as diagnostic metadata so a single mate blunder
        cannot collapse an otherwise strong game score.
    """
    n = len(move_accs)
    if n == 0:
        return {"accuracy": None, "rawMean": None, "weightedMean": None, "harmonicMean": None}

    l_cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("lichess", {})
    w_floor = float(l_cfg.get("volatilityWeightFloor", 0.5))
    w_ceil = float(l_cfg.get("volatilityWeightCeil", 8.0))
    total_len = game_length if (game_length is not None and game_length > 0) else max(len(win_white_series) - 1, n)
    win_size = compute_dynamic_window_size(total_len, config)
    half_back = win_size // 2
    half_fwd = win_size - half_back

    num = 0.0
    den = 0.0
    inv_sum = 0.0
    raw_sum = 0.0

    for acc_raw, ply in zip(move_accs, plies):
        acc = clamp(0.0, 100.0, float(acc_raw))
        raw_sum += acc
        inv_sum += 1.0 / max(10.0, acc)
        if win_white_series:
            lo = max(0, int(ply) - half_back)
            hi = min(len(win_white_series), int(ply) + half_fwd)
            if hi - lo < 2:
                lo = max(0, hi - min(2, len(win_white_series)))
            window = win_white_series[lo:hi]
            if len(window) >= 2:
                mean = sum(window) / len(window)
                std = math.sqrt(sum((x - mean) ** 2 for x in window) / len(window))
            else:
                std = 1.0
        else:
            std = 1.0
        wt = clamp(w_floor, w_ceil, std)
        num += acc * wt
        den += wt

    raw_mean = clamp(0.0, 100.0, raw_sum / n)
    weighted_mean = clamp(0.0, 100.0, num / den) if den > 0 else raw_mean
    harmonic_mean = clamp(0.0, 100.0, n / inv_sum) if inv_sum > 0 else raw_mean
    final_acc = clamp(0.0, 100.0, 0.65 * weighted_mean + 0.35 * raw_mean)
    return {
        "accuracy": round(final_acc, 1),
        "rawMean": round(raw_mean, 1),
        "weightedMean": round(weighted_mean, 1),
        "harmonicMean": round(harmonic_mean, 1),
    }


def compute_lichess_move_accuracy(win_loss: float, config: Optional[Dict[str, Any]] = None) -> float:
    return round(move_acc_lichess(win_loss, config), 2)


def compute_calibrated_move_accuracy(
    win_loss: float,
    cp_loss: float,
    best_cp_mover: Optional[float] = None,
    mate_event: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
    mate_delay_plies: Optional[int] = None,
) -> float:
    """
    v4.1 Strict CAPS move accuracy:
      cpPenalty = min(18.0, 0.025 * cpLossClamped)
      matePenalty = { delayed_mate (delay > 4): 3.5, lost_mate_to_position: 10.0, missed_mate: 20.0, allowed_mate: 22.0 }
      effWinLoss = winLoss + cpPenalty + matePenalty
      moveAccCaps = min(moveAccLichess(winLoss), moveAccLichess(effWinLoss))
    Guaranteed mathematically: moveAccCaps <= moveAccLichess on every move.
    """
    _ = best_cp_mover  # retained for signature compatibility
    cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("calibrated", {})
    max_cp = float(cfg.get("maxCpLoss", 600))
    cp_slope = float(cfg.get("cpPenaltySlope", 0.012))
    cp_cap = float(cfg.get("cpPenaltyCap", 8.0))
    delay_min = int(cfg.get("delayedMateMinDelayForPenalty", 4))
    mate_pens = cfg.get("matePenalties", {})

    base_wl = clamp(0.0, 100.0, float(win_loss))
    clamped_cp = clamp(0.0, max_cp, float(cp_loss))
    cp_penalty = min(cp_cap, cp_slope * clamped_cp)

    mate_penalty = 0.0
    if mate_event == "delayed_mate":
        if mate_delay_plies is None or mate_delay_plies > delay_min:
            mate_penalty = float(mate_pens.get("delayed_mate", 3.5))
    elif mate_event == "lost_mate_to_position":
        mate_penalty = float(mate_pens.get("lost_mate_to_position", 10.0))
    elif mate_event == "missed_mate":
        mate_penalty = float(mate_pens.get("missed_mate", 20.0))
    elif mate_event == "allowed_mate":
        mate_penalty = float(mate_pens.get("allowed_mate", 22.0))

    eff_win_loss = base_wl + cp_penalty + mate_penalty
    lic = move_acc_lichess(base_wl, config)
    caps_raw = move_acc_lichess(eff_win_loss, config)
    return round(min(lic, caps_raw), 2)


def compute_balanced_move_accuracy(
    win_loss: float,
    cp_loss: float,
    config: Optional[Dict[str, Any]] = None,
    mate_event: Optional[str] = None,
    mate_delay_plies: Optional[int] = None,
) -> float:
    """
    v4.1 Balanced move accuracy: exact midpoint between strict CAPS and official Lichess.
    Guaranteed mathematically: moveAccCaps <= moveAccBalanced <= moveAccLichess.
    """
    lic = compute_lichess_move_accuracy(win_loss, config)
    caps = compute_calibrated_move_accuracy(
        win_loss, cp_loss, None, mate_event, config, mate_delay_plies=mate_delay_plies
    )
    b_cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("balanced", {})
    w_lic = float(b_cfg.get("lichessWeight", 0.5))
    w_caps = float(b_cfg.get("capsWeight", 0.5))
    total_w = w_lic + w_caps
    if total_w <= 0:
        return round(0.5 * (lic + caps), 2)
    raw = (lic * w_lic + caps * w_caps) / total_w
    return round(clamp(caps, lic, raw), 2)


def compute_match_performance_rating(
    acpl: Optional[float],
    caps_accuracy: Optional[float],
    opponent_elo: Optional[int],
    evaluated_count: int,
    config: Optional[Dict[str, Any]] = None,
    blunder_count: int = 0,
    mistake_count: int = 0,
    miss_count: int = 0,
) -> Tuple[Optional[int], str]:
    """
    v4.3 continuous monotonic Match Performance Rating in [100, 3200] (NO artificial 1200 floor).
    Target calibration bands:
      - CAPS ~50%, ACPL ~125 -> [360, 480]
      - CAPS ~55%, ACPL ~105 -> [440, 540]
      - CAPS ~70%, ACPL ~60  -> [820, 1000]
      - CAPS ~85%, ACPL ~25  -> [1280, 1480]
      - CAPS ~96%, ACPL ~6.5 -> [1650, 2050]
    """
    cfg = (config or DEFAULT_CONFIG).get("performanceRating", {})
    min_moves = int(cfg.get("minEvaluatedMoves", 6))
    r_min = int(cfg.get("min", cfg.get("unratedMin", 100)))
    r_max = int(cfg.get("max", cfg.get("ratedCap", 3200)))
    note_ar = str(
        cfg.get(
            "disclaimerUnratedAr",
            "تقييم أداء المباراة التقديري (ليس تصنيف FIDE).",
        )
    )

    if evaluated_count < min_moves or acpl is None:
        return None, note_ar

    safe_acpl = max(0.0, float(acpl))
    if caps_accuracy is not None:
        safe_caps = clamp(0.0, 100.0, float(caps_accuracy))
    else:
        safe_caps = clamp(25.0, 100.0, 100.0 - 11.2 * math.log1p(safe_acpl / 4.0))

    acpl_curve = 2490.0 - 455.0 * math.log1p(safe_acpl / 2.8)
    caps_curve = 1995.0 - 39.0 * (100.0 - safe_caps)
    # Defect (c) fix: keep CAPS and ACPL rating curves tightly calibrated to avoid extreme divergence
    if abs(caps_curve - acpl_curve) > 350.0:
        mid_curve = 0.50 * (acpl_curve + caps_curve)
        acpl_curve = clamp(mid_curve - 175.0, mid_curve + 175.0, acpl_curve)
        caps_curve = clamp(mid_curve - 175.0, mid_curve + 175.0, caps_curve)
    base_rating = 0.50 * acpl_curve + 0.50 * caps_curve

    b_pen = float(cfg.get("blunderDensityPenalty", 180.0))
    ms_pen = float(cfg.get("missDensityPenalty", 85.0))
    mt_pen = float(cfg.get("mistakeDensityPenalty", 45.0))
    n_moves = max(6.0, float(evaluated_count))
    density_penalty = (
        blunder_count * b_pen + miss_count * ms_pen + mistake_count * mt_pen
    ) / n_moves
    raw_est = base_rating - min(420.0, density_penalty)

    if opponent_elo is not None and opponent_elo > 0:
        w = float(cfg.get("eloWeightMax", 0.12))
        delta_cap = float(cfg.get("eloDeltaCap", 180.0))
        elo_shift = clamp(-delta_cap, delta_cap, (float(opponent_elo) - raw_est) * w)
        raw_est += elo_shift

    return int(round(clamp(float(r_min), float(r_max), raw_est))), note_ar


def compute_estimated_rating(
    acpl: Optional[float],
    accuracy: Optional[float],
    opponent_elo: Optional[int],
    evaluated_count: int,
    config: Optional[Dict[str, Any]] = None,
    blunder_count: int = 0,
    mistake_count: int = 0,
    miss_count: int = 0,
) -> Tuple[Optional[int], str]:
    """Backward-compatible alias forwarding to compute_match_performance_rating (v4.3)."""
    return compute_match_performance_rating(
        acpl=acpl,
        caps_accuracy=accuracy,
        opponent_elo=opponent_elo,
        evaluated_count=evaluated_count,
        config=config,
        blunder_count=blunder_count,
        mistake_count=mistake_count,
        miss_count=miss_count,
    )


# Cross-module bindings (loaded after local definitions to avoid circular imports)

from .engine_io import (
    DEFAULT_CONFIG,
)
