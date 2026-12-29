"""analyzer_core.mate_rules — Canonical mate-event resolution and Win%/CP loss computation.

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


def resolve_canonical_mate_info(
    mate_before_white: Optional[int],
    mate_after_white: Optional[int],
    mover_white: bool,
    delivered_checkmate: bool = False,
    delayed_min_delta: int = 4,
    played_cp_mover: Optional[int] = None,
) -> Dict[str, Any]:
    """
    Single canonical pure Mate Helper.
    Computes matePlies, mateMoves, isTerminalCheckmate, mateEvent, mateTag, mateDelayPlies.
    - Terminal checkmate (#) -> isTerminalCheckmate=True, mateMoves=0, mateTag="checkmate_terminal" (NO M1!).
    - Mate-in-1 leaving legal defense -> mateMoves=1, mateTag="found_mate(M1)".
    - Mate-in-N -> mateMoves=N, mateTag="found_mate(MN)".
    - Opponent forced mate after move (or worsening) -> allowed_mate(M{after}) or allowed_mate(M{before}->M{after}).
    - Slower mate conversion (1..delayed_min_delta-1 moves slower) -> slower_mate(M{before}->M{after}).
    """
    if delivered_checkmate:
        return {
            "matePlies": 0,
            "mateMoves": 0,
            "isTerminalCheckmate": True,
            "mateEvent": "found_mate",
            "mateTag": "checkmate_terminal",
            "mateDelayPlies": None,
        }

    mb = int(mate_before_white) if mate_before_white is not None else None
    ma = int(mate_after_white) if mate_after_white is not None else None
    mover_had_mate = _attacker_holds_forced_mate(mb, mover_white)
    mover_has_mate_after = _attacker_holds_forced_mate(ma, mover_white)
    opp_had_mate = _attacker_holds_forced_mate(mb, not mover_white)
    opp_has_mate_after = _attacker_holds_forced_mate(ma, not mover_white)

    mate_event: Optional[str] = None
    mate_tag: Optional[str] = None
    mate_delay_plies: Optional[int] = None
    mate_moves: Optional[int] = abs(ma) if (ma is not None and abs(ma) > 0) else (abs(mb) if (mb is not None and abs(mb) > 0) else None)

    if mover_had_mate:
        d_before = abs(mb or 0)
        d_after = abs(ma or 0)
        if mover_has_mate_after:
            delta = d_after - d_before
            if delta >= delayed_min_delta:
                mate_event = "delayed_mate"
                mate_delay_plies = delta
                mate_tag = f"delayed_mate(M{d_before}->M{d_after})"
            elif delta >= 1:
                mate_event = "slower_mate"
                mate_delay_plies = delta
                mate_tag = f"slower_mate(M{d_before}->M{d_after})"
            else:
                mate_event = "found_mate"
                mate_tag = f"found_mate(M{d_after})" if d_after > 0 else "found_mate"
        else:
            if (played_cp_mover or 0) >= 300:
                mate_event = "lost_mate_to_position"
                mate_tag = f"lost_mate_to_position(M{d_before})" if d_before > 0 else "lost_mate_to_position"
            else:
                mate_event = "missed_mate"
                mate_tag = f"missed_mate(M{d_before})" if d_before > 0 else "missed_mate"
    elif (not opp_had_mate) and opp_has_mate_after:
        d_after = abs(ma or 0)
        mate_event = "allowed_mate"
        mate_tag = f"allowed_mate(M{d_after})" if d_after > 0 else "allowed_mate"
    elif opp_had_mate and opp_has_mate_after and abs(ma or 0) < abs(mb or 0):
        d_before = abs(mb or 0)
        d_after = abs(ma or 0)
        mate_event = "allowed_mate"
        mate_tag = f"allowed_mate(M{d_before}->M{d_after})"
    elif (not mover_had_mate) and mover_has_mate_after:
        d_after = abs(ma or 0)
        mate_event = "found_mate"
        mate_tag = f"found_mate(M{d_after})" if d_after > 0 else "found_mate"

    mate_plies = (mate_moves * 2 - 1) if (mate_moves is not None and mate_moves > 0) else None
    return {
        "matePlies": mate_plies,
        "mateMoves": mate_moves,
        "isTerminalCheckmate": False,
        "mateEvent": mate_event,
        "mateTag": mate_tag,
        "mateDelayPlies": mate_delay_plies,
    }


def compute_move_win_and_cp_loss_v4(
    eval_before: Dict[str, Any],
    eval_after: Dict[str, Any],
    mover_white: bool,
    played_uci: str,
    played_san: str = "",
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    cfg = config or DEFAULT_CONFIG
    delayed_min_delta = int(cfg.get("confidenceAndSharpness", {}).get("delayedMateMinDelta", 4))

    delivered_checkmate = played_san.endswith("#") or (
        bool(eval_after.get("isTerminal")) and eval_after.get("terminalType") == "checkmate"
    )
    if delivered_checkmate:
        cm_info = resolve_canonical_mate_info(
            eval_before.get("mateWhite"),
            0,
            mover_white,
            delivered_checkmate=True,
            delayed_min_delta=delayed_min_delta,
        )
        return {
            "winBefore": 100.0,
            "winAfter": 100.0,
            "rawWinDelta": 0.0,
            "winLoss": 0.0,
            "cpLoss": 0,
            "bestScoreCpWhite": 10000 if mover_white else -10000,
            "playedMoveScoreCpWhite": 10000 if mover_white else -10000,
            "bestCpMover": 1000,
            "playedCpMover": 1000,
            "mateEvent": cm_info["mateEvent"],
            "mateTag": cm_info["mateTag"],
            "mateMoves": cm_info["mateMoves"],
            "matePlies": cm_info["matePlies"],
            "mateDelayPlies": cm_info["mateDelayPlies"],
            "isTerminalCheckmate": True,
            "usedRootMoveTree": True,
            "horizonProtected": False,
            "deliveredCheckmate": True,
        }

    # Win% from mover perspective
    score_b = eval_before.get("score") or {"cp": eval_before.get("cpWhite"), "mate": eval_before.get("mateWhite")}
    score_a = eval_after.get("score") or {"cp": eval_after.get("cpWhite"), "mate": eval_after.get("mateWhite")}
    win_before = white_score_to_win_percent(score_b, mover_white, cfg)

    used_root_tree = False
    played_method = eval_before.get("playedMoveEvalMethod")
    played_cp_w = eval_before.get("playedMoveScoreCpWhite")
    played_mate_w = eval_before.get("playedMoveMateWhite")

    if (
        played_method in ("best_move", "checkmate", "terminal_draw", "forced", "multipv2", "multipv3", "multipv4", "root_moves")
        or (played_cp_w is not None and eval_before.get("playedMoveUci") == played_uci)
    ):
        used_root_tree = True
        if played_mate_w is not None:
            played_score = {"cp": None, "mate": int(played_mate_w)}
        elif played_cp_w is not None:
            played_score = {"cp": int(played_cp_w), "mate": None}
        else:
            played_score = score_a
        win_after = white_score_to_win_percent(played_score, mover_white, cfg)
    else:
        win_after = white_score_to_win_percent(score_a, mover_white, cfg)

    raw_win_delta = round(win_before - win_after, 2)
    win_loss = max(0.0, raw_win_delta)

    norm_played_uci = str(played_uci or "").strip().lower()
    best_uci = eval_before.get("bestMove") or eval_before.get("bestMoveUci")
    norm_best_uci = str(best_uci or "").strip().lower()
    best_san_opt = str(eval_before.get("bestMoveSan") or "").strip()
    is_exact_best_match = bool(
        (norm_best_uci and norm_played_uci and norm_played_uci == norm_best_uci)
        or (best_san_opt and played_san and best_san_opt == played_san.strip())
    )
    # Defect (a) fix: horizonProtected ONLY applies to real horizon-affected non-book, non-forced moves
    # (large depth asymmetry >= 4, Pass-1 timeout, or fallback_next_pos depth mismatch >= 2), NEVER to book/forced/best_move.
    _eb_d = eval_before.get("depth") if is_sane_engine_depth(eval_before.get("depth")) else None
    _ea_d = eval_after.get("depth") if is_sane_engine_depth(eval_after.get("depth")) else None
    _is_book_flag = bool(eval_before.get("isBook"))
    _is_forced_flag = int(eval_before.get("legalMovesCount") or 0) == 1
    _horizon_gap = bool(_eb_d is not None and _ea_d is not None and abs(int(_eb_d) - int(_ea_d)) >= 4)
    _fallback_depth_gap = bool(
        played_method == "fallback_next_pos"
        and _eb_d is not None
        and _ea_d is not None
        and abs(int(_eb_d) - int(_ea_d)) >= 2
    )
    _horizon_timeout = bool(eval_before.get("pass1TimedOut") or eval_after.get("pass1TimedOut"))
    horizon_protected = bool(
        (not _is_book_flag)
        and (not _is_forced_flag)
        and (not is_exact_best_match)
        and (_horizon_gap or _fallback_depth_gap or _horizon_timeout)
    )

    # Clamped CP loss strictly in [-1000, +1000] to avoid mate pollution
    best_cp_w_raw = eval_before.get("bestScoreCpWhite")
    if best_cp_w_raw is None:
        best_cp_w_raw = score_dict_to_cp_equiv(score_b)
    mate_before_w = eval_before.get("mateWhite")
    if mate_before_w is None:
        mate_before_w = score_b.get("mate")

    after_mate_raw = eval_after.get("mateWhite")
    if after_mate_raw is None:
        after_mate_raw = score_a.get("mate")
    after_cp_w_raw = played_cp_w if (used_root_tree and played_cp_w is not None) else score_dict_to_cp_equiv(score_a)
    mate_after_w = played_mate_w if (used_root_tree and played_mate_w is not None) else after_mate_raw

    # Keep numeric white-cp ordered representation during mate sequences (never None)
    if mate_before_w is not None:
        best_cp_w_raw = mate_to_ordered_cp_white(mate_before_w)

    # Unify eval source when exact best move matches (adopt deeper mate eval consistently for both sides)
    depth_before = eval_before.get("depth") if is_sane_engine_depth(eval_before.get("depth")) else 0
    depth_after = eval_after.get("depth") if is_sane_engine_depth(eval_after.get("depth")) else 0
    if is_exact_best_match:
        canonical_mate_after_w = mate_before_w
        if after_mate_raw is not None and mate_before_w is not None and int(depth_after or 0) > int(depth_before or 0):
            # Deeper mate discovery applies to both sides consistently when playedMove == bestMove
            mate_before_w = after_mate_raw
            canonical_mate_after_w = after_mate_raw
            best_cp_w_raw = mate_to_ordered_cp_white(after_mate_raw)
        elif after_mate_raw is not None and mate_before_w is None and _attacker_holds_forced_mate(after_mate_raw, mover_white):
            mate_before_w = after_mate_raw
            canonical_mate_after_w = after_mate_raw
            best_cp_w_raw = mate_to_ordered_cp_white(after_mate_raw)
        elif after_mate_raw is not None and mate_before_w is None and _attacker_holds_forced_mate(after_mate_raw, not mover_white):
            # D-12177701 fix: do NOT suppress opponent forced mate discovered after move when eval_before was numeric
            canonical_mate_after_w = after_mate_raw
        after_cp_w_raw = mate_to_ordered_cp_white(canonical_mate_after_w) if canonical_mate_after_w is not None else best_cp_w_raw
    else:
        # Strict alignment with opponent's next ply evalBefore (fixes 35.Kg1 missing allowed_mate before 35...Bc5+!)
        canonical_mate_after_w = (
            after_mate_raw
            if _attacker_holds_forced_mate(after_mate_raw, not mover_white)
            else mate_after_w
        )
        if canonical_mate_after_w is not None:
            after_cp_w_raw = mate_to_ordered_cp_white(canonical_mate_after_w)

    # Canonical perspective-aligned score dicts shared between win% and evalDiffCp (fixes 0cp vs -2.4%w mismatch)
    score_before_eff = {"cp": best_cp_w_raw if mate_before_w is None else None, "mate": mate_before_w}
    score_after_eff = {"cp": after_cp_w_raw if canonical_mate_after_w is None else None, "mate": canonical_mate_after_w}
    win_before = white_score_to_win_percent(score_before_eff, mover_white, cfg)
    win_after = white_score_to_win_percent(score_after_eff, mover_white, cfg)
    raw_win_delta = round(win_before - win_after, 2)
    win_loss = max(0.0, raw_win_delta)

    best_clamped_w = clamp_cp_white(best_cp_w_raw, mate_before_w)
    after_clamped_w = clamp_cp_white(after_cp_w_raw, canonical_mate_after_w)

    best_cp_mover: Optional[int] = None
    played_cp_mover: Optional[int] = None
    eval_diff_cp = 0
    cp_loss = 0
    if best_clamped_w is not None and after_clamped_w is not None:
        best_cp_mover = best_clamped_w if mover_white else -best_clamped_w
        played_cp_mover = after_clamped_w if mover_white else -after_clamped_w
        cp_loss = int(clamp(0, 1000, best_cp_mover - played_cp_mover))

    # D-50F0E3F8 fix: compute evalDiffCp strictly from [-1000, 1000] clamped scores
    # so mate transitions (±10000) and extreme non-mate scores (±4000) NEVER leak
    # unbounded deltas into evalDiffCp. Win% / winLoss / mateEvent stay separated.
    if best_clamped_w is not None and after_clamped_w is not None:
        bm_c = int(best_clamped_w) if mover_white else -int(best_clamped_w)
        am_c = int(after_clamped_w) if mover_white else -int(after_clamped_w)
        eval_diff_cp = int(clamp(0, 2000, bm_c - am_c))
    else:
        eval_diff_cp = int(clamp(0, 2000, cp_loss))

    # Hard guard: if playedMove == bestMove, zero out loss unconditionally
    if is_exact_best_match:
        win_loss = 0.0
        raw_win_delta = 0.0
        win_after = win_before
        cp_loss = 0
        eval_diff_cp = 0
    elif mate_before_w is None and canonical_mate_after_w is None:
        # Eliminate 0cp vs non-zero win% rounding drift from same unrounded eval pair
        if cp_loss == 0 and eval_diff_cp == 0:
            win_loss = 0.0
            raw_win_delta = 0.0
            win_after = win_before
        elif abs(win_loss) >= 0.1 and eval_diff_cp == 0:
            eval_diff_cp = max(1, cp_loss) if cp_loss > 0 else 1

    cp_win_mismatch = bool((not is_exact_best_match) and (not horizon_protected) and abs(eval_diff_cp) < 5 and abs(win_loss) >= 1.5)

    mate_info = resolve_canonical_mate_info(
        mate_before_white=mate_before_w,
        mate_after_white=canonical_mate_after_w,
        mover_white=mover_white,
        delivered_checkmate=False,
        delayed_min_delta=delayed_min_delta,
        played_cp_mover=played_cp_mover,
    )
    # Hard guard: exact bestMove can NEVER emit missed_mate / delayed_mate / slower_mate / lost_mate_to_position.
    # For allowed_mate, preserve it when transitioning from a non-mated numeric eval_before to forced mate against
    # (so horizon/oracle parity matches on moves like Kf1 in D-12177701).
    opp_forced_mate_transition = (
        mate_info.get("mateEvent") == "allowed_mate"
        and mate_before_w is None
        and _attacker_holds_forced_mate(canonical_mate_after_w, not mover_white)
    )
    # D-25E5B3AD fix: never finalize `lost_mate_to_position` when `after` depth is far shallower
    # than `before` depth (gap >= 6) and winLoss is tiny (<= 3.0%) without a balanced re-search.
    if (
        (not is_exact_best_match)
        and mate_info.get("mateEvent") == "lost_mate_to_position"
        and int(depth_before or 0) > 0
        and int(depth_after or 0) > 0
        and (int(depth_before) - int(depth_after)) >= 6
        and float(win_loss) <= 3.0
    ):
        mate_info["mateEvent"] = "slower_mate"
        mate_info["mateTag"] = "slower_mate_horizon_protected"
        horizon_protected = True

    if is_exact_best_match and (not opp_forced_mate_transition) and mate_info.get("mateEvent") in ("allowed_mate", "missed_mate", "lost_mate_to_position", "delayed_mate", "slower_mate"):
        if _attacker_holds_forced_mate(mate_before_w, mover_white) or _attacker_holds_forced_mate(canonical_mate_after_w, mover_white):
            d_m = abs(int(canonical_mate_after_w if canonical_mate_after_w is not None else (mate_before_w or 0)))
            mate_info["mateEvent"] = "found_mate"
            mate_info["mateTag"] = f"found_mate(M{d_m})" if d_m > 0 else "found_mate"
            mate_info["mateDelayPlies"] = None
        else:
            mate_info["mateEvent"] = None
            mate_info["mateTag"] = None
            mate_info["mateDelayPlies"] = None

    return {
        "winBefore": round(win_before, 2),
        "winAfter": round(win_after, 2),
        "rawWinDelta": raw_win_delta,
        "winLoss": round(win_loss, 2),
        "cpLoss": cp_loss,
        "evalDiffCp": eval_diff_cp,
        "cpWinMismatch": cp_win_mismatch,
        "bestScoreCpWhite": best_cp_w_raw,
        "playedMoveScoreCpWhite": after_cp_w_raw,
        "bestCpMover": best_cp_mover,
        "playedCpMover": played_cp_mover,
        "mateEvent": mate_info["mateEvent"],
        "mateTag": mate_info["mateTag"],
        "mateMoves": mate_info["mateMoves"],
        "matePlies": mate_info["matePlies"],
        "mateDelayPlies": mate_info["mateDelayPlies"],
        "isTerminalCheckmate": False,
        "usedRootMoveTree": used_root_tree,
        "horizonProtected": horizon_protected,
        "deliveredCheckmate": False,
    }


# Cross-module bindings (loaded after local definitions to avoid circular imports)

from .engine_io import (
    DEFAULT_CONFIG,
    is_sane_engine_depth,
)
from .scoring import (
    clamp,
    clamp_cp_white,
    mate_to_ordered_cp_white,
    score_dict_to_cp_equiv,
    white_score_to_win_percent,
)
from .tactics_meta import (
    _attacker_holds_forced_mate,
)
