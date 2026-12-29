#!/usr/bin/env python3
"""
Deterministic Stockfish-free Golden Test Suite for scripts/analyze_pgn.py (Schema 4.4, SCRIPT_REV = 421).
Runs cleanly inside GitHub Actions (.github/workflows/golden-test.yml) after installing python-chess.
Exits with code 0 when every check passes, or 1 if any check fails.
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import sys
import unittest
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import chess  # type: ignore
import analyze_pgn as ap  # type: ignore


def _run_test(name: str, fn: Callable[[], None], results: List[Tuple[str, bool, str]]) -> None:
    try:
        fn()
        results.append((name, True, "OK"))
        print(f"PASS  {name}")
    except AssertionError as exc:
        results.append((name, False, str(exc)))
        print(f"FAIL  {name}: {exc}")
    except Exception as exc:
        results.append((name, False, f"{type(exc).__name__}: {exc}"))
        print(f"FAIL  {name}: {type(exc).__name__}: {exc}")


def main() -> int:
    results: List[Tuple[str, bool, str]] = []
    config = ap.load_review_config(SCRIPT_DIR / "review_config.json")

    def test_config_integrity() -> None:
        cfg_path = SCRIPT_DIR / "review_config.json"
        assert cfg_path.exists(), "scripts/review_config.json missing"
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert raw.get("schemaVersion") == "4.4", f"schemaVersion={raw.get('schemaVersion')}"
        assert int(raw.get("scriptRev", 0)) == ap.SCRIPT_REV == 421, f"scriptRev mismatch: {raw.get('scriptRev')}"
        for section in (
            "engine",
            "accuracy",
            "classificationPresets",
            "strictComparison",
            "proMetrics",
            "confidenceAndSharpness",
            "performanceRating",
            "translations",
        ):
            assert section in raw, f"Missing config section: {section}"
        eng = raw["engine"]
        assert eng["pass1Nodes"] == 750000 and eng["pass2Nodes"] == 2000000, f"Unexpected nodes: {eng}"
        assert eng["pass1MultiPV"] == 2 and eng["pass2MultiPV"] == 3, f"Unexpected MultiPV: {eng}"
        assert eng["hashMB"] == 256 and eng["maxCriticalMoves"] == 34
        assert eng["threatNodes"] == 150000 and eng["targetSoftWallSeconds"] == 140
        assert eng["hardWallSeconds"] == 185 and eng["decidedSkipCp"] == 800
        assert "adaptiveThrottleMinNps" not in eng, "nps throttle must be removed in v4.3"
        for preset in ("standard", "strict", "lenient"):
            assert preset in raw["classificationPresets"], f"Missing preset: {preset}"
            assert raw["classificationPresets"][preset]["bestMaxWinLoss"] == 0.0, (
                f"Preset {preset} must enforce strict bestMaxWinLoss=0.0"
            )
        openings = raw["translations"]["openings"]
        assert openings.get("Accelerated London System") == "نظام لندن المعجّل"
        assert openings.get("Queen's Pawn Game") == "افتتاح بيدق الوزير"
        assert ap.translate_opening_name("Accelerated London System", raw) == "نظام لندن المعجّل"
        assert ap.translate_opening_name("Queen's Pawn Game", raw) == "افتتاح بيدق الوزير"

    def test_delivered_checkmate_qg8() -> None:
        eval_before = {
            "cpWhite": None,
            "mateWhite": 1,
            "bestMove": "g7g8",
            "bestScoreCpWhite": 10000,
            "playedMoveUci": "g7g8",
            "playedMoveEvalMethod": "checkmate",
        }
        eval_after = {"isTerminal": True, "terminalType": "checkmate", "cpWhite": None, "mateWhite": 0}
        loss = ap.compute_move_win_and_cp_loss_v4(
            eval_before, eval_after, True, "g7g8", played_san="Qg8#", config=config
        )
        assert loss["winLoss"] == 0.0 and loss["cpLoss"] == 0, f"Loss not zero: {loss}"
        assert loss["mateEvent"] == "found_mate", f"mateEvent={loss['mateEvent']}"
        cls, _, forced = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=12,
            mover_white=True,
            played_uci="g7g8",
            played_san="Qg8#",
            best_move_uci="g7g8",
            win_before=loss["winBefore"],
            win_loss=loss["winLoss"],
            cp_loss=loss["cpLoss"],
            mate_event=loss["mateEvent"],
            pv_gap_win12=None,
            is_real_sacrifice=False,
            played_cp_mover=loss["playedCpMover"],
            config=config,
        )
        assert cls == "best" and forced is False, f"cls={cls}, forced={forced}"

    def test_lost_mate_to_position_miss() -> None:
        eval_before = {
            "cpWhite": None,
            "mateWhite": 15,
            "bestMove": "h5h7",
            "bestScoreCpWhite": 10000,
            "playedMoveUci": "e4e5",
            "playedMoveScoreCpWhite": 1040,
            "playedMoveMateWhite": None,
            "playedMoveEvalMethod": "multipv2",
        }
        eval_after = {"isTerminal": False, "cpWhite": 1040, "mateWhite": None}
        loss = ap.compute_move_win_and_cp_loss_v4(
            eval_before, eval_after, True, "e4e5", played_san="e5", config=config
        )
        assert loss["mateEvent"] == "lost_mate_to_position", f"mateEvent={loss['mateEvent']}"
        assert loss["cpLoss"] <= 1000, f"cpLoss leaked past 1000: {loss['cpLoss']}"
        cls, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=18,
            mover_white=True,
            played_uci="e4e5",
            played_san="e5",
            best_move_uci="h5h7",
            win_before=loss["winBefore"],
            win_loss=loss["winLoss"],
            cp_loss=loss["cpLoss"],
            mate_event=loss["mateEvent"],
            pv_gap_win12=1.2,
            is_real_sacrifice=False,
            played_cp_mover=loss["playedCpMover"],
            config=config,
        )
        assert cls == "miss", f"Expected miss, got {cls}"
        caps = ap.compute_calibrated_move_accuracy(
            loss["winLoss"], loss["cpLoss"], loss["bestCpMover"], loss["mateEvent"], config
        )
        assert caps < 85.0, f"Expected CAPS < 85, got {caps}"

    def test_allowed_mate_blunder_and_mistake() -> None:
        cls_high, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=20,
            mover_white=True,
            played_uci="a2a3",
            played_san="a3",
            best_move_uci="g2g3",
            win_before=65.0,
            win_loss=65.0,
            cp_loss=1000,
            mate_event="allowed_mate",
            pv_gap_win12=None,
            is_real_sacrifice=False,
            played_cp_mover=-1000,
            config=config,
        )
        assert cls_high == "blunder", f"Expected blunder at winBefore=65, got {cls_high}"

        cls_low, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=20,
            mover_white=True,
            played_uci="a2a3",
            played_san="a3",
            best_move_uci="g2g3",
            win_before=10.0,
            win_loss=10.0,
            cp_loss=500,
            mate_event="allowed_mate",
            pv_gap_win12=None,
            is_real_sacrifice=False,
            played_cp_mover=-1000,
            config=config,
        )
        assert cls_low == "mistake", f"Expected mistake at winBefore=10, got {cls_low}"

    def test_delayed_mate_inaccuracy() -> None:
        eval_before = {
            "cpWhite": None,
            "mateWhite": 4,
            "bestMove": "d1h5",
            "bestScoreCpWhite": 10000,
            "playedMoveUci": "a1a2",
            "playedMoveScoreCpWhite": 10000,
            "playedMoveMateWhite": 10,
            "playedMoveEvalMethod": "multipv2",
        }
        eval_after = {"isTerminal": False, "cpWhite": None, "mateWhite": 10}
        loss = ap.compute_move_win_and_cp_loss_v4(
            eval_before, eval_after, True, "a1a2", played_san="Ra2", config=config
        )
        assert loss["mateEvent"] == "delayed_mate", f"Expected delayed_mate, got {loss['mateEvent']}"
        cls, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=15,
            mover_white=True,
            played_uci="a1a2",
            played_san="Ra2",
            best_move_uci="d1h5",
            win_before=loss["winBefore"],
            win_loss=loss["winLoss"],
            cp_loss=loss["cpLoss"],
            mate_event=loss["mateEvent"],
            pv_gap_win12=0.0,
            is_real_sacrifice=False,
            played_cp_mover=loss["playedCpMover"],
            config=config,
        )
        assert cls == "inaccuracy", f"Expected inaccuracy, got {cls}"

    def test_receiving_mate_no_false_mate_threat_or_back_rank() -> None:
        board = chess.Board("6k1/5ppp/8/8/8/8/5PPP/3R2K1 b - - 0 1")
        mv = chess.Move.from_uci("g8f8")  # Black defends passively while White has forced mate
        move_tags, _, _ = ap.detect_move_and_refutation_tactics(
            board_before=board,
            played_mv=mv,
            pos_before={"isTerminal": False, "mateWhite": 10, "winPercentWhite": 100.0},
            pos_after={"isTerminal": False, "mateWhite": 9, "winPercentWhite": 100.0},
            is_critical_or_error=False,
            config=config,
        )
        assert "mateThreat" not in move_tags, f"Receiver wrongly got mateThreat: {move_tags}"
        assert "backRankMate" not in move_tags, f"Receiver wrongly got backRankMate: {move_tags}"
        ok, bad = ap.check_mate_threat_polarity([
            {"ply": 1, "color": "b", "mateAfterWhite": 9, "moveTactics": move_tags}
        ])
        assert ok and not bad, f"Polarity check failed: {bad}"
        ok_bad, bad_list = ap.check_mate_threat_polarity([
            {"ply": 2, "color": "b", "mateAfterWhite": 9, "moveTactics": ["mateThreat"]}
        ])
        assert (not ok_bad) and bad_list == [2], f"Polarity detector missed bad ply: {ok_bad}, {bad_list}"

    def test_non_best_1cp_drop_is_excellent() -> None:
        cls, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=20,
            mover_white=True,
            played_uci="d2d4",
            played_san="d4",
            best_move_uci="e2e4",
            win_before=52.0,
            win_loss=0.1,
            cp_loss=1,
            mate_event=None,
            pv_gap_win12=0.1,
            is_real_sacrifice=False,
            played_cp_mover=20,
            config=config,
        )
        assert cls == "excellent", f"Expected excellent for non-best 1cp drop, got {cls}"

    def test_forced_single_legal_move() -> None:
        cls, _, forced = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=1,
            mover_white=True,
            played_uci="g1h1",
            played_san="Kh1",
            best_move_uci="g1h1",
            win_before=50.0,
            win_loss=0.0,
            cp_loss=0,
            mate_event=None,
            pv_gap_win12=25.0,
            is_real_sacrifice=True,
            played_cp_mover=200,
            config=config,
        )
        assert cls == "best" and forced is True, f"Expected forced best, got {cls}, forced={forced}"

    def test_rating_curve_delta_and_cap() -> None:
        r_good, _ = ap.compute_match_performance_rating(6.5, 96.0, None, 20, config)
        r_avg, _ = ap.compute_match_performance_rating(21.7, 84.0, None, 20, config)
        assert r_good is not None and r_avg is not None, f"Ratings None: {r_good}, {r_avg}"
        assert 1650 <= r_good <= 2050, f"High performance out of band: {r_good}"
        delta = r_good - r_avg
        assert delta >= 250, f"Expected delta >= 250, got {delta} ({r_good} vs {r_avg})"

    def test_tactics_real_fens() -> None:
        # 1. Fork: White knight jumps to c7 forking king on e8 and rook on a8
        b_fork = chess.Board("r3k3/8/8/1N6/8/8/8/4K3 w - - 0 1")
        tags_fork = ap.detect_tactics_along_pv(
            b_fork, chess.Move.from_uci("b5c7"), ["b5c7"], chess.WHITE, verify_pv=False, config=config
        )
        assert "fork" in tags_fork, f"Expected fork in {tags_fork}"

        # 2. Pin: White rook pins Black queen to Black king on e-file
        b_pin = chess.Board("4k3/8/8/4q3/8/8/8/3R2K1 w - - 0 1")
        tags_pin = ap.detect_tactics_along_pv(
            b_pin, chess.Move.from_uci("d1e1"), ["d1e1"], chess.WHITE, verify_pv=False, config=config
        )
        assert "pin" in tags_pin, f"Expected pin in {tags_pin}"

        # 3. Hanging piece: Black rook on b5 is undefended and attacked after Re5
        b_hang = chess.Board("6k1/8/8/1r6/8/8/8/4R1K1 w - - 0 1")
        tags_hang = ap.detect_tactics_along_pv(
            b_hang, chess.Move.from_uci("e1e5"), ["e1e5"], chess.WHITE, verify_pv=False, config=config
        )
        assert "hangingPiece" in tags_hang, f"Expected hangingPiece in {tags_hang}"

        # 4. Strict back-rank mate: boxed Black king mated by Rd8#
        b_brm = chess.Board("6k1/5ppp/8/8/8/8/8/3R2K1 w - - 0 1")
        tags_brm = ap.detect_tactics_along_pv(
            b_brm, chess.Move.from_uci("d1d8"), ["d1d8"], chess.WHITE, verify_pv=False, config=config
        )
        assert "backRankMate" in tags_brm and "checkmatePattern" in tags_brm, f"Expected backRankMate in {tags_brm}"

        # 5. Non-back-rank king check MUST NOT trigger backRankMate (king has h7 luft)
        b_open = chess.Board("6k1/5pp1/7p/8/8/8/8/3R2K1 w - - 0 1")
        tags_open = ap.detect_tactics_along_pv(
            b_open, chess.Move.from_uci("d1d8"), ["d1d8"], chess.WHITE, verify_pv=False, config=config
        )
        assert "backRankMate" not in tags_open, f"False backRankMate with luft: {tags_open}"

    def test_v41_aggregate_uses_harmonic_and_weighted_midpoint() -> None:
        accs = [100.0, 99.0, 98.0, 32.0, 95.0, 40.0]
        plies = [1, 3, 5, 7, 9, 11]
        win_series = [50.0, 50.0, 52.0, 54.0, 30.0, 32.0, 35.0, 20.0, 22.0, 24.0, 12.0, 15.0]
        agg = ap.aggregate_accuracy(accs, plies, win_series, len(win_series) - 1, config)
        w_mean = float(agg["weightedMean"])
        r_mean = float(agg["rawMean"])
        final = float(agg["accuracy"])
        expected = round(0.65 * w_mean + 0.35 * r_mean, 1)
        assert abs(final - expected) <= 0.1, f"final={final} != 0.65*{w_mean}+0.35*{r_mean}={expected}"
        assert agg["harmonicMean"] is not None, "harmonicMean metadata should remain populated"

    def test_v41_accuracy_ordering_strict_caps_le_balanced_le_lichess() -> None:
        cases = [
            (0.0, 0, None, None),
            (2.5, 45, None, None),
            (12.0, 220, None, None),
            (1.2, 80, "lost_mate_to_position", None),
            (0.0, 0, "delayed_mate", 8),
            (22.0, 900, "allowed_mate", None),
        ]
        lic_list, bal_list, cap_list, plies = [], [], [], []
        for idx, (wl, cp, me, delay) in enumerate(cases):
            lic = ap.compute_lichess_move_accuracy(wl, config)
            cap = ap.compute_calibrated_move_accuracy(wl, cp, None, me, config, mate_delay_plies=delay)
            bal = ap.compute_balanced_move_accuracy(wl, cp, config, mate_event=me, mate_delay_plies=delay)
            assert cap <= bal <= lic, f"Move ordering broken for {(wl, cp, me)}: CAPS={cap} bal={bal} lic={lic}"
            lic_list.append(lic)
            bal_list.append(bal)
            cap_list.append(cap)
            plies.append(idx * 2 + 1)
        win_series = [50.0, 52.0, 55.0, 48.0, 42.0, 60.0, 75.0, 72.0, 68.0, 40.0, 25.0, 20.0, 15.0]
        agg_l = ap.aggregate_accuracy(lic_list, plies, win_series, len(win_series) - 1, config)
        agg_b = ap.aggregate_accuracy(bal_list, plies, win_series, len(win_series) - 1, config)
        agg_c = ap.aggregate_accuracy(cap_list, plies, win_series, len(win_series) - 1, config)
        assert float(agg_c["accuracy"]) <= float(agg_b["accuracy"]) <= float(agg_l["accuracy"]), (
            f"Aggregate ordering broken: CAPS={agg_c} bal={agg_b} lic={agg_l}"
        )
        ok, issues = ap.check_accuracy_ordering(
            {"accuracyComparison": {"calibratedAccuracy": agg_c["accuracy"], "balancedAccuracy": agg_b["accuracy"], "lichessAccuracy": agg_l["accuracy"]}},
            {"accuracyComparison": {"calibratedAccuracy": agg_c["accuracy"], "balancedAccuracy": agg_b["accuracy"], "lichessAccuracy": agg_l["accuracy"]}},
        )
        assert ok and not issues, f"check_accuracy_ordering failed: {issues}"

    def test_v41_non_best_tiny_drop_never_best() -> None:
        cls, _, forced = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=20,
            mover_white=True,
            played_uci="d2d4",
            played_san="d4",
            best_move_uci="e2e4",
            win_before=52.0,
            win_loss=0.1,
            cp_loss=3,
            mate_event=None,
            pv_gap_win12=0.1,
            is_real_sacrifice=False,
            played_cp_mover=20,
            config=config,
        )
        assert cls != "best" and forced is False, f"Non-best 0.1% drop was wrongly classified {cls}"
        assert cls == "excellent", f"Expected excellent, got {cls}"

    def test_v41_sacrifice_stripped_on_inaccuracy_9bg3() -> None:
        cleaned = ap.sanitize_move_tactics(
            ["sacrifice", "discoveredAttack", "pin", "advancedPawn"],
            classification="inaccuracy",
            cp_loss=87,
            win_loss=6.2,
            mover_white=True,
            mate_after_white=None,
            delivered_checkmate=False,
            is_critical_move=False,
            config=config,
        )
        assert "sacrifice" not in cleaned, f"9. Bg3 inaccuracy retained sacrifice: {cleaned}"
        assert len(cleaned) <= 2, f"Non-critical tag cap breached: {cleaned}"
        ok_bad, bad_plies = ap.check_tactical_tag_hygiene(
            [{"ply": 17, "san": "Bg3", "classification": "inaccuracy", "cpLoss": 87, "winLoss": 6.2, "moveTactics": ["sacrifice"]}],
            config,
        )
        assert (not ok_bad) and bad_plies == [17], f"Hygiene check missed sacrifice leak: {ok_bad}, {bad_plies}"

    def test_v41_receiver_never_gets_mate_threat_or_checkmate_pattern() -> None:
        cleaned = ap.sanitize_move_tactics(
            ["mateThreat", "checkmatePattern", "pin"],
            classification="inaccuracy",
            cp_loss=120,
            win_loss=5.0,
            mover_white=False,
            mate_after_white=10,
            delivered_checkmate=False,
            is_critical_move=False,
            config=config,
        )
        assert "mateThreat" not in cleaned, f"Receiver kept mateThreat: {cleaned}"
        assert "checkmatePattern" not in cleaned, f"Non-mate kept checkmatePattern: {cleaned}"
        ok_bad, bad_plies = ap.check_tactical_tag_hygiene(
            [{"ply": 40, "san": "Kf8", "classification": "good", "cpLoss": 0, "winLoss": 0.0, "moveTactics": ["checkmatePattern"], "isTerminalAfter": False}],
            config,
        )
        assert (not ok_bad) and bad_plies == [40], f"Hygiene check missed checkmatePattern leak: {ok_bad}, {bad_plies}"

    def test_v41_pro_metrics_clean_no_nan() -> None:
        moves = [
            {
                "ply": 1, "moveNumber": 1, "color": "w", "san": "e4", "bestMoveSan": "e4",
                "classification": "best", "isBook": False, "forced": False, "cpLoss": 0,
                "winLoss": 0.0, "lichessMoveAccuracy": 100.0, "bestCpMover": 30, "playedCpMover": 30,
                "pvGapCp12": 10, "pvGapWin12": 1.0, "engineChoiceRank": 1, "mateEvent": None,
                "moveTactics": [], "refutationTactics": [], "practicalErrorCost": 0.0,
            },
            {
                "ply": 2, "moveNumber": 1, "color": "b", "san": "g5", "bestMoveSan": "e5",
                "classification": "blunder", "isBook": False, "forced": False, "cpLoss": 250,
                "winLoss": 18.0, "lichessMoveAccuracy": 48.0, "bestCpMover": -30, "playedCpMover": -280,
                "pvGapCp12": 180, "pvGapWin12": 16.0, "engineChoiceRank": 4, "mateEvent": None,
                "moveTactics": [], "refutationTactics": ["hangingPiece"], "practicalErrorCost": 56.0,
            },
            {
                "ply": 3, "moveNumber": 2, "color": "w", "san": "Qh5", "bestMoveSan": "Qh5",
                "classification": "great", "isBook": False, "forced": False, "cpLoss": 0,
                "winLoss": 0.0, "lichessMoveAccuracy": 100.0, "bestCpMover": 320, "playedCpMover": 320,
                "pvGapCp12": 200, "pvGapWin12": 18.0, "engineChoiceRank": 1, "mateEvent": None,
                "moveTactics": [], "refutationTactics": [], "practicalErrorCost": 0.0,
            },
            {
                "ply": 4, "moveNumber": 2, "color": "b", "san": "f6", "bestMoveSan": "e6",
                "classification": "mistake", "isBook": False, "forced": False, "cpLoss": 140,
                "winLoss": 12.0, "lichessMoveAccuracy": 60.0, "bestCpMover": -250, "playedCpMover": -390,
                "pvGapCp12": 160, "pvGapWin12": 15.0, "engineChoiceRank": 3, "mateEvent": None,
                "moveTactics": [], "refutationTactics": [], "practicalErrorCost": 28.0,
            },
            {
                "ply": 5, "moveNumber": 3, "color": "w", "san": "Qd1", "bestMoveSan": "Qf7",
                "classification": "blunder", "isBook": False, "forced": False, "cpLoss": 300,
                "winLoss": 25.0, "lichessMoveAccuracy": 36.0, "bestCpMover": 390, "playedCpMover": 90,
                "pvGapCp12": 250, "pvGapWin12": 22.0, "engineChoiceRank": 4, "mateEvent": None,
                "moveTactics": [], "refutationTactics": [], "practicalErrorCost": 75.0,
            },
        ]
        win_series = [50.0, 53.0, 75.0, 78.0, 88.0, 60.0]
        pm_w = ap.compute_pro_metrics_for_side("w", moves, win_series, 5, config)
        pm_b = ap.compute_pro_metrics_for_side("b", moves, win_series, 5, config)
        for key in ("criticalAccuracy", "conversionEfficiency", "punishRate", "defensiveResilience", "practicalErrorCost"):
            assert key in pm_w and key in pm_b, f"Missing proMetrics key: {key}"

        def _check_no_nan(obj: object) -> None:
            if isinstance(obj, float):
                assert not math.isnan(obj) and not math.isinf(obj), f"Bad float: {obj}"
            elif isinstance(obj, dict):
                for v in obj.values():
                    _check_no_nan(v)
            elif isinstance(obj, list):
                for item in obj:
                    _check_no_nan(item)

        _check_no_nan(pm_w)
        _check_no_nan(pm_b)
        assert pm_w["criticalAccuracy"]["insufficientSample"] is False
        assert pm_w["conversionEfficiency"]["moveCount"] == 2
        assert pm_w["punishRate"]["opportunities"] == 2
        assert pm_b["defensiveResilience"]["moveCount"] == 1
        assert pm_w["practicalErrorCost"]["total"] > 0.0

    def test_v43_node_budget_and_elapsed_only_throttle() -> None:
        eng = config["engine"]
        assert eng["pass1Nodes"] == 750000 and eng["pass1MultiPV"] == 2 and eng["pass1SafetyTimeLimit"] == 4.5
        assert eng["pass2Nodes"] == 2000000 and eng["pass2MultiPV"] == 3 and eng["pass2SafetyTimeLimit"] == 8.5
        assert eng["rootNodesPass1"] == 400000 and eng["rootNodesPass2"] == 800000
        assert eng["maxCriticalMoves"] == 34 and eng["hashMB"] == 256
        assert eng["threatNodes"] == 150000 and eng["threatSafetyTimeLimit"] == 1.5
        # Low NPS at elapsed=35s MUST NOT throttle in v4.3
        th_fast, rs_fast, mode_fast = ap.evaluate_elapsed_throttle(35.0, 140.0, 185.0)
        assert (th_fast is False) and (rs_fast is None) and (mode_fast == "full")
        # Elapsed 150s throttles Pass-2 only
        th_soft, rs_soft, mode_soft = ap.evaluate_elapsed_throttle(150.0, 140.0, 185.0)
        assert th_soft is True and "140" in (rs_soft or "") and mode_soft == "skip_low_pass2"
        # Elapsed 190s lowers Pass-1 nodes to 500k
        th_hard, rs_hard, mode_hard = ap.evaluate_elapsed_throttle(190.0, 140.0, 185.0)
        assert th_hard is True and "185" in (rs_hard or "") and mode_hard == "lower_pass1_nodes"
        st_ok, _, _ = ap.check_runtime_budget_sanity(
            92000, True, "elapsed>140s", cloud_eval_stats={"queries": 4, "hits": 3}
        )
        st_warn, _, _ = ap.check_runtime_budget_sanity(210000, False, None)
        assert st_ok == "pass" and st_warn == "warn"
        det_ok, _, _ = ap.check_determinism_budget_sanity(True, None, 720000, 750000, 2000000)
        det_bad, _, _ = ap.check_determinism_budget_sanity(True, "nps<2000000", 720000, 750000, 2000000)
        assert det_ok == "pass" and det_bad == "fail"

    def test_v42_missed_opponent_mistake_is_miss() -> None:
        cls, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=22,
            mover_white=True,
            played_uci="a2a3",
            played_san="a3",
            best_move_uci="d1h5",
            win_before=65.0,
            win_loss=15.0,
            cp_loss=180,
            mate_event=None,
            pv_gap_win12=14.0,
            is_real_sacrifice=False,
            played_cp_mover=90,
            config=config,
            prev_opp_win_loss=22.0,
            prev_opp_cp_loss=240,
            win_after=50.0,
        )
        assert cls == "miss", f"Expected miss for unpunished opponent mistake, got {cls}"

    def test_v42_13_ooo_cp295_wl138_is_mistake_not_blunder() -> None:
        cls, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=26,
            mover_white=True,
            played_uci="e1c1",
            played_san="O-O-O",
            best_move_uci="e2e4",
            win_before=75.0,
            win_loss=13.8,
            cp_loss=295,
            mate_event=None,
            pv_gap_win12=10.0,
            is_real_sacrifice=False,
            played_cp_mover=150,
            config=config,
            prev_opp_win_loss=2.0,
            prev_opp_cp_loss=20,
            win_after=61.2,
        )
        assert cls == "mistake", f"13. O-O-O must be mistake (never blunder from cpLoss alone), got {cls}"

    def test_v42_blown_winning_position_is_miss() -> None:
        cls, _, _ = ap.classify_move_v4(
            is_book=False,
            legal_moves_count=20,
            mover_white=True,
            played_uci="g2g4",
            played_san="g4",
            best_move_uci="d1d8",
            win_before=60.0,
            win_loss=15.0,
            cp_loss=140,
            mate_event=None,
            pv_gap_win12=20.0,
            is_real_sacrifice=False,
            played_cp_mover=0,
            config=config,
            win_after=45.0,
        )
        assert cls == "miss", f"Blown winning position must be miss, got {cls}"

    def test_v42_match_performance_rating_bands() -> None:
        bands = [
            ("low_50", (125.0, 50.0, None, 30, 4, 2, 1), 360, 480),
            ("low_55", (105.0, 55.0, None, 30, 3, 2, 1), 440, 540),
            ("mid_70", (60.0, 70.0, None, 30, 1, 2, 1), 820, 1000),
            ("good_85", (25.0, 85.0, None, 30, 0, 1, 0), 1280, 1480),
            ("high_96", (6.5, 96.0, None, 30, 0, 0, 0), 1650, 2050),
        ]
        prev_r = 0
        for label, args, lo, hi in bands:
            acpl, caps, opp, n, b, mt, ms = args
            r, note = ap.compute_match_performance_rating(acpl, caps, opp, n, config, b, mt, ms)
            assert r is not None and lo <= r <= hi, f"{label}: got {r}, expected {lo}-{hi}"
            assert r > prev_r, f"Non-monotonic rating at {label}: {r} <= {prev_r}"
            prev_r = r
            assert "FIDE" in note
        rc_ok, _, _ = ap.check_rating_calibration_sanity(
            {"matchPerformanceRating": 420, "acpl": 120.0, "calibratedAccuracy": 52.0},
            {"matchPerformanceRating": 1850, "acpl": 7.0, "calibratedAccuracy": 95.0},
        )
        rc_warn, _, _ = ap.check_rating_calibration_sanity(
            {"matchPerformanceRating": 1250, "acpl": 110.0, "calibratedAccuracy": 52.0},
            {"matchPerformanceRating": 1850, "acpl": 7.0, "calibratedAccuracy": 95.0},
        )
        assert rc_ok == "pass" and rc_warn == "warn"

    def test_v42_opening_translation_caro_kann_breyer() -> None:
        ar = ap.translate_opening_name("Caro-Kann Defense: Breyer Variation", config)
        assert ar == "دفاع كارو-كان: تفريع براير", f"Unexpected translation: {ar}"
        for eng, must_not_have in [
            ("Sicilian Defense: Najdorf Variation", ["Defense", "Variation", "Najdorf", "Sicilian"]),
            ("French Defense: Advance Variation", ["Defense", "Variation", "Advance", "French"]),
            ("Ruy Lopez: Berlin Defense", ["Defense", "Berlin"]),
        ]:
            tr = ap.translate_opening_name(eng, config)
            for leftover in must_not_have:
                assert leftover.lower() not in tr.lower(), f"Leftover '{leftover}' in '{tr}' from '{eng}'"

    def test_v42_match_summary_verdict_ar() -> None:
        # Even when loser has HIGHER CAPS, Result header MUST dictate outcome strictly
        msg_w = ap.build_match_summary_verdict_ar(
            {"calibratedAccuracy": 50.8, "counts": {"blunder": 3, "miss": 1, "mistake": 2}},
            {"calibratedAccuracy": 55.4, "counts": {"blunder": 5, "miss": 2, "mistake": 3}},
            "1-0",
        )
        assert "فاز الأبيض" in msg_w and "50.8%" in msg_w and "55.4%" in msg_w and "الأخطاء الفادحة" in msg_w
        msg_d = ap.build_match_summary_verdict_ar(
            {"calibratedAccuracy": 82.0, "counts": {}},
            {"calibratedAccuracy": 84.0, "counts": {}},
            "1/2-1/2",
        )
        assert "بالتعادل" in msg_d
        msg_u = ap.build_match_summary_verdict_ar(
            {"calibratedAccuracy": 70.0, "counts": {"blunder": 1}},
            {"calibratedAccuracy": 68.0, "counts": {"miss": 2}},
            "*",
        )
        assert "خلاصة الأداء" in msg_u

    def test_v43_lichess_cloud_eval_safety() -> None:
        b = chess.Board()
        mv_e4 = chess.Move.from_uci("e2e4")
        mv_a3 = chess.Move.from_uci("a2a3")
        # 1. Valid hit (depth >= 24, playedMove present, White polarity preserved)
        def fake_ok(_url: str, _t: float):
            return 200, {
                "depth": 32,
                "knodes": 120000,
                "pvs": [
                    {"moves": "e2e4 e7e5 g1f3", "cp": 28},
                    {"moves": "d2d4 d7d5 c2c4", "cp": 24},
                ],
            }
        pos, status = ap.query_lichess_cloud_eval(b, 0, mv_e4, "SF", config, fetch_fn=fake_ok)
        assert status == "hit" and pos is not None
        assert pos["source"] == "lichess-cloud-eval" and pos["cpWhite"] == 28 and pos["playedMoveEvalMethod"] == "best_move"
        # 2. playedMove NOT in top 5 -> fallback to Stockfish (rejected_missing_played)
        _, st_miss = ap.query_lichess_cloud_eval(b, 0, mv_a3, "SF", config, fetch_fn=fake_ok)
        assert st_miss == "rejected_missing_played"
        # 3. Low depth rejected
        _, st_low = ap.query_lichess_cloud_eval(
            b, 0, mv_e4, "SF", config, fetch_fn=lambda _u, _t: (200, {"depth": 18, "pvs": [{"moves": "e2e4", "cp": 20}]})
        )
        assert st_low == "rejected_low_depth"
        # 4. Illegal move rejected
        _, st_ill = ap.query_lichess_cloud_eval(
            b, 0, mv_e4, "SF", config, fetch_fn=lambda _u, _t: (200, {"depth": 30, "pvs": [{"moves": "e2e5", "cp": 20}]})
        )
        assert st_ill == "rejected_illegal"
        # 5. Rate limit 429 cleanly reported
        _, st_429 = ap.query_lichess_cloud_eval(b, 0, mv_e4, "SF", config, fetch_fn=lambda _u, _t: (429, None))
        assert st_429 == "rate_limited"

    def test_v43_flat_rules_catastrophic_blunder_and_missed_mate() -> None:
        # winLoss=36, winAfter=20 after opp mistake MUST be blunder (never miss)
        cls_cat, _, _, code_cat = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="a2a3", played_san="a3", best_move_uci="d1h5",
            win_before=56.0, win_loss=36.0, cp_loss=420, mate_event=None,
            pv_gap_win12=22.0, is_real_sacrifice=False, played_cp_mover=-220,
            config=config, prev_opp_win_loss=20.0, prev_opp_cp_loss=250, win_after=20.0,
        )
        assert cls_cat == "blunder" and code_cat == "miss_vs_blunder", f"Got {cls_cat}/{code_cat}"

        # winLoss=15 after opp mistake MUST be miss
        cls_m, _, _, code_m = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="a2a3", played_san="a3", best_move_uci="d1h5",
            win_before=65.0, win_loss=15.0, cp_loss=180, mate_event=None,
            pv_gap_win12=14.0, is_real_sacrifice=False, played_cp_mover=90,
            config=config, prev_opp_win_loss=20.0, prev_opp_cp_loss=240, win_after=50.0,
        )
        assert cls_m == "miss" and code_m == "miss_vs_blunder", f"Got {cls_m}/{code_m}"

        # missed_mate -> blunder
        cls_mm, _, _, code_mm = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="a2a3", played_san="a3", best_move_uci="h5h7",
            win_before=100.0, win_loss=45.0, cp_loss=900, mate_event="missed_mate",
            pv_gap_win12=40.0, is_real_sacrifice=False, played_cp_mover=30,
            config=config, win_after=55.0,
        )
        assert cls_mm == "blunder" and code_mm == "mate_events", f"Got {cls_mm}/{code_mm}"

    def test_v43_strict_miss_consistency_and_check_24() -> None:
        sample_moves = [
            {
                "ply": 1, "color": "w", "uci": "e2e4", "bestMoveUci": "e2e4", "san": "e4",
                "classification": "best", "classificationRuleCode": "best_match",
                "isBook": False, "forced": False, "winBefore": 52.0, "winAfter": 52.0,
                "winLoss": 0.0, "cpLoss": 0, "mateEvent": None, "pvGapWin12": 2.0,
            },
            {
                "ply": 2, "color": "b", "uci": "g7g5", "bestMoveUci": "e7e5", "san": "g5",
                "classification": "blunder", "classificationRuleCode": "blunder_winloss",
                "isBook": False, "forced": False, "winBefore": 48.0, "winAfter": 26.0,
                "winLoss": 22.0, "cpLoss": 260, "mateEvent": None, "pvGapWin12": 18.0,
            },
            {
                "ply": 3, "color": "w", "uci": "a2a3", "bestMoveUci": "d1h5", "san": "a3",
                "classification": "miss", "classificationRuleCode": "miss_vs_blunder",
                "isBook": False, "forced": False, "winBefore": 74.0, "winAfter": 58.0,
                "winLoss": 16.0, "cpLoss": 190, "mateEvent": None, "pvGapWin12": 16.0,
            },
        ]
        sc_w = ap.compute_strict_comparison_counts(sample_moves, "w", config)
        sc_b = ap.compute_strict_comparison_counts(sample_moves, "b", config)
        assert sc_w["miss"] == 1, f"Expected real strict miss=1, got {sc_w}"
        st_ok, _, _, bad = ap.check_classification_invariants(
            sample_moves, {"white": sc_w, "black": sc_b}, config
        )
        assert st_ok == "pass" and not bad, f"Check 24 failed unexpectedly: {st_ok} {bad}"
        # Deliberate violation: miss with catastrophic collapse (winLoss=36, winAfter=20)
        bad_moves = [dict(sample_moves[2], winLoss=36.0, winAfter=20.0)]
        st_fail, _, _, bad_plies = ap.check_classification_invariants(bad_moves, None, config)
        assert st_fail == "fail" and bad_plies == [3]

    def test_v43_tablebase_unit_and_safe_live_kqk() -> None:
        # Unit check: flip_tb_category polarity
        assert ap.flip_tb_category("win") == "loss"
        assert ap.flip_tb_category("loss") == "win"
        assert ap.flip_tb_category("draw") == "draw"
        # Unit check: tablebase blunder detection on KQK position losing forced win
        b_kqk = chess.Board("8/8/8/8/4k3/8/3Q4/4K3 w - - 0 1")
        tb_win = {"category": "win", "categoryWhite": "win", "dtm": 19, "dtmWhite": 19, "bestMove": "d2e2"}
        tb_draw = {"category": "draw", "categoryWhite": "draw", "dtm": 0, "dtmWhite": 0, "bestMove": None}
        m_tags, _, _ = ap.detect_move_and_refutation_tactics(
            board_before=b_kqk,
            played_mv=chess.Move.from_uci("d2d3"),
            pos_before={"isTerminal": False, "tablebase": tb_win, "winPercentWhite": 100.0},
            pos_after={"isTerminal": False, "tablebase": tb_draw, "winPercentWhite": 50.0},
            is_critical_or_error=True,
            config=config,
        )
        assert "tablebaseBlunder" in m_tags, f"Expected tablebaseBlunder, got {m_tags}"
        # Safe live probe (skipped cleanly if CI has no internet)
        tb_live, live_st = ap.lookup_tablebase(b_kqk, timeout_sec=2.0)
        if live_st == "hit" and isinstance(tb_live, dict):
            assert tb_live.get("category") == "win", f"Unexpected live KQK TB: {tb_live}"

    def test_v43_rev404_benchmark_suite_integrity() -> None:
        import io as _io
        import os as _os
        import chess.pgn as _pgn
        import benchmark_runner as br  # type: ignore

        assert br.SCRIPT_REV == ap.SCRIPT_REV == 421, f"benchmark_runner SCRIPT_REV mismatch: {br.SCRIPT_REV}"
        assert br.SCHEMA_VERSION == ap.SCHEMA_VERSION == "4.4", f"benchmark_runner SCHEMA_VERSION mismatch: {br.SCHEMA_VERSION}"
        assert len(br.BENCHMARK_GAMES) == 8, f"Expected 8 benchmark games, got {len(br.BENCHMARK_GAMES)}"
        assert len(br.EXPANDED_BENCHMARK_GAMES) == 30, f"Expected 30 expanded games, got {len(br.EXPANDED_BENCHMARK_GAMES)}"
        assert br.scaled_runtime_budget_sec(271) == 245.0
        assert len(br.MICRO_FENS) == 5, f"Expected 5 microFens, got {len(br.MICRO_FENS)}"

        # Validate all 8 PGNs parse and every move is legal via python-chess
        for spec in br.BENCHMARK_GAMES:
            game = _pgn.read_game(_io.StringIO(spec["pgn"]))
            assert game is not None, f"Failed to parse PGN: {spec['id']}"
            assert game.headers.get("Result") == spec["expectedResult"], (
                f"Result mismatch in {spec['id']}: {game.headers.get('Result')} vs {spec['expectedResult']}"
            )
            board = game.board()
            moves = list(game.mainline_moves())
            assert len(moves) == spec["expectedPlies"], (
                f"Ply count mismatch in {spec['id']}: {len(moves)} vs {spec['expectedPlies']}"
            )
            for mv in moves:
                assert mv in board.legal_moves, f"Illegal move {mv} in {spec['id']}"
                board.push(mv)

        # Validate all 5 microFens are legal
        for mf in br.MICRO_FENS:
            b = chess.Board(mf["fen"])
            assert b.is_valid(), f"Invalid microFen: {mf['id']}"
            if mf["id"] == "stalemate":
                assert b.is_stalemate(), "stalemate microFen is not stalemate"
            elif mf["id"] == "kbk_draw":
                assert b.is_insufficient_material(), "kbk_draw is not insufficient material"
            elif mf["id"] == "forced_only_move":
                leg = [m.uci() for m in b.legal_moves]
                assert leg == [mf["expectedOnlyUci"]], f"forced_only_move unexpected legal moves: {leg}"

        # Validate BENCHMARK_MODE disables cloud-eval & network tablebase flags
        old_bm = _os.environ.get("BENCHMARK_MODE")
        try:
            _os.environ["BENCHMARK_MODE"] = "1"
            assert ap._env_flag_enabled("BENCHMARK_MODE") is True
        finally:
            if old_bm is None:
                _os.environ.pop("BENCHMARK_MODE", None)
            else:
                _os.environ["BENCHMARK_MODE"] = old_bm

        # Validate crossGameAssertions produces clean no-NaN JSON
        sample_entries = [
            {
                "id": "sample_ok",
                "expectedResult": "1-0",
                "pgnResult": "1-0",
                "engineMeta": {
                    "cloudEvalStats": {"queries": 0, "hits": 0},
                    "tablebaseStats": {"hits": 0, "eligiblePositions": 0},
                },
                "report": {
                    "white": {"calibratedAccuracy": 88.0, "balancedAccuracy": 90.0, "lichessAccuracy": 92.0},
                    "black": {"calibratedAccuracy": 80.0, "balancedAccuracy": 82.0, "lichessAccuracy": 85.0},
                    "audit": {
                        "checks": [
                            {"id": "single_tree_match", "status": "pass"},
                            {"id": "tactical_tag_hygiene", "status": "pass"},
                            {"id": "mate_threat_polarity", "status": "pass"},
                        ]
                    },
                },
            }
        ]
        ca = br.compute_cross_game_assertions(sample_entries)
        assert ca["allPassed"] is True, f"crossGameAssertions failed: {ca}"
        json.dumps(ca, allow_nan=False)
        br._assert_no_nan(ca)

    def test_v44_rev405_crash_guards_and_parallel_aggregate() -> None:
        import tempfile as _tempfile
        import benchmark_runner as br  # type: ignore

        class _NeverCallEngine:
            id = {"name": "MockNever"}
            def analyse(self, *_args, **_kwargs):
                raise AssertionError("Engine must NEVER be called on terminal/stalemate positions!")

        # 1. Stalemate (0 legal moves) returns local-terminal depth=0 without touching engine
        stalemate_board = chess.Board("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1")
        pos_sm, tb_sm = ap.analyse_position(
            engine=_NeverCallEngine(),  # type: ignore
            board=stalemate_board,
            index=0,
            depth=None,
            multipv=3,
            time_limit_sec=2.0,
            engine_name="MockNever",
            config=config,
            nodes_limit=50000,
            no_tablebase=True,
        )
        assert tb_sm is None
        assert pos_sm["source"] == "local-terminal"
        assert pos_sm["depth"] == 0
        assert pos_sm["isTerminal"] is True and pos_sm["terminalType"] == "stalemate"

        # 2. forced_only_move clamps requested multipv=3 strictly to effective_multipv=1
        seen_multipv: List[int] = []
        class _SpyMultipvEngine:
            id = {"name": "MockSpy"}
            def analyse(self, _board, _limit, multipv=1):
                seen_multipv.append(int(multipv))
                return [
                    {
                        "score": chess.engine.PovScore(chess.engine.Cp(120), chess.WHITE),
                        "depth": 12,
                        "nodes": 1000,
                        "nps": 50000,
                        "pv": [chess.Move.from_uci("d1e1")],
                        "multipv": 1,
                    }
                ]

        forced_board = chess.Board("6k1/5ppp/8/8/8/8/5PPP/3Rr1K1 w - - 0 1")
        pos_f, _ = ap.analyse_position(
            engine=_SpyMultipvEngine(),  # type: ignore
            board=forced_board,
            index=0,
            depth=None,
            multipv=3,
            time_limit_sec=2.0,
            engine_name="MockSpy",
            config=config,
            nodes_limit=50000,
            no_tablebase=True,
        )
        assert seen_multipv == [1], f"Expected clamped multipv=[1], got {seen_multipv}"
        assert pos_f.get("effectiveMultiPV") == 1

        # 3. BENCHMARK_PHASE=aggregate with 1 missing game still outputs valid no-NaN JSON
        with _tempfile.TemporaryDirectory() as tmp_dir:
            parts = Path(tmp_dir)
            dropped_id = br.BENCHMARK_GAMES[-1]["id"]
            for spec in br.BENCHMARK_GAMES[:-1]:
                part_payload = {
                    "engineName": "MockStockfish",
                    "games": [
                        {
                            "id": spec["id"],
                            "titleAr": spec["titleAr"],
                            "expectedResult": spec["expectedResult"],
                            "pgnResult": spec["expectedResult"],
                            "durationMs": 1200,
                            "engineMeta": {
                                "cloudEvalStats": {"queries": 0, "hits": 0},
                                "tablebaseStats": {"hits": 0, "eligiblePositions": 0},
                            },
                            "expectationFlags": {"gameId": spec["id"], "allPassed": True, "flags": []},
                            "fullReport": {
                                "white": {"calibratedAccuracy": 85.0, "balancedAccuracy": 87.0, "lichessAccuracy": 90.0},
                                "black": {"calibratedAccuracy": 80.0, "balancedAccuracy": 82.0, "lichessAccuracy": 85.0},
                                "audit": {"checks": []},
                            },
                        }
                    ],
                }
                (parts / f"game_{spec['id']}.json").write_text(
                    json.dumps(part_payload, ensure_ascii=False, allow_nan=False),
                    encoding="utf-8",
                )
            micro_payload = {
                "engineName": "MockStockfish",
                "microFens": [
                    {"id": "stalemate", "passed": True, "isTerminal": True, "terminalType": "stalemate"}
                ],
            }
            (parts / "micro_fens.json").write_text(
                json.dumps(micro_payload, ensure_ascii=False, allow_nan=False),
                encoding="utf-8",
            )
            agg = br.aggregate_benchmark_parts(parts_dir=parts, job_id="bench_agg_test")
            assert agg["gamesCount"] == 7, f"Expected 7 games, got {agg['gamesCount']}"
            assert agg["missingGameIds"] == [dropped_id], f"Unexpected missingGameIds: {agg.get('missingGameIds')}"
            assert agg["partialFailure"] is True
            assert len(agg["microFens"]) == 1
            assert agg["schemaVersion"] == "4.4" and agg["scriptRev"] == ap.SCRIPT_REV
            json.dumps(agg, allow_nan=False)
            br._assert_no_nan(agg)

        # 4. Ensure benchmark_runner.py uses env vars only (zero argparse / --mode / --job-id / INPUT_PGN)
        runner_src = (SCRIPT_DIR / "benchmark_runner.py").read_text(encoding="utf-8")
        for forbidden in ("argparse", "--job-id", "INPUT_PGN", "--mode"):
            assert forbidden not in runner_src, f"Forbidden token '{forbidden}' in benchmark_runner.py"

    def test_v44_rev406_classification_caps_and_threefold() -> None:
        import benchmark_runner as br  # type: ignore

        # 1. Routine recapture on same square must be best (best_recapture), NEVER great
        cls_rc, _, _, code_rc = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="b2c3", played_san="bxc3", best_move_uci="b2c3",
            win_before=55.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=25.0, is_real_sacrifice=False, played_cp_mover=40,
            config=config, win_after=55.0,
            prev_move_to_square="c3", prev_move_captured="n",
            piece_moved="p", is_capture=True, played_to_square="c3", pv_gap_cp=260,
        )
        assert cls_rc == "best" and code_rc == "best_recapture", f"Recapture wrongly got {cls_rc}/{code_rc}"

        # 2. Quiet king shuffle with moderate gap (<18% win, <200cp) must stay best, NOT great
        cls_ks, _, _, code_ks = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=10, mover_white=False,
            played_uci="g7g6", played_san="Kg6", best_move_uci="g7g6",
            win_before=52.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=11.5, is_real_sacrifice=False, played_cp_mover=15,
            config=config, win_after=52.0,
            piece_moved="k", is_capture=False, played_to_square="g6", pv_gap_cp=110,
        )
        assert cls_ks == "best" and code_ks == "best_engine", f"King shuffle wrongly got {cls_ks}/{code_ks}"

        # 3. Genuine unique move gets great with strict win% only_move(+XX%w vs <altMove>) code
        cls_gr, _, _, code_gr = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="e1e7", played_san="Rxe7", best_move_uci="e1e7",
            win_before=75.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=16.0, is_real_sacrifice=False, played_cp_mover=220,
            config=config, win_after=75.0,
            piece_moved="r", is_capture=True, played_to_square="e7", pv_gap_cp=190,
            runner_up_san="Qe2",
        )
        assert cls_gr == "great" and code_gr == "only_move(+16%w vs Qe2)", f"Expected great/only_move(+16%w vs Qe2), got {cls_gr}/{code_gr}"

        # 3b. Blunder-punish capture (55...Rxf2 right after 55.Rf2 blunder) gets best/best_punish_capture, NOT great
        cls_bp, _, _, code_bp = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=False,
            played_uci="f5f2", played_san="Rxf2", best_move_uci="f5f2",
            win_before=88.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=35.0, is_real_sacrifice=False, played_cp_mover=600,
            config=config, win_after=88.0,
            prev_opp_win_loss=40.1, prev_opp_cp_loss=629, prev_opp_classification="blunder",
            prev_move_to_square="f2", prev_move_captured=None,
            piece_moved="r", is_capture=True, played_to_square="f2", pv_gap_cp=420,
            runner_up_san="Ke6",
        )
        assert cls_bp == "best" and code_bp == "best_punish_capture", f"Expected best/best_punish_capture, got {cls_bp}/{code_bp}"

        # 3c. Already overwhelmingly won position (winProb(#1)>=92% AND winProb(#2)>=75%) must NOT be great
        cls_aw, _, _, code_aw = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=15, mover_white=True,
            played_uci="f6g6", played_san="Kg6", best_move_uci="f6g6",
            win_before=95.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=15.0, is_real_sacrifice=False, played_cp_mover=700,
            config=config, win_after=95.0,
            piece_moved="k", is_capture=False, played_to_square="g6", pv_gap_cp=280,
            runner_up_san="Kh6",
        )
        assert cls_aw == "best" and code_aw == "best_engine", f"Already-won move wrongly got {cls_aw}/{code_aw}"

        # 4. Verified sacrifice gets brilliant with specific sacrifice(P,Np) code
        cls_br, _, _, code_br = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="d1d4", played_san="Rxd4", best_move_uci="d1d4",
            win_before=80.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=14.0, is_real_sacrifice=True, played_cp_mover=280,
            config=config, win_after=80.0,
            piece_moved="r", is_capture=True, played_to_square="d4", pv_gap_cp=170,
            sac_piece_symbol="R", sac_net_points=5,
        )
        assert cls_br == "brilliant" and code_br == "sacrifice(R,5p)", f"Expected brilliant/sacrifice(R,5p), got {cls_br}/{code_br}"

        # 4b. Canonical Mate Helper formatting (terminal # emits checkmate_terminal without M1; no M4->M4 slower_mate)
        assert ap.resolve_canonical_mate_info(1, 0, True, delivered_checkmate=True)["mateTag"] == "checkmate_terminal"
        assert ap.resolve_canonical_mate_info(6, 6, True, delivered_checkmate=False)["mateTag"] == "found_mate(M6)"
        assert ap.resolve_canonical_mate_info(None, 1, True, delivered_checkmate=False)["mateTag"] == "found_mate(M1)"
        assert ap.resolve_canonical_mate_info(None, -12, True, delivered_checkmate=False)["mateTag"] == "allowed_mate(M12)"
        assert ap.resolve_canonical_mate_info(-6, -5, True, delivered_checkmate=False)["mateTag"] == "allowed_mate(M6->M5)"
        assert ap.resolve_canonical_mate_info(-4, -5, False, delivered_checkmate=False)["mateTag"] == "slower_mate(M4->M5)"
        assert ap.resolve_canonical_mate_info(-4, -4, False, delivered_checkmate=False)["mateTag"] == "found_mate(M4)"

        # 5. Equal trade sequence (13.Be3 Bxc4 14.Qxc4 style) must NOT be flagged isRealSacrificeCandidate
        b_trade = chess.Board("r2q1rk1/pp2bppp/2n1pn2/3p4/2bP4/4PN2/PP1BBPPP/R2Q1RK1 w - - 0 11")
        # Play 11.Re1 (quiet move while bishop on e2/c4 can be traded and recaptured immediately)
        mv_re1 = chess.Move.from_uci("f1e1")
        trace = ap.compute_material_trace(b_trade, mv_re1, reply_uci="c4e2", recapture_uci="d1e2")
        assert trace is not None and trace["isRealSacrificeCandidate"] is False, f"Equal trade flagged as sac: {trace}"

        # 6. Threefold repetition detected BEFORE is_game_over()
        b_rep = chess.Board()
        for u in ("g1f3", "g8f6", "f3g1", "f6g8", "g1f3", "g8f6", "f3g1", "f6g8"):
            b_rep.push_uci(u)
        assert ap.detect_terminal_type(b_rep) == "threefold_repetition", (
            f"Expected threefold_repetition, got {ap.detect_terminal_type(b_rep)}"
        )

        # 7. Calibrated CAPS: 33 strong moves + 1 mate blunder (fritz_kramnik_2006 Black style) stays >= 70%
        accs = [95.0] * 33 + [0.0]
        plies = [2 * i + 2 for i in range(34)]
        win_series = [50.0] * 68 + [100.0]
        agg = ap.aggregate_accuracy(accs, plies, win_series, 69, config)
        assert float(agg["accuracy"]) >= 70.0, f"Single blunder crushed calibrated score: {agg}"

        # 8. _extract_key_moves_detailed never truncates late critical moves past ply 76
        synth = [
            {
                "ply": p, "moveNumber": (p + 1) // 2, "color": "w" if p % 2 else "b",
                "san": "e4", "uci": "e2e4", "classification": "best",
                "classificationRuleCode": "best_engine", "bestMoveSan": "e4",
                "winLoss": 0.0, "rawWinLoss": 0.0, "cpLoss": 0, "rawCpLoss": 0,
            }
            for p in range(1, 89)
        ]
        synth[77]["classification"] = "brilliant"
        synth[77]["san"] = "bxc4"
        km = br._extract_key_moves_detailed(synth)
        assert len(km) <= 60 and any(m["ply"] == 78 for m in km), f"Missing late critical move ply 78 in {len(km)} rows"

    def test_v44_rev408_decoupled_helpers_and_invariants() -> None:
        import benchmark_runner as br  # type: ignore

        # 1. Canonical Mate Helper
        cm = ap.resolve_canonical_mate_info(-1, 0, False, delivered_checkmate=True)
        assert cm["isTerminalCheckmate"] is True and cm["mateMoves"] == 0 and cm["mateTag"] == "checkmate_terminal"
        m1 = ap.resolve_canonical_mate_info(None, -1, False, delivered_checkmate=False)
        assert m1["isTerminalCheckmate"] is False and m1["mateMoves"] == 1 and m1["mateTag"] == "found_mate(M1)"
        sl = ap.resolve_canonical_mate_info(-4, -5, False, delivered_checkmate=False, delayed_min_delta=4)
        assert sl["mateEvent"] == "slower_mate" and sl["mateTag"] == "slower_mate(M4->M5)"

        # 35.Kg1 alignment with eval_after.mateWhite even if eval_before root score missed mate
        wl_kg1 = ap.compute_move_win_and_cp_loss_v4(
            {"score": {"cp": -1100, "mate": None}, "bestScoreCpWhite": -1100, "mateWhite": None, "playedMoveEvalMethod": "root_moves", "playedMoveScoreCpWhite": -1200, "playedMoveMateWhite": None},
            {"score": {"cp": None, "mate": -22}, "mateWhite": -22, "isTerminal": False},
            mover_white=True, played_uci="h2g1", played_san="Kg1", config=config,
        )
        assert wl_kg1["mateEvent"] == "allowed_mate" and wl_kg1["mateTag"] == "allowed_mate(M22)", wl_kg1

        # 2. Pure Sacrifice Helper: never attributes > piece value (bishop max 3p)
        b_bf8 = chess.Board("3Q4/5pkp/1p4p1/7b/7P/6P1/5P1K/4r3 b - - 0 29")
        # Even if a different piece hangs on another square, tag carries that piece symbol & value cap
        mv_check = chess.Move.from_uci("h5e8") if chess.Move.from_uci("h5e8") in b_bf8.legal_moves else next(iter(b_bf8.legal_moves))
        sac_res = ap.inspect_verified_sacrifice(b_bf8, mv_check)
        assert sac_res is not None
        assert sac_res["netLossPawns"] <= ap.PIECE_VALUES_BY_SYM.get(sac_res["piece"], 0)

        # 3. zero_loss_is_best: 0cp / 0.0%w non-PV1 move classifies as best
        cls_zl, _, _, code_zl = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="g1f3", played_san="Nf3", best_move_uci="d2d4",
            win_before=50.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=0.0, is_real_sacrifice=False, played_cp_mover=0,
            config=config, win_after=50.0,
        )
        assert cls_zl == "best" and code_zl == "best_equal_eval", f"Got {cls_zl}/{code_zl}"

        # 4. Sentinel depth filtering (>= 100)
        assert ap.is_sane_engine_depth(20) is True
        assert ap.is_sane_engine_depth(99) is True
        assert ap.is_sane_engine_depth(100) is False
        assert ap.is_sane_engine_depth(245) is False

        # 5. Cross-game anti-regression invariants catch all 4 structural faults
        bad_game = {
            "id": "bad_fixture",
            "expectedResult": "1-0",
            "pgnResult": "1-0",
            "engineMeta": {"maxDepth": 245, "cloudEvalStats": {"queries": 0, "hits": 0}, "tablebaseStats": {"hits": 0}},
            "fullReport": {
                "computeStats": {"maxDepth": 245},
                "white": {"calibratedAccuracy": 80.0, "balancedAccuracy": 85.0, "lichessAccuracy": 90.0},
                "black": {"calibratedAccuracy": 80.0, "balancedAccuracy": 85.0, "lichessAccuracy": 90.0},
                "audit": {"checks": []},
                "moves": [
                    {"ply": 1, "color": "w", "san": "Bf8", "classification": "brilliant", "classificationRuleCode": "sacrifice(B,5p)", "cpLoss": 0, "winLoss": 0.0, "mateBeforeWhite": None},
                    {"ply": 2, "color": "b", "san": "Ke2", "classification": "excellent", "classificationRuleCode": "excellent", "cpLoss": 0, "winLoss": 0.0, "mateBeforeWhite": None},
                    {"ply": 3, "color": "w", "san": "Qh7#", "classification": "best", "classificationRuleCode": "checkmate_terminal", "mateDetailTag": "found_mate(M1);checkmate_terminal", "cpLoss": 0, "winLoss": 0.0, "mateBeforeWhite": 1},
                ],
            },
        }
        ca = br.compute_cross_game_assertions([bad_game], determinism_smoke={"ran": True, "passed": False, "diffs": ["ply 1: cpLoss 0 != 2"]})
        assert ca["sacrifice_consistency"] is False
        assert ca["depth_sanity"] is False
        assert ca["mate_terminal_label"] is False
        assert ca["zero_loss_is_best"] is False
        assert ca["determinism_smoke"] is False

    def test_v44_rev412_upgrade_invariants_and_zip_cap() -> None:
        import tempfile as _tempfile
        import zipfile as _zipfile
        import benchmark_runner as br  # type: ignore

        # 1. slower_mate must classify as "excellent", NEVER "best"
        cls_sm, _, _, code_sm = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=12, mover_white=False,
            played_uci="b4a5", played_san="Bb4+", best_move_uci="f3g3",
            win_before=99.9, win_loss=0.0, cp_loss=0, mate_event="slower_mate",
            pv_gap_win12=0.0, is_real_sacrifice=False, played_cp_mover=900,
            config=config, win_after=99.9,
        )
        assert cls_sm == "excellent" and cls_sm != "best", f"slower_mate wrongly classified {cls_sm}/{code_sm}"

        # 2. strict best_recapture requires prev_move_is_capture=True
        cls_nr, _, _, code_nr = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="d1d4", played_san="Qxd4", best_move_uci="d1d4",
            win_before=60.0, win_loss=0.0, cp_loss=0, mate_event=None,
            pv_gap_win12=22.0, is_real_sacrifice=False, played_cp_mover=180,
            config=config, win_after=60.0,
            prev_move_to_square="d4", prev_move_captured="n", prev_move_is_capture=False,
            piece_moved="q", is_capture=True, played_to_square="d4", pv_gap_cp=220,
            runner_up_san="Qe2",
        )
        assert cls_nr == "best" and code_nr == "best_engine", (
            f"Non-sacrifice capture of last-moved piece should be best/best_engine (not great/best_recapture): {cls_nr}/{code_nr}"
        )

        # 2b. slower_mate classified as excellent with 0/0 loss must pass zero_loss_is_best cross-game assertion
        slower_mate_ca = br.compute_cross_game_assertions([{
            "id": "byrne_fischer_1956",
            "expectedResult": "0-1",
            "pgnResult": "0-1",
            "engineMeta": {},
            "fullReport": {
                "audit": {"checks": []},
                "moves": [{
                    "ply": 74, "color": "b", "san": "Bb4+",
                    "classification": "excellent", "classificationRuleCode": "slower_mate(M4->M5)",
                    "mateEvent": "slower_mate", "mateDetailTag": "slower_mate(M4->M5)",
                    "cpLoss": 0, "winLoss": 0.0, "isBook": False,
                }],
            },
        }])
        assert slower_mate_ca["zero_loss_is_best"] is True, f"slower_mate failed zero_loss_is_best: {slower_mate_ca['details']}"

        # 3. probeBreakdown keys exist & MAX_ZIP_FILES == 10 & all_ready == 83
        assert br.MAX_ZIP_FILES == 10, f"Expected MAX_ZIP_FILES=10, got {br.MAX_ZIP_FILES}"
        assert br.MAX_GAME_SHARDS == 8, f"Expected MAX_GAME_SHARDS=8, got {br.MAX_GAME_SHARDS}"
        m63_games, m63_fens, _ = br.load_mammoth63_payload()
        assert len(m63_games) == 62, f"Expected 62 mammoth standard games, got {len(m63_games)}"
        assert len(m63_fens) == 1, f"Expected 1 mammoth FEN chapter, got {len(m63_fens)}"
        ws = br.load_weak_synthetic_games()
        assert len(ws) == 12, f"Expected 12 weak synthetic games, got {len(ws)}"
        all_ready_cat = br.select_suite_catalog("all_ready")
        assert len(all_ready_cat) == 83, f"Expected 83 unique all_ready games, got {len(all_ready_cat)}"

        # 4. write_benchmark_reports on 80 synthetic games emits <= 10 files in benchmark_reports.zip
        synth_games = []
        for i in range(1, 81):
            synth_games.append({
                "id": f"synth_game_{i:02d}",
                "titleAr": f"مباراة {i}",
                "expectedResult": "1-0",
                "pgnResult": "1-0",
                "durationMs": 100,
                "engineMeta": {
                    "engineCallCount": 10,
                    "probeBreakdown": {"sac": 1, "mate": 1, "recap": 2, "mpv": 4, "other": 2},
                },
                "expectationFlags": {"gameId": f"synth_game_{i:02d}", "allPassed": True, "flags": []},
                "whiteSummary": {"calibratedAccuracy": 80.0},
                "blackSummary": {"calibratedAccuracy": 75.0},
                "keyMovesDetailed": [],
                "fullReport": {"audit": {"checks": []}, "moves": []},
            })
        synth_payload = {
            "jobId": "bench_zipcap_test",
            "schemaVersion": "4.4",
            "scriptRev": 414,
            "suiteMode": "all_ready",
            "engineName": "MockStockfish",
            "totalDurationMs": 8200,
            "gamesSumMs": 8000,
            "microFensMs": 150,
            "overheadMs": 50,
            "gamesCount": 80,
            "games": synth_games,
            "microFens": br._get_all_micro_fens(),
            "crossGameAssertions": {"allPassed": True},
        }
        with _tempfile.TemporaryDirectory() as td:
            out_dir = Path(td)
            br.write_benchmark_reports(synth_payload, out_dir)
            zpath = out_dir / "benchmark_reports.zip"
            assert zpath.exists(), "benchmark_reports.zip not created"
            with _zipfile.ZipFile(zpath, "r") as zf:
                names = zf.namelist()
            assert len(names) <= 10, f"ZIP exceeded 10 files: {len(names)} -> {names}"
            assert "00_index.md" in names and "01_anomalies_and_microfens.md" in names, f"Missing core MD files: {names}"

    def test_v44_rev415_mandatory_acceptance_checks() -> None:
        import tempfile as _tempfile
        import zipfile as _zipfile
        import benchmark_runner as br  # type: ignore

        # 1. kqk_win legality check across MICRO_FENS
        kqk = next(m for m in br.MICRO_FENS if m["id"] == "kqk_win")
        assert kqk["fen"] == "8/8/8/8/4k3/8/3Q4/4K3 w - - 0 1"
        assert chess.Board(kqk["fen"]).is_valid(), "kqk_win FEN must be legal"
        # Illegal FEN guard returns invalid_position cleanly without crashing
        bad_b = chess.Board("8/8/8/8/4k3/8/4Q3/4K3 w - - 0 1")
        assert not bad_b.is_valid()
        safe_pos, _ = ap.analyse_position(None, bad_b, 0, None, 1, 1.0, "stub", config)
        assert safe_pos.get("terminalType") == "invalid_position"

        # 2. playedMove == bestMove guard suppresses allowed_mate and forces 0cp / 0.0%w / best
        wl_bm = ap.compute_move_win_and_cp_loss_v4(
            {"bestMove": "g2g2", "score": {"cp": None, "mate": -14}, "mateWhite": -14, "depth": 16},
            {"score": {"cp": None, "mate": -13}, "mateWhite": -13, "depth": 18, "isTerminal": False},
            mover_white=True, played_uci="g2g2", played_san="Qg2", config=config,
        )
        assert wl_bm["cpLoss"] == 0 and wl_bm["winLoss"] == 0.0 and wl_bm["evalDiffCp"] == 0, wl_bm
        assert wl_bm["mateEvent"] != "allowed_mate", wl_bm
        cls_bm, _, _, code_bm = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=15, mover_white=True,
            played_uci="g2g2", played_san="Qg2", best_move_uci="g2g2",
            win_before=0.0, win_loss=0.0, cp_loss=0, mate_event="allowed_mate",
            pv_gap_win12=0.0, is_real_sacrifice=False, played_cp_mover=-900,
            config=config, win_after=0.0,
        )
        assert cls_bm == "best" and code_bm != "mate_events", f"Got {cls_bm}/{code_bm}"

        # 3. allowed_mate exemption in shared is_zero_loss_violation()
        assert br.is_zero_loss_violation({
            "classification": "mistake",
            "mateEvent": "allowed_mate",
            "mateDetailTag": "allowed_mate(M14->M13)",
            "cpLoss": 0,
            "winLoss": 0.0,
            "isBook": False,
        }) is False
        assert br.is_zero_loss_violation({
            "classification": "excellent",
            "mateEvent": None,
            "cpLoss": 0,
            "winLoss": 0.0,
            "isBook": False,
        }) is True

        # 4. 0cp / 0.0%w consistency and ordered mate numeric evals (never None)
        assert ap.mate_to_ordered_cp_white(3) == 9997
        assert ap.mate_to_ordered_cp_white(1) == 9999
        assert ap.mate_to_ordered_cp_white(-3) == -9997
        assert ap.mate_to_ordered_cp_white(1) > ap.mate_to_ordered_cp_white(3)
        assert br._format_eval_token(9997, 3) == "M3"
        assert br._format_eval_token(-9997, -3) == "-M3"
        wl_zero = ap.compute_move_win_and_cp_loss_v4(
            {"bestMove": "e2e4", "bestScoreCpWhite": 320, "score": {"cp": 320, "mate": None}, "mateWhite": None},
            {"score": {"cp": 320, "mate": None}, "mateWhite": None, "isTerminal": False},
            mover_white=True, played_uci="d2d4", played_san="d4", config=config,
        )
        assert wl_zero["cpLoss"] == 0 and wl_zero["evalDiffCp"] == 0 and wl_zero["winLoss"] == 0.0, wl_zero

        # 5. Phase 1 safety guards: Anchor 83 SHA-256, canary offline, digest.json <= 5500B, Telegram silent skip
        ok_anchor, actual_sha, expected_sha = br.verify_anchor_83_integrity()
        assert ok_anchor and len(actual_sha) == 64 and actual_sha == expected_sha, (ok_anchor, actual_sha, expected_sha)

        import canary_suite as cs
        ok_can, can_results, _ = cs.run_canary_suite(offline_only=True)
        assert ok_can and len(can_results) == 8, (ok_can, can_results)

        import notify_telegram as nt
        saved_tok = os.environ.pop("TELEGRAM_BOT_TOKEN", None)
        saved_cid = os.environ.pop("TELEGRAM_CHAT_ID", None)
        try:
            assert nt.send_telegram_alert() == 0
            ok_v, t_clean, c_clean, _ = nt.validate_telegram_credentials(' "123456:ABCDEF_ghij"\u200b ', " '-100123456'\n ")
            assert ok_v and t_clean == "123456:ABCDEF_ghij" and c_clean == "-100123456"
            bad_v, _, _, _ = nt.validate_telegram_credentials("123456:ABCDEF_ghij", "not_numeric")
            assert not bad_v
            assert "401" in nt.diagnose_telegram_error(401, "Unauthorized")
            assert "chat not found" in nt.diagnose_telegram_error(400, "Bad Request: chat not found")
            assert "403" in nt.diagnose_telegram_error(403, "Forbidden: bot was blocked")
        finally:
            if saved_tok is not None:
                os.environ["TELEGRAM_BOT_TOKEN"] = saved_tok
            if saved_cid is not None:
                os.environ["TELEGRAM_CHAT_ID"] = saved_cid

        # 5b. rev 416 defect checks: horizonProtected, short allowed_mate -> blunder, dynamic topPVs label, opening localization
        wl_best_clean = ap.compute_move_win_and_cp_loss_v4(
            {"cpWhite": 20, "depth": 16, "bestMove": "e2e4", "bestScoreCpWhite": 20, "legalMovesCount": 20, "isBook": False},
            {"cpWhite": 20, "depth": 16},
            True, "e2e4", "e4", config,
        )
        assert wl_best_clean["horizonProtected"] is False, wl_best_clean
        cls_short_m, _, _ = ap.classify_move_v4(
            is_book=False, legal_moves_count=20, mover_white=True,
            played_uci="a2a3", played_san="a3", best_move_uci="g2g3",
            win_before=5.0, win_loss=5.0, cp_loss=500, mate_event="allowed_mate",
            pv_gap_win12=None, is_real_sacrifice=False, played_cp_mover=-1000,
            mate_after_white=-3, config=config,
        )
        assert cls_short_m == "blunder", f"Short allowed_mate (M3) must be blunder, got {cls_short_m}"
        exp_lines = ap.build_arabic_explanation_lines(
            "a3", "inaccuracy", 6.0, 80, None, "e4", None, 40, [], [], "medium", "+0.20", config, top_pvs_count=3
        )
        assert "أعلى 3 اختيارات" in exp_lines[0], exp_lines[0]
        assert "Anglo-Indian" not in ap.translate_opening_name("Anglo-Indian Defense", config)
        assert "Formation" not in ap.translate_opening_name("King's Indian Formation", config)

        # 5c. D-50F0E3F8 regression test: evalDiffCp strictly bounded within [-2000, 2000] with Win% separated
        wl_d50_mate_against = ap.compute_move_win_and_cp_loss_v4(
            {"cpWhite": 250, "mateWhite": None, "depth": 18, "bestMove": "d3e2", "bestScoreCpWhite": 250, "legalMovesCount": 30, "isBook": False},
            {"cpWhite": None, "mateWhite": -3, "depth": 18},
            True, "d3d4", "Qd4", config,
        )
        assert -2000 <= wl_d50_mate_against["evalDiffCp"] <= 2000, wl_d50_mate_against
        assert wl_d50_mate_against["evalDiffCp"] == 1250, wl_d50_mate_against
        assert wl_d50_mate_against["cpLoss"] == 1000, wl_d50_mate_against
        assert wl_d50_mate_against["winLoss"] > 50.0, wl_d50_mate_against
        assert wl_d50_mate_against["mateEvent"] == "allowed_mate", wl_d50_mate_against

        wl_d50_mate_swing = ap.compute_move_win_and_cp_loss_v4(
            {"cpWhite": None, "mateWhite": 3, "depth": 18, "bestMove": "e1g1", "bestScoreCpWhite": 9997, "legalMovesCount": 25, "isBook": False},
            {"cpWhite": None, "mateWhite": -2, "depth": 18},
            True, "a2a3", "a3", config,
        )
        assert wl_d50_mate_swing["evalDiffCp"] == 2000, wl_d50_mate_swing
        assert wl_d50_mate_swing["cpLoss"] == 1000, wl_d50_mate_swing
        assert wl_d50_mate_swing["winLoss"] == 100.0, wl_d50_mate_swing

        wl_d50_extreme_cp = ap.compute_move_win_and_cp_loss_v4(
            {"cpWhite": 3500, "mateWhite": None, "depth": 18, "bestMove": "e1g1", "bestScoreCpWhite": 3500, "legalMovesCount": 25, "isBook": False},
            {"cpWhite": -3500, "mateWhite": None, "depth": 18},
            True, "a2a3", "a3", config,
        )
        assert wl_d50_extreme_cp["evalDiffCp"] == 2000, wl_d50_extreme_cp
        assert wl_d50_extreme_cp["cpLoss"] == 1000, wl_d50_extreme_cp

        # 6. _extract_key_moves_detailed forwards recapture & probe diagnostics (7.Qxc4 / 13.bxc3)
        kmd = br._extract_key_moves_detailed([
            {
                "ply": 13, "moveNumber": 7, "color": "w", "san": "Qxc4", "uci": "b3c4",
                "classification": "best", "classificationRuleCode": "best_recapture",
                "prevCap": True, "prevTo": "c4", "isRecapture": True,
                "wp1": 52.3, "wp2": 48.1, "nodesUsed": 120000, "probeTags": ["root_moves", "recap"],
                "rawEngineProof": {"evalBeforeWhiteCp": 20, "evalAfterWhiteCp": 20, "nodesUsed": 120000, "depthReached": 17},
            },
            {
                "ply": 25, "moveNumber": 13, "color": "w", "san": "bxc3", "uci": "b2c3",
                "classification": "best", "classificationRuleCode": "best_recapture",
                "prevCap": True, "prevTo": "c3", "isRecapture": True,
                "wp1": 49.0, "wp2": 41.2, "nodesUsed": 120000, "probeTags": ["pass2", "recap"],
                "rawEngineProof": {"evalBeforeWhiteCp": -10, "evalAfterWhiteCp": -10, "nodesUsed": 120000, "depthReached": 18},
            },
        ])
        assert len(kmd) == 2
        assert kmd[0]["isRecapture"] is True and kmd[0]["prevTo"] == "c4" and kmd[0]["prevCap"] is True
        assert kmd[0]["wp1"] == 52.3 and kmd[0]["wp2"] == 48.1 and "recap" in kmd[0]["probeTags"]
        assert kmd[1]["isRecapture"] is True and kmd[1]["prevTo"] == "c3" and "pass2" in kmd[1]["probeTags"]

        # 7. Byte-balanced game-boundary shard export: unique filenames, <= 10 entries, zero mid-game truncation
        many_games = [
            {
                "id": f"mammoth_g{i + 60}_sample",
                "pgnResult": "1-0",
                "pliesCount": 40,
                "durationMs": 500,
                "whiteSummary": {"calibratedAccuracy": 88.0},
                "blackSummary": {"calibratedAccuracy": 84.0},
                "auditSummary": {"passCount": 24, "warnCount": 0, "failCount": 0, "verdict": "VALID_TRUSTWORTHY"},
                "expectationFlags": {"allPassed": True, "flags": []},
                "keyMovesDetailed": [
                    {"ply": p, "moveNumber": (p + 1) // 2, "color": "w" if p % 2 else "b", "san": "Nf3", "classification": "best", "cpLoss": 0, "winLoss": 0.0}
                    for p in range(1, 20 + (i % 45))
                ],
                "fullReport": {"audit": {"checks": []}},
            }
            for i in range(83)
        ]
        p_many = {
            "schemaVersion": "4.4", "scriptRev": 417, "suiteMode": "all_ready", "engineName": "Stub",
            "totalDurationMs": 83 * 500, "gamesSumMs": 83 * 500, "microFensMs": 0, "overheadMs": 0,
            "games": many_games, "microFens": [], "crossGameAssertions": {"allPassed": True},
        }
        with _tempfile.TemporaryDirectory() as td:
            out_dir = Path(td)
            # Pre-plant a stale markdown file to verify cleanup
            (out_dir / "01_anomalies_and_microfens(1).md").write_text("stale", encoding="utf-8")
            zpath = br.write_benchmark_reports(p_many, out_dir)
            with _zipfile.ZipFile(zpath, "r") as zf:
                names = zf.namelist()
                assert len(names) <= 10, f"Exceeded 10: {names}"
                assert len(set(names)) == len(names), f"Duplicate filenames: {names}"
                assert not any("(1)" in n for n in names), f"Browser duplicate leaked: {names}"
                all_md = "\n".join(zf.read(n).decode("utf-8") for n in names if n.startswith("0") and "games_bundle" in n)
                for g in many_games:
                    assert f"# {g['id']}" in all_md, f"Missing game {g['id']}"
                assert all_md.count("# mammoth_g") == 83
                assert "benchmark_full.json" not in names and "digest.json" not in names
            assert (out_dir / "benchmark_full.json").is_file()
            digest_raw = (out_dir / "digest.json").read_bytes()
            assert len(digest_raw) <= br.DIGEST_MAX_BYTES, f"digest.json exceeded cap: {len(digest_raw)}"
            digest_obj = json.loads(digest_raw.decode("utf-8"))
            assert digest_obj["completedGames"] == 83 and digest_obj["pass24Count"] == 83
            assert len(digest_obj["gamesSummary"]) == 83 and len(digest_obj["anchorSha256"]) == 64
            for b in digest_obj["errorsBySignature"].values():
                assert len(b["samples"]) <= 3

    def test_p002_20261226_regressions() -> None:
        # D-8AE2149D: ply 30 Bxb2, winLoss=11.89, cpLoss=130 -> inaccuracy (never miss)
        cls_8ae, _, _, _ = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=25, mover_white=False,
            played_uci="d4b2", played_san="Bxb2", best_move_uci="d8c7",
            win_before=68.0, win_loss=11.89, cp_loss=130, mate_event=None,
            pv_gap_win12=12.0, is_real_sacrifice=False, played_cp_mover=60,
            prev_opp_win_loss=15.0, prev_opp_cp_loss=200, win_after=56.11,
            config=config,
        )
        assert cls_8ae in ("inaccuracy", "mistake"), f"D-8AE2149D got {cls_8ae}"
        assert cls_8ae != "miss", "D-8AE2149D must not escalate 11.89% loss to miss"

        # D-4CA7EDDA: ply 40 Rc3, winLoss=0.92, cpLoss=16 (or cp drift in decided position) -> excellent (never inaccuracy)
        cls_4ca, _, _, _ = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=22, mover_white=False,
            played_uci="c8c3", played_san="Rc3", best_move_uci="c8c4",
            win_before=90.0, win_loss=0.92, cp_loss=16, mate_event=None,
            pv_gap_win12=1.0, is_real_sacrifice=False, played_cp_mover=450,
            win_after=89.08, config=config,
        )
        assert cls_4ca in ("best", "excellent"), f"D-4CA7EDDA got {cls_4ca}"

        # D-AB65FC87: ply 57 Bc2, winLoss=3.03, cpLoss=88 -> excellent (never inaccuracy)
        cls_ab6, _, _, _ = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=18, mover_white=True,
            played_uci="d3c2", played_san="Bc2", best_move_uci="b1c2",
            win_before=12.0, win_loss=3.03, cp_loss=88, mate_event=None,
            pv_gap_win12=3.0, is_real_sacrifice=False, played_cp_mover=-350,
            win_after=8.97, config=config,
        )
        assert cls_ab6 == "excellent", f"D-AB65FC87 expected excellent, got {cls_ab6}"

        # D-99C47F8B: ply 83 Rxc3, winLoss=3.53, cpLoss=109 -> good (never mistake)
        cls_99c, _, _, _ = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=15, mover_white=True,
            played_uci="d3c3", played_san="Rxc3", best_move_uci="c1b2",
            win_before=18.0, win_loss=3.53, cp_loss=109, mate_event=None,
            pv_gap_win12=4.0, is_real_sacrifice=False, played_cp_mover=-260,
            win_after=14.47, config=config,
        )
        assert cls_99c == "good", f"D-99C47F8B expected good, got {cls_99c}"

        # D-D01AE79C & D-577BA165: zero loss & 0 cpLoss with no mateEvent -> best (never blunder/mistake)
        for did, uci, san, best_u in (
            ("D-D01AE79C", "b3d5", "Bxd5", "b3c2"),
            ("D-577BA165", "b2b1", "Kb1", "b2a2"),
        ):
            cls_z, _, _, _ = ap.classify_move_v4_with_rule(
                is_book=False, legal_moves_count=10, mover_white=True,
                played_uci=uci, played_san=san, best_move_uci=best_u,
                win_before=98.0, win_loss=0.0, cp_loss=0, mate_event=None,
                pv_gap_win12=0.0, is_real_sacrifice=False, played_cp_mover=900,
                win_after=98.0, config=config,
            )
            assert cls_z == "best", f"{did} expected best on 0/0 non-mate, got {cls_z}"

        # D-12177701: Kf1 horizon transition from numeric evalBefore to forced mate against -> allowed_mate preserved
        wl_kf1 = ap.compute_move_win_and_cp_loss_v4(
            eval_before={"cpWhite": -900, "mateWhite": None, "bestMove": "e1f1", "depth": 16},
            eval_after={"cpWhite": None, "mateWhite": -4, "depth": 18},
            mover_white=True,
            played_uci="e1f1",
            played_san="Kf1",
            config=config,
        )
        assert wl_kf1["mateEvent"] == "allowed_mate", f"D-12177701 got mateEvent={wl_kf1['mateEvent']}"

        # D-77688871 & D-69852FFD: analyzer still honors lost_mate_to_position -> miss when mate is detected
        cls_lm, _, _, _ = ap.classify_move_v4_with_rule(
            is_book=False, legal_moves_count=14, mover_white=False,
            played_uci="e3h3", played_san="Rxh3", best_move_uci="c8c1",
            win_before=100.0, win_loss=0.88, cp_loss=0, mate_event="lost_mate_to_position",
            pv_gap_win12=0.88, is_real_sacrifice=False, played_cp_mover=1000,
            win_after=99.12, config=config,
        )
        assert cls_lm == "miss", f"D-77688871 lost_mate_to_position expected miss, got {cls_lm}"

    def test_v8_epoch_and_root_cause_guards():
        # Imports kept local so stdlib-only lab tests remain independent
        from lab.core import ai_reviewer, oracle_verifier, storage

        # 1. Depth gap: oracleDepth < analyzerDepth must go to inconclusive_depth (never classification_mismatch)
        inconc = []
        ov_depth = oracle_verifier.compare_analyzer_with_oracle(
            analyzer_moves=[{
                "ply": 10,
                "san": "Nf3",
                "classification": "good",
                "depth": 20,
                "nodes": 500000,
                "cpBeforeWhite": 20,
                "cpAfterWhite": 10,
                "bestMoveSan": "e4",
                "winLoss": 0.5,
                "cpLoss": 10,
                "mateEvent": None,
            }],
            oracle_moves=[{
                "ply": 10,
                "san": "Nf3",
                "classification": "inaccuracy",
                "depth": 14,
                "nodes": 100000,
                "evalBeforeWhite": 120,
                "evalAfterWhite": 10,
                "bestSan": "e4",
                "winLoss": 0.08,
                "cpLossCapped": 110,
            }],
            game_id="v8_depth_gap",
            inconclusive_out=inconc,
        )
        assert not any(d.get("category") == "classification_mismatch" for d in ov_depth), ov_depth
        assert any(r.get("status") == "inconclusive_depth" for r in inconc), inconc

        # 2. D-D01AE79C: non-best move with oracleMateIn=-3 must never be labeled best with mateEvent=None
        wl_d01 = ap.compute_move_win_and_cp_loss_v4(
            eval_before={"cpWhite": None, "mateWhite": -3, "bestMove": "b3c2", "depth": 18},
            eval_after={"cpWhite": None, "mateWhite": -1, "depth": 18},
            mover_white=True,
            played_uci="b3d5",
            played_san="Bxd5",
            config=config,
        )
        cls_d01, _, _, _ = ap.classify_move_v4_with_rule(
            is_book=False,
            legal_moves_count=10,
            mover_white=True,
            played_uci="b3d5",
            played_san="Bxd5",
            best_move_uci="b3c2",
            win_before=wl_d01.get("winBefore", 0.0),
            win_loss=wl_d01.get("winLoss", 0.0),
            cp_loss=wl_d01.get("cpLoss", 0),
            mate_event=wl_d01.get("mateEvent"),
            pv_gap_win12=0.0,
            is_real_sacrifice=False,
            played_cp_mover=-1000,
            win_after=wl_d01.get("winAfter", 0.0),
            config=config,
        )
        assert not (cls_d01 == "best" and wl_d01.get("mateEvent") is None), (cls_d01, wl_d01)

        # 3. White-POV sign parity & slower_mate (delta 1..3) vs delayed_mate (delta >=4)
        wl_slow = ap.compute_move_win_and_cp_loss_v4(
            eval_before={"cpWhite": None, "mateWhite": 4, "bestMove": "a1a2", "depth": 18},
            eval_after={"cpWhite": None, "mateWhite": 6, "depth": 18},
            mover_white=True,
            played_uci="a1a3",
            played_san="Ra3",
            config=config,
        )
        assert wl_slow.get("mateEvent") == "slower_mate", wl_slow
        wl_delay = ap.compute_move_win_and_cp_loss_v4(
            eval_before={"cpWhite": None, "mateWhite": 4, "bestMove": "a1a2", "depth": 18},
            eval_after={"cpWhite": None, "mateWhite": 10, "depth": 18},
            mover_white=True,
            played_uci="a1a3",
            played_san="Ra3",
            config=config,
        )
        assert wl_delay.get("mateEvent") == "delayed_mate", wl_delay

        # 4. evalDiffCp strictly bounded across mate boundary (never 9735)
        wl_bound = ap.compute_move_win_and_cp_loss_v4(
            eval_before={"cpWhite": 265, "mateWhite": None, "bestMove": "e1f1", "depth": 18},
            eval_after={"cpWhite": None, "mateWhite": -3, "depth": 18},
            mover_white=True,
            played_uci="e1g1",
            played_san="O-O",
            config=config,
        )
        assert abs(wl_bound.get("evalDiffCp", 0)) <= 2000 and abs(wl_bound.get("evalDiffCp", 0)) != 9735, wl_bound

        # 5. AI reviewer cannot create defects (revoked authority)
        kept, rejected_cnt = ai_reviewer.validate_ai_defects(
            [{"category": "classification_mismatch", "gameId": "g1", "ply": 5, "san": "Nf3"}],
            game_id="g1",
            valid_plies={5},
        )
        assert kept == [] and rejected_cnt == 1, (kept, rejected_cnt)

        # 6. 4-family clustering cap (max 5 examples) + moves-only fingerprint ignores headers
        bucket_store = {}
        for i in range(7):
            storage.upsert_clustered_bucket(
                bucket_store,
                epoch_id="epoch-001",
                category="classification_mismatch",
                direction="over_penalize",
                canonical_rule="over_penalize_test",
                severity="significant",
                game_id=f"g_{i}",
                stratum=f"{'sf' if i % 2 == 0 else 'li'}:1200_1600:mid_40_100",
                win_loss_impact=6.0,
                example={"gameId": f"g_{i}", "ply": 10 + i, "san": "Nf3", "evalDiffCp": 120, "winLoss": 6.0},
                total_games_in_epoch=10,
            )
        assert len(bucket_store) == 1
        only_bucket = next(iter(bucket_store.values()))
        assert len(only_bucket.get("examples", [])) <= 5, only_bucket
        assert len(only_bucket.get("distinctGames", [])) == 7, only_bucket

        pgn_a = '[Event "A"]\n[Date "2024.01.01"]\n\n1. e4 e5 2. Nf3 Nc6 1-0'
        pgn_b = '[Event "B"]\n[Date "2026.12.28"]\n\n1. e4 e5 2. Nf3 Nc6 0-1'
        assert storage.compute_moves_fingerprint(pgn_a) == storage.compute_moves_fingerprint(pgn_b)

    tests = [
        ("review_config.json integrity & Arabic translations (4.4/421)", test_config_integrity),
        ("Delivered checkmate 65. Qg8# -> best / 0 loss", test_delivered_checkmate_qg8),
        ("Lost mate M15 -> +10.4 -> miss / CAPS < 85", test_lost_mate_to_position_miss),
        ("allowed_mate -> blunder (win=65) / mistake (win=10)", test_allowed_mate_blunder_and_mistake),
        ("delayed_mate (M4 -> M10) -> inaccuracy", test_delayed_mate_inaccuracy),
        ("Receiving M10 -> no mateThreat / no backRankMate + Check 18", test_receiving_mate_no_false_mate_threat_or_back_rank),
        ("Non-best 1cp drop -> excellent (never best)", test_non_best_1cp_drop_is_excellent),
        ("Forced single legal move -> best / forced=True", test_forced_single_legal_move),
        ("Continuous match rating curve delta >= 250 & band check", test_rating_curve_delta_and_cap),
        ("Tactics on real FENs (fork, pin, hanging, backRankMate)", test_tactics_real_fens),
        ("v4.4 rev 409 aggregate_accuracy = 0.65*weightedMean + 0.35*rawMean", test_v41_aggregate_uses_harmonic_and_weighted_midpoint),
        ("v4.1 strict ordering CAPS <= balanced <= Lichess + Check 19", test_v41_accuracy_ordering_strict_caps_le_balanced_le_lichess),
        ("v4.1 non-best 0.1% drop never classified best", test_v41_non_best_tiny_drop_never_best),
        ("v4.1 9. Bg3 inaccuracy strips sacrifice + Check 20", test_v41_sacrifice_stripped_on_inaccuracy_9bg3),
        ("v4.1 receiver never gets mateThreat/checkmatePattern", test_v41_receiver_never_gets_mate_threat_or_checkmate_pattern),
        ("v4.1 all 5 proMetrics compute cleanly without NaN", test_v41_pro_metrics_clean_no_nan),
        ("v4.3 node budget & elapsed-only throttle (no nps) (Checks 21 & 23)", test_v43_node_budget_and_elapsed_only_throttle),
        ("v4.2 unpunished opponent mistake -> miss", test_v42_missed_opponent_mistake_is_miss),
        ("v4.2 13. O-O-O (cp=295, winLoss=13.8) -> mistake (not blunder)", test_v42_13_ooo_cp295_wl138_is_mistake_not_blunder),
        ("v4.2 blown winning position (60 -> 45, gap=20) -> miss", test_v42_blown_winning_position_is_miss),
        ("v4.3 match performance rating 5 monotonic bands (Check 22)", test_v42_match_performance_rating_bands),
        ("v4.2 Caro-Kann Defense: Breyer Variation -> Arabic with no leftovers", test_v42_opening_translation_caro_kann_breyer),
        ("v4.3 matchSummaryVerdictAr driven strictly by PGN Result header", test_v42_match_summary_verdict_ar),
        ("v4.3 Lichess cloud-eval safety (depth>=24, 429, fallback, polarity)", test_v43_lichess_cloud_eval_safety),
        ("v4.3 flat rules: catastrophic blunder, miss, missed_mate->blunder", test_v43_flat_rules_catastrophic_blunder_and_missed_mate),
        ("v4.3 strictComparisonCounts.miss consistency & Check 24 invariants", test_v43_strict_miss_consistency_and_check_24),
        ("v4.3 Tablebase unit polarity + blunder + safe live KQK probe", test_v43_tablebase_unit_and_safe_live_kqk),
        ("v4.4 rev 412 Benchmark Suite (8 PGNs, 5 microFens, offline flags, crossGameAssertions)", test_v43_rev404_benchmark_suite_integrity),
        ("v4.4 rev 412 crash guards (stalemate, multipv=1) & partial aggregate", test_v44_rev405_crash_guards_and_parallel_aggregate),
        ("v4.4 rev 412 great/brilliant exclusions, threefold detection, CAPS blend, mate tags", test_v44_rev406_classification_caps_and_threefold),
        ("v4.4 rev 412 decoupled Mate/Sacrifice helpers, zero_loss_is_best, depth_sanity, invariants", test_v44_rev408_decoupled_helpers_and_invariants),
        ("v4.4 rev 415 slower_mate!=best, strict recapture, data counts, ZIP<=10 cap", test_v44_rev412_upgrade_invariants_and_zip_cap),
        ("v4.4 rev 415 kqk_win, bestMove guard, allowed_mate, 0cp/0%w, recap diag, shards, Phase 1 guards", test_v44_rev415_mandatory_acceptance_checks),
        ("P-002-20261226 regressions (all 9 defects, Win%-first + allowed_mate horizon)", test_p002_20261226_regressions),
    ]

    for name, fn in tests:
        _run_test(name, fn, results)

    core_passed = sum(1 for _, ok, _ in results if ok)
    core_total = len(results)

    reg_results: List[Tuple[str, bool, str]] = []
    reg_dir = REPO_ROOT / "tests" / "regressions"
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))

    def _run_json_regression_case(case: Dict[str, Any]) -> None:
        kind = str(case.get("kind") or "")
        inp = case.get("input") or {}
        exp = case.get("expected") or {}
        cid = str(case.get("id") or "unknown")
        if kind == "classify_move":
            cls, _, _, _ = ap.classify_move_v4_with_rule(**inp, config=config)
            if "classification" in exp:
                assert cls == exp["classification"], f"[{cid}] actual={cls!r} expected={exp['classification']!r}"
            if "notClassification" in exp:
                assert cls != exp["notClassification"], f"[{cid}] actual={cls!r} expected!={exp['notClassification']!r}"
            if "allowed" in exp:
                assert cls in exp["allowed"], f"[{cid}] actual={cls!r} expected in {exp['allowed']!r}"
        elif kind == "eval_diff_bounds":
            res = ap.compute_move_win_and_cp_loss_v4(**inp, config=config)
            diff_val = abs(res.get("evalDiffCp", 0))
            max_abs = int(exp.get("maxAbsEvalDiffCp", 2000))
            assert diff_val <= max_abs, f"[{cid}] actual=abs(evalDiffCp)={diff_val} expected<={max_abs}"
            if "forbiddenEvalDiffCp" in exp:
                assert diff_val != int(exp["forbiddenEvalDiffCp"]), f"[{cid}] actual={diff_val} forbidden={exp['forbiddenEvalDiffCp']}"
            if "mateEvent" in exp:
                assert res.get("mateEvent") == exp["mateEvent"], f"[{cid}] actual={res.get('mateEvent')!r} expected={exp['mateEvent']!r}"
        elif kind == "oracle_compare":
            from lab.core import oracle_verifier
            inconc: List[Dict[str, Any]] = []
            ov = oracle_verifier.compare_analyzer_with_oracle(
                analyzer_moves=inp["analyzer_moves"],
                oracle_moves=inp["oracle_moves"],
                game_id=str(inp.get("game_id") or cid),
                inconclusive_out=inconc,
            )
            if exp.get("forbidCategory"):
                bad_cat = exp["forbidCategory"]
                assert not any(d.get("category") == bad_cat for d in ov), f"[{cid}] actual={ov!r} expected no {bad_cat!r}"
            if exp.get("expectInconclusiveStatus"):
                want_st = exp["expectInconclusiveStatus"]
                assert any(r.get("status") == want_st for r in inconc), f"[{cid}] actual={inconc!r} expected status={want_st!r}"
        else:
            raise ValueError(f"[{cid}] Unsupported regression kind: {kind!r}")

    if reg_dir.is_dir():
        for reg_py in sorted(reg_dir.glob("reg_*.py")):
            def _exec_py(path: Path = reg_py) -> None:
                spec = importlib.util.spec_from_file_location(path.stem, path)
                if spec is None or spec.loader is None:
                    raise RuntimeError(f"Unable to load regression module: {path}")
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                if hasattr(mod, "run_checks") and callable(mod.run_checks):
                    try:
                        mod.run_checks(ap=ap, config=config)
                    except TypeError:
                        mod.run_checks()
                else:
                    suite = unittest.defaultTestLoader.loadTestsFromModule(mod)
                    if suite.countTestCases() == 0:
                        raise AssertionError(f"{path.name} defines neither run_checks() nor unittest.TestCase")
                    runner = unittest.TextTestRunner(verbosity=0)
                    res = runner.run(suite)
                    if not res.wasSuccessful():
                        msgs = [err for _, err in (res.failures + res.errors)]
                        raise AssertionError(msgs[0].splitlines()[-1] if msgs else f"{path.name} failed")
            _run_test(f"regression:{reg_py.name}", _exec_py, reg_results)

        for reg_json in sorted(reg_dir.glob("reg_*.json")):
            raw_obj = json.loads(reg_json.read_text(encoding="utf-8"))
            cases = raw_obj if isinstance(raw_obj, list) else raw_obj.get("cases", [raw_obj])
            for case in cases:
                cid = str(case.get("id") or "case")
                _run_test(f"regression:{reg_json.name}::{cid}", lambda c=case: _run_json_regression_case(c), reg_results)

    reg_passed = sum(1 for _, ok, _ in reg_results if ok)
    reg_total = len(reg_results)
    passed = core_passed + reg_passed
    total = core_total + reg_total
    print(f"\nCORE: {core_passed}/{core_total} | REGRESSIONS: {reg_passed}/{reg_total} | TOTAL: {passed}/{total}")
    print(f"Golden Test Summary: {passed}/{total} passed")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
