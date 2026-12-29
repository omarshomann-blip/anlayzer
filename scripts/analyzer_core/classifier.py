"""analyzer_core.classifier — Move rank, PV gaps, confidence, sharpness & deterministic move classification.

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


def _compute_engine_choice_rank(eval_before: Dict[str, Any], played_uci: str) -> Optional[int]:
    if not played_uci:
        return None
    if played_uci == (eval_before.get("bestMove") or eval_before.get("bestMoveUci")):
        return 1
    for rank, key in ((2, "pv2"), (3, "pv3"), (4, "pv4")):
        line = eval_before.get(key) or []
        if line and line[0] == played_uci:
            return rank
    return None


def _compute_pv_gaps_and_alternatives(
    eval_before: Dict[str, Any],
    mover_white: bool,
    config: Dict[str, Any],
) -> Tuple[Optional[float], Optional[int], int]:
    good_alt_max = int(config.get("confidenceAndSharpness", {}).get("goodAlternativeMaxCpLoss", 25))
    best_cp_w = eval_before.get("bestScoreCpWhite")
    best_mate = eval_before.get("mateWhite")
    sec_cp_w = eval_before.get("secondBestScoreCpWhite")
    sec_mate = eval_before.get("secondBestMateWhite")

    pv_gap_win: Optional[float] = None
    pv_gap_cp: Optional[int] = None
    if (best_cp_w is not None or best_mate is not None) and (sec_cp_w is not None or sec_mate is not None):
        w1 = white_score_to_win_percent({"cp": best_cp_w, "mate": best_mate}, mover_white, config)
        w2 = white_score_to_win_percent({"cp": sec_cp_w, "mate": sec_mate}, mover_white, config)
        pv_gap_win = round(max(0.0, w1 - w2), 2)
        c1 = clamp_cp_white(best_cp_w, best_mate)
        c2 = clamp_cp_white(sec_cp_w, sec_mate)
        if c1 is not None and c2 is not None:
            pv_gap_cp = abs(c1 - c2)

    good_alts = 0
    best_clamped = clamp_cp_white(best_cp_w, best_mate)
    if best_clamped is not None:
        best_m = best_clamped if mover_white else -best_clamped
        for cp_key, m_key in (
            ("bestScoreCpWhite", "mateWhite"),
            ("secondBestScoreCpWhite", "secondBestMateWhite"),
            ("thirdBestScoreCpWhite", "thirdBestMateWhite"),
            ("fourthBestScoreCpWhite", "fourthBestMateWhite"),
        ):
            sc = eval_before.get(cp_key)
            mt = eval_before.get(m_key)
            if sc is None and mt is None:
                continue
            cl = clamp_cp_white(sc, mt)
            if cl is None:
                continue
            cm = cl if mover_white else -cl
            if best_m - cm <= good_alt_max:
                good_alts += 1

    return pv_gap_win, pv_gap_cp, good_alts


def _compute_confidence(
    eval_before: Dict[str, Any],
    eval_drift_cp: Optional[int],
    used_root_tree: bool,
    is_terminal_or_book: bool,
    config: Dict[str, Any],
    adaptive_throttle_used: bool = False,
) -> str:
    if is_terminal_or_book:
        return "high"
    cs = config.get("confidenceAndSharpness", {})
    eng = config.get("engine", {})
    vol_drift = int(cs.get("volatileDriftCp", 80))
    med_drift = int(cs.get("mediumDriftCp", 40))
    min_depth_sanity = int(eng.get("minAcceptableDepthSanity", 12))
    target_nodes = eval_before.get("targetNodes")
    nodes_used = eval_before.get("nodes")
    is_cloud = eval_before.get("source") == "lichess-cloud-eval"

    depth = int(eval_before.get("depth") or 0)
    method = eval_before.get("playedMoveEvalMethod")
    drift = eval_drift_cp if eval_drift_cp is not None else 0

    if drift >= vol_drift or method == "fallback_next_pos" or (not is_cloud and depth < min_depth_sanity):
        return "volatile"

    nodes_met = is_cloud or (
        target_nodes is not None and nodes_used is not None and int(nodes_used) >= int(0.85 * int(target_nodes))
    )
    if nodes_met and drift < med_drift and used_root_tree and not adaptive_throttle_used:
        return "high"
    if drift < vol_drift:
        return "medium"
    return "volatile"


def _compute_sharpness(
    win_before: float,
    pv_gap_win: Optional[float],
    san: str,
    tactic_tags: List[str],
    is_book: bool,
) -> int:
    if is_book:
        return 10
    balance_tension = max(0.0, 35.0 - abs(win_before - 50.0) * 0.7)
    gap_score = min(30.0, (pv_gap_win or 0.0) * 1.8)
    tactic_score = min(25.0, len(tactic_tags) * 8.0)
    action_score = (10.0 if ("x" in san or "+" in san or "#" in san) else 0.0)
    return int(round(clamp(0.0, 100.0, balance_tension + gap_score + tactic_score + action_score)))


def classify_move_v4_with_rule(
    is_book: bool,
    legal_moves_count: int,
    mover_white: bool,
    played_uci: str,
    played_san: str,
    best_move_uci: Optional[str],
    win_before: float,
    win_loss: float,
    cp_loss: int,
    mate_event: Optional[str],
    pv_gap_win12: Optional[float],
    is_real_sacrifice: bool,
    played_cp_mover: Optional[int],
    tb_before: Optional[Dict[str, Any]] = None,
    tb_after: Optional[Dict[str, Any]] = None,
    preset_id: str = "standard",
    config: Optional[Dict[str, Any]] = None,
    prev_opp_win_loss: float = 0.0,
    prev_opp_cp_loss: int = 0,
    win_after: Optional[float] = None,
    prev_move_to_square: Optional[str] = None,
    prev_move_captured: Optional[str] = None,
    piece_moved: Optional[str] = None,
    is_capture: bool = False,
    played_to_square: Optional[str] = None,
    pv_gap_cp: Optional[int] = None,
    prev_opp_classification: Optional[str] = None,
    runner_up_san: Optional[str] = None,
    sac_piece_symbol: Optional[str] = None,
    sac_net_points: Optional[int] = None,
    sac_tag: Optional[str] = None,
    already_counted_hanging_sac: bool = False,
    mate_before_white: Optional[int] = None,
    mate_after_white: Optional[int] = None,
    canonical_mate_tag: Optional[str] = None,
    prev_move_is_capture: Optional[bool] = None,
    best_cp_mover: Optional[int] = None,
) -> Tuple[str, str, bool, str]:
    """
    v4.4 rev 409 Flat Universal Classification Matrix returning (classification, reason_ar, forced, rule_code).
    Rules are uniform across every game type:
      - book, checkmate_terminal, forced
      - mate_events (allowed_mate, lost_mate_to_position, missed_mate, delayed_mate)
      - best_match (exact bestMove, tied mate, or Tablebase tie; eligible for brilliant/great)
      - exclusions: routine recaptures, blunder-punish captures (best_punish_capture), quiet king shuffles,
        already overwhelmingly won positions (winProb(#1)>=92% and winProb(#2)>=75%)
      - miss_vs_blunder (unpunished opp error prevWL>=12 or prevCP>=180 with currWL>=10, OR blown winning
        pos winBefore>=60 & pvGapWin12>=18 & winAfter<=52 -> blunder if catastrophic currWL>=30 & winAfter<35, else miss)
      - anti-inflation: NEVER blunder from cpLoss alone when winLoss < 20.0 (except allowed_mate with winBefore>=15)
    """
    cfg = config or DEFAULT_CONFIG
    presets = cfg.get("classificationPresets", {})
    p = presets.get(preset_id) or presets.get("standard") or DEFAULT_CONFIG["classificationPresets"]["standard"]
    cs = cfg.get("confidenceAndSharpness", {})
    brilliant_max_cp = int(cs.get("brilliantMaxCpLoss", 10))
    great_gap_win = float(p.get("greatPvGapWinPercent", cs.get("greatPvGapWinPercent", 10.0)))
    allowed_mate_mistake_max_win = float(p.get("allowedMateMistakeWinBeforeMax", 15.0))
    miss_min_wl = float(p.get("missMinWinLoss", 14.0))
    miss_opp_min_wl = float(p.get("missOppMistakeMinWinLoss", 12.0))
    miss_opp_min_cp = int(p.get("missOppMistakeMinCpLoss", 180))
    miss_blown_win_before = float(p.get("missBlownWinBefore", 60.0))
    miss_blown_pv_gap = float(p.get("missBlownPvGapWin", 18.0))
    miss_blown_win_after_max = float(p.get("missBlownWinAfterMax", 52.0))
    miss_cat_blunder_wl = float(p.get("missCatastrophicBlunderWinLoss", 30.0))
    miss_cat_blunder_wa = float(p.get("missCatastrophicBlunderWinAfterMax", 35.0))
    blunder_min_wl = float(p.get("blunderMinWinLoss", 20.0))
    blunder_min_cp = int(p.get("blunderMinCpLoss", 250))
    blunder_strict_wl = bool(p.get("blunderStrictRequiresWinLoss", True))

    eff_win_after = float(win_after) if win_after is not None else max(0.0, float(win_before) - float(win_loss))

    if is_book:
        return "book", "نقلة افتتاحية نظرية ضمن قاعدة الكتاب.", False, "book"

    # 1. Direct checkmate (#) is ALWAYS best with 0 loss
    if played_san.endswith("#"):
        return "best", "كش مات مباشر ينهي المباراة بأفضل نتيجة ممكنة.", (legal_moves_count == 1), "checkmate_terminal"

    # 2. Forced single legal move -> best with separate forced flag (never brilliant/great/blunder)
    if legal_moves_count == 1:
        return "best", "نقلة قانونية وحيدة إجبارية (Forced).", True, "forced"

    norm_played_uci = str(played_uci or "").strip().lower()
    norm_best_uci = str(best_move_uci or "").strip().lower()
    is_exact_best = bool(norm_best_uci and norm_played_uci and norm_played_uci == norm_best_uci)

    # 3. Allowed forced mate from a non-mated position (NEVER fires when playedMove == bestMove)
    # Defect (b) fix: short forced mate (<= allowedMateShortThreshold, default 6) is ALWAYS blunder even at low win_before.
    allowed_mate_short = int(p.get("allowedMateShortThreshold", 6))
    if (not is_exact_best) and mate_event == "allowed_mate":
        short_mate_allowed = (
            mate_after_white is not None
            and 0 < abs(int(mate_after_white)) <= allowed_mate_short
        )
        if short_mate_allowed:
            return "blunder", f"خطأ فادح: سمحت النقلة بمات إجباري قريب للخصم (M{abs(int(mate_after_white))}).", False, "mate_events"
        if win_before < allowed_mate_mistake_max_win:
            return "mistake", "الوضعية كانت خاسرة لكن النقلة سمحت بمات إجباري للخصم.", False, "mate_events"
        return "blunder", "خطأ فادح: سمحت النقلة بكش مات إجباري للخصم.", False, "mate_events"

    # 4. Lost mate to numeric winning position -> ALWAYS miss + CAPS penalty
    if (not is_exact_best) and mate_event == "lost_mate_to_position":
        return "miss", "فرصة ضائعة: أضعت ماتاً إجبارياً وتراجعت لأفضلية رقمية.", False, "mate_events"

    # 5. Missed mate entirely -> blunder (v4.3 flat rule)
    if (not is_exact_best) and mate_event == "missed_mate":
        return "blunder", "خطأ فادح: فُقِدَ مات إجباري كان متاحاً.", False, "mate_events"

    # 6. Delayed mate -> ALWAYS inaccuracy
    if (not is_exact_best) and mate_event == "delayed_mate":
        return "inaccuracy", "إطالة غير ضرورية لمسافة كش مات الإجباري.", False, "mate_events"

    # 6b. Slower mate conversion (1..delayed_min_delta-1 moves slower) -> NEVER "best" when a strictly shorter mate exists
    if (not is_exact_best) and mate_event == "slower_mate":
        s_tag = canonical_mate_tag if (isinstance(canonical_mate_tag, str) and canonical_mate_tag.startswith("slower_mate")) else "slower_mate"
        return "excellent", "نقلة تحافظ على كش مات إجباري بمسافة أبطأ من المسار الأقصر.", False, s_tag

    # 7. Exact best-move / zero-loss eval tie / mate / tablebase tie check
    is_zero_loss_tie = bool(int(cp_loss) == 0 and float(win_loss) == 0.0)
    is_tb_tie = False
    if isinstance(tb_before, dict) and isinstance(tb_after, dict):
        cb = tb_before.get("category")
        ca = tb_after.get("category")
        db = tb_before.get("dtm")
        da = tb_after.get("dtm")
        if cb and ca and flip_tb_category(str(ca).lower()) == str(cb).lower():
            if db is not None and da is not None and abs(int(da)) <= max(0, abs(int(db)) - 1):
                is_tb_tie = True

    is_mate_tie = mate_event == "found_mate"

    eff_to_sq = played_to_square or (played_uci[2:4] if len(played_uci) >= 4 else None)
    # Strict recapture check: BOTH prevMove.isCapture === true AND currentMove.to === prevMove.to
    eff_prev_is_capture = bool(prev_move_is_capture) if prev_move_is_capture is not None else bool(prev_move_captured)
    is_routine_recapture = bool(
        eff_prev_is_capture
        and is_capture
        and prev_move_to_square
        and eff_to_sq == prev_move_to_square
        and not is_real_sacrifice
    )
    # Exclude great on any non-sacrifice capture of the opponent's immediately moved piece (e.g., 22...Nbxd5 after 22.Nd5),
    # while keeping best_recapture strictly gated on eff_prev_is_capture=True above.
    is_capture_of_last_moved = bool(
        is_capture
        and prev_move_to_square
        and eff_to_sq == prev_move_to_square
        and not is_real_sacrifice
    )
    # Exclude simple captures of an opponent's immediately hung piece after a blunder/mistake (e.g., 55...Rxf2 after 55.Rf2)
    is_blunder_punish_capture = bool(
        is_capture
        and not is_real_sacrifice
        and prev_move_to_square
        and eff_to_sq == prev_move_to_square
        and (
            prev_opp_classification in ("blunder", "mistake")
            or prev_opp_win_loss >= 10.0
            or prev_opp_cp_loss >= 150
        )
    )
    is_quiet_king_shuffle = bool(
        piece_moved
        and str(piece_moved).lower() == "k"
        and not is_capture
        and "+" not in played_san
        and "#" not in played_san
        and mate_event is None
    )

    # 8. Brilliant (genuine verified legal material sacrifice + sound + exact best, never duplicate hanging piece)
    p_sym_check = (sac_piece_symbol or (piece_moved.upper() if piece_moved else "P")).upper()
    sac_max_val = PIECE_VALUES_BY_SYM.get(p_sym_check, 0)
    sac_pts_int = int(sac_net_points) if sac_net_points is not None else 0
    sac_math_valid = bool(2 <= sac_pts_int <= sac_max_val)
    if (
        is_real_sacrifice
        and sac_math_valid
        and not already_counted_hanging_sac
        and not is_routine_recapture
        and win_loss <= float(p.get("brilliantMaxWinLoss", 1.0))
        and cp_loss <= brilliant_max_cp
        and (played_cp_mover is None or played_cp_mover >= -50)
        and (is_exact_best or is_mate_tie)
    ):
        sac_code = sac_tag if (isinstance(sac_tag, str) and sac_tag.startswith("sacrifice(")) else f"sacrifice({p_sym_check},{sac_pts_int}p)"
        return "brilliant", f"تضحية مدهشة ومحسوبة ({p_sym_check}, {sac_pts_int}p) تحافظ على أفضلية حاسمة.", False, sac_code

    # 9. Great (strictly win% gap, excludes routine recaptures, blunder-punish captures, quiet king shuffles in decided positions, & already-won positions)
    has_win_gap = pv_gap_win12 is not None and pv_gap_win12 >= great_gap_win
    pv2_win = (float(win_before) - float(pv_gap_win12)) if pv_gap_win12 is not None else None
    is_already_won_both = bool(pv2_win is not None and float(win_before) >= 92.0 and pv2_win >= 75.0)
    is_quiet_king_in_decided = bool(
        is_quiet_king_shuffle
        and (
            float(win_before) >= 80.0
            or float(win_before) <= 20.0
            or (played_cp_mover is not None and abs(int(played_cp_mover)) >= 300)
            or (pv2_win is not None and pv2_win >= 65.0)
        )
    )
    king_gap_ok = (not is_quiet_king_shuffle) or (pv_gap_win12 is not None and pv_gap_win12 >= 18.0)
    if (
        not is_routine_recapture
        and not is_capture_of_last_moved
        and not is_blunder_punish_capture
        and not is_already_won_both
        and not is_quiet_king_in_decided
        and king_gap_ok
        and (is_exact_best or is_mate_tie)
        and has_win_gap
        and pv_gap_win12 is not None
        and (win_before >= 40.0 or eff_win_after >= 35.0)
        and win_loss <= float(p.get("greatMaxWinLoss", 1.0))
    ):
        alt_label = runner_up_san.strip() if (isinstance(runner_up_san, str) and runner_up_san.strip()) else "alt"
        gap_tag = f"only_move(+{int(round(pv_gap_win12))}%w vs {alt_label})"
        reason_txt = f"نقلة رائعة وحيدة بفارق {pv_gap_win12:.1f}%w عن أقرب بديل ({alt_label})."
        return "great", reason_txt, False, gap_tag

    # 10. Strict Best: exact best move, 0cp/0.0%w eval tie, blunder-punish capture, routine recapture, tied/shorter forced mate, or optimal Tablebase tie
    if is_exact_best or is_zero_loss_tie or is_mate_tie or is_tb_tie:
        if is_blunder_punish_capture:
            return "best", "أخذ مباشر لقطعة معلّقة بعد خطأ الخصم مطابق لأفضل نقلة.", False, "best_punish_capture"
        if is_routine_recapture:
            return "best", "استعادة قطعة مطابقة تماماً لأفضل نقلة يوصي بها المحرك.", False, "best_recapture"
        if is_mate_tie:
            m_tag = canonical_mate_tag if (isinstance(canonical_mate_tag, str) and canonical_mate_tag.strip()) else "found_mate"
            return "best", "نقلة مثلى تحافظ على أقصر كش مات إجباري.", False, m_tag
        if is_tb_tie and not is_exact_best:
            return "best", "نقلة مثلى متكافئة وفق جدول النهايات النظري (Tablebase).", False, "tablebase_tie"
        if not is_exact_best and is_zero_loss_tie:
            return "best", "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w).", False, "best_equal_eval"
        return "best", "مطابقة تماماً لأفضل نقلة يوصي بها المحرك.", False, "best_engine"

    # 11. v4.4 miss_vs_blunder (tightened so moderate inaccuracies ~10-13% and still-winning drops >65% stay inaccuracy/mistake)
    opp_made_big_error = (prev_opp_win_loss >= miss_opp_min_wl) or (prev_opp_cp_loss >= miss_opp_min_cp)
    eff_miss_min_wl = max(14.0, miss_min_wl) if preset_id == "standard" else miss_min_wl
    still_comfortably_winning = (eff_win_after > 65.0) and (win_loss < 22.0)
    is_unpunished_opp_error = (
        opp_made_big_error
        and (not still_comfortably_winning)
        and (win_loss >= eff_miss_min_wl or (cp_loss >= 200 and win_loss >= 13.0))
    )
    is_blown_win = (
        win_before >= miss_blown_win_before
        and pv_gap_win12 is not None
        and pv_gap_win12 >= miss_blown_pv_gap
        and eff_win_after <= miss_blown_win_after_max
        and win_loss >= 13.0
    )
    if is_unpunished_opp_error or is_blown_win:
        if win_loss >= miss_cat_blunder_wl and eff_win_after < miss_cat_blunder_wa:
            return (
                "blunder",
                f"خطأ فادح: انهيار حاسم في الفرص ({win_before:.1f}% ← {eff_win_after:.1f}%، فقدان {win_loss:.1f}%).",
                False,
                "miss_vs_blunder",
            )
        if is_unpunished_opp_error:
            return (
                "miss",
                f"فرصة ضائعة: لم يُستثمر خطأ الخصم السابق، فتراجعت الفرص بمقدار {win_loss:.1f}% ({cp_loss}cp).",
                False,
                "miss_vs_blunder",
            )
        return (
            "miss",
            f"فرصة ضائعة: أُهدرت أفضلية واضحة ({win_before:.1f}% ← {eff_win_after:.1f}%) مع فارق كبير عن البديل.",
            False,
            "miss_vs_blunder",
        )

    # 12. Win%-first classification (never inflate tiny/zero Win% moves in decided endgames via cpLoss alone)
    is_decided_pos = (float(win_before) >= 95.0) or (float(win_before) <= 5.0) or (eff_win_after >= 95.0)

    if win_loss <= 0.0 and cp_loss <= 0 and mate_event is None:
        return "best", "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w).", False, "best_equal_eval"

    if win_loss < 1.5 and mate_event is None and (is_decided_pos or cp_loss < 120):
        return "excellent", f"نقلة ممتازة تحافظ على الفرص دون تأثير جوهري ({cp_loss}cp / {win_loss:.1f}%).", False, "excellent_winloss"

    if win_loss >= blunder_min_wl:
        return "blunder", f"خطأ فادح تسبب بخسارة {win_loss:.1f}% من فرص الفوز ({cp_loss}cp).", False, "blunder_winloss"

    if (not blunder_strict_wl) and (not is_decided_pos) and cp_loss >= blunder_min_cp and win_loss >= 10.0:
        return "blunder", f"خطأ فادح بفقدان {cp_loss}cp ({win_loss:.1f}%).", False, "blunder_winloss"

    mistake_min_wl = float(p.get("mistakeMinWinLoss", 13.0))
    mistake_min_cp = int(p.get("mistakeMinCpLoss", 150))
    if win_loss >= mistake_min_wl or ((not is_decided_pos) and cp_loss >= mistake_min_cp and win_loss >= 7.0):
        return "mistake", f"خطأ تكتيكي/وضعي بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "mistake_winloss"

    inaccuracy_min_wl = float(p.get("inaccuracyMinWinLoss", 5.0))
    inaccuracy_min_cp = int(p.get("inaccuracyMinCpLoss", 75))
    # Require >= 100cp (not 75cp) when winLoss < inaccuracy_min_wl (5.0%) to avoid shallow-search noise (e.g. Kg2 4.36%/77cp)
    sub_wl_cp_thresh = max(100, inaccuracy_min_cp)
    clear_cp_inaccuracy = (win_loss >= 4.0) and (((not is_decided_pos) and cp_loss >= sub_wl_cp_thresh) or cp_loss >= 200)
    if win_loss >= inaccuracy_min_wl or clear_cp_inaccuracy:
        return "inaccuracy", f"نقلة غير دقيقة بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "inaccuracy_winloss"

    # 13. Non-best minor losses -> excellent or good (aligned with Oracle Win% bands)
    exc_max_wl = float(p.get("excellentMaxWinLoss", 3.5))
    exc_max_cp = int(p.get("excellentMaxCpLoss", 95))
    if win_loss <= exc_max_wl and (cp_loss <= exc_max_cp or is_decided_pos):
        return "excellent", f"نقلة ممتازة قريبة من الأدق بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "excellent_winloss"

    return "good", f"نقلة جيدة بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "good_winloss"


def classify_move_v4(
    is_book: bool,
    legal_moves_count: int,
    mover_white: bool,
    played_uci: str,
    played_san: str,
    best_move_uci: Optional[str],
    win_before: float,
    win_loss: float,
    cp_loss: int,
    mate_event: Optional[str],
    pv_gap_win12: Optional[float],
    is_real_sacrifice: bool,
    played_cp_mover: Optional[int],
    tb_before: Optional[Dict[str, Any]] = None,
    tb_after: Optional[Dict[str, Any]] = None,
    preset_id: str = "standard",
    config: Optional[Dict[str, Any]] = None,
    prev_opp_win_loss: float = 0.0,
    prev_opp_cp_loss: int = 0,
    win_after: Optional[float] = None,
    mate_before_white: Optional[int] = None,
    mate_after_white: Optional[int] = None,
    canonical_mate_tag: Optional[str] = None,
) -> Tuple[str, str, bool]:
    """Backward-compatible wrapper returning (classification, reason_ar, forced)."""
    cls, reason_ar, forced, _ = classify_move_v4_with_rule(
        is_book=is_book,
        legal_moves_count=legal_moves_count,
        mover_white=mover_white,
        played_uci=played_uci,
        played_san=played_san,
        best_move_uci=best_move_uci,
        win_before=win_before,
        win_loss=win_loss,
        cp_loss=cp_loss,
        mate_event=mate_event,
        pv_gap_win12=pv_gap_win12,
        is_real_sacrifice=is_real_sacrifice,
        played_cp_mover=played_cp_mover,
        tb_before=tb_before,
        tb_after=tb_after,
        preset_id=preset_id,
        config=config,
        prev_opp_win_loss=prev_opp_win_loss,
        prev_opp_cp_loss=prev_opp_cp_loss,
        win_after=win_after,
        mate_before_white=mate_before_white,
        mate_after_white=mate_after_white,
        canonical_mate_tag=canonical_mate_tag,
    )
    return cls, reason_ar, forced


# Cross-module bindings (loaded after local definitions to avoid circular imports)

from .engine_io import (
    DEFAULT_CONFIG,
    PIECE_VALUES_BY_SYM,
    flip_tb_category,
)
from .scoring import (
    clamp,
    clamp_cp_white,
    white_score_to_win_percent,
)
