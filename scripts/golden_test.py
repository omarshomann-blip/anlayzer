#!/usr/bin/env python3
"""
Deterministic Stockfish-free Golden Test Suite for scripts/analyze_pgn.py (Schema 4.0, SCRIPT_REV = 400).
Runs cleanly inside GitHub Actions (.github/workflows/golden-test.yml) after installing python-chess.
Exits with code 0 when every check passes, or 1 if any check fails.
"""

from __future__ import annotations

import json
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
        assert raw.get("schemaVersion") == "4.0", f"schemaVersion={raw.get('schemaVersion')}"
        assert int(raw.get("scriptRev", 0)) == ap.SCRIPT_REV == 400, f"scriptRev mismatch: {raw.get('scriptRev')}"
        for section in ("engine", "accuracy", "classificationPresets", "confidenceAndSharpness", "performanceRating", "translations"):
            assert section in raw, f"Missing config section: {section}"
        eng = raw["engine"]
        assert eng["pass1Depth"] == 18 and eng["pass2Depth"] == 22, f"Unexpected depths: {eng}"
        assert eng["pass1MultiPV"] == 3 and eng["pass2MultiPV"] == 4, f"Unexpected MultiPV: {eng}"
        assert eng["hashMB"] == 512 and eng["maxCriticalMoves"] == 45
        for preset in ("standard", "strict", "lenient"):
            assert preset in raw["classificationPresets"], f"Missing preset: {preset}"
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
            loss["winLoss"], loss["cpLoss"], loss["mateEvent"], "e4e5", "h5h7", config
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
        r_good, _ = ap.compute_estimated_rating(6.5, 95.0, None, 20, config)
        r_avg, _ = ap.compute_estimated_rating(21.7, 84.0, None, 20, config)
        assert r_good is not None and r_avg is not None, f"Ratings None: {r_good}, {r_avg}"
        assert r_good <= 2350, f"Unrated cap breached: {r_good}"
        delta = r_good - r_avg
        assert 250 <= delta <= 420, f"Expected delta ~250-400, got {delta} ({r_good} vs {r_avg})"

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

    tests = [
        ("review_config.json integrity & Arabic translations", test_config_integrity),
        ("Delivered checkmate 65. Qg8# -> best / 0 loss", test_delivered_checkmate_qg8),
        ("Lost mate M15 -> +10.4 -> miss / CAPS < 85", test_lost_mate_to_position_miss),
        ("allowed_mate -> blunder (win=65) / mistake (win=10)", test_allowed_mate_blunder_and_mistake),
        ("delayed_mate (M4 -> M10) -> inaccuracy", test_delayed_mate_inaccuracy),
        ("Receiving M10 -> no mateThreat / no backRankMate + Check 18", test_receiving_mate_no_false_mate_threat_or_back_rank),
        ("Non-best 1cp drop -> excellent (never best)", test_non_best_1cp_drop_is_excellent),
        ("Forced single legal move -> best / forced=True", test_forced_single_legal_move),
        ("Logarithmic ACPL rating curve delta 250-400 & cap 2350", test_rating_curve_delta_and_cap),
        ("Tactics on real FENs (fork, pin, hanging, backRankMate)", test_tactics_real_fens),
    ]

    for name, fn in tests:
        _run_test(name, fn, results)

    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print(f"\nGolden Test Summary: {passed}/{total} passed")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
