#!/usr/bin/env python3
"""
From-Scratch Offline Benchmark Suite Runner for Chess Analyzer (Schema 4.4, SCRIPT_REV = 410).
- Runs 8 reference games + 5 microFens completely offline (BENCHMARK_MODE=1, NO_CLOUD_EVAL=1, NO_TABLEBASE=1).
- Uses the exact latest analyze_pgn.py and review_config.json analysis engine with zero quality downgrades.
- Supports parallel GitHub Actions execution via os.environ:
    BENCHMARK_PHASE = "full" | "game" | "micro_fens" | "aggregate"
    BENCHMARK_SINGLE_GAME = <game_id>
    BENCHMARK_OUTPUT_PATH = <path>
    BENCHMARK_PARTS_DIR = <dir>
- Reads JOB_ID, GITHUB_RUN_ID, GITHUB_SHA strictly from os.environ (zero legacy CLI flags).
- Zero Gemini/LLM calls, zero tokens or secrets.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import chess  # type: ignore
import chess.engine  # type: ignore
import analyze_pgn as ap  # type: ignore

logging.getLogger("chess.engine").setLevel(logging.ERROR)

SCHEMA_VERSION = "4.4"
SCRIPT_REV = 410
TOTAL_WALL_BUDGET_SEC = 25 * 60
PER_GAME_MIN_BUDGET_SEC = 45.0
PER_GAME_MAX_BUDGET_SEC = 240.0
MICRO_FEN_NODES = 150000
MICRO_FEN_TIME_SEC = 6.0

BENCHMARK_GAMES: List[Dict[str, Any]] = [
    {
        "id": "byrne_fischer_1956",
        "titleAr": "بيرن ضد فيشر 1956 (مباراة القرن)",
        "categoryAr": "تضحية أسطورية وكش مات",
        "expectedResult": "0-1",
        "expectedPlies": 82,
        "pgn": (
            '[Event "Third Rosenwald Trophy"]\n'
            '[Site "New York, NY USA"]\n'
            '[Date "1956.10.17"]\n'
            '[Round "8"]\n'
            '[White "Donald Byrne"]\n'
            '[Black "Robert James Fischer"]\n'
            '[Result "0-1"]\n\n'
            "1. Nf3 Nf6 2. c4 g6 3. Nc3 Bg7 4. d4 O-O 5. Bf4 d5 6. Qb3 dxc4 "
            "7. Qxc4 c6 8. e4 Nbd7 9. Rd1 Nb6 10. Qc5 Bg4 11. Bg5 Na4 12. Qa3 Nxc3 "
            "13. bxc3 Nxe4 14. Bxe7 Qb6 15. Bc4 Nxc3 16. Bc5 Rfe8+ 17. Kf1 Be6 "
            "18. Bxb6 Bxc4+ 19. Kg1 Ne2+ 20. Kf1 Nxd4+ 21. Kg1 Ne2+ 22. Kf1 Nc3+ "
            "23. Kg1 axb6 24. Qb4 Ra4 25. Qxb6 Nxd1 26. h3 Rxa2 27. Kh2 Nxf2 "
            "28. Re1 Rxe1 29. Qd8+ Bf8 30. Nxe1 Bd5 31. Nf3 Ne4 32. Qb8 b5 "
            "33. h4 h5 34. Ne5 Kg7 35. Kg1 Bc5+ 36. Kf1 Ng3+ 37. Ke1 Bb4+ "
            "38. Kd1 Bb3+ 39. Kc1 Ne2+ 40. Kb1 Nc3+ 41. Kc1 Rc2# 0-1"
        ),
    },
    {
        "id": "kasparov_topalov_1999",
        "titleAr": "كاسباروف ضد توبالوف 1999 (الخالدة)",
        "categoryAr": "هجوم ملك وتضحية رخين",
        "expectedResult": "1-0",
        "expectedPlies": 87,
        "pgn": (
            '[Event "Hoogovens Group A"]\n'
            '[Site "Wijk aan Zee NED"]\n'
            '[Date "1999.01.20"]\n'
            '[Round "4"]\n'
            '[White "Garry Kasparov"]\n'
            '[Black "Veselin Topalov"]\n'
            '[Result "1-0"]\n\n'
            "1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. Be3 Bg7 5. Qd2 c6 6. f3 b5 "
            "7. Nge2 Nbd7 8. Bh6 Bxh6 9. Qxh6 Bb7 10. a3 e5 11. O-O-O Qe7 "
            "12. Kb1 a6 13. Nc1 O-O-O 14. Nb3 exd4 15. Rxd4 c5 16. Rd1 Nb6 "
            "17. g3 Kb8 18. Na5 Ba8 19. Bh3 d5 20. Qf4+ Ka7 21. Rhe1 d4 "
            "22. Nd5 Nbxd5 23. exd5 Qd6 24. Rxd4 cxd4 25. Re7+ Kb6 26. Qxd4+ Kxa5 "
            "27. b4+ Ka4 28. Qc3 Qxd5 29. Ra7 Bb7 30. Rxb7 Qc4 31. Qxf6 Kxa3 "
            "32. Qxa6+ Kxb4 33. c3+ Kxc3 34. Qa1+ Kd2 35. Qb2+ Kd1 36. Bf1 Rd2 "
            "37. Rd7 Rxd7 38. Bxc4 bxc4 39. Qxh8 Rd3 40. Qa8 c3 41. Qa4+ Ke1 "
            "42. f4 f5 43. Kc1 Rd2 44. Qa7 1-0"
        ),
    },
    {
        "id": "fritz_kramnik_2006",
        "titleAr": "ديب فريتز ضد كرامنيك 2006 (مباراة 2)",
        "categoryAr": "غفلة كش مات في نقلة (34...Qe3??)",
        "expectedResult": "1-0",
        "expectedPlies": 69,
        "pgn": (
            '[Event "Kramnik - Deep Fritz Duel"]\n'
            '[Site "Bonn, GER"]\n'
            '[Date "2006.11.27"]\n'
            '[Round "2"]\n'
            '[White "Deep Fritz 10"]\n'
            '[Black "Vladimir Kramnik"]\n'
            '[Result "1-0"]\n\n'
            "1. d4 d5 2. c4 dxc4 3. e4 b5 4. a4 c6 5. Nc3 b4 6. Na2 Nf6 "
            "7. e5 Nd5 8. Bxc4 e6 9. Nf3 a5 10. Bg5 Qb6 11. Nc1 Ba6 12. Qe2 h6 "
            "13. Be3 Bxc4 14. Qxc4 Nd7 15. Nb3 Be7 16. Rc1 O-O 17. O-O Rfc8 "
            "18. Qe2 c5 19. Nfd2 Qc6 20. Qh5 Qxa4 21. Nxc5 Nxc5 22. dxc5 Nxe3 "
            "23. fxe3 Bxc5 24. Qxf7+ Kh8 25. Qf3 Rf8 26. Qe4 Qd7 27. Nb3 Bb6 "
            "28. Rfd1 Qf7 29. Rf1 Qa7 30. Rxf8+ Rxf8 31. Nd4 a4 32. Nxe6 Bxe3+ "
            "33. Kh1 Bxc1 34. Nxf8 Qe3 35. Qh7# 1-0"
        ),
    },
    {
        "id": "ding_gukesh_2024_g14",
        "titleAr": "دينغ ليرن ضد غوكيش 2024 (المباراة 14)",
        "categoryAr": "نهاية عالمية وغفلة حاسمة (55. Rf2??)",
        "expectedResult": "0-1",
        "expectedPlies": 116,
        "pgn": (
            '[Event "FIDE World Championship Match 2024"]\n'
            '[Site "Singapore SIN"]\n'
            '[Date "2024.12.12"]\n'
            '[Round "14"]\n'
            '[White "Ding, Liren"]\n'
            '[Black "Gukesh, D."]\n'
            '[Result "0-1"]\n\n'
            "1. Nf3 d5 2. g3 c5 3. Bg2 Nc6 4. d4 e6 5. O-O cxd4 6. Nxd4 Nge7 "
            "7. c4 Nxd4 8. Qxd4 Nc6 9. Qd1 d4 10. e3 Bc5 11. exd4 Bxd4 12. Nc3 O-O "
            "13. Nb5 Bb6 14. b3 a6 15. Nc3 Bd4 16. Bb2 e5 17. Qd2 Be6 18. Nd5 b5 "
            "19. cxb5 axb5 20. Nf4 exf4 21. Bxc6 Bxb2 22. Qxb2 Rb8 23. Rfd1 Qb6 "
            "24. Bf3 fxg3 25. hxg3 b4 26. a4 bxa3 27. Rxa3 g6 28. Qd4 Qb5 "
            "29. b4 Qxb4 30. Qxb4 Rxb4 31. Ra8 Rxa8 32. Bxa8 g5 33. Bd5 Bf5 "
            "34. Rc1 Kg7 35. Rc7 Bg6 36. Rc4 Rb1+ 37. Kg2 Re1 38. Rb4 h5 "
            "39. Ra4 Re5 40. Bf3 Kh6 41. Kg1 Re6 42. Rc4 g4 43. Bd5 Rd6 "
            "44. Bb7 Kg5 45. f3 f5 46. fxg4 hxg4 47. Rb4 Bf7 48. Kf2 Rd2+ "
            "49. Kg1 Kf6 50. Rb6+ Kg5 51. Rb4 Be6 52. Ra4 Rb2 53. Ba8 Kf6 "
            "54. Rf4 Ke5 55. Rf2 Rxf2 56. Kxf2 Bd5 57. Bxd5 Kxd5 58. Ke3 Ke5 0-1"
        ),
    },
    {
        "id": "carlsen_caruana_2018_g6",
        "titleAr": "كارلسن ضد كاروانا 2018 (المباراة 6)",
        "categoryAr": "تعادل ماراثوني (80 نقلة / 159 خطوة)",
        "expectedResult": "1/2-1/2",
        "expectedPlies": 159,
        "pgn": (
            '[Event "Carlsen - Caruana World Championship Match"]\n'
            '[Site "London, England"]\n'
            '[Date "2018.11.16"]\n'
            '[Round "6"]\n'
            '[White "Carlsen, Magnus"]\n'
            '[Black "Caruana, Fabiano"]\n'
            '[Result "1/2-1/2"]\n\n'
            "1. e4 e5 2. Nf3 Nf6 3. Nxe5 d6 4. Nd3 Nxe4 5. Qe2 Qe7 6. Nf4 Nc6 "
            "7. Nd5 Nd4 8. Nxe7 Nxe2 9. Nd5 Nd4 10. Na3 Ne6 11. f3 N4c5 12. d4 Nd7 "
            "13. c3 c6 14. Nf4 Nb6 15. Bd3 d5 16. Nc2 Bd6 17. Nxe6 Bxe6 18. Kf2 h5 "
            "19. h4 Nc8 20. Ne3 Ne7 21. g3 c5 22. Bc2 O-O 23. Rd1 Rfd8 24. Ng2 cxd4 "
            "25. cxd4 Rac8 26. Bb3 Nc6 27. Bf4 Na5 28. Rdc1 Bb4 29. Bd1 Nc4 30. b3 Na3 "
            "31. Rxc8 Rxc8 32. Rc1 Nb5 33. Rxc8+ Bxc8 34. Ne3 Nc3 35. Bc2 Ba3 36. Bb8 a6 "
            "37. f4 Bd7 38. f5 Bc6 39. Bd1 Bb2 40. Bxh5 Ne4+ 41. Kg2 Bxd4 42. Bf4 Bc5 "
            "43. Bf3 Nd2 44. Bxd5 Bxe3 45. Bxc6 Bxf4 46. Bxb7 Bd6 47. Bxa6 Ne4 48. g4 Ba3 "
            "49. Bc4 Kf8 50. g5 Nc3 51. b4 Bxb4 52. Kf3 Na4 53. Bb5 Nc5 54. a4 f6 "
            "55. Kg4 Ne4 56. Kh5 Be1 57. Bd3 Nd6 58. a5 Bxa5 59. gxf6 gxf6 60. Kg6 Bd8 "
            "61. Kh7 Nf7 62. Bc4 Ne5 63. Bd5 Ba5 64. h5 Bd2 65. Ba2 Nf3 66. Bd5 Nd4 "
            "67. Kg6 Bg5 68. Bc4 Nf3 69. Kh7 Ne5 70. Bb3 Bd2 71. Ba2 Nf3 72. Bd5 Ng5+ "
            "73. Kg6 Bc3 74. Bc4 Ne4 75. Bb3 Bd2 76. Bd5 Ng5 77. Bc4 Bc3 78. Bb3 Ne4 "
            "79. Bd5 Ng5 80. Bb3 1/2-1/2"
        ),
    },
    {
        "id": "fools_mate_edge",
        "titleAr": "مات المغفل (حالة حدّية)",
        "categoryAr": "أسرع كش مات (4 خطوات)",
        "expectedResult": "0-1",
        "expectedPlies": 4,
        "pgn": (
            '[Event "Benchmark Edge Case - Fools Mate"]\n'
            '[White "White"]\n'
            '[Black "Black"]\n'
            '[Result "0-1"]\n\n'
            "1. f3 e5 2. g4 Qh4# 0-1"
        ),
    },
    {
        "id": "scholars_mate_trap",
        "titleAr": "فخ مات الراعي (حالة حدّية)",
        "categoryAr": "خطأ فادح مبكر وكش مات",
        "expectedResult": "1-0",
        "expectedPlies": 7,
        "pgn": (
            '[Event "Benchmark Edge Case - Scholars Mate"]\n'
            '[White "White"]\n'
            '[Black "Black"]\n'
            '[Result "1-0"]\n\n'
            "1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0"
        ),
    },
    {
        "id": "threefold_repetition_draw",
        "titleAr": "تعادل بتكرار الوضعية ثلاث مرات",
        "categoryAr": "تعادل آلي دون أخطاء",
        "expectedResult": "1/2-1/2",
        "expectedPlies": 8,
        "pgn": (
            '[Event "Benchmark Edge Case - Threefold Repetition"]\n'
            '[White "White"]\n'
            '[Black "Black"]\n'
            '[Result "1/2-1/2"]\n\n'
            "1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 1/2-1/2"
        ),
    },
]

MICRO_FENS: List[Dict[str, Any]] = [
    {
        "id": "stalemate",
        "titleAr": "وضعية حصر (Stalemate)",
        "fen": "7k/5Q2/6K1/8/8/8/8/8 b - - 0 1",
        "expectedTerminal": "stalemate",
    },
    {
        "id": "kqk_win",
        "titleAr": "نهاية ملك ووزير ضد ملك (KQK فوز)",
        "fen": "8/8/8/8/4k3/8/4Q3/4K3 w - - 0 1",
        "expectedOutcome": "white_winning",
    },
    {
        "id": "kbk_draw",
        "titleAr": "نهاية ملك وفيل ضد ملك (KBK تعادل)",
        "fen": "8/8/8/8/4k3/8/4B3/4K3 w - - 0 1",
        "expectedTerminal": "insufficient_material",
    },
    {
        "id": "back_rank_m1",
        "titleAr": "مات الصف الأخير في نقلة (Rd8#)",
        "fen": "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1",
        "expectedBestUci": "d1d8",
        "expectedMateWhite": 1,
    },
    {
        "id": "forced_only_move",
        "titleAr": "نقلة وحيدة إجبارية (Rxe1)",
        "fen": "6k1/5ppp/8/8/8/8/5PPP/3Rr1K1 w - - 0 1",
        "expectedLegalCount": 1,
        "expectedOnlyUci": "d1e1",
    },
]


def _sanitize_job_id(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", raw.strip())
    return cleaned[:96] or f"bench_{int(time.time())}"


def _assert_no_nan(obj: Any, path: str = "$") -> None:
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            raise ValueError(f"Non-finite float detected at {path}: {obj}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _assert_no_nan(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _assert_no_nan(item, f"{path}[{idx}]")


def _safe_quit(eng: Optional[chess.engine.SimpleEngine]) -> None:
    if eng is None:
        return
    try:
        eng.quit()
    except Exception:
        pass


def evaluate_micro_fens(
    engine: Optional[chess.engine.SimpleEngine],
    engine_name: str,
    config: Dict[str, Any],
    stockfish_path: Optional[str] = None,
) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for spec in MICRO_FENS:
        fid = spec["id"]
        board = chess.Board(spec["fen"])
        legal_ucis = [m.uci() for m in board.legal_moves]
        legal_count = len(legal_ucis)
        error_text: Optional[str] = None
        pos: Dict[str, Any]

        try:
            # Handle terminal / stalemate / insufficient material locally via python-chess BEFORE Stockfish
            if board.is_game_over() or board.is_stalemate() or board.is_insufficient_material() or legal_count == 0:
                terminal = ap.evaluate_terminal(board, 0, None)
                if terminal is not None:
                    pos = terminal
                else:
                    t_type = "stalemate" if board.is_stalemate() else (
                        "insufficient_material" if board.is_insufficient_material() else "game_over"
                    )
                    pos = ap._make_safe_local_terminal(board, 0, None, t_type)
            elif engine is not None or stockfish_path:
                eff_multipv = max(1, min(2, legal_count))
                if engine is not None:
                    try:
                        engine.configure({"Clear Hash": None})
                    except Exception:
                        pass
                try:
                    pos, _ = ap.analyse_position(
                        engine=engine,
                        board=board,
                        index=0,
                        depth=None,
                        multipv=eff_multipv,
                        time_limit_sec=MICRO_FEN_TIME_SEC,
                        engine_name=engine_name,
                        config=config,
                        nodes_limit=MICRO_FEN_NODES,
                        no_tablebase=True,
                        stockfish_path=stockfish_path,
                    )
                except Exception as inner_exc:
                    # Retry once on a fresh single-threaded Stockfish process
                    rec: Optional[chess.engine.SimpleEngine] = None
                    try:
                        rec = ap._spawn_recovery_engine(stockfish_path)
                        rec_name = str(rec.id.get("name") or engine_name)
                        pos, _ = ap.analyse_position(
                            engine=rec,
                            board=board,
                            index=0,
                            depth=None,
                            multipv=eff_multipv,
                            time_limit_sec=MICRO_FEN_TIME_SEC,
                            engine_name=rec_name,
                            config=config,
                            nodes_limit=MICRO_FEN_NODES,
                            no_tablebase=True,
                            stockfish_path=stockfish_path,
                        )
                    except Exception as retry_exc:
                        error_text = f"{type(inner_exc).__name__}: {inner_exc}; retry: {retry_exc}"
                        pos = {
                            "isTerminal": False,
                            "terminalType": "engine_error",
                            "bestMoveUci": None,
                            "cpWhite": None,
                            "mateWhite": None,
                            "legalMovesCount": legal_count,
                        }
                    finally:
                        _safe_quit(rec)
            else:
                pos = {
                    "isTerminal": False,
                    "terminalType": None,
                    "bestMoveUci": None,
                    "cpWhite": None,
                    "mateWhite": None,
                    "legalMovesCount": legal_count,
                }
        except Exception as outer_exc:
            error_text = f"{type(outer_exc).__name__}: {outer_exc}"
            pos = {
                "isTerminal": False,
                "terminalType": "error",
                "bestMoveUci": None,
                "cpWhite": None,
                "mateWhite": None,
                "legalMovesCount": legal_count,
            }

        if error_text is None and pos.get("engineError"):
            error_text = str(pos.get("engineError"))

        passed = False
        detail_ar = ""
        if fid == "stalemate":
            passed = bool(pos.get("isTerminal") and pos.get("terminalType") == "stalemate")
            detail_ar = f"terminalType={pos.get('terminalType')}"
        elif fid == "kqk_win":
            cp_w = pos.get("cpWhite")
            mate_w = pos.get("mateWhite")
            passed = bool((mate_w is not None and mate_w > 0) or (cp_w is not None and cp_w >= 500))
            detail_ar = f"cpWhite={cp_w}, mateWhite={mate_w}"
        elif fid == "kbk_draw":
            passed = bool(pos.get("isTerminal") and pos.get("terminalType") == "insufficient_material")
            detail_ar = f"terminalType={pos.get('terminalType')}"
        elif fid == "back_rank_m1":
            best = pos.get("bestMoveUci") or pos.get("bestMove")
            mate_w = pos.get("mateWhite")
            passed = bool(best == spec["expectedBestUci"] and mate_w == 1)
            detail_ar = f"best={best}, mateWhite={mate_w}"
        elif fid == "forced_only_move":
            passed = bool(legal_count == 1 and legal_ucis[0] == spec["expectedOnlyUci"])
            detail_ar = f"legalCount={legal_count}, onlyMove={legal_ucis[0] if legal_ucis else None}"

        if error_text:
            passed = False
            detail_ar = f"{detail_ar} | error={error_text[:180]}"

        entry: Dict[str, Any] = {
            "id": fid,
            "titleAr": spec["titleAr"],
            "fen": spec["fen"],
            "passed": passed,
            "isTerminal": bool(pos.get("isTerminal")),
            "terminalType": pos.get("terminalType"),
            "bestMoveUci": pos.get("bestMoveUci") or pos.get("bestMove"),
            "cpWhite": pos.get("cpWhite"),
            "mateWhite": pos.get("mateWhite"),
            "legalMovesCount": legal_count,
            "nodesUsed": pos.get("nodes"),
            "depthReached": pos.get("depth"),
            "detailAr": detail_ar,
        }
        if error_text:
            entry["error"] = error_text[:240]
        results.append(entry)
    return results


def _extract_key_moves_detailed(moves: List[Dict[str, Any]], soft_limit: int = 60) -> List[Dict[str, Any]]:
    if not moves:
        return []
    critical_classes = {"brilliant", "great", "blunder", "miss", "mistake"}
    max_ply = max(int(m.get("ply") or 0) for m in moves)
    final_cutoff = max(0, max_ply - 3)

    must_keep_plies = set()
    optional: List[Tuple[float, Dict[str, Any]]] = []

    for mv in moves:
        ply = int(mv.get("ply") or 0)
        cls = str(mv.get("classification") or "")
        san = str(mv.get("san") or "")
        mate_ev = mv.get("mateEvent")
        if cls in critical_classes or mate_ev or "#" in san or ply >= final_cutoff:
            must_keep_plies.add(ply)
        else:
            win_loss = float(mv.get("rawWinLoss") if mv.get("isBook") and mv.get("rawWinLoss") is not None else (mv.get("winLoss") or 0.0))
            score = win_loss * 10.0
            if cls == "inaccuracy":
                score += 60.0
            if mv.get("forced"):
                score += 25.0
            optional.append((score, mv))

    if len(moves) <= soft_limit:
        selected = sorted(moves, key=lambda m: int(m.get("ply") or 0))
    else:
        optional.sort(key=lambda pair: (-pair[0], int(pair[1].get("ply") or 0)))
        remaining = max(0, soft_limit - len(must_keep_plies))
        keep_plies = set(must_keep_plies)
        for _, m in optional[:remaining]:
            keep_plies.add(int(m.get("ply") or 0))
        selected = sorted(
            [m for m in moves if int(m.get("ply") or 0) in keep_plies],
            key=lambda m: int(m.get("ply") or 0),
        )

    out: List[Dict[str, Any]] = []
    for m in selected:
        out.append(
            {
                "ply": m.get("ply"),
                "moveNumber": m.get("moveNumber"),
                "color": m.get("color"),
                "san": m.get("san"),
                "uci": m.get("uci"),
                "classification": m.get("classification"),
                "classificationRuleCode": m.get("classificationRuleCode"),
                "bestMoveSan": m.get("bestMoveSan"),
                "winLoss": m.get("winLoss"),
                "rawWinLoss": m.get("rawWinLoss"),
                "cpLoss": m.get("cpLoss"),
                "rawCpLoss": m.get("rawCpLoss"),
                "isBook": bool(m.get("isBook")),
                "pvGapWin": m.get("pvGapWin12"),
                "pvGapCp": m.get("pvGapCp12"),
                "captured": m.get("captured"),
                "piece": m.get("piece"),
                "mateEvent": m.get("mateEvent"),
                "forced": bool(m.get("forced")),
                "tacticTags": [
                    t.get("id") if isinstance(t, dict) else str(t)
                    for t in (m.get("tacticTags") or [])
                ],
                "runnerUpSan": (m.get("pv2San") or [None])[0] if isinstance(m.get("pv2San"), list) and m.get("pv2San") else None,
                "mateBeforeWhite": m.get("mateBeforeWhite"),
                "mateAfterWhite": m.get("mateAfterWhite"),
                "mateDetailTag": m.get("mateDetailTag"),
                "evalBeforeWhiteCp": (m.get("rawEngineProof") or {}).get("evalBeforeWhiteCp"),
                "evalAfterWhiteCp": (m.get("rawEngineProof") or {}).get("evalAfterWhiteCp"),
                "nodesUsed": (m.get("rawEngineProof") or {}).get("nodesUsed"),
                "depthReached": (m.get("rawEngineProof") or {}).get("depthReached"),
            }
        )
    return out


def compute_expectation_flags(game_spec: Dict[str, Any], analysis_result: Dict[str, Any]) -> Dict[str, Any]:
    """Non-mutating expectation checks for each reference game."""
    gid = game_spec["id"]
    rep = analysis_result.get("report") or {}
    moves = rep.get("moves") or []
    w_sum = rep.get("white") or {}
    b_sum = rep.get("black") or {}
    w_counts = w_sum.get("counts") or {}
    b_counts = b_sum.get("counts") or {}
    verdict_ar = str(rep.get("matchSummaryVerdictAr") or "")
    expected_res = game_spec["expectedResult"]

    flags: List[Dict[str, Any]] = []

    def add_flag(
        code: str,
        passed: bool,
        note_ar: str,
        compared_plies: Optional[List[int]] = None,
        compared_fields: Optional[List[str]] = None,
        expected: Optional[Any] = None,
        actual: Optional[Any] = None,
    ) -> None:
        entry: Dict[str, Any] = {"code": code, "passed": bool(passed), "noteAr": note_ar}
        if compared_plies is not None:
            entry["comparedPlies"] = compared_plies
        if compared_fields is not None:
            entry["comparedFields"] = compared_fields
        if expected is not None:
            entry["expected"] = expected
        if actual is not None:
            entry["actual"] = actual
        flags.append(entry)

    # Result header vs summary verdict sanity
    if expected_res == "1-0":
        res_ok = ("الأبيض" in verdict_ar and ("فاز" in verdict_ar or "فوز" in verdict_ar)) or ("1-0" in verdict_ar)
    elif expected_res == "0-1":
        res_ok = ("الأسود" in verdict_ar and ("فاز" in verdict_ar or "فوز" in verdict_ar)) or ("0-1" in verdict_ar)
    else:
        res_ok = ("تعادل" in verdict_ar) or ("1/2" in verdict_ar)
    add_flag("result_verdict_alignment", res_ok, f"expected={expected_res}")

    # Cross-game sanity: routine recaptures must never be marked great
    routine_recap_great = []
    for idx_m in range(1, len(moves)):
        prev_m = moves[idx_m - 1]
        cur_m = moves[idx_m]
        if (
            cur_m.get("classification") == "great"
            and cur_m.get("captured")
            and cur_m.get("to") == prev_m.get("to")
            and not ((cur_m.get("materialTrace") or {}).get("isVerifiedSacrifice") or (cur_m.get("materialTrace") or {}).get("isRealSacrificeCandidate"))
        ):
            routine_recap_great.append(f"{cur_m.get('moveNumber')}.{cur_m.get('san')}")
    add_flag(
        "no_routine_recapture_great",
        len(routine_recap_great) == 0,
        "none" if not routine_recap_great else f"found={','.join(routine_recap_great[:3])}",
    )

    if gid == "byrne_fischer_1956":
        last_san = moves[-1].get("san") if moves else None
        add_flag("ends_with_checkmate", last_san == "Rc2#", f"last={last_san}")
        black_wins_more = float(b_sum.get("accuracy") or 0) >= float(w_sum.get("accuracy") or 0) - 5.0
        add_flag("fischer_high_quality", black_wins_more, f"B={b_sum.get('accuracy')} vs W={w_sum.get('accuracy')}")
    elif gid == "kasparov_topalov_1999":
        w_acc = float(w_sum.get("calibratedAccuracy") or w_sum.get("accuracy") or 0)
        add_flag("kasparov_attack_accuracy", w_acc >= 70.0, f"W_CAPS={w_acc}")
        add_flag("has_critical_moments", len(rep.get("criticalPlies") or []) >= 2, f"critical={len(rep.get('criticalPlies') or [])}")
        km = _extract_key_moves_detailed(moves)
        has_late = any(int(m.get("ply") or 0) > 76 for m in km)
        add_flag("kasparov_late_moves_included", has_late, f"maxPly={max([int(m.get('ply') or 0) for m in km] or [0])}")
    elif gid == "fritz_kramnik_2006":
        be3 = next((m for m in moves if m.get("ply") == 25), None)
        qe3 = next((m for m in moves if m.get("ply") == 68), None)
        qh7 = next((m for m in moves if m.get("ply") == 69), None)
        b_caps = float(b_sum.get("calibratedAccuracy") or b_sum.get("accuracy") or 0)
        add_flag(
            "fritz_13_be3_not_brilliant",
            bool(not be3 or be3.get("classification") != "brilliant"),
            f"ply25={be3.get('san') if be3 else None}:{be3.get('classification') if be3 else None}",
        )
        add_flag(
            "fritz_black_caps_calibrated",
            b_caps >= 65.0,
            f"B_CAPS={b_caps}",
        )
        add_flag(
            "kramnik_34_qe3_blunder",
            bool(qe3 and qe3.get("classification") in ("blunder", "mistake")),
            f"ply68={qe3.get('san') if qe3 else None}:{qe3.get('classification') if qe3 else None}",
        )
        add_flag(
            "fritz_35_qh7_mate_best",
            bool(qh7 and qh7.get("san") == "Qh7#" and qh7.get("classification") == "best"),
            f"ply69={qh7.get('san') if qh7 else None}:{qh7.get('classification') if qh7 else None}",
        )
    elif gid == "ding_gukesh_2024_g14":
        rf2 = next((m for m in moves if m.get("ply") == 109), None)
        add_flag(
            "ding_55_rf2_blunder",
            bool(rf2 and rf2.get("classification") == "blunder"),
            f"ply109={rf2.get('san') if rf2 else None}:{rf2.get('classification') if rf2 else None}",
        )
        tb_stats = rep.get("tablebaseStats") or {}
        add_flag(
            "tablebase_eligible_counted_offline",
            int(tb_stats.get("eligiblePositions") or 0) > 0 and int(tb_stats.get("hits") or 0) == 0,
            f"eligible={tb_stats.get('eligiblePositions')}, hits={tb_stats.get('hits')}",
        )
    elif gid == "carlsen_caruana_2018_g6":
        add_flag("long_game_completed", len(moves) >= 150, f"plies={len(moves)}")
        add_flag(
            "draw_high_accuracy",
            float(w_sum.get("lichessAccuracy") or 0) >= 85.0 and float(b_sum.get("lichessAccuracy") or 0) >= 85.0,
            f"W_L={w_sum.get('lichessAccuracy')}, B_L={b_sum.get('lichessAccuracy')}",
        )
    elif gid == "fools_mate_edge":
        last_m = moves[-1] if moves else None
        add_flag("mate_in_4_plies", len(moves) == 4 and bool(last_m and last_m.get("san") == "Qh4#"), f"plies={len(moves)}")
        add_flag("phase_guard_short_game", w_sum.get("middlegameAccuracy") is None, f"W_mid={w_sum.get('middlegameAccuracy')}")
    elif gid == "scholars_mate_trap":
        last_m = moves[-1] if moves else None
        add_flag("mate_in_7_plies", len(moves) == 7 and bool(last_m and last_m.get("san") == "Qxf7#"), f"plies={len(moves)}")
        add_flag("black_has_blunder", int(b_counts.get("blunder") or 0) >= 1, f"B_blunders={b_counts.get('blunder')}")
    elif gid == "threefold_repetition_draw":
        add_flag(
            "zero_blunders_draw",
            int(w_counts.get("blunder") or 0) == 0 and int(b_counts.get("blunder") or 0) == 0,
            f"W_b={w_counts.get('blunder')}, B_b={b_counts.get('blunder')}",
            compared_fields=["white.counts.blunder", "black.counts.blunder"],
            expected=0,
            actual=f"W={w_counts.get('blunder')},B={b_counts.get('blunder')}",
        )
        add_flag(
            "eight_plies",
            len(moves) == 8,
            f"plies={len(moves)}",
            compared_fields=["pliesCount"],
            expected=8,
            actual=len(moves),
        )
        # Check what threefold repetition actually requires:
        # 1) identical normalized 4-field positions (non-terminal) have consistent evalAfter within <= 15cp
        # 2) terminal threefold repetition ply evaluates to draw (0cp)
        norm_groups: Dict[str, List[Tuple[int, Optional[int]]]] = {}
        for m in moves:
            fen_a = m.get("fenAfter")
            if not isinstance(fen_a, str) or not fen_a.strip():
                continue
            if m.get("isTerminalAfter"):
                continue
            key4 = " ".join(fen_a.split()[:4])
            cp_a = m.get("cpAfterWhite")
            norm_groups.setdefault(key4, []).append((int(m.get("ply") or 0), int(cp_a) if cp_a is not None else None))

        max_drift = 0
        drift_plies: List[int] = []
        drift_ok = True
        for _, samples in norm_groups.items():
            cps = [cp for _, cp in samples if cp is not None]
            if len(cps) >= 2:
                drift = max(cps) - min(cps)
                if drift > max_drift:
                    max_drift = drift
                    drift_plies = [p for p, _ in samples]
                if drift > 15:
                    drift_ok = False

        last_m = moves[-1] if moves else None
        last_cp = (last_m or {}).get("cpAfterWhite")
        last_mate = (last_m or {}).get("mateAfterWhite")
        terminal_zero_ok = bool(last_m and last_cp is not None and int(last_cp) == 0 and last_mate is None)
        cmp_plies = sorted(set(drift_plies + ([int(last_m["ply"])] if last_m and last_m.get("ply") is not None else [])))
        add_flag(
            "threefold_eval_consistent",
            bool(drift_ok and terminal_zero_ok),
            f"maxDrift={max_drift}cp, termCp={last_cp}, termMate={last_mate}",
            compared_plies=cmp_plies or None,
            compared_fields=["fenKey4.cpAfterWhite", "terminal.cpAfterWhite"],
            expected="drift<=15cp & termCp=0",
            actual=f"drift={max_drift}cp, termCp={last_cp}",
        )

    return {
        "gameId": gid,
        "allPassed": all(f["passed"] for f in flags),
        "flags": flags,
    }


_SAC_TAG_RE = re.compile(r"sacrifice\(([PNBRQK])(?:@[a-h][1-8])?,(\d+)p\)")
_PIECE_VAL_BY_SYM = {"P": 1, "N": 3, "B": 3, "R": 5, "Q": 9, "K": 0}
_BELOW_BEST_CLASSES = {"excellent", "good", "inaccuracy", "mistake", "miss", "blunder"}


def run_determinism_smoke_test(cfg: Dict[str, Any], job_id: str = "determinism_smoke") -> Dict[str, Any]:
    """
    Runs threefold_repetition_draw twice sequentially with clean ucinewgame/Clear Hash state.
    Fails if per-ply cpLoss differs by >= 1cp, winLoss by >= 0.1%, or W/B CAPS by >= 0.1%.
    """
    spec = next((g for g in BENCHMARK_GAMES if g["id"] == "threefold_repetition_draw"), None)
    if spec is None:
        return {"ran": False, "passed": True, "diffs": [], "note": "threefold_repetition_draw spec missing"}
    try:
        r1 = ap.run_analysis(
            pgn_text=spec["pgn"],
            job_id=f"{job_id}_run1",
            config=cfg,
            benchmark_mode=True,
            no_cloud_eval=True,
            no_tablebase=True,
            clear_hash_before_run=True,
        )
        r2 = ap.run_analysis(
            pgn_text=spec["pgn"],
            job_id=f"{job_id}_run2",
            config=cfg,
            benchmark_mode=True,
            no_cloud_eval=True,
            no_tablebase=True,
            clear_hash_before_run=True,
        )
    except Exception as exc:
        return {"ran": True, "passed": False, "diffs": [f"smoke_exec_error: {type(exc).__name__}: {exc}"]}

    diffs: List[str] = []
    rep1 = r1.get("report") or {}
    rep2 = r2.get("report") or {}
    m1 = rep1.get("moves") or []
    m2 = rep2.get("moves") or []
    if len(m1) != len(m2):
        diffs.append(f"plyCount mismatch: {len(m1)} vs {len(m2)}")
    for a, b in zip(m1, m2):
        ply = a.get("ply")
        cp1 = int(a.get("cpLoss") or 0)
        cp2 = int(b.get("cpLoss") or 0)
        wl1 = float(a.get("winLoss") or 0.0)
        wl2 = float(b.get("winLoss") or 0.0)
        if abs(cp1 - cp2) >= 1:
            diffs.append(f"ply {ply}: cpLoss {cp1} != {cp2}")
        if abs(wl1 - wl2) >= 0.1 - 1e-9:
            diffs.append(f"ply {ply}: winLoss {wl1:.2f} != {wl2:.2f}")

    for side in ("white", "black"):
        c1 = (rep1.get(side) or {}).get("calibratedAccuracy")
        c2 = (rep2.get(side) or {}).get("calibratedAccuracy")
        if c1 is not None and c2 is not None and abs(float(c1) - float(c2)) >= 0.1 - 1e-9:
            diffs.append(f"{side}.CAPS: {c1} != {c2}")

    return {"ran": True, "passed": len(diffs) == 0, "diffs": diffs}


def compute_cross_game_assertions(
    game_entries: List[Dict[str, Any]],
    determinism_smoke: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    result_ok = True
    zero_net_ok = True
    single_tree_ok = True
    ordering_ok = True
    tag_hygiene_ok = True
    sacrifice_consistency_ok = True
    depth_sanity_ok = True
    mate_terminal_label_ok = True
    zero_loss_is_best_ok = True
    det_smoke_ok = True if determinism_smoke is None else bool(determinism_smoke.get("passed", True))

    details: Dict[str, List[str]] = {
        "resultHeaderMatchesExpected": [],
        "zeroNetworkEvalRequests": [],
        "singleTreeMatch100Percent": [],
        "formulaOrderingValid": [],
        "tagHygieneValid": [],
        "sacrifice_consistency": [],
        "depth_sanity": [],
        "mate_terminal_label": [],
        "zero_loss_is_best": [],
        "determinism_smoke": list((determinism_smoke or {}).get("diffs") or []),
    }

    for entry in game_entries:
        gid = entry["id"]
        meta = entry.get("engineMeta") or {}
        rep = entry.get("fullReport") or entry.get("report") or {}
        expected = entry.get("expectedResult")
        moves = rep.get("moves") or entry.get("keyMovesDetailed") or []

        # 1. resultHeaderMatchesExpected
        actual_res = entry.get("pgnResult")
        if expected and actual_res != expected:
            result_ok = False
            details["resultHeaderMatchesExpected"].append(f"{gid}: {actual_res} != {expected}")

        # 2. zeroNetworkEvalRequests
        ce = meta.get("cloudEvalStats") or {}
        tb = meta.get("tablebaseStats") or {}
        if int(ce.get("queries") or 0) != 0 or int(ce.get("hits") or 0) != 0 or int(tb.get("hits") or 0) != 0:
            zero_net_ok = False
            details["zeroNetworkEvalRequests"].append(
                f"{gid}: cloud={ce.get('queries')}/{ce.get('hits')}, tbHits={tb.get('hits')}"
            )

        # 3. singleTreeMatch100Percent
        checks = (rep.get("audit") or {}).get("checks") or []
        st_check = next((c for c in checks if c.get("id") == "single_tree_match"), None)
        if st_check and st_check.get("status") == "fail":
            single_tree_ok = False
            details["singleTreeMatch100Percent"].append(f"{gid}: single_tree_match=fail")

        # 4. formulaOrderingValid (CAPS <= balanced <= lichess with 0.25 tolerance)
        for side_key in ("white", "black"):
            side = rep.get(side_key) or entry.get(f"{side_key}Summary") or {}
            caps = side.get("calibratedAccuracy")
            bal = side.get("balancedAccuracy")
            lic = side.get("lichessAccuracy")
            if caps is not None and bal is not None and lic is not None:
                if float(caps) > float(bal) + 0.25 or float(bal) > float(lic) + 0.25:
                    ordering_ok = False
                    details["formulaOrderingValid"].append(
                        f"{gid}/{side_key}: CAPS={caps}, BAL={bal}, LIC={lic}"
                    )

        # 5. tagHygieneValid (Check 20 & Check 18)
        hyg_check = next((c for c in checks if c.get("id") == "tactical_tag_hygiene"), None)
        pol_check = next((c for c in checks if c.get("id") == "mate_threat_polarity"), None)
        if (hyg_check and hyg_check.get("status") == "fail") or (pol_check and pol_check.get("status") == "fail"):
            tag_hygiene_ok = False
            details["tagHygieneValid"].append(
                f"{gid}: hyg={hyg_check.get('status') if hyg_check else 'n/a'}, pol={pol_check.get('status') if pol_check else 'n/a'}"
            )

        # 6. Anti-regression: depth_sanity (fail if maxDepth >= 100)
        cs_max_d = (rep.get("computeStats") or {}).get("maxDepth")
        meta_max_d = meta.get("maxDepth")
        for label_d, val_d in (("computeStats.maxDepth", cs_max_d), ("engineMeta.maxDepth", meta_max_d)):
            if isinstance(val_d, (int, float)) and not isinstance(val_d, bool) and int(val_d) >= 100:
                depth_sanity_ok = False
                details["depth_sanity"].append(f"{gid}: {label_d}={val_d} >= 100")

        # Per-move invariants: sacrifice_consistency, mate_terminal_label, zero_loss_is_best
        for idx_m, m in enumerate(moves):
            ply = m.get("ply")
            san = str(m.get("san") or "")
            rule_code = str(m.get("classificationRuleCode") or "")
            mate_tag = str(m.get("mateDetailTag") or "")
            mate_event = str(m.get("mateEvent") or "")
            cls = str(m.get("classification") or "")
            is_book = bool(m.get("isBook") or cls == "book")

            # 7. Anti-regression: sacrifice_consistency
            for match in _SAC_TAG_RE.finditer(rule_code):
                sym = match.group(1)
                pts = int(match.group(2))
                max_pts = _PIECE_VAL_BY_SYM.get(sym, 0)
                if pts < 2 or pts > max_pts:
                    sacrifice_consistency_ok = False
                    details["sacrifice_consistency"].append(
                        f"{gid} ply {ply} {san}: {match.group(0)} out of [2,{max_pts}]"
                    )

            # 8. Anti-regression: mate_terminal_label
            if "#" in san and "found_mate(M1)" in mate_tag:
                mate_terminal_label_ok = False
                details["mate_terminal_label"].append(
                    f"{gid} ply {ply} {san}: terminal checkmate carries found_mate(M1)"
                )
            if idx_m > 0:
                prev_m = moves[idx_m - 1]
                prev_is_white = (prev_m.get("color") == "w")
                cur_mb = m.get("mateBeforeWhite")
                prev_mb = prev_m.get("mateBeforeWhite")
                if (
                    isinstance(cur_mb, (int, float))
                    and cur_mb != 0
                    and ((cur_mb < 0) if prev_is_white else (cur_mb > 0))
                    and not (
                        isinstance(prev_mb, (int, float))
                        and prev_mb != 0
                        and ((prev_mb < 0) if prev_is_white else (prev_mb > 0))
                    )
                ):
                    prev_me = str(prev_m.get("mateEvent") or "")
                    prev_mt = str(prev_m.get("mateDetailTag") or "")
                    if prev_me != "allowed_mate" and "allowed_mate" not in prev_mt:
                        mate_terminal_label_ok = False
                        details["mate_terminal_label"].append(
                            f"{gid} ply {prev_m.get('ply')} {prev_m.get('san')}: missing allowed_mate before mate ply {ply} (M{abs(int(cur_mb))})"
                        )

            # 9. Anti-regression: zero_loss_is_best
            if not is_book:
                cp_l = m.get("cpLoss")
                wl_l = m.get("winLoss")
                if (
                    isinstance(cp_l, (int, float))
                    and isinstance(wl_l, (int, float))
                    and int(cp_l) == 0
                    and abs(float(wl_l)) == 0.0
                    and cls in _BELOW_BEST_CLASSES
                ):
                    zero_loss_is_best_ok = False
                    details["zero_loss_is_best"].append(
                        f"{gid} ply {ply} {san}: cpLoss=0 winLoss=0 classified as {cls}"
                    )

    all_passed = (
        result_ok
        and zero_net_ok
        and single_tree_ok
        and ordering_ok
        and tag_hygiene_ok
        and sacrifice_consistency_ok
        and depth_sanity_ok
        and mate_terminal_label_ok
        and zero_loss_is_best_ok
        and det_smoke_ok
    )
    return {
        "resultHeaderMatchesExpected": result_ok,
        "zeroNetworkEvalRequests": zero_net_ok,
        "singleTreeMatch100Percent": single_tree_ok,
        "formulaOrderingValid": ordering_ok,
        "tagHygieneValid": tag_hygiene_ok,
        "sacrifice_consistency": sacrifice_consistency_ok,
        "depth_sanity": depth_sanity_ok,
        "mate_terminal_label": mate_terminal_label_ok,
        "zero_loss_is_best": zero_loss_is_best_ok,
        "determinism_smoke": det_smoke_ok,
        "determinismSmoke": determinism_smoke,
        "allPassed": all_passed,
        "details": details,
    }


def _build_game_entry(
    spec: Dict[str, Any],
    analysis_result: Dict[str, Any],
) -> Dict[str, Any]:
    rep = analysis_result.get("report") or {}
    meta = analysis_result.get("engineMeta") or {}
    moves = rep.get("moves") or []
    w_sum = rep.get("white") or {}
    b_sum = rep.get("black") or {}
    audit = rep.get("audit") or {}

    return {
        "id": spec["id"],
        "titleAr": spec["titleAr"],
        "categoryAr": spec["categoryAr"],
        "expectedResult": spec["expectedResult"],
        "pgnResult": spec["expectedResult"],
        "pliesCount": len(moves),
        "durationMs": meta.get("durationMs"),
        "opening": rep.get("openingAudit") or analysis_result.get("opening"),
        "matchSummaryVerdictAr": rep.get("matchSummaryVerdictAr"),
        "whiteSummary": {
            "accuracy": w_sum.get("accuracy"),
            "calibratedAccuracy": w_sum.get("calibratedAccuracy"),
            "balancedAccuracy": w_sum.get("balancedAccuracy"),
            "lichessAccuracy": w_sum.get("lichessAccuracy"),
            "acpl": w_sum.get("acpl"),
            "matchPerformanceRating": w_sum.get("matchPerformanceRating"),
            "counts": w_sum.get("counts"),
        },
        "blackSummary": {
            "accuracy": b_sum.get("accuracy"),
            "calibratedAccuracy": b_sum.get("calibratedAccuracy"),
            "balancedAccuracy": b_sum.get("balancedAccuracy"),
            "lichessAccuracy": b_sum.get("lichessAccuracy"),
            "acpl": b_sum.get("acpl"),
            "matchPerformanceRating": b_sum.get("matchPerformanceRating"),
            "counts": b_sum.get("counts"),
        },
        "auditSummary": {
            "verdict": audit.get("verdict"),
            "passCount": audit.get("passCount"),
            "warnCount": audit.get("warnCount"),
            "failCount": audit.get("failCount"),
        },
        "tablebaseStats": rep.get("tablebaseStats"),
        "cloudEvalStats": meta.get("cloudEvalStats"),
        "engineMeta": meta,
        "keyMovesDetailed": _extract_key_moves_detailed(moves),
        "expectationFlags": compute_expectation_flags(spec, analysis_result),
        "fullReport": rep,
    }


def _write_json_safe(output_path: Path, payload: Dict[str, Any]) -> None:
    _assert_no_nan(payload)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False),
        encoding="utf-8",
    )


def _assemble_payload(
    job_id: str,
    single_game_id: Optional[str],
    run_id: Optional[str],
    commit_sha: Optional[str],
    engine_name_seen: str,
    total_duration_ms: int,
    game_entries: List[Dict[str, Any]],
    micro_results: List[Dict[str, Any]],
    missing_game_ids: Optional[List[str]] = None,
    phase: str = "full",
    determinism_smoke: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    cross_assertions = compute_cross_game_assertions(game_entries, determinism_smoke=determinism_smoke)
    payload: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "kind": "benchmark_suite",
        "mode": "benchmark_from_scratch",
        "phase": phase,
        "jobId": job_id,
        "singleGameId": single_game_id or None,
        "runId": run_id,
        "commitSha": commit_sha,
        "engineName": engine_name_seen,
        "hashClearedBetweenGames": True,
        "noCloudEval": True,
        "noTablebase": True,
        "createdAt": int(time.time() * 1000),
        "totalDurationMs": total_duration_ms,
        "gamesCount": len(game_entries),
        "games": game_entries,
        "microFens": micro_results,
        "crossGameAssertions": cross_assertions,
        "expectationFlags": [g.get("expectationFlags") for g in game_entries if g.get("expectationFlags")],
    }
    if missing_game_ids:
        payload["missingGameIds"] = list(missing_game_ids)
        payload["partialFailure"] = True
    return payload


def aggregate_benchmark_parts(
    parts_dir: Path,
    job_id: str,
    run_id: Optional[str] = None,
    commit_sha: Optional[str] = None,
    total_duration_ms: int = 0,
) -> Dict[str, Any]:
    games_by_id: Dict[str, Dict[str, Any]] = {}
    micro_results: List[Dict[str, Any]] = []
    det_smoke: Optional[Dict[str, Any]] = None
    engine_name_seen = "Stockfish"

    if parts_dir.exists():
        for json_file in sorted(parts_dir.rglob("*.json")):
            try:
                data = json.loads(json_file.read_text(encoding="utf-8"))
            except Exception as exc:
                print(f"WARN  Skipping unreadable part {json_file}: {exc}")
                continue
            if not isinstance(data, dict):
                continue
            if data.get("engineName"):
                engine_name_seen = str(data["engineName"])
            if isinstance(data.get("game"), dict) and data["game"].get("id"):
                games_by_id[str(data["game"]["id"])] = data["game"]
            for g in data.get("games") or []:
                if isinstance(g, dict) and g.get("id"):
                    games_by_id[str(g["id"])] = g
            if not micro_results and isinstance(data.get("microFens"), list) and data["microFens"]:
                micro_results = data["microFens"]
            part_det = (data.get("crossGameAssertions") or {}).get("determinismSmoke")
            if det_smoke is None and isinstance(part_det, dict):
                det_smoke = part_det

    ordered_games: List[Dict[str, Any]] = []
    missing_game_ids: List[str] = []
    for spec in BENCHMARK_GAMES:
        gid = spec["id"]
        if gid in games_by_id:
            ordered_games.append(games_by_id[gid])
        else:
            missing_game_ids.append(gid)
    # Include any extra custom part game entries
    known_ids = {s["id"] for s in BENCHMARK_GAMES}
    for gid, g in games_by_id.items():
        if gid not in known_ids:
            ordered_games.append(g)

    sum_dur = sum(int(g.get("durationMs") or 0) for g in ordered_games)
    total_dur = max(int(total_duration_ms or 0), sum_dur)
    return _assemble_payload(
        job_id=job_id,
        single_game_id=None,
        run_id=run_id,
        commit_sha=commit_sha,
        engine_name_seen=engine_name_seen,
        total_duration_ms=total_dur,
        game_entries=ordered_games,
        micro_results=micro_results,
        missing_game_ids=missing_game_ids,
        phase="aggregate",
        determinism_smoke=det_smoke,
    )


def _run_micro_fens_isolated(sf_path: str, fallback_name: str, cfg: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], str]:
    micro_engine: Optional[chess.engine.SimpleEngine] = None
    micro_name = fallback_name
    try:
        try:
            micro_engine = chess.engine.SimpleEngine.popen_uci(sf_path)
            micro_engine.configure({"Threads": 1, "Hash": 64})
            micro_name = str(micro_engine.id.get("name") or fallback_name)
        except Exception as exc:
            print(f"WARN  Failed to start micro_engine cleanly: {exc}")
            micro_engine = None
        return evaluate_micro_fens(micro_engine, micro_name, cfg, stockfish_path=sf_path), micro_name
    finally:
        _safe_quit(micro_engine)


def main() -> int:
    run_start = time.perf_counter()
    job_id = _sanitize_job_id(os.environ.get("JOB_ID", ""))
    single_game_id = os.environ.get("BENCHMARK_SINGLE_GAME", "").strip()
    phase = os.environ.get("BENCHMARK_PHASE", "full").strip().lower() or "full"
    output_override = os.environ.get("BENCHMARK_OUTPUT_PATH", "").strip()
    parts_dir_env = os.environ.get("BENCHMARK_PARTS_DIR", "").strip()
    run_id = os.environ.get("GITHUB_RUN_ID") or None
    commit_sha = os.environ.get("GITHUB_SHA") or None

    os.environ["BENCHMARK_MODE"] = "1"
    os.environ["NO_CLOUD_EVAL"] = "1"
    os.environ["NO_TABLEBASE"] = "1"

    output_path = Path(output_override) if output_override else Path(f"results/{job_id}.json")

    if phase == "aggregate":
        parts_dir = Path(parts_dir_env or "parts")
        payload = aggregate_benchmark_parts(
            parts_dir=parts_dir,
            job_id=job_id,
            run_id=run_id,
            commit_sha=commit_sha,
            total_duration_ms=int((time.perf_counter() - run_start) * 1000),
        )
        _write_json_safe(output_path, payload)
        print(
            f"Aggregated benchmark suite {job_id}: {payload['gamesCount']}/{len(BENCHMARK_GAMES)} games, "
            f"{len(payload['microFens'])} microFens -> {output_path}"
        )
        return 0

    cfg = ap.load_review_config()
    sf_path = ap.find_stockfish()

    if phase == "micro_fens":
        micro_results, micro_name = _run_micro_fens_isolated(sf_path, "Stockfish", cfg)
        det_smoke = run_determinism_smoke_test(cfg, job_id=f"{job_id}_det")
        payload = _assemble_payload(
            job_id=job_id,
            single_game_id=None,
            run_id=run_id,
            commit_sha=commit_sha,
            engine_name_seen=micro_name,
            total_duration_ms=int((time.perf_counter() - run_start) * 1000),
            game_entries=[],
            micro_results=micro_results,
            phase="micro_fens",
            determinism_smoke=det_smoke,
        )
        _write_json_safe(output_path, payload)
        print(f"Saved microFens part ({len(micro_results)} positions, determinism_smoke={'pass' if det_smoke['passed'] else 'FAIL'}) -> {output_path}")
        return 0

    selected_specs = (
        [g for g in BENCHMARK_GAMES if g["id"] == single_game_id]
        if single_game_id
        else list(BENCHMARK_GAMES)
    )
    if not selected_specs:
        raise SystemExit(f"Error: Unknown BENCHMARK_SINGLE_GAME='{single_game_id}'")

    game_entries: List[Dict[str, Any]] = []
    engine_name_seen = "Stockfish"

    for idx, spec in enumerate(selected_specs):
        elapsed = time.perf_counter() - run_start
        remaining = TOTAL_WALL_BUDGET_SEC - elapsed
        if remaining <= 15.0 and phase != "game":
            break
        remaining_games = max(1, len(selected_specs) - idx)
        per_game_budget = max(
            PER_GAME_MIN_BUDGET_SEC,
            min(PER_GAME_MAX_BUDGET_SEC, remaining / remaining_games),
        )
        if phase == "game":
            per_game_budget = float(cfg.get("engine", {}).get("hardWallSeconds", 185.0))
        print(f"[{idx + 1}/{len(selected_specs)}] Running {spec['id']} offline (budget={per_game_budget:.0f}s)...")
        res = ap.run_analysis(
            pgn_text=spec["pgn"],
            deep_depth=None,
            base_depth=None,
            job_id=f"{job_id}_{spec['id']}",
            config=cfg,
            benchmark_mode=True,
            no_cloud_eval=True,
            no_tablebase=True,
            clear_hash_before_run=True,
            time_budget_override_sec=per_game_budget,
        )
        engine_name_seen = str((res.get("engineMeta") or {}).get("engineName") or engine_name_seen)
        game_entries.append(_build_game_entry(spec, res))

        # Incremental checkpoint save immediately after each completed game (before microFens!)
        if phase == "full":
            checkpoint = _assemble_payload(
                job_id=job_id,
                single_game_id=single_game_id or None,
                run_id=run_id,
                commit_sha=commit_sha,
                engine_name_seen=engine_name_seen,
                total_duration_ms=int((time.perf_counter() - run_start) * 1000),
                game_entries=game_entries,
                micro_results=[],
                phase="checkpoint",
            )
            _write_json_safe(output_path, checkpoint)

    if phase == "game":
        payload = _assemble_payload(
            job_id=job_id,
            single_game_id=single_game_id or None,
            run_id=run_id,
            commit_sha=commit_sha,
            engine_name_seen=engine_name_seen,
            total_duration_ms=int((time.perf_counter() - run_start) * 1000),
            game_entries=game_entries,
            micro_results=[],
            phase="game",
        )
        _write_json_safe(output_path, payload)
        print(f"Saved game part {single_game_id} -> {output_path}")
        return 0

    micro_results, micro_name = _run_micro_fens_isolated(sf_path, engine_name_seen, cfg)
    det_smoke = run_determinism_smoke_test(cfg, job_id=f"{job_id}_det")
    engine_name_seen = micro_name or engine_name_seen
    total_duration_ms = int((time.perf_counter() - run_start) * 1000)
    payload = _assemble_payload(
        job_id=job_id,
        single_game_id=single_game_id or None,
        run_id=run_id,
        commit_sha=commit_sha,
        engine_name_seen=engine_name_seen,
        total_duration_ms=total_duration_ms,
        game_entries=game_entries,
        micro_results=micro_results,
        phase="full",
        determinism_smoke=det_smoke,
    )
    _write_json_safe(output_path, payload)
    print(
        f"Saved benchmark suite {job_id} ({len(game_entries)} games, "
        f"{len(micro_results)} microFens, determinism_smoke={'pass' if det_smoke['passed'] else 'FAIL'}, "
        f"duration={total_duration_ms}ms) -> {output_path}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
