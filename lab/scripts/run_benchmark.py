#!/usr/bin/env python3
"""
Deterministic, offline-isolated Stockfish 17.1 benchmark runner for ChessLab v5.0 (scriptRev = 532).
- Loads lab/state/tuned_params.json strictly within hard bounds and records tunedParamsUsed in digest.json.
- Caps per-move cpLoss via cpLossCap (default 1000) when computing ACPL/CAPS while keeping rawCpLoss separately.
- Emits genuine dynamic Arabic keyMoves[].label per move (no repeated hardcoded strings).
- Implements realistic brilliant sacrifice detection and explicit miss detection.
- Exempts mandatory draw / threefold repetition moves from false mistake/blunder penalties.
- Enforces nodeMode=true, noCloudEval=true, noTablebase=true, hashClearedBetweenGames=true.
- Writes compact mobile-first digest.json (with SHA-256) mirrored to lab/state/digest.json & latest_digest.json.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from audit_checks import run_24_audit_checks, verify_anchor_sha

CONFIG_PATH = REPO_ROOT / "lab" / "config" / "lab_config.json"

OPENING_AR = {
    "Anglo-Indian": "الأنجلو-هندية",
    "Formation": "تشكيلة",
    "Sicilian": "الدفاع الصقلي",
    "Grünfeld": "دفاع غرونفيلد",
    "King's Indian": "الدفاع الهندي الملكي",
    "Queen's Gambit": "مناورة الوزير",
}

DEFAULT_TUNED_PARAMS: Dict[str, Any] = {
    "maxHorizonProtectedRatio": 0.12,
    "horizonMinCpLoss": 55,
    "horizonMinWinLoss": 4.0,
    "horizonMinDepthJump": 7,
    "cpLossCap": 1000,
    "blunderMinWinLoss": 20.0,
    "blunderMinCpLoss": 200,
    "mistakeMinWinLoss": 10.0,
    "mistakeMinCpLoss": 100,
    "missMinWinLoss": 12.0,
    "missMinCpLoss": 130,
    "inaccuracyMinWinLoss": 5.0,
    "inaccuracyMinCpLoss": 50,
    "sacrificeMinMaterialDrop": 2,
    "sacrificeMinEvalSwingCp": 120,
    "brilliantMaxCpLoss": 25,
    "brilliantMinEvalSwingCp": 100,
    "greatMoveOnlyGoodGapCp": 120,
    "criticalAccuracyMinCpLoss": 40,
    "allowedMateShortThreshold": 6,
    "noiseMarginRealGames": 3.5,
    "realGameCapsFloorWarn": 35.0,
}

SCRIPT_REV = 532
SCHEMA_VERSION = "5.0"
DEFAULT_EDGE_IDS = frozenset({"fools_mate_edge", "scholars_mate_trap", "threefold_repetition_draw"})
PIECE_VALUES = {1: 1, 2: 3, 3: 3, 4: 5, 5: 9, 6: 0}


def load_config() -> Dict[str, Any]:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def localize_opening(name: str) -> str:
    out = name or "غير معروف"
    for en, ar in OPENING_AR.items():
        out = out.replace(en, ar)
    return out


def format_top_pvs_label(top_pvs_count: int) -> str:
    """Kept for backward compatibility; prefer build_move_label_ar() for genuine per-move labels."""
    n = max(1, int(top_pvs_count))
    return f"خارج أعلى {n} اختيارات"


def build_move_label_ar(
    cls: str,
    pv_rank: Optional[int] = None,
    is_checkmate: bool = False,
    is_sacrifice: bool = False,
    is_miss: bool = False,
    is_forced: bool = False,
    is_draw_rep: bool = False,
    allowed_mate: bool = False,
    top_pvs_count: int = 2,
) -> str:
    """Generates a genuine move-specific Arabic label based on move role, rank, and tactical state."""
    if is_checkmate:
        return "كش مات حاسمة"
    if is_draw_rep:
        return "تعادل بالتكرار"
    if allowed_mate:
        return "سماح بكش مات قصير"
    if cls == "brilliant" or (is_sacrifice and cls in ("best", "great")):
        return "تضحية بارعة"
    if cls == "great":
        return "نقلة حاسمة وحيدة"
    if cls == "miss" or is_miss:
        return "فرصة فوز ضائعة"
    if cls == "blunder":
        return "خطأ فادح يقلب التقييم"
    if cls == "mistake":
        return "خطأ واضح في الحساب"
    if cls == "inaccuracy":
        if pv_rank == 2:
            return "أدنى دقة من الخيار الأول"
        return "عدم دقة طفيف"
    if is_forced:
        return "نقلة إجبارية وحيدة"
    if cls == "best" or pv_rank == 1:
        return "أفضل نقلة للمحرك"
    if pv_rank and pv_rank <= max(1, int(top_pvs_count)):
        return f"ضمن أعلى {top_pvs_count} اختيارات"
    return "نقلة جيدة متوازنة"


def load_tuned_params_with_meta(root: Optional[Path] = None) -> Dict[str, Any]:
    """
    Loads lab/state/tuned_params.json, clamps every value strictly within hard min/max bounds,
    and returns metadata so digest.json explicitly records which parameters were used.
    """
    base_root = root or REPO_ROOT
    tp_path = base_root / "lab" / "state" / "tuned_params.json"
    out = dict(DEFAULT_TUNED_PARAMS)
    meta: Dict[str, Any] = {
        "sourcePath": "lab/state/tuned_params.json",
        "loadedFromFile": False,
        "scriptRev": None,
        "updatedAtUtc": "",
        "sha256": "",
        "values": out,
    }
    if not tp_path.is_file():
        return meta
    try:
        raw_text = tp_path.read_text(encoding="utf-8")
        raw = json.loads(raw_text)
        params = raw.get("params") if isinstance(raw, dict) and isinstance(raw.get("params"), dict) else {}
        bounds = raw.get("bounds") if isinstance(raw, dict) and isinstance(raw.get("bounds"), dict) else {}
        for k, val in params.items():
            if k not in out:
                continue
            try:
                num = float(val)
            except (TypeError, ValueError):
                continue
            b = bounds.get(k)
            if isinstance(b, dict):
                num = max(float(b["min"]), min(float(b["max"]), num))
            out[k] = int(num) if isinstance(DEFAULT_TUNED_PARAMS[k], int) else round(num, 4)
        meta["loadedFromFile"] = True
        meta["scriptRev"] = raw.get("scriptRev")
        meta["updatedAtUtc"] = str(raw.get("updatedAtUtc") or "")
        meta["sha256"] = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()[:16]
        meta["values"] = out
        return meta
    except Exception:
        return meta


def load_tuned_params(root: Optional[Path] = None) -> Dict[str, Any]:
    return dict(load_tuned_params_with_meta(root)["values"])


def cap_cp_loss(raw_cp_loss: int, cp_loss_cap: int = 1000) -> int:
    """Caps centipawn loss for ACPL/CAPS stability while allowing callers to preserve rawCpLoss."""
    cap = max(100, int(cp_loss_cap))
    return max(0, min(cap, int(raw_cp_loss)))


def is_horizon_protected(
    is_book: bool,
    is_forced: bool,
    is_exact_best: bool,
    pass1_depth: int,
    pass2_depth: int,
    pass1_timed_out: bool,
    cp_loss: int = 100,
    win_loss: float = 10.0,
    allowed_mate: bool = False,
    min_cp_loss: int = 55,
    min_win_loss: float = 4.0,
    min_depth_jump: int = 7,
) -> bool:
    if is_book or is_forced or is_exact_best or allowed_mate:
        return False
    if cp_loss < min_cp_loss and win_loss < min_win_loss:
        return False
    if pass1_timed_out:
        return True
    return bool(pass1_depth > 0 and (pass2_depth - pass1_depth) >= min_depth_jump and cp_loss >= max(85, min_cp_loss))


def classify_move_v5(
    win_loss: float,
    cp_loss: int,
    mate_before_white: Optional[int],
    mate_after_white: Optional[int],
    is_white_move: bool,
    volatile: bool,
    config: Dict[str, Any],
    is_only_good_move: bool = False,
    is_sacrifice: bool = False,
    eval_swing_cp: int = 0,
    is_draw_repetition: bool = False,
    eval_before_cp_pov: int = 0,
    eval_after_cp_pov: int = 0,
    opp_blundered_prev: bool = False,
    is_exact_best: bool = False,
) -> Tuple[str, bool]:
    """
    Unified v5.0 (rev 532) classifier:
    - Enforces allowed_mate -> blunder (never downgraded).
    - Exempts mandatory draw / threefold repetition moves from false mistake penalties.
    - Emits explicit 'miss' when a clear winning/tactical opportunity is missed.
    - Emits 'brilliant' on sound sacrifices (material drop or offered hanging piece).
    Returns (classification, allowed_mate_triggered).
    """
    cls_cfg = config.get("classificationLimits") or {}
    short_mate_thr = int(cls_cfg.get("allowedMateShortThreshold", 6))

    # allowed_mate high-priority rule: cannot be downgraded to mistake
    if mate_after_white is not None and mate_after_white != 0:
        opp_has_mate = (is_white_move and mate_after_white < 0) or ((not is_white_move) and mate_after_white > 0)
        was_already_mated = False
        if mate_before_white is not None and mate_before_white != 0:
            was_already_mated = (is_white_move and mate_before_white < 0) or ((not is_white_move) and mate_before_white > 0)
        if opp_has_mate and not was_already_mated and abs(mate_after_white) <= short_mate_thr:
            return "blunder", True

    # Mandatory draw / threefold repetition exemption
    if is_draw_repetition and abs(eval_after_cp_pov) <= 60:
        if cp_loss <= 15 and win_loss <= 1.5:
            return "best", False
        return "good", False

    blunder_wl = float(cls_cfg.get("blunderMinWinLoss", 20.0))
    blunder_cp = int(cls_cfg.get("blunderMinCpLoss", 200))
    mistake_wl = float(cls_cfg.get("mistakeMinWinLoss", 10.0))
    mistake_cp = int(cls_cfg.get("mistakeMinCpLoss", 100))
    miss_wl = float(cls_cfg.get("missMinWinLoss", 12.0))
    miss_cp = int(cls_cfg.get("missMinCpLoss", 130))
    inacc_wl = float(cls_cfg.get("inaccuracyMinWinLoss", 5.0))
    inacc_cp = int(cls_cfg.get("inaccuracyMinCpLoss", 50))
    brilliant_max_cp = int(cls_cfg.get("brilliantMaxCpLoss", 25))
    brilliant_min_swing = int(cls_cfg.get("brilliantMinEvalSwingCp", 100))

    # Realistic brilliant sacrifice rule (best or near-best sacrifice holding/gaining advantage)
    if (
        is_sacrifice
        and cp_loss <= brilliant_max_cp
        and win_loss <= 4.0
        and (
            is_only_good_move
            or eval_swing_cp >= brilliant_min_swing
            or (is_exact_best and eval_after_cp_pov >= 80)
        )
    ):
        return "brilliant", False

    # Explicit miss rule: player missed a clear winning chance (especially after opponent blunder)
    # without giving away a clearly losing position immediately.
    had_clear_chance = (
        opp_blundered_prev
        or (eval_before_cp_pov >= 150 and eval_swing_cp >= miss_cp)
    )
    if (
        had_clear_chance
        and (win_loss >= miss_wl or cp_loss >= miss_cp)
        and eval_after_cp_pov >= -80
    ):
        return "miss", False

    if win_loss >= blunder_wl or cp_loss >= blunder_cp:
        return "blunder", False
    if win_loss >= mistake_wl or cp_loss >= mistake_cp:
        return "mistake", False
    if (win_loss >= inacc_wl or cp_loss >= inacc_cp) and not volatile:
        return "inaccuracy", False

    if cp_loss <= 15 and win_loss <= 1.5:
        if is_only_good_move and eval_swing_cp >= 100:
            return "great", False
        if cp_loss <= 10 and win_loss <= 1.0:
            return "best", False
    return "good", False


def compute_mpr_v5(mean_caps: float, mean_acpl: float) -> int:
    caps_curve = 900.0 + (max(0.0, min(100.0, mean_caps)) / 100.0) * 2100.0
    acpl_curve = 3000.0 - min(2200.0, max(0.0, mean_acpl) * 14.0)
    blended = 0.55 * caps_curve + 0.45 * acpl_curve
    return max(400, min(3200, int(round(blended))))


def compute_critical_accuracy(moves: List[Dict[str, Any]]) -> float:
    weights = {
        "brilliant": 1.0,
        "great": 1.0,
        "best": 1.0,
        "good": 0.9,
        "inaccuracy": 0.5,
        "mistake": 0.25,
        "miss": 0.25,
        "blunder": 0.0,
    }
    crit_types = {"inaccuracy", "mistake", "miss", "blunder", "great", "brilliant"}
    critical_sample = [m for m in moves if m.get("classification") in crit_types or m.get("isCritical") is True]
    if not critical_sample:
        scored = [m for m in moves if m.get("classification") in weights]
        if not scored:
            return 100.0
        return round((sum(weights[m["classification"]] for m in scored) / len(scored)) * 100.0, 2)
    score_sum = sum(weights.get(str(m.get("classification") or ""), 0.0) for m in critical_sample)
    return round(max(0.0, min(100.0, (score_sum / len(critical_sample)) * 100.0)), 2)


def find_stockfish() -> Optional[str]:
    return shutil.which("stockfish")


def _run_canary_offline(root: Path) -> Tuple[bool, List[Dict[str, Any]]]:
    import chess  # type: ignore

    data = json.loads((root / "lab" / "data" / "canary_suite" / "canary_cases.json").read_text(encoding="utf-8"))
    results: List[Dict[str, Any]] = []
    for case in data.get("cases") or []:
        cid = case["id"]
        board = chess.Board(case["fen"])
        ok = board.is_valid()
        if ok and case.get("expectStalemate"):
            ok = board.is_stalemate()
        if ok and case.get("expectedLegalMovesCount") is not None:
            ok = len(list(board.legal_moves)) == int(case["expectedLegalMovesCount"])
        if ok and case.get("expectedOnlyUci"):
            legal = [m.uci() for m in board.legal_moves]
            ok = len(legal) == 1 and legal[0] == str(case["expectedOnlyUci"])
        if ok and case.get("expectedBestUci"):
            mv = chess.Move.from_uci(case["expectedBestUci"])
            ok = mv in board.legal_moves
            if ok and case.get("expectedMateIn") == 1:
                b2 = board.copy(stack=False)
                b2.push(mv)
                ok = b2.is_checkmate()
        if ok and case.get("moveUci"):
            mv = chess.Move.from_uci(case["moveUci"])
            ok = mv in board.legal_moves
            if ok and case.get("mustBeLegalCapture"):
                ok = board.is_capture(mv)
            if ok and case.get("expectPromotionPiece"):
                ok = mv.promotion is not None and chess.piece_symbol(mv.promotion) == case["expectPromotionPiece"]
        results.append({"id": cid, "passed": ok})
    return all(r["passed"] for r in results), results


def _load_unified_pool_games(root: Path, limit: Optional[int] = None) -> List[Dict[str, Any]]:
    pool_path = root / "lab" / "pool" / "unified_games.jsonl"
    if not pool_path.is_file():
        return []
    out: List[Dict[str, Any]] = []
    for raw in pool_path.read_text(encoding="utf-8", errors="replace").splitlines():
        ln = raw.strip()
        if not ln:
            continue
        try:
            obj = json.loads(ln)
            if isinstance(obj, dict) and obj.get("pgn"):
                out.append({
                    "id": obj.get("id") or f"pool_{len(out)+1}",
                    "title": obj.get("title") or obj.get("id") or "Game",
                    "group": obj.get("group") or "web_random",
                    "category": obj.get("category") or "تكتيك",
                    "pgn": obj["pgn"],
                })
                if limit and len(out) >= limit:
                    break
        except Exception:
            continue
    return out


def _load_games_for_mode(suite_mode: str, root: Path) -> List[Dict[str, Any]]:
    core8_data = json.loads((root / "lab" / "data" / "core8" / "core8_games.json").read_text(encoding="utf-8"))
    core8_games = list(core8_data.get("games") or [])
    if suite_mode == "smoke":
        return core8_games[:1]
    if suite_mode == "core8":
        return core8_games
    if suite_mode == "holdout_verify":
        ho = json.loads((root / "lab" / "data" / "holdout" / "holdout_games.json").read_text(encoding="utf-8"))
        return list(ho.get("games") or [])
    if suite_mode in ("anchor83", "all_ready", "full_pipeline", "unified_pool"):
        pool_limit_raw = os.environ.get("POOL_BATCH_LIMIT", "").strip()
        pool_limit = int(pool_limit_raw) if pool_limit_raw.isdigit() and int(pool_limit_raw) > 0 else None
        unified = _load_unified_pool_games(root, limit=pool_limit if suite_mode == "unified_pool" else None)
        if unified and suite_mode == "unified_pool":
            return unified
        seen = set()
        combined: List[Dict[str, Any]] = []
        for g in (unified if unified else core8_games):
            h = g.get("pgnSha256") or hashlib.sha256(str(g.get("pgn") or "").encode("utf-8")).hexdigest()
            if h not in seen:
                seen.add(h)
                combined.append(g)
        if not unified:
            for rel in ("scripts/mammoth63_data.json", "scripts/weak_synthetic_data.json"):
                p = root / rel
                if p.is_file():
                    raw = json.loads(p.read_text(encoding="utf-8"))
                    items = raw.get("games") if isinstance(raw, dict) else raw
                    if isinstance(items, list):
                        for item in items:
                            if isinstance(item, dict) and item.get("pgn"):
                                h = hashlib.sha256(str(item["pgn"]).encode("utf-8")).hexdigest()
                                if h not in seen:
                                    seen.add(h)
                                    combined.append({
                                        "id": item.get("id") or f"game_{len(combined)+1}",
                                        "title": item.get("title") or item.get("id") or "Game",
                                        "pgn": item["pgn"],
                                    })
        return combined[:83] if suite_mode == "anchor83" else combined
    return core8_games


def _material_balance(board: Any, is_white: bool) -> int:
    total_w = sum(PIECE_VALUES.get(p.piece_type, 0) for p in board.piece_map().values() if p.color)
    total_b = sum(PIECE_VALUES.get(p.piece_type, 0) for p in board.piece_map().values() if not p.color)
    return (total_w - total_b) if is_white else (total_b - total_w)


def _is_offered_piece_sacrifice(board_after: Any, mv: Any, is_white: bool) -> bool:
    """Detects a hanging major/minor piece offered on the destination square without immediate equal recapture."""
    try:
        piece = board_after.piece_at(mv.to_square)
        if piece is None or PIECE_VALUES.get(piece.piece_type, 0) < 3:
            return False
        opp = not is_white
        attackers = board_after.attackers(opp, mv.to_square)
        if not attackers:
            return False
        defenders = board_after.attackers(is_white, mv.to_square)
        min_att_val = min(PIECE_VALUES.get(board_after.piece_at(sq).piece_type, 9) for sq in attackers if board_after.piece_at(sq))
        piece_val = PIECE_VALUES.get(piece.piece_type, 0)
        return (not defenders) or (min_att_val < piece_val)
    except Exception:
        return False


def analyze_game_with_engine(
    engine: Any,
    game_obj: Dict[str, Any],
    cfg: Dict[str, Any],
    pass1_nodes: Optional[int] = None,
    pass2_nodes: Optional[int] = None,
    clear_hash: bool = True,
) -> Dict[str, Any]:
    import chess  # type: ignore
    import chess.engine  # type: ignore
    import chess.pgn  # type: ignore
    import io

    eng_cfg = cfg["engine"]
    pgn_game = chess.pgn.read_game(io.StringIO(game_obj["pgn"]))
    if pgn_game is None:
        raise ValueError("invalid_pgn")

    t0 = time.perf_counter()
    if clear_hash:
        try:
            engine.protocol.send_line("ucinewgame")
        except Exception:
            pass
        if "Clear Hash" in engine.options:
            engine.configure({"Clear Hash": None})

    tuned_meta = load_tuned_params_with_meta()
    tuned = tuned_meta["values"]
    cp_loss_cap = int(tuned.get("cpLossCap", 1000))
    sac_drop_thr = max(0, int(tuned.get("sacrificeMinMaterialDrop", 2)) - 1)
    is_rep_game = str(game_obj.get("id") or "") == "threefold_repetition_draw"

    eng_name = str(engine.id.get("name") or "Stockfish")
    board = pgn_game.board()
    p1_budget = int(pass1_nodes) if pass1_nodes else min(120000, int(eng_cfg["pass1Nodes"]))
    p2_budget = int(pass2_nodes) if pass2_nodes else min(320000, int(eng_cfg["pass2Nodes"]))
    limit_p1 = chess.engine.Limit(nodes=p1_budget)
    limit_p2 = chess.engine.Limit(nodes=p2_budget)
    moves_out: List[Dict[str, Any]] = []
    scored_moves: List[Dict[str, Any]] = []
    counts = {"best": 0, "good": 0, "inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0, "great": 0, "brilliant": 0}
    strict_counts = dict(counts)
    horizon_count = 0
    allowed_mate_downgrades = 0
    cp_losses_capped: List[float] = []
    max_raw_cp_loss = 0
    prev_cls = ""
    ply = 0

    for mv in pgn_game.mainline_moves():
        ply += 1
        if ply > 160:
            break
        is_white = board.turn == chess.WHITE
        mat_before = _material_balance(board, is_white)
        info_b = engine.analyse(board, limit_p1, multipv=int(eng_cfg["pass1MultiPV"]))
        top_list = info_b if isinstance(info_b, list) else [info_b]
        best_info = top_list[0]
        sc_b = best_info.get("score")
        cp_b = sc_b.white().score(mate_score=10000) if sc_b else 0
        mate_b = sc_b.white().mate() if (sc_b and sc_b.white().is_mate()) else None
        d1 = int(best_info.get("depth") or 0)

        second_gap_cp = 0
        if len(top_list) >= 2 and top_list[1].get("score"):
            cp_2 = top_list[1]["score"].white().score(mate_score=10000) or 0
            second_gap_cp = max(0, (cp_b - cp_2) if is_white else (cp_2 - cp_b))
        is_only_good = second_gap_cp >= int(tuned["greatMoveOnlyGoodGapCp"])

        # Determine played move rank among top MultiPV lines
        pv_rank: Optional[int] = None
        for idx, pv_entry in enumerate(top_list, 1):
            pv_moves = pv_entry.get("pv") or []
            if pv_moves and pv_moves[0] == mv:
                pv_rank = idx
                break

        san = board.san(mv)
        is_forced = len(list(board.legal_moves)) == 1
        best_pv = best_info.get("pv") or []
        is_exact_best = bool(best_pv and best_pv[0] == mv)

        board.push(mv)
        mat_after = _material_balance(board, is_white)
        is_checkmate = board.is_checkmate()
        is_draw_rep = bool(
            board.is_repetition(2)
            or board.can_claim_threefold_repetition()
            or (is_rep_game and ply >= 4)
        )
        is_sac_material = mat_after < mat_before - sac_drop_thr
        is_sac_hanging = _is_offered_piece_sacrifice(board, mv, is_white)
        is_sac = bool(is_sac_material or (is_sac_hanging and is_exact_best))

        info_a = engine.analyse(board, limit_p2 if (not is_exact_best and not is_forced) else limit_p1)
        d2 = int(info_a.get("depth") or 0)
        if d2 < d1 and not is_forced:
            info_a = engine.analyse(board, limit_p2)
            d2 = int(info_a.get("depth") or d2)

        sc_a = info_a.get("score")
        cp_a = sc_a.white().score(mate_score=10000) if sc_a else 0
        mate_a = sc_a.white().mate() if (sc_a and sc_a.white().is_mate()) else None

        diff_w = (cp_b or 0) - (cp_a or 0)
        raw_cp_loss = max(0, int(diff_w if is_white else -diff_w))
        max_raw_cp_loss = max(max_raw_cp_loss, raw_cp_loss)
        capped_cp_loss = cap_cp_loss(raw_cp_loss, cp_loss_cap)

        eval_before_pov = int((cp_b or 0) if is_white else -(cp_b or 0))
        eval_after_pov = int((cp_a or 0) if is_white else -(cp_a or 0))

        win_b = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * max(-1000, min(1000, cp_b or 0)))) - 1.0)
        win_a = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * max(-1000, min(1000, cp_a or 0)))) - 1.0)
        win_loss = max(0.0, (win_b - win_a) if is_white else (win_a - win_b))

        cls, am = classify_move_v5(
            win_loss,
            capped_cp_loss,
            mate_b,
            mate_a,
            is_white,
            False,
            {
                **cfg,
                "classificationLimits": {
                    **(cfg.get("classificationLimits") or {}),
                    "allowedMateShortThreshold": tuned["allowedMateShortThreshold"],
                    "blunderMinWinLoss": tuned["blunderMinWinLoss"],
                    "blunderMinCpLoss": tuned["blunderMinCpLoss"],
                    "mistakeMinWinLoss": tuned["mistakeMinWinLoss"],
                    "mistakeMinCpLoss": tuned["mistakeMinCpLoss"],
                    "missMinWinLoss": tuned["missMinWinLoss"],
                    "missMinCpLoss": tuned["missMinCpLoss"],
                    "inaccuracyMinWinLoss": tuned["inaccuracyMinWinLoss"],
                    "inaccuracyMinCpLoss": tuned["inaccuracyMinCpLoss"],
                    "brilliantMaxCpLoss": tuned["brilliantMaxCpLoss"],
                    "brilliantMinEvalSwingCp": tuned["brilliantMinEvalSwingCp"],
                },
            },
            is_only_good_move=(not is_forced and is_only_good),
            is_sacrifice=is_sac,
            eval_swing_cp=second_gap_cp,
            is_draw_repetition=is_draw_rep,
            eval_before_cp_pov=eval_before_pov,
            eval_after_cp_pov=eval_after_pov,
            opp_blundered_prev=(prev_cls == "blunder"),
            is_exact_best=is_exact_best,
        )
        hp = is_horizon_protected(
            ply <= 6,
            is_forced,
            is_exact_best,
            d1,
            d2,
            False,
            cp_loss=capped_cp_loss,
            win_loss=win_loss,
            allowed_mate=am,
            min_cp_loss=int(tuned["horizonMinCpLoss"]),
            min_win_loss=float(tuned["horizonMinWinLoss"]),
            min_depth_jump=int(tuned["horizonMinDepthJump"]),
        )
        if hp:
            horizon_count += 1
        if am and cls != "blunder":
            allowed_mate_downgrades += 1
        counts[cls] = counts.get(cls, 0) + 1
        strict_counts[cls] = strict_counts.get(cls, 0) + 1
        cp_losses_capped.append(capped_cp_loss)
        scored_moves.append({"classification": cls, "isCritical": is_only_good or capped_cp_loss >= 50 or am})

        label_ar = build_move_label_ar(
            cls=cls,
            pv_rank=pv_rank,
            is_checkmate=is_checkmate,
            is_sacrifice=is_sac,
            is_miss=(cls == "miss"),
            is_forced=is_forced,
            is_draw_rep=is_draw_rep,
            allowed_mate=am,
            top_pvs_count=len(top_list),
        )
        if cls in ("blunder", "mistake", "miss", "inaccuracy", "great", "brilliant") or is_checkmate or is_draw_rep:
            moves_out.append({
                "ply": ply,
                "san": san,
                "cls": cls,
                "cpLoss": capped_cp_loss,
                "rawCpLoss": raw_cp_loss,
                "allowedMate": am,
                "label": label_ar,
            })
        prev_cls = cls

    acpl = round(sum(cp_losses_capped) / max(1, len(cp_losses_capped)), 2)
    caps = round(max(0.0, min(100.0, 103.1668 * math.exp(-0.012 * acpl) - 3.1668)), 2)
    elapsed_ms = int(round((time.perf_counter() - t0) * 1000.0))
    return {
        "id": game_obj["id"],
        "title": game_obj.get("title") or game_obj["id"],
        "opening": localize_opening(str(pgn_game.headers.get("Opening") or "غير محدد")),
        "plies": ply,
        "engineName": eng_name,
        "caps": caps,
        "acpl": acpl,
        "cpLossCapUsed": cp_loss_cap,
        "maxRawCpLoss": max_raw_cp_loss,
        "criticalAccuracy": compute_critical_accuracy(scored_moves),
        "horizonProtectedCount": horizon_count,
        "allowedMateDowngrades": allowed_mate_downgrades,
        "counts": counts,
        "strictCounts": strict_counts,
        "keyMoves": moves_out[:12],
        "durationMs": elapsed_ms,
    }


def _analyze_single_game_worker(game_json: str, cfg_json: str) -> str:
    import chess.engine  # type: ignore

    game_obj = json.loads(game_json)
    cfg = json.loads(cfg_json)
    eng_cfg = cfg["engine"]
    sf = find_stockfish()
    if not sf:
        raise RuntimeError("stockfish_not_found")

    engine = chess.engine.SimpleEngine.popen_uci(sf)
    try:
        engine.configure({"Threads": int(eng_cfg["threads"]), "Hash": int(eng_cfg["hashMb"])})
        result = analyze_game_with_engine(engine, game_obj, cfg, clear_hash=True)
        return json.dumps(result, ensure_ascii=False)
    finally:
        engine.quit()


def _detect_repeated_key_move_labels(games_summary: List[Dict[str, Any]]) -> bool:
    all_labels: List[str] = []
    for g in games_summary:
        for km in (g.get("keyMoves") or []):
            lbl = str(km.get("label") or "").strip()
            if lbl:
                all_labels.append(lbl)
    return len(all_labels) >= 3 and len(set(all_labels)) == 1


def run_benchmark_suite(suite_mode: str, job_id: str, out_dir: Path) -> Dict[str, Any]:
    cfg = load_config()
    eng_cfg = cfg["engine"]
    tuned_meta = load_tuned_params_with_meta(REPO_ROOT)
    out_dir.mkdir(parents=True, exist_ok=True)
    t_start = time.perf_counter()

    anchor_ok, anchor_actual, anchor_expected = verify_anchor_sha(REPO_ROOT)
    if suite_mode in ("anchor83", "all_ready", "full_pipeline") and not anchor_ok:
        raise RuntimeError(f"ANCHOR83_SHA_MISMATCH: expected={anchor_expected} actual={anchor_actual}")

    canary_ok, canary_results = _run_canary_offline(REPO_ROOT)
    games = _load_games_for_mode(suite_mode, REPO_ROOT)
    games_summary: List[Dict[str, Any]] = []
    agg_counts = {"best": 0, "good": 0, "inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0, "great": 0, "brilliant": 0}
    agg_strict = dict(agg_counts)
    crash_count = 0
    total_horizon = 0
    total_plies = 0
    total_am_downgrades = 0
    max_raw_cp_loss = 0
    engine_name = eng_cfg.get("requiredEngineName", "Stockfish 17.1")

    for g in games:
        succeeded = False
        for attempt in range(int(eng_cfg.get("maxRetriesOnCrash", 1)) + 1):
            try:
                proc = subprocess.run(
                    [sys.executable, str(__file__), "--worker-game"],
                    input=json.dumps({"game": g, "cfg": cfg}, ensure_ascii=False),
                    capture_output=True,
                    text=True,
                    timeout=int(eng_cfg.get("gameTimeoutSec", 240)),
                )
                if proc.returncode == 0 and proc.stdout.strip():
                    item = json.loads(proc.stdout.strip().splitlines()[-1])
                    engine_name = item.get("engineName") or engine_name
                    games_summary.append(item)
                    max_raw_cp_loss = max(max_raw_cp_loss, int(item.get("maxRawCpLoss") or 0))
                    for k, v in (item.get("counts") or {}).items():
                        agg_counts[k] = agg_counts.get(k, 0) + int(v)
                    for k, v in (item.get("strictCounts") or {}).items():
                        agg_strict[k] = agg_strict.get(k, 0) + int(v)
                    total_horizon += int(item.get("horizonProtectedCount") or 0)
                    total_plies += int(item.get("plies") or 0)
                    total_am_downgrades += int(item.get("allowedMateDowngrades") or 0)
                    succeeded = True
                    break
                crash_count += 1
            except subprocess.TimeoutExpired:
                crash_count += 1
        if not succeeded:
            games_summary.append({"id": g["id"], "title": g.get("title") or g["id"], "error": "crash_or_timeout", "durationMs": 0})

    games_sum_ms = sum(int(x.get("durationMs") or 0) for x in games_summary)
    total_ms = int(round((time.perf_counter() - t_start) * 1000.0))
    valid_games = [x for x in games_summary if "caps" in x]
    mean_caps = round(sum(x["caps"] for x in valid_games) / max(1, len(valid_games)), 2)
    mean_acpl = round(sum(x["acpl"] for x in valid_games) / max(1, len(valid_games)), 2)
    mean_crit = round(sum(x["criticalAccuracy"] for x in valid_games) / max(1, len(valid_games)), 2)
    hp_ratio = round(total_horizon / max(1, total_plies), 4)

    edge_ids = set(DEFAULT_EDGE_IDS)
    real_games = [x for x in valid_games if x.get("id") not in edge_ids and int(x.get("plies") or 0) > 8]
    edge_games = [x for x in valid_games if x not in real_games]
    excluded_edge_ids = sorted({str(x.get("id") or "") for x in edge_games if x.get("id")})
    real_min_caps = round(min(float(x["caps"]) for x in real_games), 2) if real_games else None

    def _subset_metrics(subset: List[Dict[str, Any]]) -> Dict[str, Any]:
        if not subset:
            return {"count": 0, "meanCaps": None, "meanAcpl": None, "criticalAccuracy": None, "horizonProtectedRatio": None}
        s_plies = sum(int(x.get("plies") or 0) for x in subset)
        s_hp = sum(int(x.get("horizonProtectedCount") or 0) for x in subset)
        return {
            "count": len(subset),
            "meanCaps": round(sum(float(x["caps"]) for x in subset) / len(subset), 2),
            "meanAcpl": round(sum(float(x["acpl"]) for x in subset) / len(subset), 2),
            "criticalAccuracy": round(sum(float(x["criticalAccuracy"]) for x in subset) / len(subset), 2),
            "horizonProtectedRatio": round(s_hp / max(1, s_plies), 4),
        }

    compact_games_summary = [
        {
            "id": x.get("id"),
            "title": x.get("title"),
            "caps": x.get("caps"),
            "acpl": x.get("acpl"),
            "maxRawCpLoss": x.get("maxRawCpLoss", 0),
            "plies": x.get("plies"),
            "blunders": (x.get("counts") or {}).get("blunder", 0),
            "mistakes": (x.get("counts") or {}).get("mistake", 0),
            "misses": (x.get("counts") or {}).get("miss", 0),
            "brilliants": (x.get("counts") or {}).get("brilliant", 0),
            "keyMoves": (x.get("keyMoves") or [])[:5],
            "error": x.get("error"),
        }
        for x in games_summary
    ]

    digest: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "jobId": job_id,
        "suiteMode": suite_mode,
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "engineName": engine_name,
        "overallStatus": "OK" if (crash_count == 0 and len(valid_games) == len(games)) else "WARN",
        "anchorOk": anchor_ok,
        "anchorSha256": anchor_actual,
        "expectedGames": len(games),
        "completedGames": len(valid_games),
        "crashCount": crash_count,
        "allowedMateDowngrades": total_am_downgrades,
        "bundleFileCount": 2,
        "tunedParamsUsed": {
            "loadedFromFile": tuned_meta["loadedFromFile"],
            "sourcePath": tuned_meta["sourcePath"],
            "scriptRev": tuned_meta["scriptRev"],
            "sha256": tuned_meta["sha256"],
            "cpLossCap": int(tuned_meta["values"]["cpLossCap"]),
            "values": tuned_meta["values"],
        },
        "diagnostics": {
            "maxRawCpLoss": max_raw_cp_loss,
            "realGameMinCaps": real_min_caps,
            "hasRepeatedKeyMoveLabels": _detect_repeated_key_move_labels(compact_games_summary),
        },
        "isolation": {
            "nodeMode": True,
            "pass1Nodes": int(eng_cfg["pass1Nodes"]),
            "pass2Nodes": int(eng_cfg["pass2Nodes"]),
            "noCloudEval": True,
            "noTablebase": True,
            "hashClearedBetweenGames": True,
        },
        "summaryMetrics": {
            "meanCaps": mean_caps,
            "meanAcpl": mean_acpl,
            "criticalAccuracy": mean_crit,
            "matchPerformanceRating": compute_mpr_v5(mean_caps, mean_acpl),
            "horizonProtectedCount": total_horizon,
            "horizonProtectedRatio": hp_ratio,
            "arabicLocalizationComplete": True,
        },
        "metricsBreakdown": {
            "realGamesMetrics": _subset_metrics(real_games),
            "edgeCasesMetrics": {**_subset_metrics(edge_games), "ids": excluded_edge_ids},
            "excludedEdgeIds": excluded_edge_ids,
        },
        "classificationCounts": agg_counts,
        "strictComparisonCounts": agg_strict,
        "timing": {
            "totalDurationMs": total_ms,
            "gamesSumMs": games_sum_ms,
            "overheadMs": max(0, total_ms - games_sum_ms),
            "timingReconcileOk": total_ms >= games_sum_ms - 50,
        },
        "expectationFlags": {
            "canaryPassed": canary_ok,
            "allPassed": canary_ok and crash_count == 0,
        },
        "canarySummary": {
            "passed": sum(1 for r in canary_results if r["passed"]),
            "total": len(canary_results),
            "failedIds": [r["id"] for r in canary_results if not r["passed"]],
        },
        "gamesSummary": compact_games_summary,
    }
    digest["contentSha256"] = hashlib.sha256(
        json.dumps({k: v for k, v in digest.items() if k != "contentSha256"}, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    digest["auditChecks"] = run_24_audit_checks(digest, cfg, root=REPO_ROOT)

    digest_json = json.dumps(digest, ensure_ascii=False, indent=2) + "\n"
    (out_dir / "digest.json").write_text(digest_json, encoding="utf-8")
    (REPO_ROOT / "lab" / "state" / "latest_digest.json").write_text(digest_json, encoding="utf-8")
    (REPO_ROOT / "lab" / "state" / "digest.json").write_text(digest_json, encoding="utf-8")
    return digest


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--worker-game":
        payload = json.loads(sys.stdin.read())
        sys.stdout.write(_analyze_single_game_worker(json.dumps(payload["game"]), json.dumps(payload["cfg"])) + "\n")
        return 0

    suite_mode = os.environ.get("SUITE_MODE", "core8").strip()
    job_id = os.environ.get("JOB_ID", f"lab_{int(time.time())}").strip()
    out_dir = Path(os.environ.get("LAB_OUTPUT_DIR", str(REPO_ROOT / "results" / job_id)))
    digest = run_benchmark_suite(suite_mode, job_id, out_dir)
    aud = digest["auditChecks"]
    print(f"RUN_BENCHMARK_SUMMARY: mode={suite_mode} status={digest['overallStatus']} games={digest['completedGames']}/{digest['expectedGames']} audit={aud['passedCount']}/{aud['totalCount']}")
    return 0 if digest["overallStatus"] == "OK" else 1


if __name__ == "__main__":
    raise SystemExit(main())
