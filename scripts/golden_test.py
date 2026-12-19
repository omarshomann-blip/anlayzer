#!/usr/bin/env python3
"""
Deterministic Stockfish-free Golden Test Suite for scripts/analyze_pgn.py (Schema 4.2, SCRIPT_REV = 402).
Runs cleanly inside GitHub Actions (.github/workflows/golden-test.yml) after installing python-chess.
Exits with code 0 when every check passes, or 1 if any check fails.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from typing import Callable, List, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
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
        assert raw.get("schemaVersion") == "4.2", f"schemaVersion={raw.get('schemaVersion')}"
        assert int(raw.get("scriptRev", 0)) == ap.SCRIPT_REV == 402, f"scriptRev mismatch: {raw.get('scriptRev')}"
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
        assert eng["pass1Depth"] == 14 and eng["pass2Depth"] == 17, f"Unexpected depths: {eng}"
        assert eng["pass1MultiPV"] == 2 and eng["pass2MultiPV"] == 3, f"Unexpected MultiPV: {eng}"
        assert eng["hashMB"] == 256 and eng["maxCriticalMoves"] == 22
        assert eng["threatDepth"] == 10 and eng["targetSoftWallSeconds"] == 95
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
        h_mean = float(agg["harmonicMean"])
        final = float(agg["accuracy"])
        expected = round(0.5 * (w_mean + h_mean), 1)
        assert abs(final - expected) <= 0.1, f"final={final} != 0.5*({w_mean}+{h_mean})={expected}"
        assert abs(final - w_mean) > 0.5, f"final={final} should NOT equal weightedMean={w_mean} alone"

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

    def test_v42_speed_budget_and_adaptive_config() -> None:
        eng = config["engine"]
        assert eng["pass1Depth"] == 14 and eng["pass1MultiPV"] == 2 and eng["pass1TimeLimit"] == 1.0
        assert eng["pass2Depth"] == 17 and eng["pass2MultiPV"] == 3 and eng["pass2TimeLimit"] == 2.5
        assert eng["rootTimeLimitPass1"] == 0.6 and eng["rootTimeLimitPass2"] == 1.2
        assert eng["maxCriticalMoves"] == 22 and eng["hashMB"] == 256
        assert eng["threatDepth"] == 10 and eng["threatTimeLimit"] == 0.35
        st_ok, _, _ = ap.check_runtime_budget_sanity(92000, True, "nps<2000000")
        st_warn, _, _ = ap.check_runtime_budget_sanity(210000, False, None)
        assert st_ok == "pass" and st_warn == "warn"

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
            ("low_50", (125.0, 50.0, None, 30, 4, 2, 1), 350, 500),
            ("low_55", (104.0, 55.0, None, 30, 3, 2, 1), 420, 580),
            ("mid_70", (60.0, 70.0, None, 30, 1, 2, 1), 850, 1050),
            ("good_85", (25.0, 85.0, None, 30, 0, 1, 0), 1300, 1500),
            ("high_96", (6.5, 96.0, None, 30, 0, 0, 0), 1650, 2050),
        ]
        for label, args, lo, hi in bands:
            acpl, caps, opp, n, b, mt, ms = args
            r, note = ap.compute_match_performance_rating(acpl, caps, opp, n, config, b, mt, ms)
            assert r is not None and lo <= r <= hi, f"{label}: got {r}, expected {lo}-{hi}"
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
        msg = ap.build_match_summary_verdict_ar(
            {"calibratedAccuracy": 55.4, "counts": {"blunder": 3, "miss": 1, "mistake": 2}},
            {"calibratedAccuracy": 50.8, "counts": {"blunder": 5, "miss": 2, "mistake": 3}},
            "1-0",
        )
        assert "55.4%" in msg and "50.8%" in msg and "الأخطاء الفادحة" in msg

    tests = [
        ("review_config.json integrity & Arabic translations (4.2/402)", test_config_integrity),
        ("Delivered checkmate 65. Qg8# -> best / 0 loss", test_delivered_checkmate_qg8),
        ("Lost mate M15 -> +10.4 -> miss / CAPS < 85", test_lost_mate_to_position_miss),
        ("allowed_mate -> blunder (win=65) / mistake (win=10)", test_allowed_mate_blunder_and_mistake),
        ("delayed_mate (M4 -> M10) -> inaccuracy", test_delayed_mate_inaccuracy),
        ("Receiving M10 -> no mateThreat / no backRankMate + Check 18", test_receiving_mate_no_false_mate_threat_or_back_rank),
        ("Non-best 1cp drop -> excellent (never best)", test_non_best_1cp_drop_is_excellent),
        ("Forced single legal move -> best / forced=True", test_forced_single_legal_move),
        ("Continuous match rating curve delta >= 250 & band check", test_rating_curve_delta_and_cap),
        ("Tactics on real FENs (fork, pin, hanging, backRankMate)", test_tactics_real_fens),
        ("v4.1 aggregate_accuracy = 0.5*(weightedMean+harmonicMean)", test_v41_aggregate_uses_harmonic_and_weighted_midpoint),
        ("v4.1 strict ordering CAPS <= balanced <= Lichess + Check 19", test_v41_accuracy_ordering_strict_caps_le_balanced_le_lichess),
        ("v4.1 non-best 0.1% drop never classified best", test_v41_non_best_tiny_drop_never_best),
        ("v4.1 9. Bg3 inaccuracy strips sacrifice + Check 20", test_v41_sacrifice_stripped_on_inaccuracy_9bg3),
        ("v4.1 receiver never gets mateThreat/checkmatePattern", test_v41_receiver_never_gets_mate_threat_or_checkmate_pattern),
        ("v4.1 all 5 proMetrics compute cleanly without NaN", test_v41_pro_metrics_clean_no_nan),
        ("v4.2 speed budget & adaptive throttle sanity (Check 21)", test_v42_speed_budget_and_adaptive_config),
        ("v4.2 unpunished opponent mistake -> miss", test_v42_missed_opponent_mistake_is_miss),
        ("v4.2 13. O-O-O (cp=295, winLoss=13.8) -> mistake (not blunder)", test_v42_13_ooo_cp295_wl138_is_mistake_not_blunder),
        ("v4.2 blown winning position (60 -> 45, gap=20) -> miss", test_v42_blown_winning_position_is_miss),
        ("v4.2 match performance rating calibration bands (Check 22)", test_v42_match_performance_rating_bands),
        ("v4.2 Caro-Kann Defense: Breyer Variation -> Arabic with no leftovers", test_v42_opening_translation_caro_kann_breyer),
        ("v4.2 matchSummaryVerdictAr generated in clear Arabic", test_v42_match_summary_verdict_ar),
    ]

    for name, fn in tests:
        _run_test(name, fn, results)

    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print(f"\nGolden Test Summary: {passed}/{total} passed")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
