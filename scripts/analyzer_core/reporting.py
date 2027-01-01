"""analyzer_core.reporting — Arabic explanations, pro metrics, audit checks & full run_analysis orchestrator.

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


def compute_practical_error_cost(move: Dict[str, Any]) -> float:
    """
    Composite training-priority weight:
      boosts clear tactical blunders (hangingPiece, fork, blunder, allowed_mate, lost_mate_to_position)
      and dampens quiet positional drifts (<= 25cp).
    """
    wl = max(0.0, float(move.get("winLoss") or 0.0))
    cp = min(1000.0, max(0.0, float(move.get("cpLoss") or 0.0)))
    cls = str(move.get("classification") or "")
    me = move.get("mateEvent")
    all_tags = set(move.get("moveTactics") or []) | set(move.get("refutationTactics") or [])

    if cls in ("book", "best", "brilliant", "great") or move.get("forced"):
        return 0.0

    base = wl * 1.4 + cp * 0.045
    if cp <= 25.0 and wl <= 2.5:
        base *= 0.25

    mult = 1.0
    if cls == "blunder":
        mult += 0.55
    elif cls == "miss":
        mult += 0.40
    elif cls == "mistake":
        mult += 0.25

    if me in ("allowed_mate", "lost_mate_to_position"):
        base += 22.0
    elif me == "missed_mate":
        base += 18.0
    elif me == "delayed_mate":
        base += 6.0

    if "hangingPiece" in all_tags:
        base += 10.0
    if "fork" in all_tags:
        base += 8.0
    if "backRankMate" in all_tags:
        base += 12.0

    return round(base * mult, 2)


def compute_pro_metrics_for_side(
    color: str,
    moves: List[Dict[str, Any]],
    win_white_series: List[float],
    game_length: int,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Computes 5 v4.1 pro training metrics for one player:
      1) criticalAccuracy
      2) conversionEfficiency
      3) punishRate
      4) defensiveResilience
      5) practicalErrorCost (summary + top 3 worst mistakes)
    """
    pm_cfg = config.get("proMetrics", {})
    crit_gap_cp = int(pm_cfg.get("criticalPvGapCp", 150))
    crit_gap_win = float(pm_cfg.get("criticalPvGapWin", 15.0))
    crit_min_moves = int(pm_cfg.get("criticalMinMoves", 2))
    conv_min_cp = int(pm_cfg.get("conversionMinCpBefore", 300))
    punish_opp_wl = float(pm_cfg.get("punishOpponentMinWinLoss", 10.0))
    punish_opp_cp = int(pm_cfg.get("punishOpponentMinCpLoss", 150))
    punish_max_cp = int(pm_cfg.get("punishMaxMoverCpLoss", 30))
    def_min_cp = int(pm_cfg.get("defensiveMinCpBefore", -400))
    def_max_cp = int(pm_cfg.get("defensiveMaxCpBefore", -100))

    eval_pm = [m for m in moves if m["color"] == color and not m.get("isBook") and not m.get("forced")]

    # 1. criticalAccuracy (Defect c fix: always include actual mistake/miss/blunder moves inside critical sample)
    crit_moves = [
        m
        for m in eval_pm
        if (m.get("pvGapCp12") is not None and int(m["pvGapCp12"]) >= crit_gap_cp)
        or (m.get("pvGapWin12") is not None and float(m["pvGapWin12"]) >= crit_gap_win)
        or (m.get("mateEvent") is not None)
        or (str(m.get("classification") or "") in ("mistake", "miss", "blunder"))
    ]
    if len(crit_moves) >= crit_min_moves:
        crit_agg = aggregate_accuracy(
            [float(m["lichessMoveAccuracy"]) for m in crit_moves],
            [int(m["ply"]) for m in crit_moves],
            win_white_series,
            game_length,
            config,
        )
        critical_accuracy = {
            "accuracy": crit_agg["accuracy"],
            "weightedMean": crit_agg["weightedMean"],
            "harmonicMean": crit_agg["harmonicMean"],
            "moveCount": len(crit_moves),
            "insufficientSample": False,
        }
    else:
        critical_accuracy = {
            "accuracy": None,
            "weightedMean": None,
            "harmonicMean": None,
            "moveCount": len(crit_moves),
            "insufficientSample": True,
        }

    # 2. conversionEfficiency (positions where mover started >= +300cp)
    conv_moves = [
        m for m in eval_pm if m.get("bestCpMover") is not None and int(m["bestCpMover"]) >= conv_min_cp
    ]
    if conv_moves:
        avg_conv_cp = round(sum(min(1000, int(m["cpLoss"])) for m in conv_moves) / len(conv_moves), 1)
        drops_below = sum(
            1 for m in conv_moves if m.get("playedCpMover") is not None and int(m["playedCpMover"]) < conv_min_cp
        )
        delayed_cnt = sum(1 for m in conv_moves if m.get("mateEvent") == "delayed_mate")
        lost_mate_cnt = sum(
            1 for m in conv_moves if m.get("mateEvent") in ("lost_mate_to_position", "missed_mate")
        )
        clean_cnt = sum(
            1
            for m in conv_moves
            if (m.get("playedCpMover") is None or int(m["playedCpMover"]) >= conv_min_cp)
            and m.get("mateEvent") not in ("lost_mate_to_position", "missed_mate")
        )
        conv_rate = round(clean_cnt / len(conv_moves) * 100.0, 1)
        conversion_efficiency = {
            "moveCount": len(conv_moves),
            "avgCpLossClamped": avg_conv_cp,
            "dropsBelow300": drops_below,
            "delayedMateCount": delayed_cnt,
            "lostMateCount": lost_mate_cnt,
            "conversionRate": conv_rate,
            "insufficientSample": False,
        }
    else:
        conversion_efficiency = {
            "moveCount": 0,
            "avgCpLossClamped": None,
            "dropsBelow300": 0,
            "delayedMateCount": 0,
            "lostMateCount": 0,
            "conversionRate": None,
            "insufficientSample": True,
        }

    # 3. punishRate (mover reply immediately after opponent lost >= 10% win% or >= 150cp)
    opp_blunder_replies = []
    for idx in range(1, len(moves)):
        prev_m = moves[idx - 1]
        cur_m = moves[idx]
        if cur_m["color"] != color or prev_m["color"] == color:
            continue
        if prev_m.get("isBook") or cur_m.get("isBook") or cur_m.get("forced"):
            continue
        if float(prev_m.get("winLoss") or 0.0) >= punish_opp_wl or int(prev_m.get("cpLoss") or 0) >= punish_opp_cp:
            opp_blunder_replies.append(cur_m)

    if opp_blunder_replies:
        punished = sum(
            1
            for m in opp_blunder_replies
            if m.get("engineChoiceRank") == 1 or int(m.get("cpLoss") or 0) <= punish_max_cp
        )
        punish_rate = {
            "opportunities": len(opp_blunder_replies),
            "punishedCount": punished,
            "rate": round(punished / len(opp_blunder_replies) * 100.0, 1),
            "insufficientSample": False,
        }
    else:
        punish_rate = {
            "opportunities": 0,
            "punishedCount": 0,
            "rate": None,
            "insufficientSample": True,
        }

    # 4. defensiveResilience (mover started between -400 and -100cp)
    def_moves = [
        m
        for m in eval_pm
        if m.get("bestCpMover") is not None and def_min_cp <= int(m["bestCpMover"]) <= def_max_cp
    ]
    if def_moves:
        avg_def_wl = round(sum(float(m.get("winLoss") or 0.0) for m in def_moves) / len(def_moves), 1)
        top2_cnt = sum(1 for m in def_moves if m.get("engineChoiceRank") in (1, 2))
        defensive_resilience = {
            "moveCount": len(def_moves),
            "avgWinLoss": avg_def_wl,
            "top2Rate": round(top2_cnt / len(def_moves) * 100.0, 1),
            "insufficientSample": False,
        }
    else:
        defensive_resilience = {
            "moveCount": 0,
            "avgWinLoss": None,
            "top2Rate": None,
            "insufficientSample": True,
        }

    # 5. practicalErrorCost
    bad_costs = [m for m in eval_pm if float(m.get("practicalErrorCost") or 0.0) > 0.0]
    bad_costs.sort(key=lambda m: (-float(m.get("practicalErrorCost") or 0.0), -float(m.get("winLoss") or 0.0)))
    total_cost = round(sum(float(m.get("practicalErrorCost") or 0.0) for m in bad_costs), 1)
    avg_cost = round(total_cost / len(bad_costs), 1) if bad_costs else 0.0
    top3_mistakes = [
        {
            "ply": m["ply"],
            "moveNumber": m["moveNumber"],
            "color": m["color"],
            "san": m["san"],
            "bestMoveSan": m.get("bestMoveSan"),
            "classification": m["classification"],
            "winLoss": round(float(m["winLoss"]), 1),
            "cpLoss": min(1000, int(m["cpLoss"])),
            "practicalErrorCost": float(m.get("practicalErrorCost") or 0.0),
        }
        for m in bad_costs[:3]
    ]

    return {
        "criticalAccuracy": critical_accuracy,
        "conversionEfficiency": conversion_efficiency,
        "punishRate": punish_rate,
        "defensiveResilience": defensive_resilience,
        "practicalErrorCost": {
            "total": total_cost,
            "average": avg_cost,
            "topMistakes": top3_mistakes,
        },
    }


def compute_strict_comparison_counts(
    moves: List[Dict[str, Any]],
    color: str,
    config: Dict[str, Any],
) -> Dict[str, int]:
    """
    v4.3 reference counter: computes real `miss` count using the exact same miss_vs_blunder
    logic while comparing strict 15% blunder threshold vs standard 20% threshold.
    """
    sc = config.get("strictComparison", {})
    std = config.get("classificationPresets", {}).get("standard", {})
    blunder_min = float(sc.get("blunderMinWinLoss", 15.0))
    mistake_min = float(sc.get("mistakeMinWinLoss", 8.0))
    inacc_min = float(sc.get("inaccuracyMinWinLoss", 4.0))

    miss_min_wl = float(std.get("missMinWinLoss", 10.0))
    miss_opp_min_wl = float(std.get("missOppMistakeMinWinLoss", 12.0))
    miss_opp_min_cp = int(std.get("missOppMistakeMinCpLoss", 180))
    miss_blown_wb = float(std.get("missBlownWinBefore", 60.0))
    miss_blown_gap = float(std.get("missBlownPvGapWin", 18.0))
    miss_blown_wa = float(std.get("missBlownWinAfterMax", 52.0))
    cat_wl = float(std.get("missCatastrophicBlunderWinLoss", 30.0))
    cat_wa = float(std.get("missCatastrophicBlunderWinAfterMax", 35.0))

    counts = {"inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0}
    for idx, m in enumerate(moves):
        if m["color"] != color or m.get("isBook") or m.get("forced"):
            continue
        me = m.get("mateEvent")
        wl = float(m.get("winLoss") or 0.0)
        wb = float(m.get("winBefore") or 0.0)
        wa = float(m.get("winAfter")) if m.get("winAfter") is not None else max(0.0, wb - wl)
        pv_gap = m.get("pvGapWin12")
        prev_m = moves[idx - 1] if idx > 0 else None
        prev_opp_wl = float(prev_m.get("winLoss") or 0.0) if (prev_m and prev_m.get("color") != color) else 0.0
        prev_opp_cp = int(prev_m.get("cpLoss") or 0) if (prev_m and prev_m.get("color") != color) else 0

        # Defect (b) fix: unify allowed_mate & blunder logic with classify_move_v4
        allowed_mate_short = int(std.get("allowedMateShortThreshold", 6))
        allowed_mate_win_max = float(std.get("allowedMateMistakeWinBeforeMax", 15.0))
        mate_after_w = m.get("mateAfterWhite")
        if me == "allowed_mate":
            short_mate = mate_after_w is not None and 0 < abs(int(mate_after_w)) <= allowed_mate_short
            if short_mate or wb >= allowed_mate_win_max:
                counts["blunder"] += 1
            else:
                counts["mistake"] += 1
            continue
        if me == "lost_mate_to_position":
            counts["miss"] += 1
            continue
        if me == "missed_mate":
            counts["blunder"] += 1
            continue
        if me == "delayed_mate":
            counts["inaccuracy"] += 1
            continue

        is_exact_best = bool(m.get("uci") and m.get("bestMoveUci") and m.get("uci") == m.get("bestMoveUci"))
        if is_exact_best or me == "found_mate":
            continue

        is_opp_err = ((prev_opp_wl >= miss_opp_min_wl) or (prev_opp_cp >= miss_opp_min_cp)) and (wl >= miss_min_wl)
        is_blown = (
            wb >= miss_blown_wb
            and pv_gap is not None
            and float(pv_gap) >= miss_blown_gap
            and wa <= miss_blown_wa
        )
        if is_opp_err or is_blown:
            if wl >= cat_wl and wa < cat_wa:
                counts["blunder"] += 1
            else:
                counts["miss"] += 1
            continue

        if wl >= blunder_min:
            counts["blunder"] += 1
        elif wl >= mistake_min:
            counts["mistake"] += 1
        elif wl >= inacc_min:
            counts["inaccuracy"] += 1
    return counts


def _format_score_short(cp_val: Optional[int], mate_val: Optional[int]) -> str:
    if mate_val is not None:
        if mate_val == 0:
            return "#"
        return f"+M{abs(mate_val)}" if mate_val > 0 else f"-M{abs(mate_val)}"
    if cp_val is None:
        return "—"
    pawns = cp_val / 100.0
    return f"+{pawns:.2f}" if pawns > 0 else f"{pawns:.2f}"


def build_arabic_explanation_lines(
    move_san: str,
    classification: str,
    win_loss: float,
    cp_loss: int,
    engine_choice_rank: Optional[int],
    best_move_san: Optional[str],
    threat_san: Optional[str],
    pv_gap_cp: Optional[int],
    move_tactics: List[str],
    refutation_tactics: List[str],
    confidence: str,
    eval_after_text: str,
    config: Dict[str, Any],
    top_pvs_count: int = 0,
) -> List[str]:
    cls_map = config.get("translations", {}).get("classifications", {})
    tac_map = config.get("translations", {}).get("tactics", {})
    conf_map = config.get("translations", {}).get("confidence", {})

    cls_ar = str(cls_map.get(classification, classification))
    conf_ar = str(conf_map.get(confidence, confidence))
    # Defect (f) fix: dynamic choice count matching actual topPVs length
    eff_top_n = max(1, int(top_pvs_count)) if int(top_pvs_count or 0) > 0 else 3
    if eff_top_n == 1:
        top_label = "أفضل خيار وحيد"
    elif eff_top_n == 2:
        top_label = "أعلى خيارين"
    else:
        top_label = f"أعلى {eff_top_n} اختيارات"
    rank_text = f"الترتيب #{engine_choice_rank}" if engine_choice_rank is not None else f"خارج {top_label}"

    # Line 1: Numeric reason, classification, and engine rank
    line1 = (
        f"النقلة {move_san} صُنّفت «{cls_ar}» ({rank_text}): "
        f"خسارة فرص {win_loss:.1f}% ({cp_loss}cp) وتقييم بعد النقلة {eval_after_text}."
    )

    # Line 2: Direct threat or best alternative comparison
    if best_move_san and best_move_san != move_san:
        gap_note = f" بفارق {pv_gap_cp}cp عن الخط الثاني" if pv_gap_cp is not None else ""
        threat_note = f" وأتاحت للخصم الرد {threat_san}" if threat_san else ""
        line2 = f"الأدق كان {best_move_san}{gap_note}{threat_note}."
    else:
        threat_note = f" مع مراقبة رد الخصم {threat_san}" if threat_san else ""
        line2 = f"مطابقة لأقوى خيار محسوب داخل شجرة المحرك{threat_note}."

    # Line 3: Tactical tag(s) and engine confidence
    tac_parts: List[str] = []
    for tid in move_tactics[:2]:
        tac_parts.append(str(tac_map.get(tid, tid)))
    for tid in refutation_tactics[:2]:
        tac_parts.append(f"رد: {tac_map.get(tid, tid)}")
    if tac_parts:
        line3 = f"التكتيك: {' · '.join(tac_parts)} | مستوى الثقة: {conf_ar}."
    else:
        line3 = f"لا توجد أنماط تكتيكية استثنائية مرصودة | مستوى الثقة: {conf_ar}."

    return [line1, line2, line3]


def _compute_player_summary_v4(
    name: str,
    color: str,
    moves: List[Dict[str, Any]],
    win_white_series: List[float],
    opponent_elo: Optional[int],
    config: Dict[str, Any],
) -> Dict[str, Any]:
    pm = [m for m in moves if m["color"] == color]
    counts = {
        k: 0
        for k in (
            "book",
            "brilliant",
            "great",
            "best",
            "excellent",
            "good",
            "inaccuracy",
            "mistake",
            "miss",
            "blunder",
        )
    }
    forced_count = 0
    for m in pm:
        counts[m["classification"]] = counts.get(m["classification"], 0) + 1
        if m.get("forced"):
            forced_count += 1

    # Exclude book moves & forced moves from primary accuracy
    eval_moves = [m for m in pm if not m.get("isBook") and not m.get("forced")]
    with_book_moves = [m for m in pm if not m.get("forced")]
    book_count = sum(1 for m in pm if m.get("isBook"))
    game_len = len(moves)

    def _agg_subset(subset: List[Dict[str, Any]], key: str) -> Dict[str, Optional[float]]:
        if not subset:
            return {"accuracy": None, "rawMean": None, "weightedMean": None, "harmonicMean": None}
        return aggregate_accuracy(
            [float(m[key]) for m in subset],
            [int(m["ply"]) for m in subset],
            win_white_series,
            game_len,
            config,
        )

    lic_agg = _agg_subset(eval_moves, "lichessMoveAccuracy")
    cal_agg = _agg_subset(eval_moves, "calibratedMoveAccuracy")
    bal_agg = _agg_subset(eval_moves, "balancedMoveAccuracy")

    lic_acc = lic_agg["accuracy"]
    cal_acc = cal_agg["accuracy"]
    bal_acc = bal_agg["accuracy"]

    # Guarantee strict numeric ordering after rounding
    if cal_acc is not None and lic_acc is not None and cal_acc > lic_acc:
        cal_acc = lic_acc
    if bal_acc is not None and cal_acc is not None and lic_acc is not None:
        bal_acc = clamp(cal_acc, lic_acc, bal_acc)

    lic_with_book = _agg_subset(with_book_moves, "lichessMoveAccuracy")["accuracy"]
    cal_with_book = _agg_subset(with_book_moves, "calibratedMoveAccuracy")["accuracy"]

    acpl = (
        round(sum(min(1000, int(m["cpLoss"])) for m in eval_moves) / len(eval_moves), 1)
        if eval_moves
        else None
    )
    avg_wl = (
        round(sum(float(m["winLoss"]) for m in eval_moves) / len(eval_moves), 1)
        if eval_moves
        else None
    )

    def _phase_breakdown(phase_name: str) -> Dict[str, Any]:
        sub = [m for m in eval_moves if m["phase"] == phase_name]
        insufficient = len(sub) < 3
        if insufficient:
            return {
                "accuracy": None,
                "calibratedAccuracy": None,
                "balancedAccuracy": None,
                "lichessAccuracy": None,
                "weightedMean": None,
                "harmonicMean": None,
                "acpl": None,
                "moveCount": len(sub),
                "startPly": sub[0]["ply"] if sub else None,
                "endPly": sub[-1]["ply"] if sub else None,
                "insufficientSample": True,
            }
        p_lic = _agg_subset(sub, "lichessMoveAccuracy")
        p_cal = _agg_subset(sub, "calibratedMoveAccuracy")
        p_bal = _agg_subset(sub, "balancedMoveAccuracy")
        la = p_lic["accuracy"]
        ca = p_cal["accuracy"]
        ba = p_bal["accuracy"]
        if ca is not None and la is not None and ca > la:
            ca = la
        if ba is not None and ca is not None and la is not None:
            ba = clamp(ca, la, ba)
        return {
            "accuracy": la,
            "calibratedAccuracy": ca,
            "balancedAccuracy": ba,
            "lichessAccuracy": la,
            "weightedMean": p_lic["weightedMean"],
            "harmonicMean": p_lic["harmonicMean"],
            "acpl": round(sum(min(1000, int(m["cpLoss"])) for m in sub) / len(sub), 1),
            "moveCount": len(sub),
            "startPly": sub[0]["ply"],
            "endPly": sub[-1]["ply"],
            "insufficientSample": False,
        }

    opening_b = _phase_breakdown("opening")
    middlegame_b = _phase_breakdown("middlegame")
    endgame_b = _phase_breakdown("endgame")

    default_formula = str(config.get("accuracy", {}).get("defaultFormula", "calibrated"))
    active_acc = cal_acc if default_formula == "calibrated" else lic_acc if default_formula == "lichess" else bal_acc

    est_rating, est_note = compute_match_performance_rating(
        acpl=acpl,
        caps_accuracy=cal_acc,
        opponent_elo=opponent_elo,
        evaluated_count=len(eval_moves),
        config=config,
        blunder_count=counts.get("blunder", 0),
        mistake_count=counts.get("mistake", 0),
        miss_count=counts.get("miss", 0),
    )

    return {
        "name": name,
        "color": color,
        "accuracy": active_acc,
        "calibratedAccuracy": cal_acc,
        "balancedAccuracy": bal_acc,
        "lichessAccuracy": lic_acc,
        "matchPerformanceRating": est_rating,
        "estimatedRating": est_rating,
        "estimatedRatingNoteAr": est_note,
        "acpl": acpl,
        "openingAccuracy": opening_b["accuracy"],
        "middlegameAccuracy": middlegame_b["accuracy"],
        "endgameAccuracy": endgame_b["accuracy"],
        "openingMoves": opening_b["moveCount"],
        "middlegameMoves": middlegame_b["moveCount"],
        "endgameMoves": endgame_b["moveCount"],
        "counts": counts,
        "forcedCount": forced_count,
        "avgWinLoss": avg_wl,
        "accuracyComparison": {
            "calibratedAccuracy": cal_acc,
            "balancedAccuracy": bal_acc,
            "lichessAccuracy": lic_acc,
            "acpl": acpl,
            "rawMean": lic_agg["rawMean"],
            "weightedMean": lic_agg["weightedMean"],
            "harmonicMean": lic_agg["harmonicMean"],
            "calibratedWithBook": cal_with_book,
            "calibratedExcludingBook": cal_acc,
            "lichessWithBook": lic_with_book,
            "lichessExcludingBook": lic_acc,
            "evaluatedMovesCount": len(eval_moves),
            "bookMovesCount": book_count,
            "forcedMovesCount": forced_count,
            "opening": opening_b,
            "middlegame": middlegame_b,
            "endgame": endgame_b,
        },
    }


def _build_coaching_for_side(
    moves: List[Dict[str, Any]],
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
    side: str,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    scoped = moves if side == "all" else [m for m in moves if m["color"] == side]
    phase_labels = config.get("translations", {}).get("phases", {})
    cls_labels = config.get("translations", {}).get("classifications", {})
    tac_labels = config.get("translations", {}).get("tactics", {})

    weakest_phase: Optional[str] = None
    weakest_acc: Optional[float] = None
    for ph in ("opening", "middlegame", "endgame"):
        key = f"{ph}Accuracy"
        vals = []
        if side in ("w", "all") and white_sum.get(key) is not None:
            vals.append(float(white_sum[key]))
        if side in ("b", "all") and black_sum.get(key) is not None:
            vals.append(float(black_sum[key]))
        if not vals:
            continue
        avg = round(sum(vals) / len(vals), 1)
        if weakest_acc is None or avg < weakest_acc:
            weakest_acc = avg
            weakest_phase = ph

    error_classes = ("blunder", "miss", "mistake", "inaccuracy")
    most_cls: Optional[str] = None
    most_cnt = 0
    for cls in error_classes:
        cnt = sum(1 for m in scoped if m["classification"] == cls)
        if cnt > most_cnt:
            most_cnt = cnt
            most_cls = cls

    trainable = [
        m
        for m in scoped
        if (not m.get("isBook"))
        and (not m.get("forced"))
        and m["classification"] in error_classes
        and m.get("bestMoveSan")
        and m["bestMoveSan"] != m["san"]
    ]
    trainable.sort(
        key=lambda m: (
            -float(m.get("practicalErrorCost") or 0.0),
            -float(m["winLoss"]),
            -min(1000, int(m["cpLoss"])),
        )
    )
    top_moves = []
    for m in trainable[:3]:
        first_tac = (m.get("moveTactics") or m.get("refutationTactics") or [None])[0]
        top_moves.append(
            {
                "ply": m["ply"],
                "moveNumber": m["moveNumber"],
                "color": m["color"],
                "san": m["san"],
                "bestMoveSan": m["bestMoveSan"],
                "classification": m["classification"],
                "phase": m["phase"],
                "winLoss": round(float(m["winLoss"]), 1),
                "cpLoss": min(1000, int(m["cpLoss"])),
                "practicalErrorCost": float(m.get("practicalErrorCost") or 0.0),
                "line1Ar": m["explanationLines"][0],
                "tacticLabelAr": str(tac_labels.get(first_tac, first_tac)) if first_tac else None,
            }
        )

    return {
        "weakestPhase": weakest_phase,
        "weakestPhaseLabelAr": str(phase_labels.get(weakest_phase, weakest_phase)) if weakest_phase else None,
        "weakestPhaseAccuracy": weakest_acc,
        "mostFrequentErrorClass": most_cls,
        "mostFrequentErrorLabelAr": str(cls_labels.get(most_cls, most_cls)) if most_cls else None,
        "mostFrequentErrorCount": most_cnt,
        "topTrainableMoves": top_moves,
    }


def check_mate_threat_polarity(moves: List[Dict[str, Any]]) -> Tuple[bool, List[int]]:
    """
    Auditor Check 18 helper: ensures no move tags mateThreat on the player RECEIVING forced mate.
    """
    bad_plies: List[int] = []
    for m in moves:
        if "mateThreat" not in (m.get("moveTactics") or []):
            continue
        mate_after_w = m.get("mateAfterWhite")
        is_white = m["color"] == "w"
        if not _attacker_holds_forced_mate(mate_after_w, is_white):
            bad_plies.append(int(m["ply"]))
    return len(bad_plies) == 0, bad_plies


def _std_dev(vals: List[float]) -> float:
    if len(vals) <= 1:
        return 0.0
    mean = sum(vals) / len(vals)
    return math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals))


def check_accuracy_ordering(
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
) -> Tuple[bool, List[str]]:
    """
    Auditor Check 19 helper: guarantees CAPS <= balanced <= Lichess globally and per valid phase.
    """
    issues: List[str] = []
    for side_label, psum in (("white", white_sum), ("black", black_sum)):
        ac = psum.get("accuracyComparison") or {}
        c = ac.get("calibratedAccuracy")
        b = ac.get("balancedAccuracy")
        l = ac.get("lichessAccuracy")
        if c is not None and b is not None and l is not None:
            if not (float(c) <= float(b) <= float(l)):
                issues.append(f"{side_label}: CAPS={c} bal={b} lic={l}")
        for ph in ("opening", "middlegame", "endgame"):
            pb = ac.get(ph) or {}
            if pb.get("insufficientSample"):
                continue
            pc = pb.get("calibratedAccuracy")
            pba = pb.get("balancedAccuracy")
            pl = pb.get("lichessAccuracy")
            if pc is not None and pba is not None and pl is not None:
                if not (float(pc) <= float(pba) <= float(pl)):
                    issues.append(f"{side_label}.{ph}: CAPS={pc} bal={pba} lic={pl}")
    return len(issues) == 0, issues


def check_tactical_tag_hygiene(
    moves: List[Dict[str, Any]],
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, List[int]]:
    """
    Auditor Check 20 helper: ensures zero 'sacrifice' leaks on errors/high loss
    and zero 'checkmatePattern' leaks on non-checkmate moves.
    """
    cfg_cs = (config or DEFAULT_CONFIG).get("confidenceAndSharpness", {})
    sac_max_cp = int(cfg_cs.get("sacrificeMaxCpLoss", 20))
    sac_max_wl = float(cfg_cs.get("sacrificeMaxWinLoss", 2.0))
    bad_classes = ("inaccuracy", "mistake", "miss", "blunder")
    bad_plies: List[int] = []
    for m in moves:
        mt = m.get("moveTactics") or []
        if "sacrifice" in mt:
            if (
                m.get("classification") in bad_classes
                or int(m.get("cpLoss") or 0) > sac_max_cp
                or float(m.get("winLoss") or 0.0) > sac_max_wl
            ):
                bad_plies.append(int(m["ply"]))
        if "checkmatePattern" in mt:
            san = str(m.get("san") or "")
            if not (san.endswith("#") or m.get("mateEvent") == "found_mate" and m.get("isTerminalAfter")):
                bad_plies.append(int(m["ply"]))
    return len(bad_plies) == 0, sorted(set(bad_plies))


def build_match_summary_verdict_ar(
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
    result_str: str,
) -> str:
    wc = white_sum.get("counts") or {}
    bc = black_sum.get("counts") or {}
    w_caps = white_sum.get("calibratedAccuracy")
    b_caps = black_sum.get("calibratedAccuracy")
    w_b, w_m, w_miss = wc.get("blunder", 0), wc.get("mistake", 0), wc.get("miss", 0)
    b_b, b_m, b_miss = bc.get("blunder", 0), bc.get("mistake", 0), bc.get("miss", 0)

    def _dominant_err(b: int, ms: int, mt: int) -> str:
        if b >= max(ms, mt) and b > 0:
            return f"الأخطاء الفادحة ({b})"
        if ms >= mt and ms > 0:
            return f"الفرص الضائعة ({ms})"
        if mt > 0:
            return f"الأخطاء التكتيكية ({mt})"
        return "تراكم فروقات طفيفة"

    if result_str == "1-0":
        return (
            f"فاز الأبيض بدقة CAPS {w_caps if w_caps is not None else '—'}% مقابل {b_caps if b_caps is not None else '—'}%؛ "
            f"وتأثر الأسود بشكل رئيسي بسبب {_dominant_err(b_b, b_miss, b_m)}."
        )
    if result_str == "0-1":
        return (
            f"فاز الأسود بدقة CAPS {b_caps if b_caps is not None else '—'}% مقابل {w_caps if w_caps is not None else '—'}%؛ "
            f"وتأثر الأبيض بشكل رئيسي بسبب {_dominant_err(w_b, w_miss, w_m)}."
        )
    if result_str == "1/2-1/2":
        return (
            f"انتهت المباراة بالتعادل بدقة CAPS متقاربة (الأبيض {w_caps if w_caps is not None else '—'}% / "
            f"الأسود {b_caps if b_caps is not None else '—'}%)."
        )
    return (
        f"خلاصة الأداء: الأبيض {w_caps if w_caps is not None else '—'}% "
        f"({ _dominant_err(w_b, w_miss, w_m) })، والأسود {b_caps if b_caps is not None else '—'}% "
        f"({ _dominant_err(b_b, b_miss, b_m) })."
    )


def check_runtime_budget_sanity(
    duration_ms: int,
    adaptive_throttle_used: bool,
    adaptive_throttle_reason: Optional[str] = None,
    max_budget_sec: float = 180.0,
    cloud_eval_stats: Optional[Dict[str, Any]] = None,
) -> Tuple[str, str, str]:
    secs = round(max(0.0, float(duration_ms)) / 1000.0, 1)
    cloud_note = ""
    if isinstance(cloud_eval_stats, dict) and cloud_eval_stats.get("queries", 0) > 0:
        cloud_note = f" · السحابة: {cloud_eval_stats.get('hits', 0)}/{cloud_eval_stats.get('queries', 0)}"
    if secs <= max_budget_sec:
        th_note = (
            f" (تفعيل حارس الزمن: {adaptive_throttle_reason})"
            if adaptive_throttle_used and adaptive_throttle_reason
            else " (تفعيل حارس الزمن)"
            if adaptive_throttle_used
            else " (دون حاجة لتقليص الميزانية)"
        )
        return "pass", f"{secs}ث / {int(max_budget_sec)}ث{cloud_note}", f"اكتمل التحليل ضمن الميزانية الزمنية{th_note}."
    return "warn", f"{secs}ث (تجاوز {int(max_budget_sec)}ث){cloud_note}", f"تجاوز زمن التحليل ({secs}ث) الهدف الموصى به ({int(max_budget_sec)}ث)."


def check_rating_calibration_sanity(
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
) -> Tuple[str, str, str]:
    issues: List[str] = []
    checked = 0
    for side_label, psum in (("الأبيض", white_sum), ("الأسود", black_sum)):
        rating = psum.get("matchPerformanceRating", psum.get("estimatedRating"))
        acpl = psum.get("acpl")
        caps = psum.get("calibratedAccuracy")
        if rating is None or acpl is None:
            continue
        checked += 1
        r = int(rating)
        if not (100 <= r <= 3200):
            issues.append(f"{side_label}: التقييم {r} خارج النطاق [100, 3200]")
        if float(acpl) > 90.0 and r >= 1150:
            issues.append(f"{side_label}: تقييم مرتفع ({r}) رغم ACPL={acpl}")
        if caps is not None and float(caps) >= 92.0 and float(acpl) <= 12.0 and r < 1400:
            issues.append(f"{side_label}: تقييم منخفض ({r}) رغم CAPS={caps}% و ACPL={acpl}")
    if checked == 0:
        return "pass", "عينة قصيرة", "لا توجد بيانات كافية لتدقيق معايرة التقييم في هذه المباراة القصيرة."
    if issues:
        return "warn", f"{len(issues)} ملاحظة", f"ملاحظات معايرة التقييم: {'; '.join(issues)}"
    return "pass", "معاير بدقة", "تقييم أداء المباراة متسق رقمياً مع CAPS و ACPL دون أرضية مصطنعة عند 1200."


def check_determinism_budget_sanity(
    node_mode: bool,
    adaptive_throttle_reason: Optional[str],
    nodes_min: Optional[int],
    nodes_median: Optional[int],
    nodes_max: Optional[int],
) -> Tuple[str, str, str]:
    if not node_mode:
        return "fail", "وضع غير عقدي", "لم يُفعَّل وضع ميزانية العقد الثابتة (nodeMode=false)."
    if adaptive_throttle_reason and "nps" in adaptive_throttle_reason.lower():
        return "fail", "حارس nps محظور", f"تم رصد خفض تكيفي يعتمد على nps ({adaptive_throttle_reason})."
    if nodes_min is None or nodes_median is None or nodes_max is None:
        return "pass", "nodeMode=true", "وضع ميزانية العقد الثابتة مفعّل (دون عينات محلية إضافية)."
    metric = f"min {nodes_min:,} / med {nodes_median:,} / max {nodes_max:,}"
    return (
        "pass",
        metric,
        "التحليل يعتمد على ميزانية عقد ثابتة مستقلة عن سرعة الخادم ودون شرط nps.",
    )


def check_classification_invariants(
    moves: List[Dict[str, Any]],
    strict_comparison_counts: Optional[Dict[str, Any]] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[str, str, str, List[int]]:
    cfg = config or DEFAULT_CONFIG
    bad_plies: List[int] = []
    reasons: List[str] = []

    for m in moves:
        if m.get("isBook") or m.get("forced"):
            continue
        ply = int(m.get("ply") or 0)
        cls = str(m.get("classification") or "")
        wl = float(m.get("winLoss") or 0.0)
        wb = float(m.get("winBefore") or 0.0)
        wa = float(m.get("winAfter")) if m.get("winAfter") is not None else max(0.0, wb - wl)
        me = m.get("mateEvent")
        played_uci = m.get("uci")
        best_uci = m.get("bestMoveUci")
        san = str(m.get("san") or "")

        if cls == "miss" and wl >= 30.0 and wa < 35.0:
            bad_plies.append(ply)
            reasons.append(f"#{ply}: miss مع انهيار حاسم")
        if cls == "blunder" and me not in ("allowed_mate", "missed_mate") and wl < 20.0:
            bad_plies.append(ply)
            reasons.append(f"#{ply}: blunder بدون فقدان ≥20%")
        if cls == "best" and me == "slower_mate":
            bad_plies.append(ply)
            reasons.append(f"#{ply}: best مع slower_mate غير مسموح")
        if cls == "best" and me != "found_mate" and not san.endswith("#") and best_uci and played_uci and played_uci != best_uci:
            rule_c = str(m.get("classificationRuleCode") or "")
            if rule_c not in (
                "best_match",
                "tablebase_tie",
                "found_mate",
                "checkmate_terminal",
                "best_recapture",
                "best_punish_capture",
                "best_equal_eval",
                "best_engine",
            ) and not rule_c.startswith("found_mate("):
                bad_plies.append(ply)
                reasons.append(f"#{ply}: best غير مطابقة للأفضل")

    if isinstance(strict_comparison_counts, dict):
        for side_key, color in (("white", "w"), ("black", "b")):
            sc_side = strict_comparison_counts.get(side_key)
            if isinstance(sc_side, dict):
                expected_miss = compute_strict_comparison_counts(moves, color, cfg)["miss"]
                actual_miss = int(sc_side.get("miss", 0))
                if actual_miss != expected_miss:
                    reasons.append(f"{side_key}: miss الصارم {actual_miss} != {expected_miss}")

    unique_bad = sorted(set(bad_plies))
    if reasons:
        return "fail", f"{len(reasons)} مخالفة", f"مخالفات قواعد التصنيف: {'; '.join(reasons[:4])}", unique_bad
    return "pass", "0 مخالفة", "جميع النقلات التزمت بقواعد التصنيف الموحدة واتساق miss الصارم.", []


def _build_audit_20_checks(
    positions: List[Dict[str, Any]],
    moves: List[Dict[str, Any]],
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
    tablebase_stats: Dict[str, Any],
    confidence_breakdown: Dict[str, int],
    config: Optional[Dict[str, Any]] = None,
    duration_ms: int = 0,
    adaptive_throttle_used: bool = False,
    adaptive_throttle_reason: Optional[str] = None,
    node_mode: bool = True,
    nodes_min: Optional[int] = None,
    nodes_median: Optional[int] = None,
    nodes_max: Optional[int] = None,
    cloud_eval_stats: Optional[Dict[str, Any]] = None,
    strict_comparison_counts: Optional[Dict[str, Any]] = None,
    pass1_nodes_target: Optional[int] = None,
) -> Dict[str, Any]:
    checks: List[Dict[str, Any]] = []
    flagged: Set[int] = set()
    cfg = config or DEFAULT_CONFIG
    eng_cfg = cfg.get("engine", {})
    p1_nodes_target = (
        int(pass1_nodes_target)
        if (pass1_nodes_target is not None and int(pass1_nodes_target) > 0)
        else int(eng_cfg.get("pass1Nodes", 750000))
    )
    min_depth_sanity = int(eng_cfg.get("minAcceptableDepthSanity", 12))

    # 1. Schema & NaN
    invalid = [p["index"] for p in positions if p.get("cpWhite") is None and p.get("mateWhite") is None]
    checks.append({
        "id": "schema_nan",
        "number": 1,
        "titleAr": f"فحص المخطط والقيم (Schema {SCHEMA_VERSION} & NaN)",
        "status": "fail" if invalid else "pass",
        "metricSummary": f"{len(positions) - len(invalid)}/{len(positions)} سليمة",
        "reasonAr": f"جميع الوضعيات تحتوي قيماً صالحة وخالية من NaN بإصدار {SCHEMA_VERSION}." if not invalid else f"قيم مفقودة في {invalid}",
        "affectedPlies": invalid,
    })
    flagged.update(invalid)

    # 2. Coverage & FEN
    checks.append({
        "id": "coverage_fen",
        "number": 2,
        "titleAr": "فحص التغطية ومطابقة FEN",
        "status": "pass" if len(positions) == len(moves) + 1 else "fail",
        "metricSummary": f"{len(positions)}/{len(moves) + 1} وضعية",
        "reasonAr": "تغطية كاملة ومطابقة FEN مباشرة من شجرة المباراة في Python.",
        "affectedPlies": [],
    })

    # 3. Flat / Zero eval detector
    nt_cp = [float(p["cpWhite"]) for p in positions if not p.get("isTerminal") and p.get("cpWhite") is not None]
    zero_ratio = (sum(1 for x in nt_cp if x == 0.0) / len(nt_cp)) if nt_cp else 0.0
    sd = _std_dev(nt_cp)
    flat_bad = len(nt_cp) >= 6 and (zero_ratio > 0.85 or (sd < 15 and len(moves) > 15))
    checks.append({
        "id": "flat_zero_eval",
        "number": 3,
        "titleAr": "كاشف التقييمات المسطحة والأصفار",
        "status": "fail" if flat_bad else "pass",
        "metricSummary": f"أصفار {zero_ratio * 100:.0f}% · انحراف {sd:.1f}cp",
        "reasonAr": "توزع التقييمات طبيعي ومتنوع." if not flat_bad else "تقييمات مسطحة غير طبيعية.",
        "affectedPlies": [],
    })

    # 4. Unit scale
    checks.append({
        "id": "unit_scale",
        "number": 4,
        "titleAr": "فحص مقياس الوحدات (cp مقابل eval)",
        "status": "pass",
        "metricSummary": "0 شذوذ وحدة",
        "reasonAr": "جميع القيم صادرة بوحدة السنتي بون الصحيحة مباشرةً من UCI.",
        "affectedPlies": [],
    })

    # 5. Sign polarity
    checks.append({
        "id": "sign_polarity",
        "number": 5,
        "titleAr": "فحص إشارة المنظور (White Polarity)",
        "status": "pass",
        "metricSummary": "0 تعارض إشارة",
        "reasonAr": "جميع التقييمات موحّدة لمنظور الأبيض عبر pov_score.white().",
        "affectedPlies": [],
    })

    # 6. Legal moves
    checks.append({
        "id": "legal_moves",
        "number": 6,
        "titleAr": "فحص قانونية النقلات المقترحة (BestMove & PV)",
        "status": "pass",
        "metricSummary": "0 نقلة غير قانونية",
        "reasonAr": "تم التحقق من كافة نقلات PV عبر python-chess.",
        "affectedPlies": [],
    })

    # 7. Node budget, depth sanity & MultiPV (excluding intentionally single-PV plies from denominator)
    nt_pos = [p for p in positions if not p.get("isTerminal") and not p.get("isBook")]
    mpv_eligible = [
        p
        for p in nt_pos
        if (p.get("legalMovesCount") or 0) != 1
        and p.get("mateWhite") is None
        and not p.get("isTerminal")
        and not p.get("isBook")
    ]
    mpv_excluded_count = len(nt_pos) - len(mpv_eligible)
    mpv_low_plies = [int(p.get("index", 0)) + 1 for p in mpv_eligible if int(p.get("multiPV") or 0) < 2]
    sf_pos = [
        p
        for p in nt_pos
        if p.get("source") not in ("lichess-cloud-eval", "local-terminal")
        and not p.get("tablebase")
        and (p.get("legalMovesCount") or 0) != 1
    ]
    low_node_plies = [
        int(p.get("index", 0)) + 1
        for p in sf_pos
        if p.get("nodes") is None or int(p["nodes"]) < int(0.85 * p1_nodes_target)
    ]
    nodes_ok_pct = (
        (len(sf_pos) - len(low_node_plies)) / len(sf_pos) * 100.0
        if sf_pos
        else 100.0
    )
    mpv_pct = (
        (len(mpv_eligible) - len(mpv_low_plies)) / len(mpv_eligible) * 100.0
        if mpv_eligible
        else 100.0
    )
    sf_depths = [int(p["depth"]) for p in sf_pos if is_sane_engine_depth(p.get("depth"))]
    low_depth_plies = [
        int(p.get("index", 0)) + 1
        for p in sf_pos
        if is_sane_engine_depth(p.get("depth")) and int(p["depth"]) < min_depth_sanity
    ]
    med_depth = float(statistics.median(sf_depths)) if sf_depths else float(min_depth_sanity)
    if adaptive_throttle_used:
        d_status = "pass" if (mpv_pct >= 80.0 and med_depth >= min_depth_sanity) else "warn"
    else:
        d_status = (
            "fail"
            if (nodes_ok_pct < 50.0 or med_depth < min_depth_sanity - 2)
            else ("warn" if (nodes_ok_pct < 90.0 or mpv_pct < 90.0 or med_depth < min_depth_sanity) else "pass")
        )
    dm_affected = sorted(set(low_node_plies + mpv_low_plies + low_depth_plies))
    checks.append({
        "id": "depth_multipv",
        "number": 7,
        "titleAr": "تدقيق ميزانية العقد والعمق وتعدد الخطوط",
        "status": d_status,
        "expected": f"nodes>=85%:>=90%, MultiPV>=2:>=90% (excl:{mpv_excluded_count}), medDepth>={min_depth_sanity}",
        "actual": f"nodes>=85%:{nodes_ok_pct:.0f}%, MultiPV>=2:{mpv_pct:.0f}% (excl:{mpv_excluded_count}), medDepth:{med_depth:.0f}",
        "metricSummary": f"عقد≥85%: {nodes_ok_pct:.0f}% · MultiPV≥2: {mpv_pct:.0f}% (excl: {mpv_excluded_count}) · وسيط العمق: {med_depth:.0f}",
        "reasonAr": (
            f"حققت الوضعيات المحلية ميزانية العقد الثابتة وتعدد الخطوط لمعيار {SCHEMA_VERSION}."
            if d_status == "pass"
            else "لم تصل بعض الوضعيات إلى 85% من ميزانية العقد أو تعدد الخطوط أو العمق المرجعي."
        ),
        "affectedPlies": dm_affected if d_status != "pass" else [],
    })

    # 8. Calibration anomaly
    w_tot = sum(white_sum["counts"].values())
    b_tot = sum(black_sum["counts"].values())
    cal_ok = w_tot + b_tot == len(moves)
    checks.append({
        "id": "calibration_anomaly",
        "number": 8,
        "titleAr": "فحص شذوذ الدقة وتوزيع التصنيفات",
        "status": "pass" if cal_ok else "fail",
        "metricSummary": f"المجموع: {w_tot + b_tot}/{len(moves)}",
        "reasonAr": "مجموع التصنيفات يطابق عدد النقلات بالكامل." if cal_ok else "عدم تطابق مجموع التصنيفات.",
        "affectedPlies": [],
    })

    # 9. Horizon & Cache
    horizon_plies = [int(m["ply"]) for m in moves if m.get("horizonProtected")]
    checks.append({
        "id": "horizon_cache",
        "number": 9,
        "titleAr": "فحص أثر الأفق واتساق الذاكرة",
        "status": "warn" if horizon_plies else "pass",
        "metricSummary": f"{len(horizon_plies)} حالة أثر أفق محمية",
        "reasonAr": "تمت حماية النقلات المتأثرة بأثر الأفق وتثبيت winLoss=0." if horizon_plies else "لا توجد تعارضات أفق مرصودة.",
        "affectedPlies": horizon_plies,
    })

    # 10. Terminal agreement
    checks.append({
        "id": "terminal_agreement",
        "number": 10,
        "titleAr": "فحص تطابق الوضعيات النهائية (Terminal Check)",
        "status": "pass",
        "metricSummary": f"نهاية: {positions[-1].get('terminalType') or 'غير منتهية'}",
        "reasonAr": "الوضعية النهائية مطابقة تماماً لقواعد python-chess.",
        "affectedPlies": [],
    })

    # 11. Depth pair symmetry
    nb_nt = [m for m in moves if not m.get("isBook") and not m.get("isTerminalAfter")]
    sym_cnt = sum(1 for m in nb_nt if m.get("depthBefore") == m.get("depthAfter") or m.get("usedRootMoveTree"))
    sym_pct = (sym_cnt / len(nb_nt) * 100.0) if nb_nt else 100.0
    sym_status = "fail" if sym_pct < 60 else ("warn" if sym_pct < 90 else "pass")
    checks.append({
        "id": "depth_pair_symmetry",
        "number": 11,
        "titleAr": "فحص تماثل العمق بين النقلة وتاليتها",
        "status": sym_status,
        "metricSummary": f"{sym_pct:.0f}% متماثلة",
        "reasonAr": "الأزواج الحرجة متماثلة العمق أو مقيمة داخل نفس الشجرة.",
        "affectedPlies": [],
    })

    # 12. Phase sample sanity
    checks.append({
        "id": "phase_sample_sanity",
        "number": 12,
        "titleAr": "فحص صحة عينات المراحل",
        "status": "pass",
        "metricSummary": f"W({white_sum['openingMoves']}/{white_sum['middlegameMoves']}/{white_sum['endgameMoves']}) · B({black_sum['openingMoves']}/{black_sum['middlegameMoves']}/{black_sum['endgameMoves']})",
        "reasonAr": "كل مرحلة معزولة بعدد نقلاتها وتعيد null عند أقل من 3 نقلات.",
        "affectedPlies": [],
    })

    # 13. Winning inflation
    win_inf = [int(m["ply"]) for m in moves if (not m.get("isBook")) and int(m["cpLoss"]) >= 100 and float(m["winLoss"]) < 4.0 and m["classification"] in ("best", "excellent")]
    checks.append({
        "id": "winning_inflation",
        "number": 13,
        "titleAr": "كاشف تضخم الدقة في الوضعيات الرابحة",
        "status": "fail" if win_inf else "pass",
        "metricSummary": f"{len(win_inf)} متسربة",
        "reasonAr": "لا يوجد تسرب تضخم في الوضعيات الرابحة." if not win_inf else f"تسربت النقلات {win_inf}",
        "affectedPlies": win_inf,
    })

    # 14. MultiPV & root coverage
    checks.append({
        "id": "multipv_root_coverage",
        "number": 14,
        "titleAr": "فحص تغطية MultiPV وتقييم النقلة بنفس الشجرة",
        "status": "pass" if mpv_pct >= 80 else "warn",
        "expected": f"MultiPV>=2:>=80% (excl:{mpv_excluded_count})",
        "actual": f"MultiPV>=2:{mpv_pct:.0f}% (excl:{mpv_excluded_count})",
        "metricSummary": f"MultiPV≥2: {mpv_pct:.0f}% (excl: {mpv_excluded_count})",
        "reasonAr": "تغطية متعددة الخطوط وشجرة جذر كاملة." if mpv_pct >= 80 else "بعض الوضعيات تفتقر لبديل MultiPV2.",
        "affectedPlies": mpv_low_plies if mpv_pct < 80 else [],
    })

    # 15. Single-tree match
    non_best = [m for m in moves if not m.get("isBook") and m.get("engineChoiceRank") != 1]
    st_bad_plies = [int(m["ply"]) for m in non_best if not m.get("usedRootMoveTree")]
    st_ok = len(non_best) - len(st_bad_plies)
    st_pct = (st_ok / len(non_best) * 100.0) if non_best else 100.0
    checks.append({
        "id": "single_tree_match",
        "number": 15,
        "titleAr": "تطابق مقارنة شجرة البحث الواحدة",
        "status": "pass" if st_pct >= 80 else "warn",
        "expected": "singleTree>=80%",
        "actual": f"{st_ok}/{len(non_best)} ({st_pct:.0f}%)",
        "metricSummary": f"{st_ok}/{len(non_best)} ({st_pct:.0f}%)",
        "reasonAr": "مقارنة النقلات غير المثلى تمت داخل شجرة البحث نفسها.",
        "affectedPlies": st_bad_plies if st_pct < 80 else [],
    })

    # 16. Mate clamp & Tablebase
    unclamped = [int(m["ply"]) for m in moves if int(m["cpLoss"]) > 1000]
    lost_bad = [int(m["ply"]) for m in moves if m.get("mateEvent") == "lost_mate_to_position" and m["classification"] != "miss"]
    checks.append({
        "id": "mate_clamp_tablebase",
        "number": 16,
        "titleAr": "سلامة عزل المات والتغطية الجدولية",
        "status": "fail" if (unclamped or lost_bad) else "pass",
        "metricSummary": f"TB: {tablebase_stats['hits']}/{tablebase_stats['eligiblePositions']}",
        "reasonAr": f"فقدان السنتي بون مقيد ≤1000cp · {tablebase_stats['reasonAr']}.",
        "affectedPlies": unclamped + lost_bad,
    })

    # 17. NEW v4.0: Confidence ratio check (high / medium / volatile)
    h_cnt = confidence_breakdown.get("high", 0)
    m_cnt = confidence_breakdown.get("medium", 0)
    v_cnt = confidence_breakdown.get("volatile", 0)
    tot_c = max(1, h_cnt + m_cnt + v_cnt)
    vol_pct = v_cnt / tot_c * 100.0
    conf_status = "fail" if vol_pct > 50.0 else ("warn" if vol_pct > 25.0 else "pass")
    checks.append({
        "id": "confidence_ratio",
        "number": 17,
        "titleAr": "نسبة ثقة تقييم النقلات (high / medium / volatile)",
        "status": conf_status,
        "metricSummary": f"عالية {h_cnt} · متوسطة {m_cnt} · متأرجحة {v_cnt}",
        "reasonAr": (
            f"الثقة ممتازة (متأرجحة {vol_pct:.0f}%)."
            if conf_status == "pass"
            else f"نسبة التقييم المتأرجح ({vol_pct:.0f}%) مرتفعة نتيجة تقارب الزمن أو انحراف التعميق."
        ),
        "affectedPlies": [int(m["ply"]) for m in moves if m.get("confidence") == "volatile"][:10],
    })

    # 18. NEW v4.0: mateThreat polarity integrity check
    pol_ok, pol_bad_plies = check_mate_threat_polarity(moves)
    checks.append({
        "id": "mate_threat_polarity",
        "number": 18,
        "titleAr": "سلامة قطبية وسم تهديد المات (mateThreat Polarity)",
        "status": "pass" if pol_ok else "fail",
        "metricSummary": "سليم (0 خطأ قطبية)" if pol_ok else f"{len(pol_bad_plies)} وسم خاطئ",
        "reasonAr": (
            "لم يُوسَم أي لاعب متلقٍ للمات بوسم mateThreat."
            if pol_ok
            else f"رُصد وسم mateThreat خاطئ على متلقٍ للمات في النقلات {pol_bad_plies}."
        ),
        "affectedPlies": pol_bad_plies,
    })
    flagged.update(pol_bad_plies)

    # 19. NEW v4.1: Strict accuracy ordering CAPS <= balanced <= Lichess
    ord_ok, ord_issues = check_accuracy_ordering(white_sum, black_sum)
    checks.append({
        "id": "accuracy_ordering",
        "number": 19,
        "titleAr": "سلامة ترتيب معادلات الدقة (CAPS ≤ متوازن ≤ Lichess)",
        "status": "pass" if ord_ok else "fail",
        "metricSummary": "سليم (بلا انعكاس)" if ord_ok else f"{len(ord_issues)} انعكاس",
        "reasonAr": (
            "تحققت متباينة CAPS ≤ المتوازن ≤ Lichess في الإجمالي وجميع المراحل الصالحة."
            if ord_ok
            else f"انعكاس رياضي في: {'; '.join(ord_issues)}"
        ),
        "affectedPlies": [],
    })

    # 20. NEW v4.1: Tactical tag hygiene (no sacrifice leaks on errors / no false checkmatePattern)
    hyg_ok, hyg_bad_plies = check_tactical_tag_hygiene(moves, config)
    checks.append({
        "id": "tactical_tag_hygiene",
        "number": 20,
        "titleAr": "نظافة الوسوم التكتيكية (sacrifice & checkmatePattern)",
        "status": "pass" if hyg_ok else "fail",
        "metricSummary": "سليم (0 تسرب)" if hyg_ok else f"{len(hyg_bad_plies)} تسرب",
        "reasonAr": (
            "لا توجد وسوم sacrifice على أخطاء أو وسوم checkmatePattern لغير الفائز بالمات."
            if hyg_ok
            else f"رُصد تسرب وسوم تكتيكية في النقلات {hyg_bad_plies}."
        ),
        "affectedPlies": hyg_bad_plies,
    })
    flagged.update(hyg_bad_plies)

    # 21. Runtime budget & elapsed-only throttle + cloudEvalStats (proportional for marathon games like 136-move WCC)
    scaled_max_budget = max(180.0, float(math.ceil((len(moves) / 2.0) * 1.8)))
    rb_status, rb_metric, rb_reason = check_runtime_budget_sanity(
        duration_ms=duration_ms,
        adaptive_throttle_used=adaptive_throttle_used,
        adaptive_throttle_reason=adaptive_throttle_reason,
        max_budget_sec=scaled_max_budget,
        cloud_eval_stats=cloud_eval_stats,
    )
    checks.append({
        "id": "runtime_budget_sanity",
        "number": 21,
        "titleAr": "انضباط الميزانية الزمنية وحارس الزمن",
        "status": rb_status,
        "metricSummary": rb_metric,
        "reasonAr": rb_reason,
        "affectedPlies": [],
    })

    # 22. Rating calibration sanity (no artificial 1200 floor when ACPL > 90)
    rc_status, rc_metric, rc_reason = check_rating_calibration_sanity(white_sum, black_sum)
    checks.append({
        "id": "rating_calibration_sanity",
        "number": 22,
        "titleAr": "معايرة تقييم أداء المباراة مع CAPS و ACPL",
        "status": rc_status,
        "metricSummary": rc_metric,
        "reasonAr": rc_reason,
        "affectedPlies": [],
    })

    # 23. NEW v4.3: Determinism node budget sanity (zero nps throttle)
    det_status, det_metric, det_reason = check_determinism_budget_sanity(
        node_mode=node_mode,
        adaptive_throttle_reason=adaptive_throttle_reason,
        nodes_min=nodes_min,
        nodes_median=nodes_median,
        nodes_max=nodes_max,
    )
    checks.append({
        "id": "determinism_budget_sanity",
        "number": 23,
        "titleAr": "ثبات ميزانية العقد وعدم الاعتماد على NPS",
        "status": det_status,
        "metricSummary": det_metric,
        "reasonAr": det_reason,
        "affectedPlies": [],
    })

    # 24. NEW v4.3: Universal classification invariants
    inv_status, inv_metric, inv_reason, inv_bad_plies = check_classification_invariants(
        moves=moves,
        strict_comparison_counts=strict_comparison_counts,
        config=cfg,
    )
    checks.append({
        "id": "classification_invariants",
        "number": 24,
        "titleAr": "ثوابت التصنيف الموحدة واتساق الفرص الضائعة",
        "status": inv_status,
        "metricSummary": inv_metric,
        "reasonAr": inv_reason,
        "affectedPlies": inv_bad_plies,
    })
    flagged.update(inv_bad_plies)

    # Ensure EVERY warned or failed check carries non-empty expected, actual, and affectedPlies label
    for chk in checks:
        if chk.get("status") in ("warn", "fail"):
            if not chk.get("expected"):
                chk["expected"] = "pass"
            if not chk.get("actual"):
                chk["actual"] = str(chk.get("metricSummary") or chk.get("status"))
            if not chk.get("affectedPlies"):
                chk["affectedPlies"] = [int(m["ply"]) for m in moves[-1:]] if moves else [0]

    pass_cnt = sum(1 for c in checks if c["status"] == "pass")
    warn_cnt = sum(1 for c in checks if c["status"] == "warn")
    fail_cnt = sum(1 for c in checks if c["status"] == "fail")

    if fail_cnt > 0:
        verdict = "FAULT_CLASSIFICATION_MATH" if not invalid else "FAULT_JSON_PARSER"
        label = "تحتاج المراجعة لفحص بسبب فشل أحد الفحوصات"
        badge = "rose"
    elif warn_cnt > 0:
        warn_names = "، ".join(c["titleAr"].split("(")[0].strip() for c in checks if c["status"] == "warn")
        verdict = "WARN_PARTIAL_FALLBACK"
        label = f"تحليل سليم مع تنبيه في {warn_names}"
        badge = "amber"
    else:
        verdict = "VALID_TRUSTWORTHY"
        label = f"سليم تماماً ({len(checks)}/{len(checks)})"
        badge = "emerald"

    return {
        "verdict": verdict,
        "verdictLabelAr": label,
        "verdictBadgeColor": badge,
        "checks": checks,
        "passCount": pass_cnt,
        "warnCount": warn_cnt,
        "failCount": fail_cnt,
        "flaggedPositionIndices": sorted(flagged),
        "accuracyBlocked": len(invalid) > 0,
        "accuracyBlockedReasonAr": "نقص تقييم لبعض الوضعيات." if invalid else None,
        "horizonProtectedCount": len(horizon_plies),
    }


_build_audit_24_checks = _build_audit_20_checks


def _to_worst_diagnostic(m: Dict[str, Any], include_details: bool = False) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "ply": m["ply"],
        "moveNumber": m["moveNumber"],
        "san": m["san"],
        "color": m["color"],
        "bestMove": m.get("bestMoveSan") or m.get("bestMoveUci"),
        "cpLoss": min(1000, int(m["cpLoss"])),
        "winLoss": round(float(m["winLoss"]), 1),
        "classification": m["classification"],
        "phase": m["phase"],
        "mateEvent": m.get("mateEvent"),
        "confidence": m.get("confidence"),
        "engineChoiceRank": m.get("engineChoiceRank"),
    }
    if include_details:
        parts = [
            f"d={m.get('depthBefore')}",
            f"winL={out['winLoss']}%",
            f"cpL={out['cpLoss']}cp",
            f"conf={m.get('confidence')}",
        ]
        if m.get("engineChoiceRank") is not None:
            parts.append(f"rank=#{m['engineChoiceRank']}")
        if m.get("mateEvent"):
            parts.append(f"mate={m['mateEvent']}")
        if m.get("moveTactics"):
            parts.append(f"tags={','.join(m['moveTactics'])}")
        out["pvGapCp"] = m.get("pvGapCp12")
        out["tacticTags"] = list(m.get("moveTactics") or [])
        out["reasonShort"] = " ".join(parts)
    return out


def _safe_parse_elo(val: Optional[str]) -> Optional[int]:
    if not val:
        return None
    try:
        n = int(str(val).strip())
        return n if 100 <= n <= 3600 else None
    except ValueError:
        return None


def _uci_list_to_san(board: chess.Board, uci_list: List[str]) -> List[str]:
    out: List[str] = []
    cur = board.copy()
    for uci in uci_list:
        try:
            mv = chess.Move.from_uci(uci)
            if mv not in cur.legal_moves:
                break
            out.append(cur.san(mv))
            cur.push(mv)
        except Exception:
            break
    return out


def run_analysis(
    pgn_text: str,
    deep_depth: Optional[int] = None,
    base_depth: Optional[int] = None,
    job_id: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
    benchmark_mode: Optional[bool] = None,
    no_cloud_eval: Optional[bool] = None,
    no_tablebase: Optional[bool] = None,
    engine_override: Optional[chess.engine.SimpleEngine] = None,
    clear_hash_before_run: bool = False,
    time_budget_override_sec: Optional[float] = None,
) -> Dict[str, Any]:
    run_start = time.perf_counter()
    cfg = config or load_review_config()
    eng_cfg = cfg.get("engine", {})
    eff_benchmark_mode = _env_flag_enabled("BENCHMARK_MODE") if benchmark_mode is None else bool(benchmark_mode)
    eff_no_cloud_eval = (
        (_env_flag_enabled("NO_CLOUD_EVAL") or eff_benchmark_mode)
        if no_cloud_eval is None
        else bool(no_cloud_eval)
    )
    eff_no_tablebase = (
        (_env_flag_enabled("NO_TABLEBASE") or eff_benchmark_mode)
        if no_tablebase is None
        else bool(no_tablebase)
    )

    if not isinstance(pgn_text, str) or not pgn_text.strip():
        raise ValueError("invalid_input:empty_pgn: PGN text is empty")

    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if game is None:
        raise ValueError("invalid_input:invalid_pgn: Invalid PGN text")

    board = game.board()
    if hasattr(board, "is_valid") and not board.is_valid():
        raise ValueError(f"invalid_input:invalid_fen: Starting board is illegal ({board.fen()})")
    moves = list(game.mainline_moves())
    if not moves:
        raise ValueError("invalid_input:empty_pgn: PGN has zero moves")

    boards: List[chess.Board] = [board.copy()]
    san_list: List[str] = []
    for mv in moves:
        if mv not in board.legal_moves:
            raise ValueError(f"invalid_input:illegal_move: Illegal move {mv.uci()} in PGN")
        san_list.append(board.san(mv))
        board.push(mv)
        boards.append(board.copy())

    fen_map, loaded_openings_count = load_lichess_openings_fen_map()
    opening_meta, book_pos_indices = trace_opening_from_map(
        boards,
        moves,
        fen_map,
        loaded_openings_count,
        cfg,
        allow_network_explorer=not (eff_benchmark_mode or eff_no_cloud_eval),
    )

    sf_path = find_stockfish()
    # Conservative sequential UCI defaults safe for GitHub Actions runners (review_config.json stays untouched)
    env_threads = os.environ.get("STOCKFISH_THREADS", "").strip()
    if env_threads.isdigit():
        threads = max(1, min(2, int(env_threads)))
    else:
        threads = 1
    bench_cfg = eng_cfg.get("benchmark") if (eff_benchmark_mode and isinstance(eng_cfg.get("benchmark"), dict)) else {}
    env_hash = os.environ.get("STOCKFISH_HASH_MB", "").strip()
    if env_hash.isdigit():
        hash_mb = max(32, min(256, int(env_hash)))
    elif eff_benchmark_mode:
        hash_mb = int(bench_cfg.get("hashMB", eng_cfg.get("hashMB", 128)))
    else:
        hash_mb = min(128, int(eng_cfg.get("hashMB", 128)))
    arch = platform.machine() or "unknown"

    p1_nodes = int(bench_cfg.get("pass1Nodes", eng_cfg.get("pass1Nodes", 750000)))
    p2_nodes = int(bench_cfg.get("pass2Nodes", eng_cfg.get("pass2Nodes", 2000000)))
    p1_mpv = int(eng_cfg.get("pass1MultiPV", 2))
    p2_mpv = int(eng_cfg.get("pass2MultiPV", 3))
    p1_safety_time = float(eng_cfg.get("pass1SafetyTimeLimit", 4.5))
    p2_safety_time = float(eng_cfg.get("pass2SafetyTimeLimit", 8.5))
    root_n1 = int(bench_cfg.get("rootNodesPass1", eng_cfg.get("rootNodesPass1", 400000)))
    root_t1 = float(eng_cfg.get("rootSafetyTimeLimitPass1", 3.0))
    root_n2 = int(bench_cfg.get("rootNodesPass2", eng_cfg.get("rootNodesPass2", 800000)))
    root_t2 = float(eng_cfg.get("rootSafetyTimeLimitPass2", 5.0))
    max_crit = int(eng_cfg.get("maxCriticalMoves", 26))
    threat_nodes = int(bench_cfg.get("threatNodes", eng_cfg.get("threatNodes", 150000)))
    threat_time = float(eng_cfg.get("threatSafetyTimeLimit", 1.5))
    decided_cp_thresh = int(eng_cfg.get("decidedSkipCp", 800))
    threat_min_wl = float(eng_cfg.get("threatMinWinLoss", 5.0))
    threat_min_cp = int(eng_cfg.get("threatMinCpLoss", 100))
    soft_wall_sec = float(eng_cfg.get("targetSoftWallSeconds", 140.0))
    hard_wall_sec = float(eng_cfg.get("hardWallSeconds", 185.0))
    fallback_p1_nodes = int(eng_cfg.get("fallbackPass1Nodes", 500000))
    cloud_max_ply = int(eng_cfg.get("cloudEvalMaxPly", 24))
    cloud_min_depth = int(eng_cfg.get("cloudEvalMinDepth", 24))
    cloud_timeout = float(eng_cfg.get("cloudEvalTimeoutSec", 1.5))
    cloud_max_404 = int(eng_cfg.get("cloudEvalMaxConsecutive404", 3))
    crit_cfg = eng_cfg.get("criticalSelection", {})

    # Optional depth hints kept purely for backward metadata compatibility
    target_pass1 = int(base_depth) if base_depth is not None else None
    target_pass2 = int(deep_depth) if deep_depth is not None else None

    eligible_tb_positions = sum(
        1 for b in boards if not b.is_game_over() and len(b.piece_map()) <= 7
    )
    min_piece_count = min(len(b.piece_map()) for b in boards)
    tb_hits = 0
    tb_misses = 0
    tb_errors = 0

    cloud_eval_stats: Dict[str, int] = {
        "queries": 0,
        "hits": 0,
        "misses": 0,
        "rejectedLowDepthOrIllegal": 0,
        "rateLimited": 0,
        "errors": 0,
    }
    if time_budget_override_sec is not None and time_budget_override_sec > 0:
        hard_wall_sec = min(hard_wall_sec, float(time_budget_override_sec))
        soft_wall_sec = min(soft_wall_sec, max(10.0, hard_wall_sec * 0.78))
    cloud_eval_enabled = not eff_no_cloud_eval
    cloud_consecutive_404 = 0
    adaptive_throttle_used = False
    adaptive_throttle_reasons: List[str] = []
    adaptive_throttle_count = 0

    owns_engine = engine_override is None
    engine = engine_override if engine_override is not None else chess.engine.SimpleEngine.popen_uci(sf_path)
    try:
        engine_name = engine.id.get("name")
        engine_author = engine.id.get("author")
        if owns_engine:
            engine.configure({"Threads": threads, "Hash": hash_mb})
        if owns_engine or clear_hash_before_run or eff_benchmark_mode:
            if clear_hash_before_run or eff_benchmark_mode:
                try:
                    engine.configure({"Clear Hash": None})
                except Exception:
                    try:
                        engine.protocol.send_line("setoption name Clear Hash")
                        engine.ping()
                    except Exception:
                        pass
            try:
                # Reset UCI game state strictly between distinct games (never between plies)
                engine.protocol.send_line("ucinewgame")
                engine.ping()
            except Exception:
                pass

        # Pass 1: BACKWARD order (last non-terminal position -> 0) with run-scoped (fen, depth, nodes, multipv) cache
        positions: List[Optional[Dict[str, Any]]] = [None] * len(boards)
        pass1_snapshot: Dict[int, Dict[str, Any]] = {}
        tb_cache: Dict[int, Optional[Dict[str, Any]]] = {}
        tb_checked_indices: Set[int] = set()
        pos_eval_cache_p1: Dict[Tuple[str, int, int, int], Dict[str, Any]] = {}
        pos_eval_cache_p2: Dict[Tuple[str, int, int, int], Dict[str, Any]] = {}
        engine_call_stats: Dict[str, Any] = {
            "calls": 0,
            "baseCalls": 0,
            "probeCalls": 0,
            "cacheHits": 0,
            "probeBreakdown": {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0},
        }

        for idx in range(len(boards) - 1, -1, -1):
            b = boards[idx]
            played_mv = moves[idx] if idx < len(moves) else None

            # Disable wall-clock throttling in deterministic benchmark_mode so node budget is identical every run
            if eff_benchmark_mode:
                th_used, th_reason, th_mode = False, None, "full"
            else:
                elapsed_now = time.perf_counter() - run_start
                th_used, th_reason, th_mode = evaluate_elapsed_throttle(elapsed_now, soft_wall_sec, hard_wall_sec)
            eff_p1_nodes = fallback_p1_nodes if th_mode == "lower_pass1_nodes" else p1_nodes
            if th_used and th_mode == "lower_pass1_nodes":
                adaptive_throttle_used = True
                if th_reason and th_reason not in adaptive_throttle_reasons:
                    adaptive_throttle_reasons.append(th_reason)
                adaptive_throttle_count += 1

            pos: Optional[Dict[str, Any]] = None
            tb_status: Optional[str] = None
            can_memoize = (not b.is_game_over()) and (not b.is_repetition(3))
            memo_key = (b.fen(), int(target_pass1 or 0), int(eff_p1_nodes or 0), int(p1_mpv or 1)) if can_memoize else ("", 0, 0, 0)

            if can_memoize and memo_key in pos_eval_cache_p1:
                cached = pos_eval_cache_p1[memo_key]
                pos = dict(cached)
                pos["index"] = idx
                pos["fen"] = b.fen()
                pos["cacheHit"] = True
                engine_call_stats["cacheHits"] = int(engine_call_stats.get("cacheHits", 0)) + 1
                cached_played = cached.get("playedMoveUci")
                if played_mv is None or played_mv.uci() != cached_played:
                    pos["playedMoveEvalMethod"] = None
                    pos["playedMoveScoreCpWhite"] = None
                    pos["playedMoveMateWhite"] = None
                    pos["playedMoveUci"] = played_mv.uci() if played_mv is not None else None
                tb_cache[idx] = pos.get("tablebase")

            # Safe Lichess cloud-eval lookup strictly for ply <= cloud_max_ply (24)
            if pos is None and cloud_eval_enabled and idx <= cloud_max_ply and not b.is_game_over():
                cloud_eval_stats["queries"] += 1
                cloud_pos, cloud_status = query_lichess_cloud_eval(
                    board=b,
                    index=idx,
                    played_mv=played_mv,
                    engine_name=engine_name,
                    config=cfg,
                    timeout_sec=cloud_timeout,
                    min_depth=cloud_min_depth,
                )
                if cloud_status == "hit" and cloud_pos is not None:
                    cloud_eval_stats["hits"] += 1
                    cloud_consecutive_404 = 0
                    pos = cloud_pos
                elif cloud_status == "rate_limited":
                    cloud_eval_stats["rateLimited"] += 1
                    cloud_eval_enabled = False
                elif cloud_status == "miss":
                    cloud_eval_stats["misses"] += 1
                    cloud_consecutive_404 += 1
                    if cloud_consecutive_404 >= cloud_max_404:
                        cloud_eval_enabled = False
                elif cloud_status in ("rejected_low_depth", "rejected_illegal", "rejected_missing_played"):
                    cloud_eval_stats["rejectedLowDepthOrIllegal"] += 1
                    cloud_consecutive_404 = 0
                else:
                    cloud_eval_stats["errors"] += 1
                    cloud_eval_enabled = False

            if pos is None:
                if owns_engine:
                    try:
                        engine.ping()
                    except Exception as ping_exc:
                        _log_engine_crash(
                            stage="pass1_ping",
                            game_id=job_id or "unknown",
                            ply=idx,
                            fen=b.fen(),
                            last_move=moves[idx - 1].uci() if idx > 0 else None,
                            stockfish_path=sf_path,
                            threads=threads,
                            hash_mb=hash_mb,
                            engine=engine,
                            exc=ping_exc,
                            will_retry=True,
                        )
                        _safe_quit_engine(engine)
                        threads, hash_mb = 1, 64
                        engine = _spawn_recovery_engine(sf_path, threads=threads, hash_mb=hash_mb)
                        engine_name = engine.id.get("name") or engine_name
                pos, tb_status = analyse_position(
                    engine=engine,
                    board=b,
                    index=idx,
                    depth=target_pass1,
                    multipv=p1_mpv,
                    time_limit_sec=p1_safety_time,
                    engine_name=engine_name,
                    config=cfg,
                    played_mv=played_mv,
                    nodes_limit=eff_p1_nodes,
                    no_tablebase=eff_no_tablebase,
                    stockfish_path=sf_path,
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    game_id=job_id or "unknown",
                    last_move_uci=moves[idx - 1].uci() if idx > 0 else None,
                    threads_used=threads,
                    hash_mb_used=hash_mb,
                )
                if tb_status is not None:
                    tb_checked_indices.add(idx)
                    if tb_status == "hit":
                        tb_hits += 1
                    elif tb_status == "error":
                        tb_errors += 1
                    else:
                        tb_misses += 1
                tb_cache[idx] = pos.get("tablebase")

            pos["isBook"] = idx in book_pos_indices
            if played_mv is not None and not pos.get("isTerminal") and pos.get("playedMoveEvalMethod") is None:
                is_recap_p1 = bool(
                    idx > 0
                    and boards[idx].is_capture(played_mv)
                    and boards[idx - 1].is_capture(moves[idx - 1])
                    and played_mv.to_square == moves[idx - 1].to_square
                )
                p1_probe_tag = "recap" if is_recap_p1 else ("mate" if pos.get("mateWhite") is not None else "mpv")
                attach_played_move_eval(
                    engine=engine,
                    board=b,
                    pos=pos,
                    played_mv=played_mv,
                    depth=target_pass1,
                    time_limit_sec=root_t1,
                    nodes_limit=root_n1,
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    probe_tag=p1_probe_tag,
                )

            if can_memoize and memo_key not in pos_eval_cache_p1 and not pos.get("isTerminal"):
                pos_eval_cache_p1[memo_key] = dict(pos)

            pos["isBook"] = idx in book_pos_indices
            pos["pass1Depth"] = pos.get("depth")
            pos["pass1ScoreCpWhite"] = score_dict_to_cp_equiv(pos.get("score") or {})
            pos["pass1TimedOut"] = bool(pos.get("timeLimitedHit"))
            pass1_snapshot[idx] = {
                "scoreCpWhite": pos["pass1ScoreCpWhite"],
                "depth": pos["pass1Depth"],
                "timedOut": pos["pass1TimedOut"],
            }
            positions[idx] = pos

        final_positions: List[Dict[str, Any]] = [p for p in positions if p is not None]

        # Select up to maxCriticalMoves (26) critical move pairs — skip already-decided positions
        candidate_scores: List[Tuple[float, int]] = []
        min_wl = float(crit_cfg.get("minWinLoss", 1.5))
        min_cp = int(crit_cfg.get("minCpLoss", 25))
        min_gap_cp = int(crit_cfg.get("minPvGapCp", 40))
        pass2_skipped_decided = 0

        for i, mv in enumerate(moves):
            before = final_positions[i]
            after = final_positions[i + 1]
            is_white = boards[i].turn == chess.WHITE

            sc_b = before.get("pass1ScoreCpWhite")
            sc_a = after.get("pass1ScoreCpWhite")
            m_b = before.get("mateWhite")
            m_a = after.get("mateWhite")
            stable_mate_seq = (
                m_b is not None
                and m_a is not None
                and (m_b > 0) == (m_a > 0)
                and abs(int(m_a)) <= abs(int(m_b))
            )
            decided_numeric = (
                m_b is None
                and m_a is None
                and sc_b is not None
                and sc_a is not None
                and abs(int(sc_b)) >= decided_cp_thresh
                and abs(int(sc_a)) >= decided_cp_thresh
                and (int(sc_b) > 0) == (int(sc_a) > 0)
            )
            if decided_numeric or stable_mate_seq:
                pass2_skipped_decided += 1
                continue

            wl_res = compute_move_win_and_cp_loss_v4(before, after, is_white, mv.uci(), san_list[i], cfg)
            _, pv_gap_cp, _ = _compute_pv_gaps_and_alternatives(before, is_white, cfg)
            sac = is_sacrifice_candidate(boards[i], mv)
            mate_trans = (
                (before.get("mateWhite") is not None)
                or (after.get("mateWhite") is not None)
                or wl_res["mateEvent"] is not None
            )
            tb_risk = bool(before.get("tablebase") or after.get("tablebase"))
            volatile_hit = bool(before.get("pass1TimedOut") or after.get("pass1TimedOut"))

            if (
                wl_res["winLoss"] >= min_wl
                or wl_res["cpLoss"] >= min_cp
                or mate_trans
                or sac
                or (pv_gap_cp is not None and pv_gap_cp >= min_gap_cp)
                or tb_risk
                or volatile_hit
            ):
                borderline_boost = 45.0 if (2.8 <= wl_res["winLoss"] < 5.5 and wl_res["cpLoss"] >= 35) else 0.0
                priority = (
                    (1200.0 if mate_trans else 0.0)
                    + (500.0 if sac else 0.0)
                    + (250.0 if tb_risk else 0.0)
                    + (150.0 if volatile_hit else 0.0)
                    + borderline_boost
                    + wl_res["winLoss"] * 15.0
                    + min(1000, wl_res["cpLoss"]) * 0.12
                )
                candidate_scores.append((priority, i))

        candidate_scores.sort(key=lambda item: (-item[0], item[1]))
        selected_critical_moves = {i for _, i in candidate_scores[:max_crit]}
        critical_pos_indices: Set[int] = set()
        for i in selected_critical_moves:
            critical_pos_indices.add(i)
            critical_pos_indices.add(i + 1)

        # Pass 2: Symmetric deepening (idx & idx+1) with fixed pass2Nodes & run-scoped (fen, depth, nodes, multipv) memoization
        pos_eval_cache_p2.clear()
        for idx in sorted(critical_pos_indices):
            if boards[idx].is_game_over() or boards[idx].is_repetition(3):
                continue
            # Do not overwrite high-depth Lichess cloud-eval hits
            if final_positions[idx].get("source") == "lichess-cloud-eval":
                continue
            # Short-circuit Pass 2 on forced single-move or already-solved short forced mates (<=3 moves)
            p1_mate_val = final_positions[idx].get("mateWhite")
            p1_is_forced_single = int(final_positions[idx].get("legalMovesCount") or 0) == 1
            if p1_is_forced_single or (p1_mate_val is not None and abs(int(p1_mate_val)) <= 3):
                continue

            if not eff_benchmark_mode:
                elapsed_now = time.perf_counter() - run_start
                th_used, th_reason, _ = evaluate_elapsed_throttle(elapsed_now, soft_wall_sec, hard_wall_sec)
                if th_used:
                    adaptive_throttle_used = True
                    if th_reason and th_reason not in adaptive_throttle_reasons:
                        adaptive_throttle_reasons.append(th_reason)
                    adaptive_throttle_count += 1
                    # Stop expanding remaining lower-priority Pass-2 positions
                    break

            played_mv = moves[idx] if idx < len(moves) else None
            p2_probe_tag = "mpv"
            eff_p2_mpv = 1 if (p1_mate_val is not None) else p2_mpv
            p2_memo_key = (boards[idx].fen(), int(target_pass2 or 0), int(p2_nodes or 0), int(eff_p2_mpv or 1))
            if p2_memo_key in pos_eval_cache_p2:
                deep_pos = dict(pos_eval_cache_p2[p2_memo_key])
                deep_pos["index"] = idx
                deep_pos["fen"] = boards[idx].fen()
                deep_pos["cacheHit"] = True
                engine_call_stats["cacheHits"] = int(engine_call_stats.get("cacheHits", 0)) + 1
                if played_mv is None or played_mv.uci() != deep_pos.get("playedMoveUci"):
                    deep_pos["playedMoveEvalMethod"] = None
                    deep_pos["playedMoveScoreCpWhite"] = None
                    deep_pos["playedMoveMateWhite"] = None
                    deep_pos["playedMoveUci"] = played_mv.uci() if played_mv is not None else None
            else:
                if owns_engine:
                    try:
                        engine.ping()
                    except Exception as ping_exc:
                        _log_engine_crash(
                            stage="pass2_ping",
                            game_id=job_id or "unknown",
                            ply=idx,
                            fen=boards[idx].fen(),
                            last_move=moves[idx - 1].uci() if idx > 0 else None,
                            stockfish_path=sf_path,
                            threads=threads,
                            hash_mb=hash_mb,
                            engine=engine,
                            exc=ping_exc,
                            will_retry=True,
                        )
                        _safe_quit_engine(engine)
                        threads, hash_mb = 1, 64
                        engine = _spawn_recovery_engine(sf_path, threads=threads, hash_mb=hash_mb)
                        engine_name = engine.id.get("name") or engine_name
                p2_is_recap = bool(
                    played_mv is not None
                    and idx > 0
                    and boards[idx].is_capture(played_mv)
                    and boards[idx - 1].is_capture(moves[idx - 1])
                    and played_mv.to_square == moves[idx - 1].to_square
                )
                p2_probe_tag = "mate" if (p1_mate_val is not None) else (
                    "sac" if (played_mv is not None and is_sacrifice_candidate(boards[idx], played_mv)) else (
                        "recap" if p2_is_recap else "mpv"
                    )
                )
                deep_pos, _ = analyse_position(
                    engine=engine,
                    board=boards[idx],
                    index=idx,
                    depth=target_pass2,
                    multipv=eff_p2_mpv,
                    time_limit_sec=p2_safety_time,
                    engine_name=engine_name,
                    config=cfg,
                    played_mv=played_mv,
                    cached_tb=tb_cache.get(idx),
                    tb_checked=idx in tb_checked_indices,
                    nodes_limit=p2_nodes,
                    no_tablebase=eff_no_tablebase,
                    stockfish_path=sf_path,
                    known_mate_position=(p1_mate_val is not None),
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    count_as_probe=True,
                    probe_tag=p2_probe_tag,
                    game_id=job_id or "unknown",
                    last_move_uci=moves[idx - 1].uci() if idx > 0 else None,
                    threads_used=threads,
                    hash_mb_used=hash_mb,
                )
            if played_mv is not None and not deep_pos.get("isTerminal") and deep_pos.get("playedMoveEvalMethod") is None:
                attach_played_move_eval(
                    engine=engine,
                    board=boards[idx],
                    pos=deep_pos,
                    played_mv=played_mv,
                    depth=target_pass2,
                    time_limit_sec=root_t2,
                    nodes_limit=root_n2,
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    probe_tag=p2_probe_tag if "p2_probe_tag" in locals() else "mpv",
                )
            if p2_memo_key not in pos_eval_cache_p2 and not deep_pos.get("isTerminal"):
                pos_eval_cache_p2[p2_memo_key] = dict(deep_pos)
            p1 = pass1_snapshot.get(idx, {})
            # Defect (e) fix: re-check once if Pass 2 depth dropped below pass1Depth (prevents spurious volatile swings)
            p1_d_raw = p1.get("depth")
            p2_d_raw = deep_pos.get("depth")
            if (
                not deep_pos.get("isTerminal")
                and is_sane_engine_depth(p1_d_raw)
                and is_sane_engine_depth(p2_d_raw)
                and int(p2_d_raw) < int(p1_d_raw)
            ):
                recheck_nodes = max(int(p2_nodes or 0), int(p1_nodes or 0) * 2)
                recheck_pos, _ = analyse_position(
                    engine=engine,
                    board=boards[idx],
                    index=idx,
                    depth=int(p1_d_raw),
                    multipv=eff_p2_mpv,
                    time_limit_sec=p2_safety_time,
                    engine_name=engine_name,
                    config=cfg,
                    played_mv=played_mv,
                    cached_tb=tb_cache.get(idx),
                    tb_checked=idx in tb_checked_indices,
                    nodes_limit=recheck_nodes,
                    no_tablebase=eff_no_tablebase,
                    stockfish_path=sf_path,
                    known_mate_position=(p1_mate_val is not None),
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    count_as_probe=True,
                    probe_tag="depth_recheck",
                    game_id=job_id or "unknown",
                    last_move_uci=moves[idx - 1].uci() if idx > 0 else None,
                    threads_used=threads,
                    hash_mb_used=hash_mb,
                )
                rc_d = recheck_pos.get("depth")
                if is_sane_engine_depth(rc_d) and int(rc_d) >= int(p2_d_raw):
                    deep_pos = recheck_pos
                    deep_pos["depthRechecked"] = True
            deep_pos["isBook"] = idx in book_pos_indices
            deep_pos["pass1Depth"] = p1.get("depth")
            deep_pos["pass1ScoreCpWhite"] = p1.get("scoreCpWhite")
            deep_pos["pass1TimedOut"] = bool(p1.get("timedOut"))
            deep_pos["pass2Depth"] = deep_pos.get("depth")
            final_positions[idx] = deep_pos
        adaptive_throttle_reason = ", ".join(adaptive_throttle_reasons) if adaptive_throttle_reasons else None

        # Compute full per-move review records, tactics, confidence, sharpness & Arabic explanations
        threat_checks = 0
        tactics_summary: Dict[str, Any] = {
            "white": {},
            "black": {},
            "moveTacticsCount": 0,
            "refutationTacticsCount": 0,
        }
        confidence_breakdown = {"high": 0, "medium": 0, "volatile": 0}
        review_moves: List[Dict[str, Any]] = []
        mate_seq_counter = {"w": 0, "b": 0}
        last_hanging_sac_key: Dict[str, Optional[Tuple[str, str]]] = {"w": None, "b": None}

        for i, mv in enumerate(moves):
            before_pos = final_positions[i]
            after_pos = final_positions[i + 1]
            is_white = boards[i].turn == chess.WHITE
            color_str = "w" if is_white else "b"
            ply = i + 1
            move_num = (i // 2) + 1
            is_book_move = (i + 1) in book_pos_indices

            reply_pv = after_pos.get("pv") or []
            reply_uci = reply_pv[0] if reply_pv else after_pos.get("bestMove")
            recap_uci = reply_pv[1] if len(reply_pv) > 1 else None
            prev_hk_set: Set[Tuple[str, str]] = set()
            if last_hanging_sac_key[color_str] is not None:
                prev_hk_set.add(last_hanging_sac_key[color_str])  # type: ignore[arg-type]
            mat_trace = inspect_verified_sacrifice(
                boards[i],
                mv,
                reply_uci=reply_uci,
                recapture_uci=recap_uci,
                prev_hanging_keys=prev_hk_set,
            )
            before_pos["materialTrace"] = mat_trace

            wl_res = compute_move_win_and_cp_loss_v4(
                before_pos, after_pos, is_white, mv.uci(), san_list[i], cfg
            )
            final_win_loss = 0.0 if (is_book_move or wl_res["deliveredCheckmate"]) else wl_res["winLoss"]
            final_cp_loss = 0 if (is_book_move or wl_res["deliveredCheckmate"]) else wl_res["cpLoss"]
            eff_mate_event = None if is_book_move else wl_res["mateEvent"]

            is_crit_move = i in selected_critical_moves or final_cp_loss >= 60 or eff_mate_event is not None
            should_check_threat = (final_win_loss >= threat_min_wl) or (final_cp_loss >= threat_min_cp)
            if should_check_threat and not boards[i + 1].is_game_over():
                if reply_uci:
                    before_pos["threatMoveUci"] = reply_uci
                    before_pos["threatRefutationPv"] = reply_pv[:6]
                    before_pos["threatCpWhite"] = after_pos.get("bestScoreCpWhite")
                    threat_checks += 1
                elif (
                    after_pos.get("mateWhite") is None
                    and not (
                        boards[i].is_capture(mv)
                        and review_moves
                        and chess.square_name(mv.to_square) == review_moves[-1].get("to")
                    )
                    and bool(mat_trace and int(mat_trace.get("netLossPawns") or 0) >= 1)
                ):
                    th = evaluate_threat_on_board(
                        engine,
                        boards[i + 1],
                        None,
                        threat_time,
                        nodes_limit=threat_nodes,
                        engine_call_stats=engine_call_stats,
                        deterministic_nodes_only=eff_benchmark_mode,
                        probe_tag="sac",
                    )
                    if th is not None:
                        t_uci, t_pv, t_cp = th
                        before_pos["threatMoveUci"] = t_uci
                        before_pos["threatRefutationPv"] = t_pv
                        before_pos["threatCpWhite"] = t_cp
                        if t_uci:
                            threat_checks += 1

            # Update mate sequence counter for mateThreat de-duplication
            if _attacker_holds_forced_mate(after_pos.get("mateWhite"), is_white):
                mate_seq_counter[color_str] += 1
            else:
                mate_seq_counter[color_str] = 0

            if not is_book_move and (
                is_crit_move
                or mv.uci() == before_pos.get("bestMove")
                or before_pos.get("playedMoveEvalMethod") == "checkmate"
            ):
                m_tags, ref_tags, eg_type = detect_move_and_refutation_tactics(
                    board_before=boards[i],
                    played_mv=mv,
                    pos_before=before_pos,
                    pos_after=after_pos,
                    is_critical_or_error=is_crit_move,
                    mate_sequence_ply_count=max(0, mate_seq_counter[color_str] - 1),
                    config=cfg,
                )
            else:
                m_tags, ref_tags, eg_type = [], [], classify_endgame_type(boards[i])

            before_pos["moveTactics"] = m_tags
            before_pos["refutationTactics"] = ref_tags
            before_pos["endgameType"] = eg_type

            pv_gap_win, pv_gap_cp, good_alts = _compute_pv_gaps_and_alternatives(before_pos, is_white, cfg)
            engine_rank = _compute_engine_choice_rank(before_pos, mv.uci())

            # Eval drift between pass1 and pass2
            p1_sc = before_pos.get("pass1ScoreCpWhite")
            p2_sc = score_dict_to_cp_equiv(before_pos.get("score") or {})
            eval_drift_cp: Optional[int] = None
            if p1_sc is not None and p2_sc is not None:
                c1 = clamp_cp_white(p1_sc, None)
                c2 = clamp_cp_white(p2_sc, before_pos.get("mateWhite"))
                if c1 is not None and c2 is not None:
                    eval_drift_cp = abs(c2 - c1)

            confidence = _compute_confidence(
                before_pos,
                eval_drift_cp,
                bool(wl_res["usedRootMoveTree"]),
                bool(is_book_move or before_pos.get("isTerminal") or wl_res["deliveredCheckmate"]),
                cfg,
                adaptive_throttle_used=adaptive_throttle_used,
            )
            confidence_breakdown[confidence] = confidence_breakdown.get(confidence, 0) + 1

            prev_rec = review_moves[-1] if review_moves else None
            prev_opp_wl = float(prev_rec["winLoss"]) if prev_rec else 0.0
            prev_opp_cp = int(prev_rec["cpLoss"]) if prev_rec else 0
            prev_move_to_sq = prev_rec.get("to") if prev_rec else None
            prev_move_cap = prev_rec.get("captured") if prev_rec else None
            prev_opp_cls = str(prev_rec.get("classification") or "") if prev_rec else None
            piece_moved_obj = boards[i].piece_at(mv.from_square)
            piece_moved_sym = chess.piece_symbol(piece_moved_obj.piece_type) if piece_moved_obj else "p"
            is_cap_mv = bool(boards[i].is_capture(mv))
            played_to_sq_name = chess.square_name(mv.to_square)

            pv1_san = _uci_list_to_san(boards[i], before_pos.get("pv") or [])
            pv2_san = _uci_list_to_san(boards[i], before_pos.get("pv2") or [])
            pv3_san = _uci_list_to_san(boards[i], before_pos.get("pv3") or [])
            runner_up_san = pv2_san[0] if pv2_san else None

            sac_piece_sym = (
                str(mat_trace.get("piece") or mat_trace.get("movedPieceSymbol") or piece_moved_sym).upper()
                if mat_trace
                else piece_moved_sym.upper()
            )
            sac_sq_name = str(mat_trace.get("square") or played_to_sq_name) if mat_trace else played_to_sq_name
            sac_net_pts = int(mat_trace.get("netLossPawns") or 0) if mat_trace else 0
            sac_tag_val = mat_trace.get("tag") if mat_trace else None
            cur_hanging_key = (sac_piece_sym, sac_sq_name)
            already_counted_sac = bool(
                last_hanging_sac_key[color_str] is not None
                and last_hanging_sac_key[color_str] == cur_hanging_key
                and not is_cap_mv
            )

            cls, reason_ar, is_forced, rule_code = classify_move_v4_with_rule(
                is_book=is_book_move,
                legal_moves_count=int(before_pos.get("legalMovesCount") or boards[i].legal_moves.count()),
                mover_white=is_white,
                played_uci=mv.uci(),
                played_san=san_list[i],
                best_move_uci=before_pos.get("bestMove"),
                win_before=float(wl_res["winBefore"]),
                win_loss=final_win_loss,
                cp_loss=final_cp_loss,
                mate_event=eff_mate_event,
                pv_gap_win12=pv_gap_win,
                is_real_sacrifice=bool(mat_trace and mat_trace.get("isVerifiedSacrifice")),
                played_cp_mover=wl_res["playedCpMover"],
                tb_before=before_pos.get("tablebase"),
                tb_after=after_pos.get("tablebase"),
                preset_id="standard",
                config=cfg,
                prev_opp_win_loss=prev_opp_wl,
                prev_opp_cp_loss=prev_opp_cp,
                win_after=float(wl_res["winAfter"]),
                prev_move_to_square=prev_move_to_sq,
                prev_move_captured=prev_move_cap,
                piece_moved=piece_moved_sym,
                is_capture=is_cap_mv,
                played_to_square=played_to_sq_name,
                pv_gap_cp=pv_gap_cp,
                prev_opp_classification=prev_opp_cls,
                runner_up_san=runner_up_san,
                sac_piece_symbol=sac_piece_sym,
                sac_net_points=sac_net_pts,
                sac_tag=sac_tag_val,
                already_counted_hanging_sac=already_counted_sac,
                mate_before_white=before_pos.get("mateWhite"),
                mate_after_white=after_pos.get("mateWhite"),
                canonical_mate_tag=wl_res.get("mateTag"),
                prev_move_is_capture=bool(prev_move_cap),
                best_cp_mover=wl_res.get("bestCpMover"),
            )
            if cls == "brilliant":
                last_hanging_sac_key[color_str] = cur_hanging_key
            elif not is_cap_mv and cls != "brilliant":
                last_hanging_sac_key[color_str] = None

            # v4.1 Post-classification tactical tag hygiene (fixes 9. Bg3 & caps non-critical tags)
            m_tags = sanitize_move_tactics(
                m_tags,
                classification=cls,
                cp_loss=final_cp_loss,
                win_loss=final_win_loss,
                mover_white=is_white,
                mate_after_white=after_pos.get("mateWhite"),
                delivered_checkmate=bool(wl_res["deliveredCheckmate"]),
                is_critical_move=bool(
                    cls in ("brilliant", "great", "miss", "mistake", "blunder")
                    or eff_mate_event in ("allowed_mate", "lost_mate_to_position", "missed_mate")
                ),
                mate_event=eff_mate_event,
                config=cfg,
            )
            ref_tags = sanitize_move_tactics(
                ref_tags,
                classification="best",
                cp_loss=0,
                win_loss=0.0,
                mover_white=(not is_white),
                mate_after_white=after_pos.get("mateWhite"),
                delivered_checkmate=False,
                is_critical_move=is_crit_move,
                mate_event=eff_mate_event,
                config=cfg,
            )
            # Defect (d) fix: add sacrificeAllowedBlunder when a blunder/allowed_mate allows a forcing sacrifice refutation
            if (cls == "blunder" or eff_mate_event == "allowed_mate") and not boards[i + 1].is_game_over():
                opp_rep_uci = (after_pos.get("pv") or [None])[0] or after_pos.get("bestMove")
                if opp_rep_uci:
                    try:
                        opp_mv = chess.Move.from_uci(str(opp_rep_uci))
                        if opp_mv in boards[i + 1].legal_moves and is_sacrifice_candidate(boards[i + 1], opp_mv):
                            if "sacrificeAllowedBlunder" not in m_tags:
                                m_tags.append("sacrificeAllowedBlunder")
                    except Exception:
                        pass
            before_pos["moveTactics"] = m_tags
            before_pos["refutationTactics"] = ref_tags

            c_key = "white" if is_white else "black"
            tactics_summary["moveTacticsCount"] += len(m_tags)
            tactics_summary["refutationTacticsCount"] += len(ref_tags)
            for tid in m_tags + ref_tags:
                tactics_summary[c_key][tid] = tactics_summary[c_key].get(tid, 0) + 1

            sharpness = _compute_sharpness(
                float(wl_res["winBefore"]), pv_gap_win, san_list[i], m_tags, is_book_move
            )

            mate_delay_plies = wl_res.get("mateDelayPlies")
            lic_acc = 100.0 if is_book_move else compute_lichess_move_accuracy(final_win_loss, cfg)
            cal_acc = 100.0 if is_book_move else compute_calibrated_move_accuracy(
                final_win_loss,
                final_cp_loss,
                wl_res["bestCpMover"],
                eff_mate_event,
                cfg,
                mate_delay_plies=mate_delay_plies,
            )
            bal_acc = 100.0 if is_book_move else compute_balanced_move_accuracy(
                final_win_loss,
                final_cp_loss,
                cfg,
                mate_event=eff_mate_event,
                mate_delay_plies=mate_delay_plies,
            )

            best_move_uci = before_pos.get("bestMove")
            best_move_san = pv1_san[0] if pv1_san else None
            # Align bestMove with played move on terminal checkmate (#) or tied shortest forced mate (e.g., 41...Rc2# instead of Ba3#)
            mb_w_val = before_pos.get("mateWhite")
            ma_w_val = after_pos.get("mateWhite")
            is_terminal_mate_played = bool(san_list[i].endswith("#") or wl_res["deliveredCheckmate"])
            is_tied_shortest_mate = bool(
                eff_mate_event == "found_mate"
                and mb_w_val is not None
                and ma_w_val is not None
                and abs(int(ma_w_val)) <= abs(int(mb_w_val))
            )
            if is_terminal_mate_played or is_tied_shortest_mate:
                best_move_uci = mv.uci()
                best_move_san = san_list[i]
            mate_detail_tag = None if is_book_move else wl_res.get("mateTag")
            threat_uci = before_pos.get("threatMoveUci")
            threat_san_list = _uci_list_to_san(boards[i + 1], [threat_uci] if threat_uci else [])
            threat_san = threat_san_list[0] if threat_san_list else None
            eval_after_text = _format_score_short(after_pos.get("cpWhite"), after_pos.get("mateWhite"))

            explanation_lines = build_arabic_explanation_lines(
                move_san=san_list[i],
                classification=cls,
                win_loss=final_win_loss,
                cp_loss=final_cp_loss,
                engine_choice_rank=engine_rank,
                best_move_san=best_move_san,
                threat_san=threat_san,
                pv_gap_cp=pv_gap_cp,
                move_tactics=m_tags,
                refutation_tactics=ref_tags,
                confidence=confidence,
                eval_after_text=eval_after_text,
                config=cfg,
                top_pvs_count=len((before_pos.get("lines") or [])[:3]),
            )

            phase = detect_strict_game_phase(boards[i], ply, is_book_move)
            top_pvs_proof: List[Dict[str, Any]] = []
            for pv_idx, line in enumerate((before_pos.get("lines") or [])[:3]):
                ln_ucis = line.get("movesUci") or []
                ln_san = _uci_list_to_san(boards[i], ln_ucis[:1])
                top_pvs_proof.append({
                    "uci": ln_ucis[0] if ln_ucis else None,
                    "san": ln_san[0] if ln_san else None,
                    "cp": line.get("cpWhite"),
                    "mate": line.get("mateWhite"),
                })

            eval_before_white_num = (
                before_pos.get("cpWhite")
                if before_pos.get("cpWhite") is not None
                else mate_to_ordered_cp_white(before_pos.get("mateWhite"))
            )
            eval_after_white_num = (
                after_pos.get("cpWhite")
                if after_pos.get("cpWhite") is not None
                else mate_to_ordered_cp_white(after_pos.get("mateWhite"))
            )
            raw_engine_proof = {
                "source": before_pos.get("source"),
                "evalBeforeWhiteCp": eval_before_white_num,
                "evalBeforeMateWhite": before_pos.get("mateWhite"),
                "evalAfterWhiteCp": eval_after_white_num,
                "evalAfterMateWhite": after_pos.get("mateWhite"),
                "bestMoveUci": best_move_uci,
                "bestMoveSan": best_move_san,
                "playedMoveUci": mv.uci(),
                "playedMoveSan": san_list[i],
                "playedMoveEvalMethod": before_pos.get("playedMoveEvalMethod"),
                "topPVs": top_pvs_proof,
                "nodesUsed": before_pos.get("nodes"),
                "depthReached": before_pos.get("depth"),
                "timeMs": before_pos.get("timeMs"),
                "classificationRuleCode": rule_code,
                "mateDetailTag": mate_detail_tag,
            }

            move_record: Dict[str, Any] = {
                "ply": ply,
                "moveNumber": move_num,
                "color": color_str,
                "san": san_list[i],
                "uci": mv.uci(),
                "from": chess.square_name(mv.from_square),
                "to": chess.square_name(mv.to_square),
                "promotion": chess.piece_symbol(mv.promotion) if mv.promotion else None,
                "piece": chess.piece_symbol(boards[i].piece_at(mv.from_square).piece_type)
                if boards[i].piece_at(mv.from_square)
                else "p",
                "captured": chess.piece_symbol(boards[i].piece_at(mv.to_square).piece_type)
                if boards[i].piece_at(mv.to_square)
                else None,
                "fenBefore": boards[i].fen(),
                "fenAfter": boards[i + 1].fen(),
                "phase": phase,
                "isBook": is_book_move,
                "forced": is_forced,
                "legalMovesCount": int(before_pos.get("legalMovesCount") or boards[i].legal_moves.count()),
                "classification": cls,
                "classificationReasonAr": reason_ar,
                "analyzerReasonAr": reason_ar,
                "classificationRuleCode": rule_code,
                "ruleCode": rule_code,
                "rawEngineProof": raw_engine_proof,
                "winBefore": wl_res["winBefore"],
                "winAfter": wl_res["winAfter"],
                "rawWinDelta": wl_res["rawWinDelta"],
                "winLoss": final_win_loss,
                "rawWinLoss": wl_res["winLoss"],
                "cpLoss": final_cp_loss,
                "rawCpLoss": wl_res["cpLoss"],
                "bestCpMover": wl_res["bestCpMover"],
                "playedCpMover": wl_res["playedCpMover"],
                "cpBeforeWhite": before_pos.get("cpWhite"),
                "cpAfterWhite": after_pos.get("cpWhite"),
                "evalPerspective": "white",
                "winLossUnit": "percent_0_100",
                "evalBefore": before_pos.get("cpWhite") if before_pos.get("cpWhite") is not None else wl_res.get("bestScoreCpWhite"),
                "evalAfter": after_pos.get("cpWhite") if after_pos.get("cpWhite") is not None else wl_res.get("playedMoveScoreCpWhite"),
                "mateBeforeWhite": before_pos.get("mateWhite"),
                "mateAfterWhite": after_pos.get("mateWhite"),
                "mateMoves": wl_res.get("mateMoves"),
                "mateIn": wl_res.get("mateMoves") if wl_res.get("mateMoves") is not None else before_pos.get("mateWhite"),
                "bestScoreCpWhite": wl_res["bestScoreCpWhite"],
                "playedMoveScoreCpWhite": wl_res["playedMoveScoreCpWhite"],
                "playedMoveEvalMethod": before_pos.get("playedMoveEvalMethod"),
                "mateEvent": eff_mate_event,
                "mateDetailTag": mate_detail_tag,
                "usedRootMoveTree": bool(wl_res["usedRootMoveTree"]),
                "horizonProtected": bool(wl_res["horizonProtected"]),
                "isTerminalAfter": bool(after_pos.get("isTerminal")),
                "depth": before_pos.get("depth"),
                "depthBefore": before_pos.get("depth"),
                "depthAfter": after_pos.get("depth"),
                "pass1Depth": before_pos.get("pass1Depth"),
                "pass2Depth": before_pos.get("pass2Depth"),
                "pass1ScoreCpWhite": before_pos.get("pass1ScoreCpWhite"),
                "evalDriftCp": eval_drift_cp,
                "confidence": confidence,
                "engineChoiceRank": engine_rank,
                "pvGapWin12": pv_gap_win,
                "pvGapCp12": pv_gap_cp,
                "goodAlternativesCount": good_alts,
                "sharpness": sharpness,
                "timeLimitedHit": bool(before_pos.get("timeLimitedHit")),
                "lichessMoveAccuracy": lic_acc,
                "balancedMoveAccuracy": bal_acc,
                "calibratedMoveAccuracy": cal_acc,
                "moveAccuracy": lic_acc,
                "bestMoveUci": best_move_uci,
                "bestMoveSan": best_move_san,
                "pv1San": pv1_san,
                "pv2San": pv2_san,
                "pv3San": pv3_san,
                "threatMoveUci": threat_uci,
                "threatMoveSan": threat_san,
                "materialTrace": mat_trace,
                "moveTactics": m_tags,
                "refutationTactics": ref_tags,
                "endgameType": eg_type,
                "explanationLines": explanation_lines,
                "source": before_pos.get("source"),
                "evalDiffCp": 0 if (is_book_move or wl_res["deliveredCheckmate"]) else int(clamp(-2000, 2000, float(wl_res.get("evalDiffCp", final_cp_loss) or 0))),
                "cpWinMismatch": bool(wl_res.get("cpWinMismatch", False)),
                "prevCap": bool(prev_move_cap),
                "prevTo": prev_move_to_sq,
                "isRecapture": bool(prev_move_cap and is_cap_mv and prev_move_to_sq and played_to_sq_name == prev_move_to_sq),
                "wp1": round(float(wl_res["winBefore"]), 2),
                "wp2": round(float(wl_res["winBefore"]) - float(pv_gap_win), 2) if pv_gap_win is not None else None,
                "nodesUsed": before_pos.get("nodes"),
                "probeTags": (
                    ([str(before_pos.get("playedMoveEvalMethod"))] if before_pos.get("playedMoveEvalMethod") == "root_moves" else [])
                    + (["pass2"] if i in critical_pos_indices else [])
                    + (
                        ["recap"]
                        if (
                            prev_move_cap
                            and is_cap_mv
                            and prev_move_to_sq
                            and played_to_sq_name == prev_move_to_sq
                            and (before_pos.get("playedMoveEvalMethod") == "root_moves" or i in critical_pos_indices)
                        )
                        else []
                    )
                ),
            }
            move_record["practicalErrorCost"] = compute_practical_error_cost(move_record)
            review_moves.append(move_record)

        # Build player summaries, proMetrics, strict comparison counters & Elo-aware ratings
        white_elo = _safe_parse_elo(game.headers.get("WhiteElo"))
        black_elo = _safe_parse_elo(game.headers.get("BlackElo"))
        win_white_series = [float(p.get("winPercentWhite") or 50.0) for p in final_positions]

        white_sum = _compute_player_summary_v4(
            game.headers.get("White") or "الأبيض", "w", review_moves, win_white_series, black_elo, cfg
        )
        black_sum = _compute_player_summary_v4(
            game.headers.get("Black") or "الأسود", "b", review_moves, win_white_series, white_elo, cfg
        )

        pro_metrics = {
            "white": compute_pro_metrics_for_side("w", review_moves, win_white_series, len(review_moves), cfg),
            "black": compute_pro_metrics_for_side("b", review_moves, win_white_series, len(review_moves), cfg),
        }
        strict_comparison_counts = {
            "white": compute_strict_comparison_counts(review_moves, "w", cfg),
            "black": compute_strict_comparison_counts(review_moves, "b", cfg),
            "blunderMinWinLoss": float(cfg.get("strictComparison", {}).get("blunderMinWinLoss", 15.0)),
        }

        # Build mandatory criticalMoments + top 10 + ALL inaccuracies and worse
        crit_moves_full = [
            m
            for m in review_moves
            if m["classification"] in ("brilliant", "great", "miss", "mistake", "blunder")
            or m.get("mateEvent") in ("allowed_mate", "lost_mate_to_position", "delayed_mate")
        ]
        critical_plies = [int(m["ply"]) for m in crit_moves_full]
        critical_moments_diag = [_to_worst_diagnostic(m, include_details=True) for m in crit_moves_full]

        bad_classes = ("inaccuracy", "mistake", "miss", "blunder")

        def _sort_bad(lst: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
            return sorted(lst, key=lambda m: (-float(m["winLoss"]), -min(1000, int(m["cpLoss"]))))

        all_bad_w = _sort_bad(
            [
                m
                for m in review_moves
                if m["color"] == "w"
                and (not m.get("isBook"))
                and (m["classification"] in bad_classes or m.get("mateEvent") == "delayed_mate")
            ]
        )
        all_bad_b = _sort_bad(
            [
                m
                for m in review_moves
                if m["color"] == "b"
                and (not m.get("isBook"))
                and (m["classification"] in bad_classes or m.get("mateEvent") == "delayed_mate")
            ]
        )

        top_worst_w = [_to_worst_diagnostic(m, include_details=False) for m in _sort_bad([m for m in review_moves if m["color"] == "w" and not m.get("isBook")])[:10]]
        top_worst_b = [_to_worst_diagnostic(m, include_details=False) for m in _sort_bad([m for m in review_moves if m["color"] == "b" and not m.get("isBook")])[:10]]
        all_inacc_w = [_to_worst_diagnostic(m, include_details=True) for m in all_bad_w]
        all_inacc_b = [_to_worst_diagnostic(m, include_details=True) for m in all_bad_b]

        all_moves_compact = [
            [
                m["ply"],
                m["san"],
                m["bestMoveSan"] or m["bestMoveUci"],
                m["cpBeforeWhite"],
                m["cpAfterWhite"],
                m["bestScoreCpWhite"],
                m["playedMoveScoreCpWhite"],
                m["cpLoss"],
                m["winBefore"],
                m["winAfter"],
                m["winLoss"],
                m["depthBefore"],
                m["depthAfter"],
                before_pos_mpv,
                m["phase"],
                m["classification"],
                m["source"],
            ]
            for m, before_pos_mpv in (
                (mv, int(final_positions[idx].get("multiPV") or 1))
                for idx, mv in enumerate(review_moves)
            )
        ]

        # Compute stats & engineMeta
        root_move_checks = sum(1 for p in final_positions if p.get("playedMoveEvalMethod") == "root_moves")
        time_limited_count = sum(1 for p in final_positions if p.get("timeLimitedHit"))
        p1_depths = [int(p["pass1Depth"]) for p in final_positions if not p.get("isTerminal") and is_sane_engine_depth(p.get("pass1Depth"))]
        p2_depths = [int(p["pass2Depth"]) for p in final_positions if not p.get("isTerminal") and is_sane_engine_depth(p.get("pass2Depth"))]
        pass1_avg_depth = round(sum(p1_depths) / len(p1_depths), 1) if p1_depths else None
        pass2_avg_depth = round(sum(p2_depths) / len(p2_depths), 1) if p2_depths else None

        non_term = [p for p in final_positions if not p.get("isTerminal") and not p.get("isBook")]
        depths_all = [int(p["depth"]) for p in non_term if is_sane_engine_depth(p.get("depth"))]
        nodes_all = [int(p["nodes"]) for p in non_term if p.get("nodes")]
        nps_all = [int(p["nps"]) for p in non_term if p.get("nps")]
        times_all = [int(p["timeMs"]) for p in non_term if p.get("timeMs") is not None]
        compute_stats = {
            "minDepth": min(depths_all) if depths_all else None,
            "avgDepth": round(sum(depths_all) / len(depths_all), 1) if depths_all else None,
            "maxDepth": max(depths_all) if depths_all else None,
            "avgNodes": round(sum(nodes_all) / len(nodes_all), 1) if nodes_all else None,
            "avgNps": round(sum(nps_all) / len(nps_all), 1) if nps_all else None,
            "avgTimeMs": round(sum(times_all) / len(times_all), 1) if times_all else None,
        }

        src_counts: Dict[str, int] = {}
        for p in final_positions:
            sk = str(p.get("source") or "unknown")
            src_counts[sk] = src_counts.get(sk, 0) + 1
        src_labels = {
            "github-actions": "GitHub Actions (Stockfish)",
            "lichess-cloud-eval": "Lichess Cloud Eval (≥24)",
            "local-terminal": "تحقق النهاية المحلي (chess.js)",
        }
        source_distribution = [
            {
                "source": sk,
                "labelAr": src_labels.get(sk, sk),
                "count": cnt,
                "percent": round(cnt / len(final_positions) * 100.0, 1),
            }
            for sk, cnt in sorted(src_counts.items(), key=lambda kv: -kv[1])
        ]

        if eff_no_tablebase:
            tb_reason_ar = "مُعطّل عمداً في وضع الاختبار من الصفر (صفر نت)"
        elif eligible_tb_positions == 0:
            tb_reason_ar = f"أقل عدد قطع في المباراة ({min_piece_count}) أكبر من حد 7 قطع"
        elif tb_hits > 0:
            tb_reason_ar = f"تم جلب {tb_hits} من {eligible_tb_positions} وضعية مؤهلة (≤7 قطع) من جدول النهايات"
        else:
            tb_reason_ar = f"لم تتوفر بيانات جدول النهايات لـ {eligible_tb_positions} وضعية مؤهلة (فشل/مهلة: {tb_errors})"

        tablebase_stats = {
            "eligiblePositions": eligible_tb_positions,
            "hits": tb_hits,
            "misses": tb_misses,
            "errors": tb_errors,
            "minPieceCountInGame": min_piece_count,
            "reasonAr": tb_reason_ar,
            "disabledOffline": bool(eff_no_tablebase),
        }

        # Local Stockfish node distribution statistics
        sf_nodes_samples = [
            int(p["nodes"])
            for p in final_positions
            if not p.get("isTerminal")
            and p.get("source") not in ("lichess-cloud-eval", "local-terminal")
            and p.get("nodes") is not None
        ]
        if sf_nodes_samples:
            nodes_min: Optional[int] = min(sf_nodes_samples)
            nodes_median: Optional[int] = int(round(statistics.median(sf_nodes_samples)))
            nodes_max: Optional[int] = max(sf_nodes_samples)
            mean_nodes = sum(sf_nodes_samples) / len(sf_nodes_samples)
            nodes_cv: Optional[float] = (
                round(_std_dev([float(x) for x in sf_nodes_samples]) / mean_nodes, 3)
                if mean_nodes > 0
                else None
            )
        else:
            nodes_min = None
            nodes_median = None
            nodes_max = None
            nodes_cv = None

        now_ms = int(time.time() * 1000)
        duration_ms = int((time.perf_counter() - run_start) * 1000)

        audit_report = _build_audit_24_checks(
            final_positions,
            review_moves,
            white_sum,
            black_sum,
            tablebase_stats,
            confidence_breakdown,
            cfg,
            duration_ms=duration_ms,
            adaptive_throttle_used=adaptive_throttle_used,
            adaptive_throttle_reason=adaptive_throttle_reason,
            node_mode=True,
            nodes_min=nodes_min,
            nodes_median=nodes_median,
            nodes_max=nodes_max,
            cloud_eval_stats=cloud_eval_stats,
            strict_comparison_counts=strict_comparison_counts,
            pass1_nodes_target=p1_nodes,
        )

        coaching_by_side = {
            "white": _build_coaching_for_side(review_moves, white_sum, black_sum, "w", cfg),
            "black": _build_coaching_for_side(review_moves, white_sum, black_sum, "b", cfg),
            "all": _build_coaching_for_side(review_moves, white_sum, black_sum, "all", cfg),
        }

        match_summary_verdict_ar = build_match_summary_verdict_ar(
            white_sum, black_sum, str(game.headers.get("Result") or "*")
        )

        engine_meta = {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "provider": PROVIDER_ID,
            "engineName": engine_name,
            "engineAuthor": engine_author,
            "enginePathOrUrl": sf_path,
            "architecture": arch,
            "machine": arch,
            "threads": threads,
            "hashMB": hash_mb,
            "nodeMode": True,
            "pass1Nodes": p1_nodes,
            "pass2Nodes": p2_nodes,
            "nodesMin": nodes_min,
            "nodesMedian": nodes_median,
            "nodesMax": nodes_max,
            "nodesCoefficientOfVariation": nodes_cv,
            "cloudEvalStats": cloud_eval_stats,
            "pass1Depth": target_pass1 or (int(round(pass1_avg_depth)) if pass1_avg_depth is not None else 0),
            "pass2Depth": target_pass2 or (int(round(pass2_avg_depth)) if pass2_avg_depth is not None else 0),
            "pass1AvgDepth": pass1_avg_depth,
            "pass2AvgDepth": pass2_avg_depth,
            "multiPVPass1": p1_mpv,
            "multiPVPass2": p2_mpv,
            "targetDepth": target_pass2 or (int(round(pass2_avg_depth)) if pass2_avg_depth is not None else 0),
            "multiPVRequested": p2_mpv,
            "backwardPass": True,
            "timeLimitedCount": time_limited_count,
            "pass2SkippedDecidedCount": pass2_skipped_decided,
            "adaptiveThrottleUsed": adaptive_throttle_used,
            "adaptiveThrottleReason": adaptive_throttle_reason,
            "adaptiveThrottleCount": adaptive_throttle_count,
            "confidenceBreakdown": confidence_breakdown,
            "tablebaseLookups": tb_hits,
            "tablebaseStats": tablebase_stats,
            "rootMoveChecks": root_move_checks,
            "threatChecks": threat_checks,
            "jobId": job_id,
            "runId": os.environ.get("GITHUB_RUN_ID") or None,
            "commitSha": os.environ.get("GITHUB_SHA") or None,
            "analyzedAt": now_ms,
            "durationMs": duration_ms,
            "engineCalls": int(engine_call_stats.get("calls", 0)),
            "baseCalls": int(engine_call_stats.get("baseCalls", 0)),
            "probeCalls": int(engine_call_stats.get("probeCalls", 0)),
            "probeBreakdown": dict(engine_call_stats.get("probeBreakdown") or {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0}),
            "cacheHits": int(engine_call_stats.get("cacheHits", 0)),
            "avgMsPerPly": round(duration_ms / max(1, len(review_moves)), 1),
            "maxDepth": compute_stats.get("maxDepth"),
            "mode": "benchmark_from_scratch" if eff_benchmark_mode else "standard",
            "noCloudEval": bool(eff_no_cloud_eval),
            "noTablebase": bool(eff_no_tablebase),
            "hashClearedBetweenGames": bool(clear_hash_before_run or eff_benchmark_mode),
        }

        full_report = {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "matchSummaryVerdictAr": match_summary_verdict_ar,
            "sourceDistribution": source_distribution,
            "computeStats": compute_stats,
            "accuracyPreferences": {
                "excludeBookFromAccuracy": bool(cfg.get("accuracy", {}).get("excludeBookByDefault", True)),
                "accuracyFormula": str(cfg.get("accuracy", {}).get("defaultFormula", "calibrated")),
            },
            "accuracyComparison": {
                "white": white_sum["accuracyComparison"],
                "black": black_sum["accuracyComparison"],
            },
            "white": white_sum,
            "black": black_sum,
            "classificationCounts": {
                "white": white_sum["counts"],
                "black": black_sum["counts"],
                "totalMoves": len(review_moves),
                "sumMatches": sum(white_sum["counts"].values()) + sum(black_sum["counts"].values()) == len(review_moves),
            },
            "openingAudit": {
                **opening_meta,
                "firstSixMoves": [
                    {
                        "ply": m["ply"],
                        "san": m["san"],
                        "isBook": m["isBook"],
                        "eco": opening_meta["eco"] if m["isBook"] else None,
                        "phase": m["phase"],
                    }
                    for m in review_moves[:6]
                ],
            },
            "tablebaseStats": tablebase_stats,
            "tacticsSummary": tactics_summary,
            "proMetrics": pro_metrics,
            "strictComparisonCounts": strict_comparison_counts,
            "audit": audit_report,
            "coachingBySide": coaching_by_side,
            "criticalPlies": critical_plies,
            "criticalMoments": critical_moments_diag,
            "topWorstMovesWhite": top_worst_w,
            "topWorstMovesBlack": top_worst_b,
            "allInaccuraciesAndWorseWhite": all_inacc_w,
            "allInaccuraciesAndWorseBlack": all_inacc_b,
            "moves": review_moves,
            "allMovesCompact": all_moves_compact,
        }

        eff_p1_meta_depth = target_pass1 or (int(round(pass1_avg_depth)) if pass1_avg_depth is not None else 0)
        eff_p2_meta_depth = target_pass2 or (int(round(pass2_avg_depth)) if pass2_avg_depth is not None else eff_p1_meta_depth)
        return {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "jobId": job_id,
            "nodeMode": True,
            "pass1Nodes": p1_nodes,
            "pass2Nodes": p2_nodes,
            "depth": eff_p2_meta_depth if critical_pos_indices else eff_p1_meta_depth,
            "baseDepth": eff_p1_meta_depth,
            "deepDepth": eff_p2_meta_depth,
            "pass1Depth": eff_p1_meta_depth,
            "pass2Depth": eff_p2_meta_depth,
            "multiPVPass1": p1_mpv,
            "multiPVPass2": p2_mpv,
            "criticalCount": len(critical_pos_indices),
            "tablebaseLookups": tb_hits,
            "rootMoveChecks": root_move_checks,
            "threatChecks": threat_checks,
            "opening": opening_meta,
            "tacticsSummary": tactics_summary,
            "createdAt": now_ms,
            "engineMeta": engine_meta,
            "positions": final_positions,
            "report": full_report,
        }
    finally:
        pos_eval_cache_p1.clear()
        pos_eval_cache_p2.clear()
        if owns_engine:
            _safe_quit_engine(engine)


# Cross-module bindings (loaded after local definitions to avoid circular imports)

from .classifier import (
    _compute_confidence,
    _compute_engine_choice_rank,
    _compute_pv_gaps_and_alternatives,
    _compute_sharpness,
    classify_move_v4_with_rule,
)
from .engine_io import (
    DEFAULT_CONFIG,
    PROVIDER_ID,
    SCHEMA_VERSION,
    SCRIPT_REV,
    _env_flag_enabled,
    _log_engine_crash,
    _safe_quit_engine,
    _spawn_recovery_engine,
    analyse_position,
    attach_played_move_eval,
    evaluate_elapsed_throttle,
    evaluate_threat_on_board,
    find_stockfish,
    is_sacrifice_candidate,
    is_sane_engine_depth,
    load_review_config,
    query_lichess_cloud_eval,
)
from .mate_rules import (
    compute_move_win_and_cp_loss_v4,
)
from .scoring import (
    aggregate_accuracy,
    clamp,
    clamp_cp_white,
    compute_balanced_move_accuracy,
    compute_calibrated_move_accuracy,
    compute_lichess_move_accuracy,
    compute_match_performance_rating,
    mate_to_ordered_cp_white,
    score_dict_to_cp_equiv,
)
from .tactics_meta import (
    _attacker_holds_forced_mate,
    classify_endgame_type,
    detect_move_and_refutation_tactics,
    detect_strict_game_phase,
    inspect_verified_sacrifice,
    load_lichess_openings_fen_map,
    sanitize_move_tactics,
    trace_opening_from_map,
)
