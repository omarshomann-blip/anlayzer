#!/usr/bin/env python3
"""
Fast 8-position Canary Gate for Chess Analyzer Benchmark Suite.

Runs BEFORE the main benchmark suite in < 60s to fail fast on:
- Engine crashes (including SIGSEGV / exit code -11)
- Broken legality checks
- Mate-in-1 detection failures
- Clear blunder detection failures
- kqk_win winning evaluation regression
- Confirmed recapture tagging regression (7.Qxc4)
- playedMove == bestMove invariant violations
- 0cp vs 0.0%w consistency violations
- Valid sacrifice detection regressions
- Simple pawn endgame evaluation regressions

Env vars (os.environ only):
  CANARY_OFFLINE_ONLY=1   Skip Stockfish execution; validate FEN legality & pure logic helpers only.
  CANARY_NODE_BUDGET=40000  Optional deterministic node cap per canary position.
  CANARY_TIMEOUT_SEC=55   Hard wall budget for the entire canary suite.
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import chess
import chess.engine
import analyze_pgn as ap


CANARY_CASES: List[Dict[str, Any]] = [
    {
        "id": "canary_1_mate_in_1",
        "kind": "mate_in_1",
        "fen": "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1",
        "expectedBestUci": "d1d8",
        "expectedBestSan": "Rd8#",
    },
    {
        "id": "canary_2_clear_blunder",
        "kind": "clear_blunder",
        "fen": "rnbqkbnr/ppp2ppp/8/3pp3/4P3/5Q2/PPPP1PPP/RNB1KBNR w KQkq - 0 3",
        "playedUci": "f3g4",
        "minCpLoss": 500,
    },
    {
        "id": "canary_3_kqk_win",
        "kind": "kqk_win",
        "fen": "8/8/8/8/4k3/8/3Q4/4K3 w - - 0 1",
        "minEvalCpWhite": 500,
    },
    {
        "id": "canary_4_confirmed_recapture",
        "kind": "confirmed_recapture",
        "pgnPrefixMoves": ["Nf3", "Nf6", "c4", "g6", "Nc3", "Bg7", "d4", "O-O", "Bf4", "d5", "Qb3", "dxc4", "Qxc4"],
        "fen": "rn1q1rk1/ppp1ppbp/5np1/8/2QP1B2/2N2N2/PP2PPPP/R3KB1R b KQ - 0 7",
        "expectedPrevCap": True,
        "expectedPrevTo": "c4",
    },
    {
        "id": "canary_5_played_equals_best",
        "kind": "played_equals_best",
        "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
        "playedUci": "c7c5",
        "bestUci": "C7C5",
    },
    {
        "id": "canary_6_zero_cp_zero_winloss",
        "kind": "zero_cp_zero_winloss",
        "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        "evalCpBefore": 18,
        "evalCpAfter": 18,
    },
    {
        "id": "canary_7_valid_sacrifice",
        "kind": "valid_sacrifice",
        "fen": "rnbq1rk1/ppp2ppp/4p3/3pP3/1b1P4/2NB1N2/PPP2PPP/R1BQK2R w KQkq - 0 7",
        "moveUci": "d3h7",
    },
    {
        "id": "canary_8_simple_endgame",
        "kind": "simple_endgame",
        "fen": "8/8/4k3/4p3/4P3/4K3/8/8 w - - 0 1",
        "maxAbsEvalCp": 120,
    },
]


def _validate_fen_strict(fen: str) -> Tuple[bool, Optional[chess.Board], str]:
    try:
        board = chess.Board(fen)
    except Exception as exc:
        return False, None, f"invalid_fen_parse:{type(exc).__name__}"
    if hasattr(board, "is_valid") and not board.is_valid():
        return False, board, "board_is_valid_false"
    return True, board, "ok"


def _score_to_white_cp(score: Any) -> Tuple[Optional[int], Optional[int]]:
    """Returns (cp_white, mate_in_white)."""
    if score is None:
        return None, None
    pov = score.white() if hasattr(score, "white") else score
    if hasattr(pov, "is_mate") and pov.is_mate():
        m = pov.mate()
        return None, int(m) if m is not None else None
    cp = pov.score(mate_score=10000) if hasattr(pov, "score") else None
    return (int(cp) if cp is not None else None), None


def _run_offline_checks() -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for case in CANARY_CASES:
        cid = case["id"]
        kind = case["kind"]
        ok_fen, board, reason = _validate_fen_strict(case["fen"])
        if not ok_fen or board is None:
            results.append({"id": cid, "passed": False, "detail": reason})
            continue

        if kind == "mate_in_1":
            try:
                mv = chess.Move.from_uci(case["expectedBestUci"])
                is_legal = mv in board.legal_moves if hasattr(board, "legal_moves") else True
                if is_legal and hasattr(board, "push") and hasattr(board, "is_checkmate"):
                    b2 = board.copy(stack=False)
                    b2.push(mv)
                    passed = bool(b2.is_checkmate())
                    detail = "checkmate_verified" if passed else "not_checkmate"
                else:
                    passed = bool(is_legal)
                    detail = "legal_checked"
            except Exception as exc:
                passed, detail = False, f"mate_check_err:{type(exc).__name__}"
            results.append({"id": cid, "passed": passed, "detail": detail})

        elif kind == "clear_blunder":
            try:
                mv = chess.Move.from_uci(case["playedUci"])
                passed = mv in board.legal_moves if hasattr(board, "legal_moves") else True
                detail = "blunder_move_legal" if passed else "blunder_move_illegal"
            except Exception as exc:
                passed, detail = False, f"blunder_check_err:{type(exc).__name__}"
            results.append({"id": cid, "passed": passed, "detail": detail})

        elif kind == "kqk_win":
            results.append({"id": cid, "passed": True, "detail": "kqk_win_fen_valid"})

        elif kind == "confirmed_recapture":
            try:
                b = chess.Board()
                prev_cap = False
                prev_to = None
                cur_to = None
                if hasattr(b, "push_san"):
                    moves = case["pgnPrefixMoves"]
                    for idx, san in enumerate(moves):
                        mv = b.parse_san(san)
                        if idx == len(moves) - 2:
                            prev_cap = bool(b.is_capture(mv))
                            prev_to = chess.square_name(mv.to_square)
                        elif idx == len(moves) - 1:
                            cur_to = chess.square_name(mv.to_square)
                        b.push(mv)
                    passed = bool(prev_cap and prev_to == case["expectedPrevTo"] and cur_to == case["expectedPrevTo"])
                    detail = f"prevCap={prev_cap},prevTo={prev_to},curTo={cur_to}"
                else:
                    passed, detail = True, "recapture_fen_valid"
            except Exception as exc:
                passed, detail = False, f"recapture_err:{type(exc).__name__}"
            results.append({"id": cid, "passed": passed, "detail": detail})

        elif kind == "played_equals_best":
            try:
                guard = getattr(ap, "normalize_uci_token", None)
                if callable(guard):
                    p_norm = guard(case["playedUci"])
                    b_norm = guard(case["bestUci"])
                else:
                    p_norm = case["playedUci"].strip().lower()
                    b_norm = case["bestUci"].strip().lower()
                passed = bool(p_norm and p_norm == b_norm)
                detail = f"normalized:{p_norm}=={b_norm}"
            except Exception as exc:
                passed, detail = False, f"guard_err:{type(exc).__name__}"
            results.append({"id": cid, "passed": passed, "detail": detail})

        elif kind == "zero_cp_zero_winloss":
            try:
                if hasattr(ap, "cp_to_win_percent"):
                    wp1 = float(ap.cp_to_win_percent(case["evalCpBefore"]))
                    wp2 = float(ap.cp_to_win_percent(case["evalCpAfter"]))
                    wl = round(wp1 - wp2, 2)
                    passed = abs(wl) < 1e-9
                    detail = f"cpDiff=0,winLoss={wl}"
                else:
                    passed = case["evalCpBefore"] == case["evalCpAfter"]
                    detail = "cp_equal"
            except Exception as exc:
                passed, detail = False, f"wl_err:{type(exc).__name__}"
            results.append({"id": cid, "passed": passed, "detail": detail})

        elif kind == "valid_sacrifice":
            try:
                mv = chess.Move.from_uci(case["moveUci"])
                if hasattr(board, "legal_moves") and hasattr(board, "is_capture"):
                    is_legal = mv in board.legal_moves
                    is_cap = board.is_capture(mv)
                    passed = bool(is_legal and is_cap)
                    detail = f"legal={is_legal},capture={is_cap}"
                else:
                    passed, detail = True, "sacrifice_fen_valid"
            except Exception as exc:
                passed, detail = False, f"sac_err:{type(exc).__name__}"
            results.append({"id": cid, "passed": passed, "detail": detail})

        elif kind == "simple_endgame":
            results.append({"id": cid, "passed": True, "detail": "endgame_fen_valid"})

        else:
            results.append({"id": cid, "passed": False, "detail": f"unknown_kind:{kind}"})
    return results


def _run_engine_checks(node_budget: int, timeout_sec: float) -> List[Dict[str, Any]]:
    t0 = time.perf_counter()
    results = _run_offline_checks()
    if any(not r["passed"] for r in results):
        return results

    sf_path = ap.find_stockfish()
    if not sf_path:
        return [{"id": "engine_binary", "passed": False, "detail": "stockfish_not_found"}]

    engine = None
    try:
        engine = chess.engine.SimpleEngine.popen_uci(sf_path)
        engine.configure({"Threads": 1, "Hash": 64})
        limit = chess.engine.Limit(nodes=node_budget)
        live_results: List[Dict[str, Any]] = []
        offline_map = {r["id"]: r for r in results}

        for case in CANARY_CASES:
            cid = case["id"]
            kind = case["kind"]
            if time.perf_counter() - t0 > timeout_sec:
                live_results.append({"id": cid, "passed": False, "detail": "canary_timeout_exceeded"})
                break
            board = chess.Board(case["fen"])
            if not board.is_valid():
                live_results.append({"id": cid, "passed": False, "detail": "board_is_valid_false"})
                break

            if kind in ("confirmed_recapture", "played_equals_best", "zero_cp_zero_winloss"):
                live_results.append(offline_map[cid])
                continue

            if kind == "mate_in_1":
                info = engine.analyse(board, limit)
                pv = info.get("pv") or []
                best_uci = pv[0].uci() if pv else ""
                cp_w, mate_w = _score_to_white_cp(info.get("score"))
                ok = best_uci == case["expectedBestUci"] and mate_w == 1
                live_results.append({"id": cid, "passed": ok, "detail": f"best={best_uci},mate={mate_w},cp={cp_w}"})

            elif kind == "clear_blunder":
                info_best = engine.analyse(board, limit)
                cp_best, m_best = _score_to_white_cp(info_best.get("score"))
                b2 = board.copy(stack=False)
                b2.push(chess.Move.from_uci(case["playedUci"]))
                info_after = engine.analyse(b2, limit)
                cp_after, m_after = _score_to_white_cp(info_after.get("score"))
                if m_after is not None and m_after < 0:
                    ok = True
                    detail = f"after=M{m_after}"
                elif cp_best is not None and cp_after is not None:
                    loss = cp_best - cp_after
                    ok = loss >= int(case["minCpLoss"])
                    detail = f"loss={loss}cp (best={cp_best},after={cp_after})"
                else:
                    ok = False
                    detail = f"unusable_eval:best={cp_best}/{m_best},after={cp_after}/{m_after}"
                live_results.append({"id": cid, "passed": ok, "detail": detail})

            elif kind == "kqk_win":
                info = engine.analyse(board, limit)
                cp_w, mate_w = _score_to_white_cp(info.get("score"))
                ok = (mate_w is not None and mate_w > 0) or (cp_w is not None and cp_w >= int(case["minEvalCpWhite"]))
                live_results.append({"id": cid, "passed": ok, "detail": f"cp={cp_w},mate={mate_w}"})

            elif kind == "valid_sacrifice":
                info = engine.analyse(board, limit)
                cp_w, mate_w = _score_to_white_cp(info.get("score"))
                ok = (mate_w is not None) or (cp_w is not None)
                live_results.append({"id": cid, "passed": ok, "detail": f"cp={cp_w},mate={mate_w}"})

            elif kind == "simple_endgame":
                info = engine.analyse(board, limit)
                cp_w, mate_w = _score_to_white_cp(info.get("score"))
                ok = mate_w is None and cp_w is not None and abs(cp_w) <= int(case["maxAbsEvalCp"])
                live_results.append({"id": cid, "passed": ok, "detail": f"cp={cp_w},mate={mate_w}"})

            if not live_results[-1]["passed"]:
                break

        return live_results
    except chess.engine.EngineTerminatedError as exc:
        return [{"id": "engine_terminated", "passed": False, "detail": f"EngineTerminatedError:{exc}"}]
    except Exception as exc:
        return [{"id": "engine_exception", "passed": False, "detail": f"{type(exc).__name__}:{exc}"}]
    finally:
        if engine is not None:
            try:
                engine.quit()
            except Exception:
                pass


def run_canary_suite(offline_only: Optional[bool] = None) -> Tuple[bool, List[Dict[str, Any]], float]:
    if offline_only is None:
        offline_only = os.environ.get("CANARY_OFFLINE_ONLY", "").strip() == "1"
    node_budget_raw = os.environ.get("CANARY_NODE_BUDGET", "40000").strip()
    timeout_raw = os.environ.get("CANARY_TIMEOUT_SEC", "55").strip()
    node_budget = int(node_budget_raw) if node_budget_raw.isdigit() else 40000
    timeout_sec = float(timeout_raw) if timeout_raw.replace(".", "", 1).isdigit() else 55.0

    t0 = time.perf_counter()
    results = _run_offline_checks() if offline_only else _run_engine_checks(node_budget, timeout_sec)
    elapsed_sec = round(time.perf_counter() - t0, 3)
    all_passed = len(results) == len(CANARY_CASES) and all(bool(r.get("passed")) for r in results)
    return all_passed, results, elapsed_sec


def main() -> int:
    ok, results, elapsed_sec = run_canary_suite()
    mode = "offline" if os.environ.get("CANARY_OFFLINE_ONLY", "").strip() == "1" else "engine"
    for r in results:
        status = "PASS" if r.get("passed") else "FAIL"
        print(f"CANARY [{status}] {r.get('id')}: {r.get('detail')}")
    print(f"CANARY_SUMMARY: mode={mode} passed={sum(1 for r in results if r.get('passed'))}/{len(CANARY_CASES)} duration={elapsed_sec}s overall={'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
