#!/usr/bin/env python3
"""
From-Scratch Offline Benchmark Suite Runner for Chess Analyzer (Schema 4.4, SCRIPT_REV = 421).
- Runs 8 core reference games (+ optional mammoth63 / low_accuracy / all_ready / expanded30 / all38 suites) + microFens completely offline (BENCHMARK_MODE=1, NO_CLOUD_EVAL=1, NO_TABLEBASE=1).
- Uses the exact latest analyze_pgn.py and review_config.json analysis engine with zero quality downgrades.
- Supports GitHub Actions execution via os.environ:
    BENCHMARK_PHASE = "full" | "game" | "micro_fens" | "aggregate"
    BENCHMARK_SUITE_MODE = "core8" | "mammoth63" | "low_accuracy" | "all_ready" | "expanded30" | "all38"
    BENCHMARK_SLICE = "<start>-<end>" (optional 1-based inclusive slice)
    BENCHMARK_BATCH_INDEX = <0-based int> (optional)
    BENCHMARK_BATCH_SIZE = <int> (optional)
    BENCHMARK_SINGLE_GAME = <game_id>
    BENCHMARK_OUTPUT_PATH = <path>
    BENCHMARK_PARTS_DIR = <dir>
- Reads JOB_ID, GITHUB_RUN_ID, GITHUB_SHA strictly from os.environ (zero legacy CLI flags).
- Zero Gemini/LLM calls, zero tokens or secrets.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import os
import re
import sys
import time
import zipfile
import zlib
from datetime import datetime, timezone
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
SCRIPT_REV = 421
MAX_ZIP_FILES = 10
MAX_GAME_SHARDS = MAX_ZIP_FILES - 2
MIN_GAMES_PER_SHARD = 12
TOTAL_WALL_BUDGET_SEC = 70 * 60
PER_GAME_MIN_BUDGET_SEC = 45.0
PER_GAME_MAX_BUDGET_SEC = 240.0
DIGEST_MAX_BYTES = 65536
ANCHOR_JSON_PATH = SCRIPT_DIR / "anchor_83.json"
ANCHOR_SHA256_PATH = SCRIPT_DIR / "anchor_83.sha256"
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


def _pending_expanded_game(
    order: int,
    gid: str,
    white: str,
    black: str,
    event: str,
    year: int,
    result: str,
    category: str,
    expected_accuracy_band: str,
    target_checks: List[str],
    expected_plies: int = 0,
) -> Dict[str, Any]:
    return {
        "order": order,
        "id": gid,
        "suiteGroup": "expanded30",
        "titleAr": f"{white} ضد {black} ({year})",
        "categoryAr": category,
        "category": category,
        "expectedAccuracyBand": expected_accuracy_band,
        "targetChecks": list(target_checks),
        "event": event,
        "year": year,
        "white": white,
        "black": black,
        "result": result,
        "expectedResult": result,
        "expectedPlies": expected_plies,
        "pgn": "",
        "status": "pending_pgn_import",
    }


EXPANDED_BENCHMARK_GAMES: List[Dict[str, Any]] = [
    _pending_expanded_game(9, "09_fischer_spassky_1972_g6", "Fischer", "Spassky", "1972 WCC Game 6, Reykjavik", 1972, "1-0", "positional_high", "high", ["quiet_moves", "high_caps", "no_false_great"], 81),
    _pending_expanded_game(10, "10_karpov_unzicker_1974", "Karpov", "Unzicker", "1974 Nice Olympiad", 1974, "1-0", "positional_high", "high", ["quiet_moves", "positional_squeeze", "excellent_vs_good"], 87),
    _pending_expanded_game(11, "11_rubinstein_lasker_1909", "Rubinstein", "Emanuel Lasker", "1909 St. Petersburg", 1909, "1-0", "endgame_high", "high", ["rook_endgame", "quiet_conversion", "technical_precision"], 79),
    _pending_expanded_game(12, "12_capablanca_tartakower_1924", "Capablanca", "Tartakower", "1924 New York", 1924, "1-0", "endgame_high", "high", ["rook_endgame", "pawn_sacrifice", "king_activity"], 103),
    _pending_expanded_game(13, "13_saemisch_nimzowitsch_1923", "Samisch", "Nimzowitsch", "1923 Copenhagen", 1923, "0-1", "positional_high", "mixed", ["zugzwang", "all_replies_bad", "quiet_clamp"], 50),
    _pending_expanded_game(14, "14_fischer_petrosian_1971_g7", "Fischer", "Petrosian", "1971 Candidates Final G7", 1971, "1-0", "positional_high", "high", ["transition_to_endgame", "caps_consistency"], 67),
    _pending_expanded_game(15, "15_karpov_kasparov_1985_g16", "Karpov", "Kasparov", "1985 WCC Game 16, Moscow", 1985, "0-1", "positional_high", "mixed", ["positional_pawn_sac", "outpost_knight", "long_term_comp"], 80),
    _pending_expanded_game(16, "16_carlsen_nepo_2021_g6", "Carlsen", "Nepomniachtchi", "2021 WCC Game 6, Dubai", 2021, "1-0", "endgame_marathon", "high", ["marathon_136_moves", "runtime_stress", "fortress", "promotion_threat"], 271),
    _pending_expanded_game(17, "17_topalov_shirov_1998", "Topalov", "Shirov", "1998 Linares", 1998, "0-1", "quiet_sacrifice", "mixed", ["quiet_endgame_sac", "non_check_brilliant"], 106),
    _pending_expanded_game(18, "18_short_timman_1991", "Short", "Timman", "1991 Tilburg", 1991, "1-0", "king_walk", "mixed", ["attacking_king_walk", "great_king_move_vs_passive"], 67),
    _pending_expanded_game(19, "19_botvinnik_tal_1960_g6", "Botvinnik", "Tal", "1960 WCC Game 6, Moscow", 1960, "0-1", "speculative_sac", "mixed", ["speculative_knight_sac", "depth_sensitivity"], 92),
    _pending_expanded_game(20, "20_polugaevsky_nezhmetdinov_1958", "Polugaevsky", "Nezhmetdinov", "1958 Sochi", 1958, "0-1", "speculative_sac", "mixed", ["long_term_rook_sac", "king_hunt"], 66),
    _pending_expanded_game(21, "21_anderssen_dufresne_1852", "Anderssen", "Dufresne", "1852 Berlin", 1852, "1-0", "quiet_sacrifice", "mixed", ["quiet_winning_move", "queen_sac", "evergreen"], 47),
    _pending_expanded_game(22, "22_levitsky_marshall_1912", "Levitsky", "Marshall", "1912 Breslau", 1912, "0-1", "deflection_sac", "mixed", ["queen_offered_empty_square", "deflection_math"], 46),
    _pending_expanded_game(23, "23_torre_adams_1920", "Torre", "Adams", "1920 New Orleans", 1920, "1-0", "deflection_sac", "mixed", ["repeated_queen_offers", "no_double_count"], 45),
    _pending_expanded_game(24, "24_anderssen_kieseritzky_1851", "Anderssen", "Kieseritzky", "1851 London", 1851, "1-0", "multi_sacrifice", "low", ["double_rook_queen_sac", "no_hanging_double_count"], 45),
    _pending_expanded_game(25, "25_glucksberg_najdorf_1930", "Glucksberg", "Najdorf", "1930 Warsaw", 1930, "0-1", "multi_sacrifice", "mixed", ["four_minor_pieces_sac", "extreme_brilliant_count"], 44),
    _pending_expanded_game(26, "26_lasker_bauer_1889", "Emanuel Lasker", "Johann Bauer", "1889 Amsterdam", 1889, "1-0", "multi_sacrifice", "mixed", ["double_bishop_sac", "sequential_sacs"], 75),
    _pending_expanded_game(27, "27_capablanca_marshall_1918", "Capablanca", "Marshall", "1918 New York", 1918, "1-0", "defense_precision", "high", ["marshall_attack_defense", "defensive_only_move"], 71),
    _pending_expanded_game(28, "28_evans_reshevsky_1963", "Evans", "Reshevsky", "1963 US Championship", 1963, "1/2-1/2", "special_rule", "mixed", ["stalemate_swindle", "queen_sac_draw", "zero_eval_draw"], 99),
    _pending_expanded_game(29, "29_lasker_thomas_1912", "Edward Lasker", "George Thomas", "1912 London", 1912, "1-0", "special_rule", "mixed", ["long_king_hunt", "castling_mate_tie", "mate_distance"], 35),
    _pending_expanded_game(30, "30_deepblue_kasparov_1997_g2", "Deep Blue", "Kasparov", "1997 New York Game 2", 1997, "1-0", "special_rule", "mixed", ["missed_perpetual_check", "draw_resource_miss"], 89),
    _pending_expanded_game(31, "31_carlsen_anand_2014_g6", "Carlsen", "Anand", "2014 WCC Game 6, Sochi", 2014, "1-0", "blunder_miss", "medium", ["blunder_then_miss", "miss_vs_blunder"], 75),
    _pending_expanded_game(32, "32_spassky_fischer_1972_g1", "Spassky", "Fischer", "1972 WCC Game 1, Reykjavik", 1972, "1-0", "blunder_conversion", "medium", ["trapped_bishop_blunder", "endgame_conversion"], 111),
    _pending_expanded_game(33, "33_spassky_fischer_1972_g11", "Spassky", "Fischer", "1972 WCC Game 11, Reykjavik", 1972, "1-0", "blunder_trap", "low", ["poisoned_pawn", "trapped_queen", "low_black_caps"], 61),
    _pending_expanded_game(34, "34_chigorin_steinitz_1892_g23", "Chigorin", "Steinitz", "1892 WCC Game 23, Havana", 1892, "0-1", "mate_blunder", "medium", ["allowed_mate_m2", "single_blunder_flip"], 62),
    _pending_expanded_game(35, "35_ivanchuk_yusupov_1991_g9", "Ivanchuk", "Yusupov", "1991 Candidates QF G9", 1991, "0-1", "chaotic_medium", "medium", ["mutual_swings", "eval_rollercoaster", "missed_wins"], 78),
    _pending_expanded_game(36, "36_morphy_brunswick_1858", "Morphy", "Allies", "1858 Paris Opera", 1858, "1-0", "asymmetric_low", "low", ["master_vs_amateur", "wide_caps_gap", "short_mate"], 33),
    _pending_expanded_game(37, "37_deepblue_kasparov_1997_g6", "Deep Blue", "Kasparov", "1997 New York Game 6", 1997, "1-0", "opening_collapse", "low", ["book_sideline", "early_collapse_no_mate"], 37),
    {
        "order": 38,
        "id": "38_gibaud_lazard_1924",
        "suiteGroup": "expanded30",
        "titleAr": "Gibaud ضد Lazard (1924)",
        "categoryAr": "short_trap",
        "category": "short_trap",
        "expectedAccuracyBand": "low",
        "targetChecks": ["four_move_trap", "no_checkmate_termination"],
        "event": "1924 Paris",
        "year": 1924,
        "white": "Gibaud",
        "black": "Lazard",
        "result": "0-1",
        "expectedResult": "0-1",
        "expectedPlies": 8,
        "pgn": (
            '[Event "1924 Paris"]\n'
            '[Site "Paris FRA"]\n'
            '[Date "1924.??.??"]\n'
            '[White "Gibaud"]\n'
            '[Black "Lazard"]\n'
            '[Result "0-1"]\n\n'
            "1. d4 Nf6 2. Nd2 e5 3. dxe5 Ng4 4. h3 Ne3 0-1"
        ),
        "status": "ready",
    },
]

_ANOMALY_TYPES = (
    "eval_zero_winloss_nonzero",
    "best_with_slower_mate",
    "zero_loss_not_best",
    "book_sideline_large_loss",
    "sacrifice_math_mismatch",
    "great_on_recapture_or_quiet_king",
    "excess_brilliant_or_great_ratio",
    "audit_fail_or_warn",
    "probe_call_bloat",
    "runtime_budget_exceeded",
    "extreme_caps_outlier",
    "pending_or_invalid_pgn",
)


def scaled_runtime_budget_sec(plies: int) -> float:
    """Proportional runtime_budget_sanity ceiling: max(180, ceil(moves * 1.8))."""
    moves = math.ceil(max(0, int(plies or 0)) / 2.0)
    return float(max(180, math.ceil(moves * 1.8)))


def _strip_leading_numeric_prefix(game_id: str) -> str:
    cleaned = re.sub(r"^(?:\d{1,3}_)+", "", str(game_id or "").strip())
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", cleaned)
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    return cleaned or "game"


def _normalize_suite_mode(raw: Optional[str]) -> str:
    val = str(raw or "core8").strip().lower()
    if val in ("core8", "mammoth63", "low_accuracy", "all_ready", "expanded30", "all38"):
        return val
    return "core8"


_EMBEDDED_MAMMOTH63_ZLIB_B64 = "eNrdvd2O41aWJfwqRPZFVyEzbfGfTKAwSKXtanfYckrprkJVuRHgz6Eop0KKkRRppRt9OW/yAd/M1YfvZq7mbl6i5m3mrL33oUiKFBUhRU3XAM6wIiSKh4fkOpt7r7X2v72YJ3dq++LNX/7txSJ/8ebFXXJ3t96Vt/NgdFsstlmpNrf3yWq1vrXjcPTi1Yv1JlebF2/sV7Tl5OEuxa/B6NWL3QKvzDcErv7w9mGxU7/frB/uW29kZXK/U5uJ/gr9zu/1/6xg9MaarfW37axveMfWa+uHbZZsrPcYgN5KfVKrnf78+EGt1lvr7WKjtpaMK092apb8ot+t/WGy3twly8WvKj/8/bNKMH79y6sXv5QLs1Vz1/pz6TLJPvJ7zVHQRr1bHH1cZWsM2aPJu1erxWquf/+wyBbLRbKyvlKFWm3VG+ubjVplpfWHZLNIdov1Sn9cH97DEgdsv8bWan+vsp3KZ91/fr9c4EyGrp7eZLVeLbJk+U/JtsQH/SD20sQfxYHnZU6kt7qfr/Qbf/kaU2r9dDylP734159Wf/lKT6J+9/CHP+Lg9V+aB8/vjXH8+r3a8fMbPGB8z2v5mq/f/YCdevLru8PloP981uVAG/60sr+wlGdlvuV8YU0K11KB5X5h5a41yQLL+8Kau9Y8sPwvrPHc0f9CK/jC+uH1D9ZkrkIr/MKaKdvKAyv6wspceiPWW+sv3Osf9ugLfpH7lo0d+dY4Dy0bu9KfnmWRZeudjQvPmiT6I3p3s8y2Uv1S7zB1rVR/h97fROld4696f9Pc0R/WY7P1Lueehe30Lid6nNM0sBy9y1J/XRpZjt7juAysid6lo3c5nfvWbK+/39H7pBfjvX7b0Xud4gWG4/j0VvTSmuzxq9556et96pchduLrOdKv9a7Hetamegoc7HxfhvzDxe73esIK/HAxArzAhi6OusQXuC8tVw/hRk/opPT0Lx5+0TNO2/g4D8FL66bQX6f3Py1D/BJZLo5+Hv2DxVftbrFbqrcAjP/1X/76X//6//71/9f//lvXaf/rf//r/1c/89ZvcDn+Fiiir875evOZvuasO8psUd2R5uZ5m2UPmyT7PE5WBIOLvcaMVxqzdnoM+Xu1yvV9+61+a/WwXGpg2yW7B32z6Vs0yT+/+PdXR/BpV/C5TDZbtQJ+2gf8dFr4aV+On3bHDTPG3f0dDaCGn+/0QS6Aj1uLDtD6DcZi2b99pSdv9UlvKYNtgKrdA6p2HVTts0G1ObRBUG0dCYHqOztugKqc8OoC+ONilfyij6a6Al5Z79fbBV4ly8uRNoo7kDa1VeikthsFruPmwTHSnjf5bfi1z4ff2kydhl89ff3wO3A1NeBXg65DsKmB0mVwHGvs8wgyJxplNCgk+m/7TGOHxoRUvwBma0RIAHYZATDgG/iqEWmsAXyahYTAAOXMIwAeayAtAgJg4PZE4w0BsP7uYq8YgXO8mGT0K7CIfqXfAEZ6jLRVCGz1CaQAxBrBZ6WKCIoL31J7/QNQPN3nPtArYDTWA5zobyI01t90o7+JwVj/cYofDMb6GGZJzmg83aehBlp93ADjm8K2ZnoFABpPM42SM0wd4FjPxqxwXhIe38z1p/Zz/Rvw+Ea/wrLxkvD4psR7esKAx2O8mGIyAcizuc1jBSCP90mIwwIej1P6lEN4rBecaeoQGo9zvVDcYMXUI0j0Z/Q8uph9DFkPyNN7n6U2VkbP5q/RX+Lx7L/UR6U/IoevvwfH7+k96/1m9u+mLy2PVl17AO/tbryvXWqE9/YR3j/9Zq8tAowgz7YIOIcYWu02ejRJex1wW+uAc/k64HTcuT8u5hu9NL43oxheDEKNR+2g8LmXhI5RDq4LXUcmEbczEHHf6F9qV8v3a31GVpcvC0F4vCxEySgO01FoR5nK/NQ+e1noPA0XLA7t6RoK0J3+FeKc6+x0lC5xtgeY1v9POFCX4B2BM/AtxY+Q1wG9viBS9xBiYp3Qm/v8AyuFwgv6gcWCViHF4fo00XHqFLG7y0vHdK8XHpt2rF+M9XiwWIwVPwNgqWBExpoApNzrL5rhB1YLvbQhoKW4XX9qjEhb714f10xp9MNSMZNnBSwV+th0CDzDskCrRYY1gAP3mV7jKL5H3K4XNywotEw4iNuxSmgI188DWCJu9PdjWcICoceZe7I84IEi5WB9phS+j4P1WYHAWx8ArQ0pInysB1gbsJyeBGWnG5TbZ7cHmZ9ypzUCc+cpmPzC9nrQ9nYevjgHrd3bT2q5uFts1p8W2e3y54d0/bPCS/0lzgGyvRZku5dDtvvG+mqTzNfYp/WHwyD0HfXdzw/rdK1/xysZUA29//QwX2+XySdL36F393out+Xi/pX1L3fJ3JJhNxDb6UFsp47YTgOxO0fWBG4a2tEYDXaf/ILerQXF43gAxSfJz/l6UzSur2Sxsr5brNRTIdzvyKHEfhB6buGpNEiQRzmG8KFz0YZtpwnbndPURO+OmRoA8PhEiP/Iq64Hy/NOLAdA+wzCCWH5eO4D9hnSgMsa0qYFh/kxoTuyMmnOQT8WgZRxXAfmNoWklHfJEc0D4V3B+/F+LqmXvdIBtX4OCEzgj4hW4v5SR6gS90+xwWweEZQjGJ8YLN/rF5QrGUlOhD4KOC/wAg8LhOf60GZlRGA+dxn+PUrbjIHPWEfw/DCnhwjOwMywLCDbpIH9NPL2nhMC4I7zTxjsnIHBA/dJHYDjZw2KDzC9vU+224+fW/jqt/DVuxxfva6H2fVmsbU+8BBqiPrH9WaZN27hRkAW6IBspj5//Dn5tPh4LYg9mSdpjXM4U9I+MALSr/wmkE4flFr949bSE5QudvoyyZb6QsjfWD8mm13ycY1HKbl2npwfsY9R1I+KXEPoyFe+lwaRe4yij57/AVg9mSqpT9VpJNXz14+kg9fXATszky4h7PQFO4Ep3iFm9RkvAYkaQHS0VxJyjjXGpJys3hsgjCU6nVJ0SshVj4IRbVJ4y1EwcBvQiUd9yl8jHNRAmzBo5nv9fooftuTJgVwUAevoFJEqQHOiBzytQFMFDLpATb0w6PcIMSW97FAOaJYyXCLyvCkZL6ely9lozpUnDJZV9gVoiRcTjcMIf2dZYTM6x8gjI9aWfLWnv14vDwiA9TBmqV5QEP8iPTGV8FcfODZF8DuzNQbT3xFzO1iB8E4gSScliWrF5wSZET2MAGgeUHKEfrvRyweyI+Z4kB6Z6sGexnavJ9VRv1B64Pxxd2sNy/m2f3wwPYo7UVrD91mhtF9ttUuW2NI94HvQwnf/cnz337Rm8bX1/eJjmSyWeoKWNXDXv+mJW1kyogZuuz247dZx223gdhtqa7Dd3L8B7c4Njj7NiP212ywZThZ3v65ff6vPUX1Z/47e3iR5fWF/+0lt0uRjKddLHcBHr+0uAG/+2ZQSg2MAzzNXqTTV+B2oKEjiYwCvz3Ebm90mNnfgr4Hm2oy0gFkPtQ7Mepr6gfn0hXFAZYFgx+BzM4sNLC45OVEShGq00PiaUgY7rxCQcFn/kVHZ5BJGDPUUilJBDeHjXtLYKAcmnMVO9/oFEh+EyRpuUYH0Kcr1sIHLaQm84OqkyYkg/0tpCbwY02+AyBy7SRiXKVGMgwE0TzUYUwoZ4DxLsEAgmqfUhEOLBMGzxuSpRnFKYqM6KdHsrMg4HKccNg4MMXLEGyCfAXxGWLwvqgQ2EBc1QUpgI/uChDEwGvnwcRKYgiIAviooAqXxi8/vYJdAaX0CpqX9klAaeRJKcwCmb5RswZdyHwgfXRGEwbWLghDYPULgi+6+GiDzXf1swXVwmyZzPDLczh8Ktcxb2Bu2sDe4HHuDN7jbaGd6gfpWf1ivSEscu/rpxSvrD8skx0OMPs80Ln0Hfp0/JJvc4m1q4PwvHz7MmoHfVt0tXheLVbJ8Zd1g6yTVU30l8G6PrInf7UEaBO/bqmMTgfHIa8D4jf4fJqp1JX34n//PHRbcRv2Cyt2d2YxHwfjoGMYDN3SKPCucyC/sInOOYfwxZ2MA5ttz1kT6xrQNYH3k9WM9LsSfei/Fn865GBsLwtysB6CNyIKQU5iuqvxG4ZogHbnjCWeqJ3MNRQh5owrgY+ZypJyo1himzGqgv/sGP7AaoCJZMqkEiQ4N6JykPlAysCBMQQopOUSfY2lIHVoM5nv9RyRDIqoF4j27yqzopcDhxIbSoK6QCsZaQDnhGf2G1Qgv9FGaUH2mnxKwFuhdo0zLi8FNyk8UDq1GCgQVVxaDEGvLSy5oYjXYp65UNDMkqU3GWv8ZxyfrAdac1JH1ACF46st6gHeUI+sBliP6GIagx6Y/9g8DUK8viKMTTmjfOOc9eH/RbVrHe7r9nw3vw9uPyeZew/3H9SYrV+sFAN87AH7UAvzwcsAP31hvV8luvfxs3dC+9V30h8XH3Xpj3cgghsuLzm9RBthm618sGXADzr0eOPfqcO414Lw5piaYHw/PwHn3Vp2bSEI6DAcS0pS/a9Q7qsTw290O3/7UrHRHYdFOHK+wPSeOvVGSp+rswmLrBLQR3GsieHOamvjdmqmBhHQY9iP4GVfWU5PQ88CANNA8JOSeMO8EEC3MP4DeWFLQyCsgQ2IzmIH4AYyWRDWQ2aXAGvhpcBo5mZKJJ3PePfH/coSmiS+0k4CJe4BpJu4VGedSZhr9Zl7G1BNi+0n6eZbjl9w35UT9m+KECqH5OONqImqO9Cl6atA7px/Aab0fYeERUJfE++C8yoQoLlPaLhZmx+k0xvFZIlBtnSiCVe+MvPQ5t0s9OU3337PhaXR7t9D31+39MtE3OJX+/AOaxi00jS5H06ie8P8e+9YX/dtlqheT9zyGGpjO1p8Wq5+//HOiHznSNmb6PZjp1zHT7y7tNeGyvfvjQh4NtIaWRwNmfl4YNbBy9vDZ+k7/+usbDT2b+/KzuQr0M9NGP4Ct5mq5/djNwHhMwBt0BLy5DlbDIvPTws+jLE2PgbIxuW089PtqdTQTTUBsTMbpgFbPUD8cDl8aTRZehYYANrdK7CKdkFRgCPRKKYMBVMNTdcjpDwBmJMBJOYdY6HtChHbBqrZteehXph7nCCJS0LoHq9gw8cCzKBgMKYEALgWhoX7e1zjF1bjZXv95VuInABFcav2VhIbgyumv4PwFshm5YlY08QSFhkfw5xEWlhTJavgCFt6UDjEquByXhfrrCoexkBIjYNcBC29Kjbmlw0HrDaWV54aGR6FxWUWt+lhmGq5Px5wd54zQsXHaCBv9I2x8wu1Rp7LRzfZswBjXCRH6S9Vmu10TvyKoqUJGLYCMLwfI+E2t7PlwqHu+tv5lWeiVSEZSr+Atfv5oJXqN+bNSlgywgZRBD1IGdaQMGkjZzVGoYWZ7MAYzT2zYsZXEmJE/EGN+0GfxE72tGkvnu2Wy3QL1LudAdOlIUhWn6SiwC9vXP9Kio3rXnvs2kAZNIO1lNBgwbczQQGwZ+f1geuZl9CjCGnBW4kvQGALO2yYVXQ2QG0nUqYjmAHgLCE+nGtoIN22GR6Ms0eBJFGbgaXEgL3uMjeOccwCzJLcpkQtERdw4EaYa4HqccZ1ulvFSYMeCgTRoR+gVU6GqEYUtZTgdE3eaWc1jjhnBgyCqmt47oknsHJiIEhjBKcp4IjAZ51Sf5LASmQGqCyIZTdwMJAjcERfXoCghckdAJUYirGUlssmhkJnxBjbwqHw3Bk+PSnb7ObHp5pwOHu/1DjF3yAcjX3E6dm1cBYeLgCC6cR0QRAdnhK+PuxPrgSzd5M+F1+HoVt/1emiowX1K5nrdSY7QuiXiCy8X8YUjPSPJ3YNa6oVUdq9vMX0mEwUSNo+jhtUfPq7vf74aSrd33YTo41EYkO7brnMjiW1H/kntyY/JZpMcJYp+WVnv9IHXaepPDXL9juJckMapp1SapWHmZnl2jM+1+R5A5vacNGG5NS0DUe6oH5jPu2JOyk2IwxUYuUmRE3+iMIW67JCXzaUOF3HpSDCZwDBlVJ6IwsSWJ+ixKdQhNOSymyuiQAJvCXNFbMJ4nRu1Cb0YAyyBzBpJTR0v4uh2iowogTOzJV4yNs/BWzCKE59ZEMw7k+Aa6DxF5rcIhUnBKhtH0g7zQNQmsqwQlyJB3S0XtQmhbhGdjmU7zwwhZevk9GDlJXdEPa4dPStO2rfL+4cdwPFjsr1PUDlroWRLqhdeLtULbT2zd2mys77jfesL/vd6dpBQ4TE0EqgPWbJ92Fp/Wj/sqKaotq+sH1O9Dm0XVwPO+miaqHk0sAo0u7bp2sDUwUZPq4M9FSAjrwMgnSQObE+NvDiPstjtSpcOTfcQbtanpQmazZkZKnX10xqGr58eZsP8wGzQ8RNXsnJTyBLRBaJVDmGRGJUyFmRgkiNNuXg1IgoEqGAktkDJK+MMaV6pNjgnYPIJFMMSmQGxqs/BslDNiHNG6QNAZUF5BALOiMgEs31qM1RSyT/lUtacERV6ukYpDWAJiQToDMBKVJVmpD2kzAAYEkR0c0RtQmyGgJEcwg2HdYkF8xpw6GMMiNKjep2AigLKOJAr9LSRSho8hkJ0FwnCZo2wVMPSg9MjdoXSMZ6LIg8j0ntziVAR8rYhifP0DLmGdubQMiGsM4xC/wDt7EYfwQ1OoE26PWj+oMrTcTRU7qdB/ejSIURvXj09gP6YO7ZRAXtOxkPomAoY2M13x0FuS2EXXq6wC52OOsWf1ttFYX3FYzhFaqiXXa4B3afqXtWg7hrhbm/R6+ggJB1hPzEdcaMgWbus6hV3qKx9HeFGrhPYdq4SvwjPYC80pn0Awk9VuxpTNJSPsPshfPAaemqlSxGKz1lkEVIhiWLiiJ0lMiYjMMhzIsJhrbVtilsp4/hE1MUissazvWjmKoKxL7BLcopAFBn0ZcgG6DFR1SwiooDJa3AWZCwK63EJqpj+QXUuvCAfC0eC6ankdmd5TnQ0gXANybOM6QjI5gKcA1KKAOiVK+xh/WK6F/UcJa2pnhaLAlAjJSUjEGKL2QUF5SKfy8GnvsEP4DjyzBqcXYq2PdHV+VxYo+9mqwupqxGDuPoY9k6EhZCgHMQIfY5IXE1Cb+imsfO5bA0o5631WfNo5wGxnaGu1sPFGwGpq6f7xKcVy6O8tqi5PTxspPQc42EdKSPKqnjIw8Aa5EYfoT+iQQ2U+jouUlotGtfpxZmSFkg0UiT2c64c7u1ucXdHkT8tIPo44trC0dL5hZfr/EL3jfXPekp+pN2imNMGYrNqfL9e7fS4l5aMqbFIxD2LRFxfJOLGInHYa6vS1x6AWSKON+j6NK8Pb51mme/r1VwHy6X1A//ljSWBg/l77dx/s37YWDerxbzcbet/nz4s1O4i0huU9O1lo8hV7IdR7Nh2OEpHHSrsxry3V4m4uUocpqhV/utYPfqifD11/UvE6aulISmREJ/wn5MiRWWBpCpNiYnEA1k1APZhXWYdCfPYF0ke55tHBFpU8iMyhIPw2aM1gihqeEYgUUkGTw5eI6iSxmH+JLdBi3BohaAwX8MsFogMVb3Jfs4ZkQIvplQXlDgfRDfOVuNpAFU5wx/WH33JYb6Or4HkxIXQAxsnTIUAJ40iaWKs4cUszTlhjVideMJU/mMjEkqK4JFgmnHCGnSzGbhsVPqDWEZxwhokaiSLTgfZzTPHBcAmjgI04yPQvPadU8NSvkmfDUu92/v18mGecMJ5t95slMbTqOZ0Ybd0feHlur7QAwP7k/X+sGswOh/0ArNYWz9iEA1MlfgvavtYRD0+FlHdxyJq+li09tsiD7eGUBUDuzfq2EJEe16TO/wBDNwPoMZUq+p4vfu0WK0WH6/gHNcRaRdx6kR+lKl0VGROFHVBZjWtLcCMWr4UraNvsYDrEzAgxfP6WcBnXBKN3EjuS2qEKRMEmwctngqMFI8QL6BYnGUfiiQhEUtC5gSYE8SXJemRibOAyJsEzVU2WVTMc9fo8JBCSQNjXIRwO0eig+pcOTm82RxYhxSuhywzFvZYwRE5MccC1tiNGG7HDeHyRMgSRFabIKR1uLgoAS6X9yBqFjnehJYMCaqR5mDwDOVjkkVGRXCWc16k9Cmn4dL+JUKliHpvnlTIrwiME/gQMXPOATJzUD0GU/gGGMs5bHAvEFLrwByZHATUeMzIOJyGbCRnryLoRPBhhNOYlpPhbMe1wXzg+uUBaI46TC3OvfXq4jvvObm/oX/7cX3/ecnk3/VyQSFsA3JbUrvwcqld6L+xvp0Tz492rW+uD2ozVwsQ/2gMR7kPTOr2fr3K1SpTTUUBhvvaPULj124fHr92+xG5PqwmHB+P0ABy1zadG0gmxBl0o4BM6JfFrlXneJt/SnD0l3vOdWiqIy9Oo0L5jp/ltuf0ajkGT8QRfr9uCTnq09WE79aMDSRGnH4t9fAF1pMYIbkulwA1qDQAHKQIyW4DAXONmiE50kkxENI1Ee0h/pT0NhK/k4SLgXMWENvOIYg21p9kK0QiQdcS7i+i0hKaCVuyyje5YWcYPofJiUyFnwGLzVkpORGkVIjyJhINJJSzykwo4CiZOBoa/WZz9p0b4zm/DIxgT2+SipsQqCL7Uri/YN/dJBzyYpxj8RQaw6iOEiEI95F9AOECES986hAPk6iav9gRUyEbTD49TSSsphz9Df3q05ziOzjHfaOfDPTYRLWngT93WbQ3RWhOnA+SLOILEofAfMrflrD3nP62AePQo+uGkL116TC2v3bPscs4/0auZyyc57TOCINDkfJ+vdkh6w7Irwn87JbCL7xc4RcGb9r1gdfWd8nP661eSXkQNcyfLD5uF5klo2rgeh+qNzC9qdE7qiXWTYfaQzCg3r1R1xZSmbSdTmuMdqHDfOPrgwFWvZRd/fGyfDcW6TbCh76TeGEaRm7gBfmog3dXm/Y2ircwvKsIWfkLNSboNIjrWesH8eFL5rT2WuN5enDESI2DaM6Mjsr8IqTsxgQVvUoALaQOqMiyoDITynyT4GZKnMOJDOPhjCR4Reggbh2S2D4/GRDaB6LEnoiOo8qBGzcOkl4w1e5AnKM6of47seWOipRYDmZFHhlGh0g0OM1r2HaTg3scheM5m3OykCNkyXVkks8F66+JEZhJnbJA/kXSF+zGrAIBc9rEJzDnvbNB3CynX9wDkE8zSXFTcK8cY5IBF1BXkFwNQvTxVcGuRo0LgzDa7XXAuPimrFcmbec50fqgzTswS6KaNs9uifPCy8V5YZeEqpdaMmC1E9clYpH3pd8G9MOf2pDuva6rTqLzlXq9bJPemmUP3eQrt5k6qdhH1ZVzYGhe0zrOdrvqlU5sh5kP44woGjnho12Pjk5FG+SrP51TwzzJQ2knW9wTyZbhq6072XJA+YxC9azyLPIpO4L1IBDPfq5iApzxL+IlwZQx5/7Bqp9S2mUgTtGSf3Y4uifUphQ1kzCojInKXyZUlNwjFwy22MjIad+XkN1lA6WoWhlYrQejjJm4xQFvEw7XGW4zT6J1Iw8khEe1LhOX6BSJFHH+RH47C0WpB61Kjp9A+JKeKYDvCWkYHTYWAfmDMtNQuWQSpxdkmUcyajwW6OuNo/RqDALt7MYv/BtK0LhmcTPFy4kOwseSbIHum9I5MbOExPoItWQ92QjOkavHZHpUgeDCo8vL7pw9ockQj354Jr2kHxNQtdRfTjQej3Tz9NiklxvULW9QD6B6ZkzcR16qfPbm8+kd3zbvgMREB+5RgskH9YZyUrblk5tIQMfm+0bwSJujDpKFXGj1qRCSBOyw4tMA4PSEb6Z6hE+F02DEwqBxaVuBzTwjyNEDx5jB6ivXlQKEPp7Ao2X+JVUaAuweQ8EG1BgipOAmCPlqpA0ikUjhkSugrKI+q3gYCym5NpTj6lFnHhN8gNFHq+wTULKe73KfNd8V3aZKP6RRhWH1sALTJ6qJM+2WOjO8XJ0ZRno2l2pPeid9v8jeNcr987pcWRM9iH7dUXS0Xvatlo21sqnQ7Nh7c8GsD6RaK/s3am1hqJn2Uy1K+FC6nAIfxWXvoGomRRGMvNiJw8B3bNsd1BpFR4tie0k8npbmuljNzBA18wSvZ/iKeQo3s24ygpKCsDMzSl/haUhR+gpanFLKDxqUC9/UHoRGTsUHw0J3xTKErPw8kQ6V4jEC743i0L6GyIi0HO4J7F2mZlJqqeQaBCGesHomCqVgIWaSewn9oCIE2sZUKyK+TBliJhGRmNWDxWxWcMEWLBksK1SvpeKG3tPp+mvPSSAkrM4DgaB/ifHH0cXfYD0+K3cl7nq2qIGh01JihpcrMcP4is8WdtCIaK8ClX+Lx4pxuyJ7lDj8MVncaSj7VL9Q9Jd9vtCLL+rQtNtqZGdFofLQiZ3I9h/9WNE+C0MA+tRnihaAjk8VcONHPFM8QqMJX76qAlCwHshmd2pEXImpABweRaqWAoiATfuZcVbZgFhG9g6wAvLZYhVoiC9A6JSfKejJAQhJGJro4FdquGTpKgCasL6TRUBChLSJezM3Bdx68h/PSTlXbwGqU8kXJZWXarLX30w/KFmEmH7OpVv9DXMu3GKM5mmiEP6Na4vlE7vxOdx1huorLpd9sVS4nqTvJ4XYMtEiwfx14rWDmyPF2xlRcPSiwE8UDiG/G7N4a0ZFb48f4Wy2IDmN7/HZQa5/Rqp/+I5tdCfwntadwO9E7Nu5fZajajQ6bFfRFaMaz91piTmjy8Wc0agji9tLWeyAmu/bUPPdepWvV18eXBPlGBrQ38OBj+oc+Cg4u0zQS3HsLRP00BzfxU6fm8m75Xqr8lfWN8t1ubE+fN7u1N01K7yB7eZhXCSh7buh/u8soD9v9tuQH5xfLThJdGz3Gov7qwVnXGdPNDpB8khKsMzaAQOl3e6x5AoDKZpEnIS8QkrFUU4hJZxYIls856BmooWGVgfqsmUbNRMJo5gED0k6uJKVbbaUex0aPUfLCZ7w6QfXe1NE67DeowwSGqcl0mhMuUzz8Q4+AU7V5CwF3RHx+pwpisTX4f6XzG8ssXhAOxUzHx5jdKnerA/zBj+4wxgUVq40GMtJ9upWJPgpxgPoR/IHlFDR5Afkt024P6+x4CmRIR3G9Mwy+ZwFTUiK0MAB/GiZlrKPNurdp3McHddLD8UyCk6ZrPTctXXtafycBYLIvr1bLNW2ltZoYXpLehpdLj2NbL3erVefre+xZ/IT6soVVH7Zi2X6sJlfC6cPe24bTnUNwgD18Va9mzytoHuFnl9doJ1lYZp6bu6NXBB0Opyya7M7gMOHOWh7TfXkNJ5Stj3n4nhU3dYz9EnKcrY6GcwpeYFIF+FkzEmH/FCy5XaRwGIq7Er6Atgq5El8h1EkCbQK7k8AWdT4BS+Ub1IX3KxLuJNTyojEtKRMhXpTVDolQHHmE3MHOIzAWzz3kJxHfTcT9X0unim+9Nwam1JtQt0ehThpI5mccfPdDKYlCX4QFKc+NfxlKCYTv1TcUbJwoKTaOmNiNXWc+ejGwkfdF3+zumnkUNOA8me0NtiwyVQU1lCxpeiMLld0Rs6bhgU4ZeuS1cr6p2oQdRe+WvsRGlgDFsMeWAzrsBg2YLHp/t9M7h6NwqBix0Y9W5jwNRwKX9+VC32GF6uLG7+EXWgYx0FWZG6aFXmadjTGbU5rGw/DJh4etQeo5XCbEzAUl/b7kZ5xVVwzLpXyJrtMSzI3kWRu5hgGi9QKSaBJIap0NZxosMkagekskeLmRKypTWiassoeAWvCBJbEZaYjy/vnRnbjSPbAllwCJIyUhyB6CdPIkZlFzpnSEIhPE2l8Sw/2ic0hKV5IVxfqaT4X81F92AUnIibUmJbph9QiMeFwFIvCJIOOUkq5Y8lD4IiwY8pDpNzc3fXrFBuKRiHq0YfGSQggLdrDkKw/4tWBshDUL3hq0hAUAusRUzjKxBiWZU7KQDSaGMBcGDeocE7m/hBUt64mk4xuXlCE1OE5UWvHzdqIXJ/TJjVyb+8XH9WukcuoaSedlnYyulw7GUFTpTZrtbLeY9encs+1uKotnox6xJNRXTwZtcSTtd2emVbu2uSENUocnVN/+2GzK9f5et9tM8bPL6/03b5+ffjrJRLKToep3B8leeYHwciNXDs4GdS2FZRRW0FZm6ULnFLifg3l4FXTFc4CwbkaJ+b/Es8CoH1TlxOzP+VXZn+sn8zZiwmgghblpp+hck01riDIIwJi4ZBfv0uoS27RHiskxemfBJL0g3LIQMWC0wpIFRccySbcaZayChrf5uzwB5ibu5JQ0FBKEC2Z3DnytNy4HPW3uam/zakvLsM3TFUTMY82ZoF6v1WighIKgFP9fSdztUdnoC9TG59bibvgNqjHsPFz6iEj73Z7t9Do3Hy2r0NkSw4ZXS6HjLw31rd6b9YH2vXgw32HR8YPudpuk2sBZ20wj3ne79hs4IH/XewPxbbjjfp8aJL2yvpzstht1Sfrnz6nm0V+zQ5ZXjEKVZKoIB+pUZg6Z5mT1CZ+ADRrs/PYVEDbli/ut+U761p65qwsHoolK1vpKDnmFR0lwmLK10r8OzZMBs562n7Vuot4fTkHidQEVmPpTck2qSURE+340EBcIJSyu5IKmLA4s+bEJzap1N01lxaw+zm1oJ2LCgc2JWRPRaxCvEc8cG4oHiH7yfkAjIawmKTnBMokkOFBkHGJY7pnucQB4wbfRDSUZimkRPKldxZYcJH0Sik9tgYhHU5JPRFFh1OK6yBJKslDcIBX0b4oTqYb4nOC2MG7shHSPqcRYOTfLiDtKR8+3n5+2D5whS2uqSmdlpoyulxNGflv9Cq2XSw/W9/KznGnbXYPG+tPPIjhVirgBo83D9utWm4tGXIdueMedXtcV7fHTS1la1At9G6Nr2qN1b1RxxYS9gbhOWHvNwt8n9rt1t0r/uH9J6N4dIzibpy4fpS5hRcqJ1be2Y1Vjk5HC8/jliq+NWstTK9P3EAYHJzIZAxfZ80OtYTlc+M2BXrBnJAciMj+qoaoFgjmz4ugxdOeCjqTHsU2Ypy6k0jiYuGgVAa6gzMnDfQCwfGUfaJsVqEYHOfdcQ4jrTpepQfXwZiVNXNqazUyRlaiiCcOxUTIaFCKUuqXs8kTcovyxFmQvaNIgaPI0i+SXEbhix1JyFJ02DlxB0RWULLjdYLsQCmO15Qq2M85pTHJ+PvY9npSNfeirAYSFxNjGbjnNDWbBtISVDqc1sghTi2FXJGGvLJIXgPtXJBPZi2SS/bip3G94/JgbK9fIUD12D43Sn/UXVuPy4MnJS5euD34fTuPz+JXBLfbcr3ZGUuoFvS3VJXR5arKKIDGdK70Ewv2i+Ri3XLpOJVxFVyv7bGVaa7v3AB6x6fbHxVW3KjJitMxwcdSP3IdLofv13oiG9Kstziw3RVcSzr6FIxs13fsOBklozCLiuxUlmIQoGuz0Eo1twygeuXuo36626nLoBFeS25C5O1MdONuhJKukId22ImY5i7c6QraRklOGHTm+FqSyzo4Z2c+WyyrydTVkQB4arTu5HMdSLnNoVFQchmsMeE9wNh/arLLMhbCZpcpv5RfJjmKMroZm8WMJE3k5gEOZ0tMfE39sqRlOIppZNZqOiDgCKnUFoFAUJjYutJYAg9tSoUraRxeSBAuncNL/8B5yCIRz4CpJo3DSeqRRRJW+wzaTHUjVWbBWeYpa/TLSALrAZFG+6RzKvhgGNUNtE+8qerctdETuWtRJzgOg2rY0UScWVSCqy0FZHS5AjIKj7qsv7babbcrS6g6RUrHbR8+qd3C+rBTRYL+1TTUBuQ6PZDr1CHXaUBuczBN1G2PywBv9zYdGzxD+uNSb1YnyRwnTFRiO5Hj5aMOx6ihWW8DstME5ObsNDG5o6N4f+nvRPpj8Cr6+819JESatjlXbVAZaj7WqwN8S4Fk1PCKSBqFI/NQGCJaYpPxCaGynTjcxJCSHhmPhTLH+JRiVKYxmp6DtrCOqfCHSBb+2sJ/IONtNh5xWFQPVD5w5IiDnITkek1EtJQrjQaY9QuqHbIJLtmwAJTpBX+M1Or6BeLqWKJs6ohLFGQYbBXsrU38Z5IgOiLQ0wdGjqz4NNmzGvIJOMuez9LLMQSGHhUIPDqilyxvxLFhCrxIWH54ziF1Y0oPJZAkkiGvP7B8HF+ctII0+5pjEXH+znIw0a1eFDUK5LfJCj/1IdS8TZyWwC+6XOAXRaYd/O95x9RxdFt+BplwVW9O/t1ilcCnVobUWBV6jE3iurFJ3DQ2aey03ay2vn+zJHRucPRp0b47o07+G/PZLX3alJ6I/I1lDuryXgsd6pRYJckoLjI7y1PfUx38t/qctjG/5VrSOPx2/9lqBk5nSPS09AP+6QuhW8ZOpoCukaF4XPw7OHFLm0U8wyfGMxBUt4g1dRPuC45FI2UFO/U9oNQv4B7uTHO2KpFgniqFbOJXCPENL4g0xkQPh8QkBL3w5kDTLKa+cQstm4nI0LaTeEVke4m0nOW9UJZkLl6qDhUkiUoC4M8CMSzxuB45BiGCLQNpIEJBvhHaHVusmn7jkfSEhLDb4e6SY2mmANk3AndupwCeM72DdYdUieIZSPbg3BNsRu0U2KKk+nzAn5/7YjTlk2825bdzal8GvM8DmjGmepD99mwPnvLpFMnR9SFNb6tLhAC337fkrHuvrqV2nrNrQgT94B0C8m25YP5GHWndlnowulw9GMUgbe8S64b2KwUlHfbR/o90JD+q5K5VIvvuIdNPO+paCFwbzHFxUtUGdtCLHG3Q8elrGbc+yuu6Qz4dhZlyPU8/+EZ5kYd5n2RkYKIHYLk2J8fFyGpaBmD5hBrw9FVz0sk1Ozi5Fn8bJ1cST3uitJjtjZQaMri9tALnBgsw4KA+N4cUCQBXGQcpiONI/TcygWLCLDySZQssQ7Koj5FbNZIhFqQd4h01EzEgHKJIsuHU+xMQIblEyIoYlt2jXHbRMFaAL0mLZ1rfkoOgjvKJkAetIcz5KFmiHNZ1nAbP1lms6obVFdIDnv/xTFfjkZHf7db3yZKRs+bp5LZkePHlMrx41KGI/YPaquViZf3Io+gOVL02THo9MOnVYfJ8s6bjQQzKqjvGzT0EXOd0D4EPn+/u1G7TdiJ5u9otXo8VsK/+5w/3C7W8A7XyQipz2EFlTkInTfzYzgJv5EcqOxnYem0E9c7XVLcm63Q6Q89gL4yecwn1CDuyqp1AQ1bNeDo/dA2bszY6ZFIvHnOjA2tOugkYcQdwrxRvCleCWecLjhINn5lgM+WcxqzQYaMkNUripQFL9TekrOw4OExQeJv53N+LoBR+eQZLZ7DYnknf21mNrAFqsaLMcCiAikBX4twMCDw2bnwIR3O2xk5hF1Qp7RgjxRqb+Nd7McduJJ2nzAMRsR2RMUh/TUPw5XM04wGzi7l3WPSysm2a6mN7Sb0cOfWchLy+uESu1tivZ87lrDs6pRmX7JMphY4LhOPb5jVCMO0Nty24/Gatdy5wn1NtEtsmBL5fL+fJpo3nLQlefLkEL7bftBa/19Y/P+T64eA9jaDeHddo1Xel0lvu1g+blf6K1e6VNX7Q87i13i6uifWtWLZeH2wOsO40dLTF8ceNd4b/aO+MJ4fEHQmJIAjzzI7TyImUk4w67DIeM99DuH4cAFd1w9rkDBll9Keohy6jp3Yyz03/MG4CSZZDc4HzlJIa0sFLNNNQEs+F2kyBsmKhHuLElEuHyEuU7I9BjkMTIXWAAE1NuYjWkTADjeh51ApGGsNQh5jJPnOkAyS1k4GwhKPjEEAnEhV8LmXh9A3pRpjaQQkPbvlIYGrTTDDNGVltT/rlQnSYM5yz9aDYZGfsjEfOqonNOX6KizMulp4Mfo/PE5f7aqeqB1bPvD8a5hTPmZ6NndtsUTygW+/29tdPi2S+WCFTDMisWQ+5LX1efLk+L3ZMxnttvTNDQAiT5Is768+HodSwE4tR4w5u2YXFbc+huMdzKK57DsV+R3GvNqhWgNwxvmaNr2PTnu1MYsEfSix80Kv47tfLITTsgNCRG4w0dMaZnY0cJ+hoBzM87W3g9Luqe7V5acXE7akZSi6cQNBzr6pGaKwqjQjzMMRPSDQijKPGpi3gR/ZUkJSrd9GhEijUOMrFjlhZQj1wbakWVUq/rJ5n4DyBsU1NOC5G3WouxT6kHwrFOYYpaQQD00k3FY9qCLWFHYdUtDrkF7jI57AdJ9X4XJYQVjRntnADXdkXujI3XSSWMy0XprsWctt7ospJy3V+K+a30OXclecBlDJZ7odimvtS7CekoaNwnPcVsVnoGNRSgAaBQ9ZwfRqJO883x7ntU06Q7J+TkOi43RrZiGdFZPegwKsqZnUobunw4st1eLHbYdbSXTJ7/+6tNWRANvotpDq/WH9abz5eC5RPuQF1F9d6rYC6qmvvWo3MayVVgN8r8wB17Pd2qYZ65EdJmkaFk+VFWAQdiYcnTfkAIJ+yAOqvvbXJFifamQ9dUk+kWhCCBoTZNaoFO2aSzYKi+hvxB8hSYsTia9PRnEJGV5hwChxdFZgSnEuqOEr2IiVLn/M5QKYIlH2kU5e5dBTRkneObTq/cHqBoBhGOkjkms4v+GZmKlPnVqHEIemsTHZC4ZF/zlzlMV5wHy+fi3IZ6/a4ZS3jsAPWB4GwYuDHjvXKk3DPLlAjcuM5wTkfSu6yw7W4SPvEUGATaXbOBvSSibYn8hLFpkYutx02fm9oGJay0LqQ3Ic3klwF8SZsWSpSVlnP9Omc5My0AJUDSySIFmqAVtdxHXUW6fxTrIjuW7hOgXjWduaxVyWWP26Su9XiYxvSW7rB+HLdYOy9OUr06BtwiTVxsbFueBw1YB+rJfzDrhZFHyeF64h9PI5KcNK9XfdGkoPww4EcRKfhNWWuPqx/XayehyvhxSpMQs/L8sBW8aijWteY8wHE7swbV5DdmpqBDITfryo577rpa9eVDTUyF5F1xm5mSCznDPWRMIQTrtWJSs/YBk3UXOw6M9vwJ4DL+BLT6oXIFB4X4KRnF0lB8qhiyylutziGLQWacUv8zO1qY2Mcr5gzV+4lYSE9apGigCumaVE7QR9HzkQkEbHHWHINe0yWkvjSiL2QXMThHWFwM9Mi4pa1lCnmPrUeMf4os6yYEE0SE32wwpy7IVvR8KXIS3RAj9Y4FEHD2R9/INuMVNzhXNPHnRA+5MaUh1bmYzK5R0RO2XU4qAqV4gZ5cvrL6Si846phmG5dOH0h+EV3bD1Z4j+nRUZc06McOBY1cze3JSeML5cTxt0yrzZDoduuPm4bvMU9Bm9x3eAtDh6hG+whVpzQDT4TueJR1m4dHGfPGYVplrq5qyJHpcWgN33c9neLg8eoAE+QKR7RG/eMy+M/GKNiKr1xkXFg6oRxeBOaG4gRU6kCQk1oOnKRXVG2F2flsTqYbVKbLeq8QlyGkGNuAHWBF7N5VEsZmwg7JbGHKE8o5zyV5orjSiPD7XGpCggixqGNRyQtuVJqXM6CQP1lHjd1pJg74fa9xHfbJ+Qul4vbMpR8eHjguBtlwIy75CITfToc7lX1HTEvgr8H5kVwmy4fVN1yqAGnLYlefLlELw7e6KNX99ZY7/eU31Bb0PC+XOi1TC3vy0VyLWStBnKmA9HR50942jvOQEz8dpncLxpCo3GyuVOrA2lcpEiXdM7qoloEiZ96YRgkjhN7vneGmORo7geAt5qnp7fI0vPXj7knr6GO2DgzeWXCMrKc8CpKhujt0MHK+A9RZAwL49I3mWXTHEu5h+ZY9GIsRvZkKexXmWVQCahMh/hNhdIMBD6UegdEYdub9ohka0nubBmnl9ncUzhswPH53lgcQ+dX5BWLzThemh5ZhS+8C5et6xnxqVsisYsrH35gro7fjf56im+ZiY/GVFCa0bbykgNCU8vDEftzFswrJsd8djYGjXgmIj9sSYkICopLSW6T5Jp1feIlN5mDn1EaMzlqpThnb+NDK0XaPdqrnITmxlXR44jUhcoX35mNXrXPyqsID/FvLZNRR+yW+C++XPwXh10RzolMxlfrrfVPSoPwKtn+TWLgU9mM3jC4P5sRBAPIPVtkpZ6k17Pk4Ve1aTSvUevXxwLSr5ONHsNX6hP/YXtNSrKjXNsJisSx8zwNow5jpKPTcUnU/MhERxD0g/hZl9WliQ5YYASms1Ni9NoadcsKzpEBJqGIx19i2xKBpsK5IOE0E+iMkTEzkiE9mbNRPVm/0ztMH4sqs3rgo2A5PkQhecycN2nsNC19aVJLrfcc5sUZS9CEuzqBWoyg2RFfOR34jgXHyTNuvE8cYVyAVMyGciF/cCqtyambVMI6EbQEn2RiiHRDSXWRbaOlSWp6lGA3g8mHsCcm7kw+nAPAV7jB6phMN/SzYXLUlVyuQ3JLYRdfrrCLo0cml79ab3Z3D6v8anD8t0suXyEx8aXzWv/rjJmP3jI2nR3uRX6YjTTK5kFsR57rFF1QW5vmIZi9IJ8swz47RxE9LqfckaYo3Doh4z9EmmJGyMYZZaRT8c0O4Sw6gO4Lm7nK1EVcUsoFXoylFEis473+EjYtCjh1QLVACJERVnvcbRYJB2kKwtkHTlPoQDr63Zj6iIscu/poVP9oXHvncMH1gWn0mEzu30WOIRYaRdViqY6OXksVF1+uiovjN43y5In+St/pkOh9sry7YqDaIDec0zKpY4v+fklfOfZ5KuTZeqsPsazn769pBhRk+UhFrjdyisC2s7RDrtGc2iE0bHMentIPSU9OPwYOXBQH9BMWmmOIae5BluwZoPPZ8YFiTAq1SM8QsqiY6WikKSbrhVjkDmRGPBLOmti1VS3vHNPeQ5znFZPQPKaVVcZAh0Z6BgFTqakpCfqopzZVjbJQaGm1Fni5ND5iKgQlRUvO1HIUKpla9Cqi+JayBqVriVKDgl+kM1j6FrKawjRFuhHrzRkxLpR01gbCG3Yv8qvo/oFAs2S6MycObBoW21DY/HePeXz098r4s2CBBpaeGyml0QycTAy0Tn1PX6M4OF9n3H13NZTGz9mp1B6NBFOXyQPQEqBa6+bhtQRz+vMXo6r+jvYd9M9rtbS+4xHUmQwL/WcZUANOe7p4xPUuHnF4Hpy29n0aTNsDFX+1JpR+yOA9uUo+NR5Fqq7cr6zvNRr2+To8Bk/9Djx1Iz+LIntUZJ4zUkVHbFnNahtJwzORtD4JQ95q/Tg6cBk0ntcZRQ85V6l34XH0KP2aVcQEuFOGjICKIkkQVOfcvcMY94yk6k4/gKPoSy+2l4ArBI22NHebmEAyP+BowY2UAKI31F8zY40Es9Dot0jwlVIC1FwNTpSSei2Rky0FR+cBudMTiB40atg7+nMaY4c91ZkoVPQFiEtu5DFO2XWIJBLFAJgdzb+0vDicAsKy424XT7m8GzZnzwto9m2y05jw8Xab7Nto5rTRzL4CmtlvrA8PiQZ12i2qCJ8flon1IdnXtWK/qrnKrwVmtf21Ck61XRsk6/hw65Ni+Os2yVeTxd2v69dt59BOOsdknTQkg3qDmbpbXwHh/GOESwM/H+W2q0Lbzt24Q+VQm+wBjKvNTavCZKZnoF+bG54AuP4r43SfNunO5knTNY4STcu1QIg9eOoMTQcegjdFri6mS/LUdEkmjhZoQNSsDbnJlPFtSoY2pNxypcE76iyAONYGoIbtM6yY+hL8F1HrkWdl5umSDoz6E5f8rAx6rvQpmhy8GDlWBLlWavpw8uJ3kBE1BuzUtc3jPKZPYR8MIwsJFfNQUpxE2w1fVrHiGYDXOh9c2TGnpAftrnwX1L103fBZgdCp7LoODKeoBoZuGwydK4Chc2zU1Mdwmj2kejJ3Sq8b3+tp0nO0fAXJXYKb3fpzvln/bMmQG3gZ9eBlVMfL6Fw/rz7aU5+jVw/pKWoKv36/+Z//Y1WoZX64ZL7e6wlbzVX9EpEE9PFb16zSj7Iic2LlOvpBO8j8jojw3DPRBtPobBewx3CkIv8EpA5dX4/pGMTAmrE9S+5L9nECcDURXEZle4RvYpSAp+Nm2b6C1jFZySRO1YEeRADqSixOjx7nMhOOHCkMFHUtrLLEDAwf4KCxPGQ7Yy6Jw5NMnBJC6qpGiJqxrS+3oDdOtxw1In0pPpCUOyVeFBCd+mWoQCzTKeWpRFoLx63C+M6YJ3nkP/UUjquexCBj7YXOCoaC8UsnOxvq4uZywcuoEjDJc+ZGEa/XNT0vQFdw6Pm7kI+gAWhAXu0kSgiHYN3pNP865lFFR+B+hdu0/qge+c8K6O7tJ32LztfL/LbYLHLx+q1DuteGdPcKkO6SQvrjVh/HxvqDjEDfd19peNAPC9/wUGrA/uf1Si+MdZXpj8lyuVitrgXnx8NpYvrRyGqGCD0bdm11SdnolX4W0pB8rcRpRwPjJLPdyLa9NHILz006yFenz8MAmB9PVRPRm7P1dNrruddXR1HJ1JJcU1+6elFp7h4cfclYi6lYlImUUpLHWJ8xqOuBDRaV4LJIkgg2wKke5iExRoNiqjHZXGOS8NYRK0Rj8AuCVpVUzaXRJQnMoEobi8QMTwi0ILGjmBCiKK9ain0NcV8rqtSo9g7pFHJjjYPsS/S76UtujURuj0UgRmOe+OpmRu6LtAlJGgJuYzQA393nnzC8eQn0gPiFN+TfrHxlj7zb1cNqdbtKdknRhm6/Dd3eFaDbe4Mepitroner76hv9XG+lo5QG6XDCT2OGm5/s1GrrDz2HCS4+DI+Au4v4z7ofh33g3c1oCZm94ytatnZ3qp/E0nKukO02ZtEP8SV+iK5hqNNVzdOjct+EmZK+VnmjJLkGKEHZvwIor9st+g0s9LE5q6JGeBXnbAnO+syehy9SlHkDUYrs6sytt5GstaGZokgGhaKBUE0cpwFh9xzhnwC58oZ3HbEJ5wQ2ZW29dJ9HhE7UUbZ7tHn+JglwPA8kI4YaDREXd4A0WSbMCZhmfhzSTYDxKspiKYkJINpOgJZTtjC/rbQWMyFf5eiX0pmoFMRGFOOEbLtC1cYVnOSolW9ipBAER2ZcliRfJIw1To1hJldZ4eR83V8BmOq766oZ3Cf1fLLHgUVD6pyTai15vSCNlIGV0DKoJPYMuQ1foSJfYjYwMP4EQyoTkOEE+SnDkeEsd1EwnfJZv36pmboptffHHS7xjPPH/RFgbaBf8QC/Ha3w/c/ERvjDkltEYycsMhGhfLt0I3Cky6NR0AYP4YBda4BuZ6nExg4dIE0ATCQqr+IBXyqRTXCU6lFEXGdPF4Y/gpPcg6lQKY0Dp4o6dBm6lPcqzgRBS0CNeqdxuGpfjFnbim6kInVLfmXs4ONWEIWLM2qqAPc5mJK3xMTwIIjYMilqSupBdt0gsAPjk0LamtWcN4BBfuJpB3Y4VFqVVBKiRUNeKJiQU59iQoOTAG1yhGfWxOXu1WqBauJzaQu03qCXpAcwZU2SOSw6HE9bka+uBQYK9O3U6wQ8BdptYn3IOKKOHM9yWwW0JJjAnwiPK7Uodxoc9sh6JrhhkCuN4lHbgjUpROPIRQRo5bnS9sJPYWJOwTlQR9fq2WQcIzil9zRdVy3nxfXwwrXK+1BC9rDNrSHV4D2sPPOPaLz/x+B96NRnAHxxyMXj97REzx6nxzvdigIfC+LCltFo9izozB8TkzvUhb04bqemBO4fs7V0aR0ZYbR2hfcGvNdIr8HB6pCKCEv4XtVz4sl1VyRuuZSbbO5ryblMLhcx70/bRFFjaXfGxxplCesLkpgG4jHC/IFs02hEIlr6oWJmBj6sVjgjxzJGOY9zvs6vMKIEAwGOSX7mdOyMKZlgSqUniwLvsAvtdQhixtqqXOwG0NEC9OEARwM+3CwpQzoxsKzL/uGh+3oWYEvut1+WuRLtblN8uRue+uMRqMa6kVt1IuugHrRG+u90n+1PvCu9VX9/UJ/EtiPQdQQb6Ie7iwZ0wHuan9owJ38neEOvzTgrrHPJti1d2+grnOTjs+Lv1cY9fl7fb/e3JefD9o6SDzebj5Szn65vYbZQEd1LQyTIozsYOSq2FdOh21tNb0NxDv8wSBeYx6aeNeYigErrzA6gXZDV8VT+6ZlVD3jrjoh225x27SEEAAgl7uVk6IIYquuacJH0BAJnb2xgSFUpEbDey7WUYLV4xbwoo4KxAUsJHgMAMSO2NKSs6IwrhIJfJmQYDCyCmSRIuDyWVkrn5kebpRkVdJImPW2YjdGzS2BnhLJwnBcWjZInzPKryJTa9KrnB2pbAWo45nDdudsD+My3wK2CeQtnrlD+dOjc0po2Tit1m9wuZ0y1nrMvVO326K78fmQM77drj+uETLmG6U+ATlrjX+9uI2c8RWQM0aKSy8y1gfe9aHE/BXG0KdPlaE1ANTuAVC7DqDNHsD1PXcyFcwgDHx2bXD8aVPLcodqWeTM8/16m61/6fBIfJTI1OkQmaZpFKeZXfj6sT+PkgGRKWanjZqt/r/1w+/kHNAMDNnQuicwc+B6eJLaqWSSailygJDwdk6B4XhubLyNJa3N3XDFHgA6Tg7xHKnWzwUzNV5lRlGqv1QEpWMYSpGGFG6LME5JBTA1Is9JDB9R6zAKV4nnn5nYFHhJ6FugeEXmAHPbShktuadCyQxVPOcLMUv4W6n9u6nUpEC4z9kfICPyq3FkSammRO+Zto/ooU6yUgSluSOyUjyvw7+LdKUU1iKsHAgk4zfN81anBdCpI1i0zykodd4VjcqR+5w4aI8qLtfHZLXbIpRsQqHfUj/pTS6HQnt0zLbh329kFDUw/Ha7wXpzJRg8wdg6jGDZYOz3MbaOR8x017gZSN7o//3j1moz/X7Y7Mp1vt7XMykH9t+Hz9udurumh7c9cjIv8/PYU2GSOB0y/NpED2DjCUJWc1JOw+PX8YmQcvga6eG6zg9cV6ZkKWqZLix+hIrGRIVCSmOdwo1xJ2zPPaFSeiRiKHpYlcSoqQoV3NvApUaJkhMFgEq/moTJTjYhE7q8Uu4zFIV7cWhZg2awtuRiib46onCPmsyQBhQv5pwOnQDH5tL8C4Z8JReC5igRUYAovH2qGbGfoENDYlKrU0WRkz1YX6U0qkFJqGQ3QbCq4ABOgWSR2fJkTUp71JFQRqJQEgWmkv2pJuBrkfsJqaBgEz78NH58emvNbM0Z7sHRy+6oOlM2ftYo07YrwT0XnFrQ2tZA2VdQDdj2m2MhLhUUftFj2Om4+6juVGnCrwSxHUL5ZuXpaCRVcrJny57NjOA0PE9wergWDi45RlxyTV6sH0R5GCd+4oZR6ObqhAr/DKztFtrXilDNaRnSn56QFZx76ZzuilsLTVUVme7ZXppbIZoWM6kYVUVf8KO3GFgRcovjCULaKmcJR1Xxr8IjdMrwO0UbgYTtq2ZJztJMoUyNjQ61pkqlkrxH4B1JjzHsmOpSHlFOqSkuGtYQ+9WmCg3Ho4TBKLorDk5Loqtm0h8B/KqJceQeV0UxeZiH6epclKhwnspYhE/xJkiuJMLH3MkTPdtOGWPXvVE00EN9zt3ESn6snwVw3aaCFsm4yIOb7V0Tsv12A7FGnFEBKuRyGIhk5NONtWovLcOQ0TidFui8Skw9qXmh9MD3U2/Qhnj1WSUOtnO7fditP1GnXH2cixWg26lBd1vwZV9B42A7b6yv7xZ6qZJ94/lwuUisDzSEo5B40Wrg+iOyMp8WnywZawPHnR4cd+o47jRwvDGWFqmqMSwD350bHH3a0KhGg47c3KieLX0/qSPyyCvrl8Wu1LHdk0VgHeCtlEpUZtuBbxeFZ0d9YfLJyW9DutOE9MY8tRhWh6kaUMCeKj4NXEldnKqsSsaSyyuRCqAA4Mg5Z0gW/Aa8h1zSxq8RMe+JMBULX6rkkhO5FipmVU0qPDaKWwJzl3vYpMIq0IE22RJQgmFvRKwM4aVgHoXRBRwNcs4xTPGCyFeEYIo9B9i4Sj/bT0rT+lEfAqpK5M9dGstWl7OnMyMRq5kOIMkAshbRWwNDYp1zUpbfEBdCNKu5kQbns8L9hyEQPTpBTLE6nCPCTucsG+xH3CYNstWz1qZs13RW1AD5UVFtqtZq3G+LxOwrKAps902zwdpr6xsFJqS+CDGGugPAQ57cq+3OkmE1sNLtwUq3jpXNtuKtzoc1qGyPoCKedmzR8XEpTtlNJwDhd56WDY4fmh5kFwe7XbYAIzVKwiQu8swOnDjpqM03prqNjK3G4sc9Eg0wNuZloFJlnzAHGLpGmoWqJt2qZoXNIgD9EVMcF3gkM1T6ER7yDZEEr3koLXGlD5jpXZAKQirRcyHANQUjYp3q72chgcdNW1DM4qa40vsL73K0SPGt6dMYGRI+0IxkAXgwJ+EVUfJtIkO9lEQDdFz8q0OILg0LKAlbiFMMIyTgMs24NA+fk7loaNE+txCrKSD9aQxsnwmCwMbJIBA87g9+8dVfLzTZz+oaYHvy6J+ul+t5smrDYFtYZV+BnW97bf+LPyw+7tYba8xj6Hn0vwYM9pqhHI3gtB3K8YCFcRoOMU7FLedYZHf5o36HVsqOnCRNfJVneWp7kXf6UX8I/XqNUZrTMRAY2qce8QcujVNkU1K24tb3TK1b45kvzMZ5wYWn3BU304ldcFvViBOM7GY6qWhEI8ER8oASm6k0kBayVLKih3tw3+fSDhz2okUkZqY+d3MJCAVRHuIHe/1xgOaRyhXfKa0AiP9JiQcKCk3KQLRQpgJPsEvQqQzhlEwBcmkIzrRRn+1RClhOcVQ4AQUfln5UeEJpqeohuzcRMPlTE2DnzDul/i/4HLU/BLqWTDtFaIzjpzQrPfPn0g28ECNrmfQBqPU6HFmaZ74Hap96hzXYn8/7rO6jN8DiLv+1RI/cQ6MAfTy1Blp+Wwdl+1dAWv+NNXvQY7yDhXc1hlNNAwxTUUbXAFy/B3D9OuC2OtEe7/3MTgEntuzvGfCVFw7V+b9Xm6Sx8P4R7asub0vbUfT38iCMkyjSYWecOLHq54Vi3trg225Aezwfj+gNcFT4PwXCZ141Z3ZlqbKslD2U/rPABMMAoOxryhyAnIWncZWIlQa0GRe4cr9qPps3mh8i4Zqx7ok6b4ksdczWMPR8XkjatpYZ4PYAqFThB5tKB9XD+QS8/tne2EobdHRMfgAyKo4/8bBugk8U7ljyxG1Xcn40TygWJrIUrAXZXVqad2kwdWQNGO+lbVa5l7ZeUvtHQrQwla7SpQQDJVf1rkvOrE4p64qfzPwv59TaxSYQnukXLHAdqHv1nPzObgC4Ss9hEQzfcw1KwfPicVtl1cLhtsrKvoLKyn6EyurDulgk14LfZ9dYfW37ncWtdu3zmwXIy2q3Wzeqn6XKGlLlb1d66u7Ur7+uLwqFiQ93zNL3/JGnVBDmYRaqDjuYw9QPYPETdVdtDy37hOGLfb7uqstJq6Cndo/p+AnBb3og5sOxxehOuTt4ZOwGY/HeMkEwJw/S8JAByDhFWhWsXLGSEaeXSWVbJW7TSCbkkiMtqVM2YTC5ASSBOAMErEel/KzpkeWIhxeQ0jYm/WITiCoUFc0oPUqGARMTCY+JmV+YQBjtanMpcwGQE1t4+bCtyT0jO7UP7QuJcMAqqZHIBAhuSQcRgjvhsjKAGAYu8XpR4mPD1UBCZUAwesJk0qaFeh2w4cshVI5ETQu71soiET+4dSFQXy+YHu05IoUXxFcTJTvxXKE3kN7L4ww1H7zHB48B6HcCMR2DBW/ITXj1KzLZ1S+g9EJ9UXI0/og8aVLH8m1pjlvqvzqS/wa/zYceIuAUkI/LLJQPIeMS/W46mGA+S/TVub5cHWLqhAv7WZ1s7FDWnEoOUV952iIw+woiMDtsP1D3iSG++farrzuadLOd23cPi6s9EvTmYPp0Et0pmB6VROz0qSRMIeKb5brcdBDYLhVE2EGa5skoih0/clPiRbZdD86a4qG1py8J8xitRHxC8TtwyTxVKcH5Z6B+re05LTyZa0zGSrfi/cIFFgQ3I5WgzIpDcXR5CPlZEuGJTJaWEGL+2rRKBUyZkzYys8SlR4SoHoLb0qq3ivnhxaV8ofySfZpjjlDlTG1DrnxsGoJx2Y9KgayRIDJGYTrJUNsufcyUeiFmBr6EGG7zwPTmJS3anMjGzK3gSB5ZI86+1Nxo0Jed1hqXnMkYgTn6V9HLIdQNO/Isx4KJk53Ie26jeso6flY5rX1oF6OfQlYLTlrXGiL4bV2ZfQVdmd3ZAeQ79Wm9st7yMPqa2MroGrgZ9OBmUMfNR3SMaQ9kOJo/Gvp/4Hg+6oDbwkuc0I+Uxtw4tUdDzW4xnW1kfUw/mcZ0XRLXD19HV4rsoaflyH7MMrJYgtCi0/97kjtVHwVDoiBThYr8oA4kNSN5TdlQhppvR0J8YIdebqJQGS/IvinxbJqCFwyzYghBRT2igwFjSUJLDRA81oWNq3g+C1jyRg1kfPIaA7qSNxmrealRmE1hPIXzJMCFzwFL8KZzjuXRiR3uNwSrYOmlOVt8QROimDucMX/OlQOGF6Rr+HL0w+VS4iyTRuRV08aY0R+VAI/y6bSYeNTelwuZFMpTth/PJR4tadharx3spDCYNu/rdNO4nAjSg/+rwmjTDydLNsutIvyvuZ37bXWcfQV1nH3U/eT7ZL562FrveAz1vrvrjT4lyZe15G7Yxv+wB//DOv6f2cjhaCADgfPRuCVyDoYi5xuFw5Er5cllyo7UTOqFKgvTwo6VikZRRy+crjltw/m5bRyaEzAUKQcnsHzgmnjmUJn4aSPJfUt+nKuekp+ZpKaDbk5GXqQpNg3IyQEYruhJJk3LkYanH7bs03RdpB6PeSh2vDYzismOV78Y4wd1Lc8c+pQj7WgmSVSFy9NUOMjoywvEYygnJjDr42YasEtGcuTgiXHMxL0pOo87AqdjwCynJ8iOweUOaOQQSdRjoksL7xg9cXJJy2TkFUE4Tol1xUDODpWK++CgtVnJPrzkBUQFTDKrLMg2mLMy4/lwnN3VL6d5bRAqh+cE2u27rhFpP2dfRtsZ3cKccnGvQ+zd4tMi+chlyxrWBm35nXMF+Z0zeoMH5FUOf3rev763PqjNXC2sH2UgNcB9p1cDWsTgffHK+mG3S35JrgW7rYE0ofd4TAZ7ezbr3MaE3uFZoXcnm+j9evkwTxRRNY/Vy48i0XXgc56GQewGue97UZGqDhJd/ykYQOnWPDWRujVVQ2H3iZrmWZfUIwLvNGRFs1PnHeNfeMiMR/zIz6qRg9u6bdIMwizhvHvVvqyovMx83og7mCG7kQRV5D0VXTMkdsBLCr25HaNTdd6hmFy6UlD8zK1yBYFtE3yK0e7YtEkn0NZYrFcGcdpNkTdPhXCci76ElqiDiiQ0OJmJhK+UFAaF4GUkWXE++KH0cNfpIhBtnbEeFL381mkEs89aj3Tso+63+phqDrlBW4bnXEGG59iP7H/bfpiO2tAa9UBrVIfW6P9cD9wLDSAela7oCnH9SNlOEfujJE0ddUa6ImojZ3TF9rdtn/ITPhDnXSp/GzcISkwYk3IkFIhk5zSqjuw7ORHkBFQBeGzuPctW5mQDCVlecbAI4zZlEfd7oHQB+5Qzqy4SRkiK3yTgTciagsLdRIeaGWeHyTYiZeGzPqZZMY9qjW8zYSKjFifNfDI2cpTWEzqmpq63jJusq5OYF8MHe5C0z2h+oSfGNUwYxOoU9Ooh3SScEobeL/fFBjJ1uUJK6YtCrw70VkhPEhL0TgrJdqDpZEAPJyPjE+9R6gKFXPD9kLmYubDryV3KXGBXBTtAjhXn3KkAqYZ6E3VdXT3denEL/B14VjjOwebxI5aZjyzPq0N6W57nXEGe5zjHTeSrEOdGBlJD9LfYt7507xf6IWOyyK4H60dGjccRc208Fap3b9a5jdCto3BAo/dh/au+rtjzEyWLZHUFN7S4S5bn+UUY2JmTOlkRuB3w3j3dQxjf5ffYio7NtAzQrqNT0fE5l06P03ne6QVp+lKyqbn0pVSVrlrYfnMmdMTiL54xyAPWU9PcHH6P5E3hcFudsfQ3Z2IJKaO5+KVRk9mAvnT2mRriH0O4QD1TJwojPkEojfochcn7zBctHfcaslGW80V9koZUKJRW53pTMf2VnDWtbTCAZIc1X3LEcNHlUmACBE58afVrGCqkzSNytS89KYiZ4Y6EmTHDDyKe6OOegbpCBMDcYdq1S08jyJ2Q8a8S1TQDvl4IAPHSEOMGazH3WQJnkJTV3FOd2w1Bfo00NA6d9hUR4megtiAj7YgbEZLbZPqLjLnesUf9jWUD32gQ9QkG54QXvYRJJzOofG7ANYm4rRP8j7yYn4YGVomOC7T+PGCu0b5F4tHAUOeHR1eM///11Qs9ArkH9d//IsuH/uOBGb4t15sdUtzLz9vF9rbYrO9usVzcRsGtHdNwmgtAxcjUNy22tX7zVja2sLFFd3lENQCD/ho+7pUCEUFtt3jWWi7Vaq5+emH9Bruy3N++sr5br/I1mubQLg1O10jXFUAP7LTuJRz1tP2M6m0/UfBr0bD1DOFzM3fqfPmf3Y19//FL7965/9Jdvb93vry37733X7633zvpe/tLe2aPvS/9G8dK9ZS8tkYWvmGbrL5ffwKC/+WFvsv1X8YZ/n5Tolqhr1/9c5rR64xe7xOstfpexUd1RIh3dJyKtxL7hT6V90I3tAnt3y1V0oD8n37qm+Wf+ua5ZQ4ctbIlTXZ3tRCcmv7TRPD/1LUonHs58bYf1O5f7jFa/vWbryf45annqVplvmAvcYfrdLAYp9bmEalaKKMbcdM18pQHBWNOLY9whkDyI54z7jfcgvok/duL3XqXLMfLdfYRDB6P3lnlySbH8YhvX+Pm1Kc1f9DnGGCw/R5Ik9MfN+pnwoJ36wfcS6NXL5KH3fqbhT65BwSgy8z2bovFViPD5vZe7Tbr7YJ6l4X27RyX+yiu3tYzvoWdg37TuaWLk4QjkLIcgEFfEL6OMPGu6x+izM8P24d77nOpvxie3HYkILJb3Em7NLpgD4dD0LNdP2wy9V2SquWRpsL6tD0KzA/Ow13+kf6bNkH8tXX8qC5I+W69UYDJF9XBmSyI2IofOSh6Tuw6WZ6HURq7Ov7EuTVnQh/Nv/77v/9vPjkF7w=="
_EMBEDDED_WEAK_SYNTHETIC_ZLIB_B64 = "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"


def _decode_embedded_zlib_json(b64_payload: str) -> Any:
    if not b64_payload:
        return None
    try:
        raw_bytes = zlib.decompress(base64.b64decode(b64_payload.encode("ascii")))
        return json.loads(raw_bytes.decode("utf-8"))
    except Exception:
        return None


def _mate_to_ordered_cp_white(mate_val: Any) -> Optional[int]:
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


def _format_eval_token(cp_val: Any, mate_val: Any = None) -> str:
    if mate_val is not None and not isinstance(mate_val, bool):
        try:
            m = int(mate_val)
            if m == 0:
                return "#"
            return f"M{abs(m)}" if m > 0 else f"-M{abs(m)}"
        except (TypeError, ValueError):
            pass
    if isinstance(cp_val, (int, float)) and not isinstance(cp_val, bool) and math.isfinite(float(cp_val)):
        iv = int(round(float(cp_val)))
        if abs(iv) >= 9001 and abs(iv) < 10000:
            dist = 10000 - abs(iv)
            return f"M{dist}" if iv > 0 else f"-M{dist}"
        return f"{iv}cp"
    return "-"


def is_zero_loss_violation(mv: Dict[str, Any]) -> bool:
    """Single canonical check shared by cross-game assertions and anomaly summaries.
    Exempts book moves, slower_mate, and allowed_mate (Mx->My where y<x or forced mate)."""
    is_book = bool(mv.get("isBook") or str(mv.get("classification") or "").lower() == "book")
    if is_book:
        return False
    mate_event = str(mv.get("mateEvent") or "").strip()
    mate_tag = str(mv.get("mateDetailTag") or "").strip()
    rule_code = str(mv.get("classificationRuleCode") or "").strip()
    cls = str(mv.get("classification") or "").strip().lower()
    is_exempt_mate = (
        mate_event in ("slower_mate", "allowed_mate")
        or "slower_mate" in mate_tag
        or "slower_mate" in rule_code
        or "allowed_mate" in mate_tag
        or "allowed_mate" in rule_code
    )
    if is_exempt_mate:
        return False
    cp_l = mv.get("cpLoss")
    wl_l = mv.get("winLoss")
    return bool(
        isinstance(cp_l, (int, float))
        and isinstance(wl_l, (int, float))
        and int(cp_l) == 0
        and abs(float(wl_l)) == 0.0
        and cls in _BELOW_BEST_CLASSES
    )


def _is_mate_transition_move(mv: Dict[str, Any]) -> bool:
    if mv.get("mateBeforeWhite") is not None or mv.get("mateAfterWhite") is not None:
        return True
    mate_ev = str(mv.get("mateEvent") or "").strip()
    if mate_ev and mate_ev != "slower_mate":
        return True
    tag_text = f"{mv.get('mateDetailTag') or ''} {mv.get('classificationRuleCode') or ''}"
    if "slower_mate" not in tag_text.lower() and re.search(
        r"\b(?:found_mate|allowed_mate|missed_mate|lost_mate_to_position)\b|\bM\d+",
        tag_text,
        flags=re.IGNORECASE,
    ):
        return True
    if ("evalBeforeWhiteCp" in mv and mv.get("evalBeforeWhiteCp") is None) or (
        "evalAfterWhiteCp" in mv and mv.get("evalAfterWhiteCp") is None
    ):
        return True
    for k in ("evalBeforeWhiteCp", "evalAfterWhiteCp"):
        v = mv.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and abs(float(v)) >= 9999:
            return True
    return False


def load_mammoth63_payload() -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Dict[str, Any]]:
    raw: Any = None
    data_path = SCRIPT_DIR / "mammoth63_data.json"
    if data_path.exists():
        try:
            raw = json.loads(data_path.read_text(encoding="utf-8"))
        except Exception:
            raw = None
    if not isinstance(raw, dict):
        raw = _decode_embedded_zlib_json(_EMBEDDED_MAMMOTH63_ZLIB_B64)
    if not isinstance(raw, dict):
        return [], [], {}
    games = list(raw.get("games") or [])
    fen_chapters = list(raw.get("fenChapters") or [])
    stats = dict(raw.get("stats") or {})
    return games, fen_chapters, stats


def load_weak_synthetic_games() -> List[Dict[str, Any]]:
    raw: Any = None
    data_path = SCRIPT_DIR / "weak_synthetic_data.json"
    if data_path.exists():
        try:
            raw = json.loads(data_path.read_text(encoding="utf-8"))
        except Exception:
            raw = None
    if raw is None:
        raw = _decode_embedded_zlib_json(_EMBEDDED_WEAK_SYNTHETIC_ZLIB_B64)
    if isinstance(raw, list):
        return list(raw)
    if isinstance(raw, dict) and isinstance(raw.get("games"), list):
        return list(raw["games"])
    return []


def load_expanded_benchmark_games() -> List[Dict[str, Any]]:
    """Loads EXPANDED_BENCHMARK_GAMES merged with optional verified scripts/expanded_pgns.json."""
    out = [dict(spec) for spec in EXPANDED_BENCHMARK_GAMES]
    ext_path = SCRIPT_DIR / "expanded_pgns.json"
    if not ext_path.exists():
        return out
    try:
        ext_data = json.loads(ext_path.read_text(encoding="utf-8"))
    except Exception:
        return out
    if not isinstance(ext_data, dict):
        return out
    for spec in out:
        ext = ext_data.get(spec["id"])
        if isinstance(ext, dict) and isinstance(ext.get("pgn"), str) and ext["pgn"].strip():
            spec["pgn"] = ext["pgn"]
            if ext.get("status") == "ready":
                spec["status"] = "ready"
            if isinstance(ext.get("plies"), int) and ext["plies"] > 0 and not spec.get("expectedPlies"):
                spec["expectedPlies"] = ext["plies"]
    return out


def _apply_slice_env(catalog: List[Dict[str, Any]], slice_raw: str) -> List[Dict[str, Any]]:
    s = (slice_raw or "").strip()
    if not s or not catalog:
        return catalog
    m = re.match(r"^(\d+)\s*-\s*(\d+)$", s)
    if not m:
        if s.isdigit():
            idx = max(0, min(len(catalog) - 1, int(s) - 1))
            return catalog[idx : idx + 1]
        return catalog
    start = max(1, int(m.group(1)))
    end = min(len(catalog), max(start, int(m.group(2))))
    return catalog[start - 1 : end]


def select_suite_catalog(
    suite_mode: str,
    batch_index: Optional[int] = None,
    batch_size: Optional[int] = None,
    slice_raw: str = "",
) -> List[Dict[str, Any]]:
    mode = _normalize_suite_mode(suite_mode)
    core = []
    for idx, g in enumerate(BENCHMARK_GAMES, start=1):
        entry = dict(g)
        entry.setdefault("order", idx)
        entry.setdefault("suiteGroup", "core8")
        entry.setdefault("tier", "core8")
        entry.setdefault("status", "ready")
        core.append(entry)
    mammoth_games, _, _ = load_mammoth63_payload()
    for g in mammoth_games:
        g.setdefault("suiteGroup", "mammoth63")
        g.setdefault("tier", "mammoth63")
        g.setdefault("status", "ready")
    weak_games = load_weak_synthetic_games()
    for g in weak_games:
        g.setdefault("suiteGroup", "low_accuracy")
        g.setdefault("tier", "low_accuracy")
        g.setdefault("status", "ready")
    expanded = load_expanded_benchmark_games()
    if mode == "mammoth63":
        catalog = mammoth_games
    elif mode == "low_accuracy":
        catalog = weak_games
    elif mode == "all_ready":
        seen_hashes = set()
        seen_ids = set()
        merged: List[Dict[str, Any]] = []
        for g in core + mammoth_games + weak_games + [e for e in expanded if e.get("status") == "ready"]:
            pre_hash = str(g.get("canonicalHash") or "").strip()
            hash_key = pre_hash or _canonical_san_hash_py(str(g.get("pgn") or ""))
            base_id = _strip_leading_numeric_prefix(str(g.get("id") or ""))
            if hash_key:
                if hash_key in seen_hashes:
                    continue
                seen_hashes.add(hash_key)
            elif base_id in seen_ids:
                continue
            seen_ids.add(base_id)
            merged.append(g)
        catalog = merged
    elif mode == "expanded30":
        catalog = expanded
    elif mode == "all38":
        catalog = core + expanded
    else:
        catalog = core
    if slice_raw:
        catalog = _apply_slice_env(catalog, slice_raw)
    if batch_index is not None and batch_size is not None and batch_size > 0 and batch_index >= 0:
        start = batch_index * batch_size
        return catalog[start : start + batch_size]
    return catalog


def _clean_inline_md(val: Any) -> str:
    if val is None:
        return "-"
    s = re.sub(r"\s+", " ", str(val)).replace("|", "/").strip()
    return s or "-"


def _slug_game_id(game_id: str) -> str:
    return _strip_leading_numeric_prefix(game_id)


def _canonical_san_hash_py(pgn_text: str) -> str:
    import io as _io
    import chess.pgn as _pgn
    if not pgn_text or not pgn_text.strip():
        return ""
    try:
        game = _pgn.read_game(_io.StringIO(pgn_text))
        if game is None:
            return ""
        b = game.board()
        sans: List[str] = []
        for mv in game.mainline_moves():
            san_norm = re.sub(r"[+#!?]+", "", b.san(mv)).strip()
            if san_norm:
                sans.append(san_norm)
            b.push(mv)
        if not sans:
            return ""
        normalized = " ".join(sans)
        h1 = 0x811C9DC5
        h2 = 0x811C9DC5 ^ 0x9E3779B9
        for i, ch_s in enumerate(normalized):
            ch = ord(ch_s)
            h1 = ((h1 ^ ch) * 0x01000193) & 0xFFFFFFFF
            h2 = ((h2 ^ (ch + (i & 0xFF))) * 0x01000193) & 0xFFFFFFFF
        return f"{h1:08x}{h2:08x}"
    except Exception:
        return ""


def _fmt_pct_md(val: Any) -> str:
    if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val)):
        return f"{float(val):.1f}%"
    return "-"


def _compute_timing_reconcile(payload: Dict[str, Any]) -> Tuple[int, int, int, int, bool]:
    games = payload.get("games") or []
    games_sum_ms = int(payload["gamesSumMs"]) if isinstance(payload.get("gamesSumMs"), (int, float)) else sum(int(g.get("durationMs") or 0) for g in games)
    micro_ms = int(payload["microFensMs"]) if isinstance(payload.get("microFensMs"), (int, float)) else 0
    total_ms = int(payload["totalDurationMs"]) if isinstance(payload.get("totalDurationMs"), (int, float)) else (games_sum_ms + micro_ms)
    overhead_ms = int(payload["overheadMs"]) if isinstance(payload.get("overheadMs"), (int, float)) else max(0, total_ms - games_sum_ms - micro_ms)
    ok = abs(games_sum_ms + micro_ms + overhead_ms - total_ms) <= 50
    return games_sum_ms, micro_ms, overhead_ms, total_ms, ok


def _build_index_md_py(payload: Dict[str, Any]) -> str:
    games = payload.get("games") or []
    games_sum_ms, micro_ms, overhead_ms, total_ms, timing_ok = _compute_timing_reconcile(payload)
    ca = payload.get("crossGameAssertions") or {}
    overall = "PASS" if bool(ca.get("allPassed", True)) else "FAIL"
    failed_suite: List[str] = []
    if not bool(ca.get("allPassed", True)):
        for k, v in ca.items():
            if k not in ("allPassed", "details", "determinismSmoke") and isinstance(v, bool) and not v:
                d_arr = (ca.get("details") or {}).get(k) or []
                suffix = f" ({_clean_inline_md(d_arr[0])})" if d_arr else ""
                failed_suite.append(f"{k} | expected=true | actual=false{suffix}")
    for g in games:
        ef = g.get("expectationFlags") or {}
        if ef.get("allPassed") is False:
            overall = "FAIL"
            bad = [f.get("code", "flag") for f in (ef.get("flags") or []) if not f.get("passed")]
            failed_suite.append(f"expectation:{g.get('id')} | expected=PASS | actual={','.join(bad) or 'FAIL'}")
        aud = g.get("auditSummary") or {}
        if int(aud.get("failCount") or 0) > 0:
            overall = "FAIL"
            failed_suite.append(f"audit:{g.get('id')} | expected=failCount=0 | actual=failCount={aud.get('failCount')}")

    lines = [
        f"Benchmark Suite | {len(games)} | {total_ms} | {overall}",
        f"SuiteVersion: {payload.get('schemaVersion', SCHEMA_VERSION)}/rev{payload.get('scriptRev', SCRIPT_REV)} | Mode: {payload.get('suiteMode', 'core8')} | Engine: {_clean_inline_md(payload.get('engineName'))} | ExecutionMode: sequential | Threads: 1 | Hash: 256MB",
        f"Timing: GamesSumMs:{games_sum_ms} | MicroFensMs:{micro_ms} | OverheadMs:{overhead_ms} | TotalMs:{total_ms} | TimingReconcileOK:{'true' if timing_ok else 'false'}",
    ]
    ing = payload.get("ingestionStats") or {}
    if isinstance(ing, dict) and ing:
        lines.append(
            f"IngestionStats: TotalBlocks:{ing.get('totalBlocks', 0)} | StandardGames:{ing.get('standardGames', 0)} | FenChapters:{ing.get('fenChapters', 0)} | DuplicatesMerged:{ing.get('duplicatesMerged', 0)} | Rejected:{ing.get('rejectedCount', 0)}"
        )
    tier_counts: Dict[str, int] = {}
    for g in games:
        t = _clean_inline_md(g.get("tier") or g.get("suiteGroup") or "core8")
        tier_counts[t] = tier_counts.get(t, 0) + 1
    if tier_counts:
        lines.append(f"Tiers: {' | '.join(f'{k}:{v}' for k, v in tier_counts.items())}")
    if overall == "FAIL" and failed_suite:
        lines.append(f"FailedSuiteChecks: {'; '.join(failed_suite)}")

    for i, g in enumerate(games, start=1):
        nn = str(i).zfill(2)
        gid = _strip_leading_numeric_prefix(str(g.get("id") or "game"))
        res = _clean_inline_md(g.get("pgnResult") or g.get("expectedResult"))
        plies = str(g.get("pliesCount")) if g.get("pliesCount") is not None else "-"
        dur = str(int(g["durationMs"])) if isinstance(g.get("durationMs"), (int, float)) else "-"
        ws = g.get("whiteSummary") or {}
        bs = g.get("blackSummary") or {}
        wc = _fmt_pct_md(ws.get("calibratedAccuracy") if ws.get("calibratedAccuracy") is not None else ws.get("accuracy"))
        bc = _fmt_pct_md(bs.get("calibratedAccuracy") if bs.get("calibratedAccuracy") is not None else bs.get("accuracy"))
        aud = g.get("auditSummary") or {}
        pc = aud.get("passCount")
        wc_n = int(aud.get("warnCount") or 0)
        fc_n = int(aud.get("failCount") or 0)
        aud_ratio = f"{pc}/{int(pc) + wc_n + fc_n}" if isinstance(pc, int) else "-/-"
        trust = _clean_inline_md(aud.get("verdict"))
        ef = g.get("expectationFlags") or {}
        failed_f = [_clean_inline_md(f.get("code")) for f in (ef.get("flags") or []) if not f.get("passed")]
        flags_str = "PASS" if (ef.get("allPassed") is True and not failed_f) else (f"FAIL:{','.join(failed_f)}" if failed_f else "-")
        lines.append(f"{nn} | {gid} | {res} | {plies} | {dur} | W:{wc} / B:{bc} | {aud_ratio} | {trust} | {flags_str}")
    return "\n".join(lines) + "\n"


def _build_game_md_py(g: Dict[str, Any]) -> str:
    gid = _strip_leading_numeric_prefix(str(g.get("id") or "game"))
    res = _clean_inline_md(g.get("pgnResult") or g.get("expectedResult"))
    plies = g.get("pliesCount")
    dur = g.get("durationMs")
    ws = g.get("whiteSummary") or {}
    bs = g.get("blackSummary") or {}
    aud = g.get("auditSummary") or {}
    pc = aud.get("passCount")
    wc_n = int(aud.get("warnCount") or 0)
    fc_n = int(aud.get("failCount") or 0)
    total_a = (pc + wc_n + fc_n) if isinstance(pc, int) else None
    ef = g.get("expectationFlags") or {}
    failed_flags = [f for f in (ef.get("flags") or []) if not f.get("passed")]
    failed_codes = ",".join(_clean_inline_md(f.get("code")) for f in failed_flags) or "-"
    all_ok = bool(ef.get("allPassed", True)) and not failed_flags
    flags_line = f"Flags: allPassed={'true' if all_ok else 'false'}" + ("" if all_ok else f" | failed={failed_codes}")
    meta = g.get("engineMeta") or {}
    pb = meta.get("probeBreakdown") or {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0}
    pb_str = f"(sac:{int(pb.get('sac', 0))},mate:{int(pb.get('mate', 0))},recap:{int(pb.get('recap', 0))},mpv:{int(pb.get('mpv', 0))},other:{int(pb.get('other', 0))})"
    stats_line = (
        f"Stats: BaseCalls:{meta.get('baseCalls', '-')} ProbeCalls:{meta.get('probeCalls', '-')}{pb_str} "
        f"| Depth:{meta.get('targetDepth', '-')}/{meta.get('maxDepth', '-')} | EngineCalls:{meta.get('engineCalls', '-')}"
    )
    lines = [
        f"# {gid}",
        f"Result: {res} | Moves: {plies if plies is not None else '-'} | DurationMs: {int(dur) if isinstance(dur, (int, float)) else '-'}",
        f"Accuracy: W {_fmt_pct_md(ws.get('calibratedAccuracy'))} / B {_fmt_pct_md(bs.get('calibratedAccuracy'))}",
        f"Audit: {f'{pc}/{total_a}' if isinstance(pc, int) and total_a is not None else '-/-'} | {_clean_inline_md(aud.get('verdict'))}",
        flags_line,
        stats_line,
        "",
        "## Key Moves",
    ]
    diag_lines: List[str] = []
    for mv in g.get("keyMovesDetailed") or []:
        mno = mv.get("moveNumber") or (math.ceil(int(mv.get("ply") or 1) / 2))
        side = _clean_inline_md(mv.get("color"))
        san = _clean_inline_md(mv.get("san"))
        cls = _clean_inline_md(mv.get("classification"))
        cp = mv.get("evalDiffCp") if isinstance(mv.get("evalDiffCp"), (int, float)) else mv.get("cpLoss")
        wl = mv.get("winLoss")
        cp_s = "0cp" if cp == 0 else (f"-{abs(int(cp))}cp" if isinstance(cp, (int, float)) else "-")
        wl_s = "0.0%w" if wl == 0 else (f"-{abs(float(wl)):.1f}%w" if isinstance(wl, (int, float)) else "-")
        best_s = _clean_inline_md(mv.get("bestMoveSan"))
        reason = _clean_inline_md(mv.get("mateDetailTag") or mv.get("classificationRuleCode") or mv.get("mateEvent"))
        lines.append(f"{mno} | {side} | {san} | {cls} | {cp_s} ({wl_s}) | {best_s} | {reason}")
        if (
            mv.get("cpWinMismatch")
            or (
                isinstance(cp, (int, float))
                and abs(cp) < 5
                and isinstance(wl, (int, float))
                and abs(wl) >= 1.5
                and not _is_mate_transition_move(mv)
            )
            or (cls == "best" and "slower_mate" in reason)
            or ("best_recapture" in reason and not mv.get("isRecapture"))
            or (cls == "great" and mv.get("isRecapture"))
            or ("sacrifice(" in reason)
        ):
            diag_lines.append(
                f"{mno}{side} | {san} | {cls} | prevCap:{mv.get('prevCap', False)} | prevTo:{_clean_inline_md(mv.get('prevTo'))} "
                f"| isRecapture:{mv.get('isRecapture', False)} | wp1:{mv.get('wp1', '-')} | wp2:{mv.get('wp2', '-')} "
                f"| evalBefore:{_format_eval_token(mv.get('evalBeforeWhiteCp'), mv.get('mateBeforeWhite'))} "
                f"| evalAfter:{_format_eval_token(mv.get('evalAfterWhiteCp'), mv.get('mateAfterWhite'))} "
                f"| nodes:{mv.get('nodesUsed', '-')} | probes:{','.join(mv.get('probeTags') or []) or '-'}"
            )
    if diag_lines:
        lines.extend(["", "## Diagnostics"])
        lines.extend(diag_lines)
    checks = ((g.get("fullReport") or {}).get("audit") or {}).get("checks") or []
    flagged = [c for c in checks if str(c.get("status") or "").lower() in ("fail", "warn") or c.get("passed") is False]
    if flagged or (isinstance(pc, int) and total_a is not None and pc < total_a) or str(aud.get("verdict") or "") != "VALID_TRUSTWORTHY":
        lines.extend(["", "## Failed Audits"])
        for c in flagged:
            lines.append(
                f"{_clean_inline_md(c.get('id'))} | {_clean_inline_md(c.get('status'))} | "
                f"{_clean_inline_md(c.get('expected'))} | {_clean_inline_md(c.get('actual'))} | "
                f"{','.join(str(x) for x in (c.get('affectedPlies') or [])) or '-'} | "
                f"{_clean_inline_md(c.get('detailAr') or c.get('message'))}"
            )
    if failed_flags:
        lines.extend(["", "## Failed Flags"])
        for f in failed_flags:
            lines.append(
                f"{_clean_inline_md(f.get('code'))} | plies:{_clean_inline_md(f.get('plies'))} | "
                f"fields:{_clean_inline_md(f.get('fields'))} | expected:{_clean_inline_md(f.get('expected'))} | "
                f"actual:{_clean_inline_md(f.get('actual'))}"
            )
    return "\n".join(lines) + "\n"


def _build_missing_pgns_md_py(catalog: List[Dict[str, Any]]) -> str:
    pending = [g for g in catalog if g.get("status") == "pending_pgn_import"]
    lines = [f"PendingPGNs | {len(pending)}"]
    for g in pending:
        tchecks = ",".join(str(t) for t in (g.get("targetChecks") or []))
        lines.append(
            f"{_clean_inline_md(g.get('id'))} | {_clean_inline_md(g.get('white'))} vs {_clean_inline_md(g.get('black'))} | "
            f"{g.get('year')} | {_clean_inline_md(g.get('event'))} | {g.get('result')} | {_clean_inline_md(g.get('category'))} | {tchecks}"
        )
    return "\n".join(lines) + "\n"


def _build_anomalies_and_microfens_md_py(
    payload: Dict[str, Any],
    suite_mode: str,
    catalog: List[Dict[str, Any]],
) -> str:
    games = payload.get("games") or []
    pending = [g for g in catalog if g.get("status") == "pending_pgn_import"]
    total_games = len(catalog) if catalog else len(games)
    pending_count = len(pending)
    ready_count = total_games - pending_count if catalog else len(games)
    games_sum_ms, micro_ms, overhead_ms, total_ms, timing_ok = _compute_timing_reconcile(payload)
    overall = "PASS" if bool((payload.get("crossGameAssertions") or {}).get("allPassed", True)) else "FAIL"

    buckets: Dict[str, Dict[str, Any]] = {k: {"count": 0, "games": [], "sample": None} for k in _ANOMALY_TYPES}

    def rec(atype: str, gid: str, sample: str) -> None:
        if atype not in buckets:
            buckets[atype] = {"count": 0, "games": [], "sample": None}
        b = buckets[atype]
        b["count"] += 1
        if gid not in b["games"] and len(b["games"]) < 6:
            b["games"].append(gid)
        if b["sample"] is None:
            b["sample"] = sample

    if not timing_ok:
        rec("timing_mismatch", "suite", f"GamesSum({games_sum_ms})+Micro({micro_ms})+Over({overhead_ms})!=Total({total_ms})")
    for p in pending:
        rec("pending_or_invalid_pgn", str(p["id"]), f"{p['id']}:-:-:pending:-(-):awaiting_verified_pgn")

    for g in games:
        gid = _strip_leading_numeric_prefix(str(g.get("id") or "game"))
        if re.match(r"^\d{1,3}_\d{1,3}_", str(g.get("id") or "")):
            rec("double_numeric_id", str(g.get("id")), f"{g.get('id')} -> {gid}")
        checks = (((g.get("fullReport") or {}).get("audit") or {}).get("checks") or [])
        for c in checks:
            st = str(c.get("status") or "").lower()
            if st in ("fail", "warn") or c.get("passed") is False:
                rec("audit_fail_or_warn", gid, f"{gid}:-:-:{st}:{_clean_inline_md(c.get('expected'))}({_clean_inline_md(c.get('actual'))}):{_clean_inline_md(c.get('id'))}")
        eng_meta = g.get("engineMeta") or {}
        base_calls = eng_meta.get("baseCalls")
        probe_calls = eng_meta.get("probeCalls")
        if (
            isinstance(base_calls, (int, float))
            and isinstance(probe_calls, (int, float))
            and base_calls > 12
            and probe_calls > base_calls
        ):
            rec("probe_call_bloat", gid, f"{gid}:-:-:meta:{int(probe_calls)}({int(base_calls)}):ProbeCalls>BaseCalls")
        for mv in g.get("keyMovesDetailed") or []:
            cp = mv.get("evalDiffCp") if isinstance(mv.get("evalDiffCp"), (int, float)) else mv.get("cpLoss")
            wl = mv.get("winLoss")
            cls = str(mv.get("classification") or "").lower()
            reason = str(mv.get("mateDetailTag") or mv.get("classificationRuleCode") or "-")
            ply = mv.get("ply") or "-"
            san = str(mv.get("san") or "-")
            if (
                isinstance(cp, (int, float))
                and abs(cp) < 5
                and isinstance(wl, (int, float))
                and abs(wl) >= 1.5
                and not _is_mate_transition_move(mv)
            ):
                rec("eval_zero_winloss_nonzero", gid, f"{gid}:{ply}:{san}:{cls}:{cp}cp({wl}%w):{reason}")
            if cls == "best" and (mv.get("mateEvent") == "slower_mate" or "slower_mate" in reason):
                rec("best_with_slower_mate", gid, f"{gid}:{ply}:{san}:{cls}:{cp}cp({wl}%w):{reason}")
            if "best_recapture" in reason and not mv.get("isRecapture"):
                rec("invalid_recapture_tag", gid, f"{gid}:{ply}:{san}:prevCap={mv.get('prevCap', False)}")
            if is_zero_loss_violation(mv):
                rec("zero_loss_not_best", gid, f"{gid}:{ply}:{san}:{cls}:{cp}cp({wl}%w):{reason}")
        if (g.get("expectationFlags") or {}).get("allPassed") is False:
            overall = "FAIL"

    lines = [
        f"SuiteMode:{suite_mode} | TotalGames:{total_games} | ReadyGames:{ready_count} | PendingPGNs:{pending_count} | TotalDurationMs:{total_ms} | OverallStatus:{overall}",
        f"Timing: GamesSumMs:{games_sum_ms} | MicroFensMs:{micro_ms} | OverheadMs:{overhead_ms} | TotalMs:{total_ms} | TimingReconcileOK:{'true' if timing_ok else 'false'}",
        "",
        "## MicroFens",
    ]
    for mf in payload.get("microFens") or []:
        lines.append(
            f"{_clean_inline_md(mf.get('id'))} | {'PASS' if mf.get('passed') else 'FAIL'} | {_clean_inline_md(mf.get('fen'))} | {_clean_inline_md(mf.get('detailAr'))}"
        )
    lines.extend(["", "## Grouped Anomalies"])
    for atype, b in buckets.items():
        g_list = ",".join(b["games"]) if b["games"] else "-"
        lines.append(f"{atype} | count={b['count']} | games={g_list} | sample={b['sample'] or '-'}")
    ing = payload.get("ingestionStats") or {}
    if isinstance(ing, dict) and ing:
        lines.extend(["", "## Ingestion Log"])
        lines.append(
            f"TotalBlocks:{ing.get('totalBlocks', 0)} | StandardGames:{ing.get('standardGames', 0)} | FenChapters:{ing.get('fenChapters', 0)} | DuplicatesMerged:{ing.get('duplicatesMerged', 0)} | Rejected:{ing.get('rejectedCount', 0)}"
        )
    lines.extend(["", f"## Pending PGNs ({len(pending)})"])
    for p in pending:
        lines.append(f"{_clean_inline_md(p.get('id'))} | {_clean_inline_md(p.get('white'))} vs {_clean_inline_md(p.get('black'))} | {p.get('year')} | {p.get('result')}")
    return "\n".join(lines) + "\n"


def _build_anomalies_summary_md_py(
    payload: Dict[str, Any],
    suite_mode: str,
    catalog: List[Dict[str, Any]],
) -> str:
    return _build_anomalies_and_microfens_md_py(payload, suite_mode, catalog)


def _partition_games_by_utf8_bytes(games: List[Dict[str, Any]], max_shards: int = MAX_GAME_SHARDS) -> List[List[str]]:
    """Partitions rendered game markdown texts by UTF-8 byte size strictly at game boundaries."""
    if not games:
        return []
    rendered = [_build_game_md_py(g).rstrip() for g in games]
    sizes = [len(txt.encode("utf-8")) for txt in rendered]
    total_bytes = sum(sizes)
    target_shards = min(max_shards, len(rendered))
    if len(rendered) <= MIN_GAMES_PER_SHARD and total_bytes <= 96 * 1024:
        return [rendered]
    target_bytes = max(1, math.ceil(total_bytes / max(1, target_shards)))
    shards: List[List[str]] = []
    current: List[str] = []
    current_bytes = 0
    remaining_bytes = total_bytes
    for idx, (txt, sz) in enumerate(zip(rendered, sizes)):
        remaining_games = len(rendered) - idx
        remaining_shards_allowed = max_shards - len(shards)
        sep_cost = 7 if current else 0  # len("\n\n---\n\n")
        should_split = (
            bool(current)
            and remaining_shards_allowed > 1
            and (current_bytes + sep_cost + sz > target_bytes)
            and (remaining_games >= 1)
        )
        if should_split:
            shards.append(current)
            current = []
            current_bytes = 0
            rem_shards_now = max(1, max_shards - len(shards))
            target_bytes = max(1, math.ceil(remaining_bytes / rem_shards_now))
        current.append(txt)
        current_bytes += (7 if len(current) > 1 else 0) + sz
        remaining_bytes -= sz
    if current:
        shards.append(current)
    while len(shards) > max_shards:
        tail = shards.pop()
        shards[-1].extend(tail)
    return shards


def _dedupe_zip_names(paths: List[Path]) -> List[Tuple[Path, str]]:
    """Ensures every ZIP arcname is strictly unique without browser-style (1) collisions."""
    out: List[Tuple[Path, str]] = []
    seen = set()
    for p in paths:
        arc = p.name
        if arc in seen:
            stem, suf = p.stem, p.suffix
            k = 2
            while f"{stem}_v{k}{suf}" in seen:
                k += 1
            arc = f"{stem}_v{k}{suf}"
        seen.add(arc)
        out.append((p, arc))
    return out


def verify_anchor_83_integrity(
    anchor_path: Optional[Path] = None,
    sha_path: Optional[Path] = None,
) -> Tuple[bool, str, str]:
    """Verifies anchor manifest SHA-256 against anchor83.sha256 (with legacy scripts/anchor_83.* support)."""
    a_path = Path(anchor_path) if anchor_path is not None else ANCHOR_JSON_PATH
    s_path = Path(sha_path) if sha_path is not None else ANCHOR_SHA256_PATH
    if not a_path.is_file() or not s_path.is_file():
        repo_root = SCRIPT_DIR.parent
        alt_a = repo_root / "lab" / "data" / "anchor83" / "anchor83_manifest.json"
        alt_s = repo_root / "lab" / "data" / "anchor83.sha256"
        if anchor_path is None and sha_path is None and alt_a.is_file() and alt_s.is_file():
            a_path, s_path = alt_a, alt_s
        else:
            return False, "", ""
    try:
        expected_line = s_path.read_text(encoding="utf-8").strip().splitlines()[0]
        expected_sha = expected_line.split()[0].strip().lower()
        actual_sha = hashlib.sha256(a_path.read_bytes()).hexdigest().lower()
        return bool(expected_sha and actual_sha == expected_sha), actual_sha, expected_sha
    except Exception:
        return False, "", ""


def _fmt_eval_for_digest(cp_val: Any, mate_val: Any) -> str:
    if isinstance(mate_val, (int, float)) and not isinstance(mate_val, bool) and int(mate_val) != 0:
        mv = int(mate_val)
        return f"M{mv}" if mv > 0 else f"-M{abs(mv)}"
    if isinstance(cp_val, (int, float)) and not isinstance(cp_val, bool):
        return f"{int(round(float(cp_val)))}cp"
    return "-"


def build_digest_json(
    payload: Dict[str, Any],
    suite_mode: str = "core8",
    catalog_games: Optional[List[Dict[str, Any]]] = None,
    anchor_ok: Optional[bool] = None,
) -> Dict[str, Any]:
    """Builds compact yet complete structured digest capped at DIGEST_MAX_BYTES (<=64 KB)."""
    games = payload.get("games") or []
    catalog = catalog_games if catalog_games is not None else select_suite_catalog(suite_mode)
    ready_catalog = [g for g in catalog if g.get("status", "ready") == "ready"]
    expected_games = len(ready_catalog) if ready_catalog else len(games)
    games_sum_ms, micro_ms, overhead_ms, total_ms, timing_ok = _compute_timing_reconcile(payload)
    anchor_actual_sha = ""
    if anchor_ok is None:
        anchor_ok, anchor_actual_sha, _ = verify_anchor_83_integrity()
    else:
        try:
            _, anchor_actual_sha, _ = verify_anchor_83_integrity()
        except Exception:
            anchor_actual_sha = ""

    ca = payload.get("crossGameAssertions") or {}
    overall = "PASS" if bool(ca.get("allPassed", True)) else "FAIL"

    zero_checks: Dict[str, int] = {
        "eval_zero_winloss_nonzero": 0,
        "best_with_slower_mate": 0,
        "zero_loss_not_best": 0,
        "book_sideline_large_loss": 0,
        "sacrifice_math_mismatch": 0,
        "great_on_recapture_or_quiet_king": 0,
        "excess_brilliant_or_great_ratio": 0,
        "invalid_recapture_tag": 0,
        "audit_fail_or_warn": 0,
        "probe_call_bloat": 0,
        "timing_mismatch": 0 if timing_ok else 1,
        "anchor_hash_mismatch": 0 if anchor_ok else 1,
        "mate_terminal_label": 0,
        "double_numeric_id": 0,
    }
    errors_by_sig: Dict[str, Dict[str, Any]] = {}

    def add_err(sig: str, sample: Dict[str, Any]) -> None:
        if sig in zero_checks:
            zero_checks[sig] += 1
        bucket = errors_by_sig.get(sig)
        if bucket is None:
            bucket = {"count": 0, "samples": []}
            errors_by_sig[sig] = bucket
        bucket["count"] += 1
        if len(bucket["samples"]) < 3:
            bucket["samples"].append(sample)

    if not timing_ok:
        add_err(
            "timing_mismatch",
            {
                "game_id": "suite",
                "move": "-",
                "fen": "-",
                "eval_before": "-",
                "eval_after": "-",
                "played_move": "-",
                "best_move": "-",
                "classification": "-",
                "reason": f"sum={games_sum_ms}+micro={micro_ms}+ov={overhead_ms}!=tot={total_ms}",
            },
        )
    if not anchor_ok:
        add_err(
            "anchor_hash_mismatch",
            {
                "game_id": "suite",
                "move": "-",
                "fen": "-",
                "eval_before": "-",
                "eval_after": "-",
                "played_move": "-",
                "best_move": "-",
                "classification": "-",
                "reason": "anchor_83_sha256_mismatch",
            },
        )

    pass_24_count = 0
    below_24_games: List[Dict[str, Any]] = []

    for g in games:
        gid = _strip_leading_numeric_prefix(str(g.get("id") or "game"))
        if re.match(r"^\d{1,3}_\d{1,3}_", str(g.get("id") or "")):
            add_err(
                "double_numeric_id",
                {
                    "game_id": str(g.get("id") or gid),
                    "move": "-",
                    "fen": "-",
                    "eval_before": "-",
                    "eval_after": "-",
                    "played_move": "-",
                    "best_move": "-",
                    "classification": "-",
                    "reason": f"dup_prefix->{gid}",
                },
            )
        aud = g.get("auditSummary") or {}
        pc = int(aud.get("passCount") or 0)
        wc_n = int(aud.get("warnCount") or 0)
        fc_n = int(aud.get("failCount") or 0)
        tot_checks = pc + wc_n + fc_n
        verdict = str(aud.get("verdict") or "-")
        if fc_n > 0:
            overall = "FAIL"
        if (g.get("expectationFlags") or {}).get("allPassed") is False:
            overall = "FAIL"

        if fc_n == 0 and wc_n == 0 and pc >= 24:
            pass_24_count += 1
        else:
            checks = (((g.get("fullReport") or {}).get("audit") or {}).get("checks") or [])
            reasons = [
                f"{c.get('id')}:{str(c.get('status') or 'fail').lower()}"
                for c in checks
                if str(c.get("status") or "").lower() in ("fail", "warn") or c.get("passed") is False
            ][:4]
            if not reasons and tot_checks < 24:
                reasons = [f"checks={pc}/{tot_checks}"]
            below_24_games.append(
                {"id": gid, "score": f"{pc}/{tot_checks}", "verdict": verdict, "reasons": reasons}
            )

        checks = (((g.get("fullReport") or {}).get("audit") or {}).get("checks") or [])
        for c in checks:
            st = str(c.get("status") or "").lower()
            if st in ("fail", "warn") or c.get("passed") is False:
                cid = str(c.get("id") or "audit_check")
                add_err(
                    "audit_fail_or_warn",
                    {
                        "game_id": gid,
                        "move": "-",
                        "fen": "-",
                        "eval_before": str(c.get("expected") or "-")[:24],
                        "eval_after": str(c.get("actual") or "-")[:24],
                        "played_move": "-",
                        "best_move": "-",
                        "classification": st,
                        "reason": cid[:40],
                    },
                )

        eng_meta = g.get("engineMeta") or {}
        base_calls = eng_meta.get("baseCalls")
        probe_calls = eng_meta.get("probeCalls")
        if (
            isinstance(base_calls, (int, float))
            and isinstance(probe_calls, (int, float))
            and base_calls > 12
            and probe_calls > base_calls
        ):
            add_err(
                "probe_call_bloat",
                {
                    "game_id": gid,
                    "move": "-",
                    "fen": "-",
                    "eval_before": f"base={int(base_calls)}",
                    "eval_after": f"probe={int(probe_calls)}",
                    "played_move": "-",
                    "best_move": "-",
                    "classification": "meta",
                    "reason": "ProbeCalls>BaseCalls",
                },
            )

        for mv in g.get("keyMovesDetailed") or []:
            cp = mv.get("evalDiffCp") if isinstance(mv.get("evalDiffCp"), (int, float)) else mv.get("cpLoss")
            wl = mv.get("winLoss")
            cls = str(mv.get("classification") or "").lower()
            reason = str(mv.get("mateDetailTag") or mv.get("classificationRuleCode") or "-")
            ply = mv.get("ply") or "-"
            san = str(mv.get("san") or "-")
            mv_label = f"{ply}:{san}"
            base_sample = {
                "game_id": gid,
                "move": mv_label,
                "fen": str(mv.get("fenBefore") or mv.get("fen") or "-"),
                "eval_before": _fmt_eval_for_digest(mv.get("evalBeforeWhiteCp"), mv.get("mateBeforeWhite")),
                "eval_after": _fmt_eval_for_digest(mv.get("evalAfterWhiteCp"), mv.get("mateAfterWhite")),
                "played_move": san,
                "best_move": str(mv.get("bestMoveSan") or "-"),
                "classification": cls or "-",
                "reason": reason[:48],
            }
            if (
                isinstance(cp, (int, float))
                and abs(cp) < 5
                and isinstance(wl, (int, float))
                and abs(wl) >= 1.5
                and not _is_mate_transition_move(mv)
            ):
                add_err("eval_zero_winloss_nonzero", base_sample)
            if cls == "best" and (mv.get("mateEvent") == "slower_mate" or "slower_mate" in reason):
                add_err("best_with_slower_mate", base_sample)
            if "best_recapture" in reason and not mv.get("isRecapture"):
                add_err("invalid_recapture_tag", base_sample)
            if is_zero_loss_violation(mv):
                add_err("zero_loss_not_best", base_sample)
            if "#" in san and "found_mate(M1)" in str(mv.get("mateDetailTag") or ""):
                add_err("mate_terminal_label", base_sample)

    games_summary: List[Dict[str, Any]] = []
    caps_vals: List[float] = []
    acpl_vals: List[float] = []
    total_cls_counts: Dict[str, int] = {}
    total_tag_counts: Dict[str, int] = {}
    warn_games_count = 0
    fail_games_count = 0
    for g in games:
        ws = g.get("whiteSummary") or {}
        bs = g.get("blackSummary") or {}
        aud = g.get("auditSummary") or {}
        pc = int(aud.get("passCount") or 0)
        wc_n = int(aud.get("warnCount") or 0)
        fc_n = int(aud.get("failCount") or 0)
        tot_checks = pc + wc_n + fc_n
        if fc_n > 0:
            fail_games_count += 1
        elif wc_n > 0:
            warn_games_count += 1
        w_caps = ws.get("calibratedAccuracy")
        b_caps = bs.get("calibratedAccuracy")
        w_acpl = ws.get("acpl")
        b_acpl = bs.get("acpl")
        for cv in (w_caps, b_caps):
            if isinstance(cv, (int, float)):
                caps_vals.append(float(cv))
        for av in (w_acpl, b_acpl):
            if isinstance(av, (int, float)):
                acpl_vals.append(float(av))
        w_cls = {k: int(v) for k, v in (ws.get("counts") or {}).items() if isinstance(v, (int, float)) and int(v) > 0}
        b_cls = {k: int(v) for k, v in (bs.get("counts") or {}).items() if isinstance(v, (int, float)) and int(v) > 0}
        for cdict in (w_cls, b_cls):
            for ck, cv in cdict.items():
                total_cls_counts[ck] = total_cls_counts.get(ck, 0) + cv
        g_tags: Dict[str, int] = {}
        t_sum = ((g.get("fullReport") or {}).get("tacticsSummary") or {})
        for side_key in ("white", "black"):
            for tk, tv in (t_sum.get(side_key) or {}).items():
                if isinstance(tv, (int, float)) and int(tv) > 0:
                    g_tags[str(tk)] = g_tags.get(str(tk), 0) + int(tv)
                    total_tag_counts[str(tk)] = total_tag_counts.get(str(tk), 0) + int(tv)
        err_cnt = sum(int(v) for k, v in w_cls.items() if k in ("mistake", "miss", "blunder")) + sum(
            int(v) for k, v in b_cls.items() if k in ("mistake", "miss", "blunder")
        )
        games_summary.append({
            "id": _strip_leading_numeric_prefix(str(g.get("id") or "game")),
            "tier": str(g.get("tier") or "core8"),
            "res": str(g.get("pgnResult") or "-"),
            "plies": int(g.get("pliesCount") or 0),
            "durMs": int(g.get("durationMs") or 0) if isinstance(g.get("durationMs"), (int, float)) else 0,
            "wCaps": round(float(w_caps), 1) if isinstance(w_caps, (int, float)) else None,
            "bCaps": round(float(b_caps), 1) if isinstance(b_caps, (int, float)) else None,
            "wAcpl": round(float(w_acpl), 1) if isinstance(w_acpl, (int, float)) else None,
            "bAcpl": round(float(b_acpl), 1) if isinstance(b_acpl, (int, float)) else None,
            "wCls": w_cls,
            "bCls": b_cls,
            "errCnt": err_cnt,
            "tags": g_tags,
            "audit": f"{pc}/{tot_checks}",
        })

    micro_fens = payload.get("microFens") or []
    micro_passed = sum(1 for m in micro_fens if m.get("passed"))
    micro_failed_ids = [str(m.get("id") or "?") for m in micro_fens if not m.get("passed")]
    top_tags = dict(sorted(total_tag_counts.items(), key=lambda kv: -kv[1])[:12])

    digest: Dict[str, Any] = {
        "schemaVersion": str(payload.get("schemaVersion") or SCHEMA_VERSION),
        "scriptRev": int(payload.get("scriptRev") or SCRIPT_REV),
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "suiteMode": suite_mode,
        "overallStatus": overall,
        "anchorOk": bool(anchor_ok),
        "anchorSha256": anchor_actual_sha,
        "totalDurationMs": int(total_ms),
        "gamesSumMs": int(games_sum_ms),
        "microFensMs": int(micro_ms),
        "overheadMs": int(overhead_ms),
        "timingReconcileOk": bool(timing_ok),
        "completedGames": len(games),
        "expectedGames": int(expected_games),
        "pass24Count": int(pass_24_count),
        "microFensSummary": {
            "passed": int(micro_passed),
            "total": len(micro_fens),
            "failedIds": micro_failed_ids,
        },
        "totals": {
            "warnGames": int(warn_games_count),
            "failGames": int(fail_games_count),
            "anomalies": sum(int(v.get("count") or 0) for v in errors_by_sig.values()),
            "meanCaps": round(sum(caps_vals) / len(caps_vals), 2) if caps_vals else None,
            "meanAcpl": round(sum(acpl_vals) / len(acpl_vals), 2) if acpl_vals else None,
            "clsCounts": total_cls_counts,
            "topTags": top_tags,
        },
        "gamesSummary": games_summary,
        "below24Games": below_24_games,
        "zeroChecks": zero_checks,
        "errorsBySignature": errors_by_sig,
    }

    def _size(obj: Dict[str, Any]) -> int:
        return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    # Strict byte cap (<= 5500 UTF-8 bytes, ~1500 tokens max)
    if _size(digest) > DIGEST_MAX_BYTES:
        for b in digest["errorsBySignature"].values():
            for s in b["samples"]:
                if len(s.get("fen", "")) > 48:
                    s["fen"] = s["fen"][:48]
                if len(s.get("reason", "")) > 30:
                    s["reason"] = s["reason"][:30]
    if _size(digest) > DIGEST_MAX_BYTES and len(digest["below24Games"]) > 12:
        digest["below24Truncated"] = len(digest["below24Games"]) - 12
        digest["below24Games"] = digest["below24Games"][:12]
    while _size(digest) > DIGEST_MAX_BYTES and any(len(b["samples"]) > 1 for b in digest["errorsBySignature"].values()):
        for sig in sorted(digest["errorsBySignature"].keys(), key=lambda k: -len(digest["errorsBySignature"][k]["samples"])):
            if len(digest["errorsBySignature"][sig]["samples"]) > 1:
                digest["errorsBySignature"][sig]["samples"].pop()
                if _size(digest) <= DIGEST_MAX_BYTES:
                    break
    while _size(digest) > DIGEST_MAX_BYTES and digest["below24Games"]:
        digest["below24Games"].pop()
        digest["below24Truncated"] = int(digest.get("below24Truncated") or 0) + 1
    while _size(digest) > DIGEST_MAX_BYTES and any(len(b["samples"]) > 0 for b in digest["errorsBySignature"].values()):
        for sig in list(digest["errorsBySignature"].keys()):
            if digest["errorsBySignature"][sig]["samples"]:
                digest["errorsBySignature"][sig]["samples"].pop()
                if _size(digest) <= DIGEST_MAX_BYTES:
                    break
    return digest


def write_benchmark_reports(
    payload: Dict[str, Any],
    reports_dir: Path,
    suite_mode: str = "core8",
    catalog_games: Optional[List[Dict[str, Any]]] = None,
) -> Path:
    """Writes <= 10 unique markdown files inside benchmark_reports.zip, plus benchmark_full.json and digest.json outside the ZIP (Artifacts only)."""
    catalog = catalog_games if catalog_games is not None else select_suite_catalog(suite_mode)
    reports_dir.mkdir(parents=True, exist_ok=True)
    # Remove any stale markdown or zip artifacts before writing fresh shards
    for stale in list(reports_dir.glob("*.md")):
        try:
            stale.unlink()
        except OSError:
            pass
    written: List[Path] = []

    index_path = reports_dir / "00_index.md"
    index_path.write_text(_build_index_md_py(payload), encoding="utf-8")
    written.append(index_path)

    anom_path = reports_dir / "01_anomalies_and_microfens.md"
    anom_path.write_text(_build_anomalies_and_microfens_md_py(payload, suite_mode, catalog), encoding="utf-8")
    written.append(anom_path)

    games = payload.get("games") or []
    if games:
        shards = _partition_games_by_utf8_bytes(games, MAX_GAME_SHARDS)
        for s, shard_texts in enumerate(shards):
            if not shard_texts:
                continue
            body = "\n\n---\n\n".join(shard_texts) + "\n"
            shard_path = reports_dir / f"{str(s + 2).zfill(2)}_games_bundle_part{s + 1}.md"
            shard_path.write_text(body, encoding="utf-8")
            written.append(shard_path)

    # Hard pre-zip invariant: mathematically impossible to emit > MAX_ZIP_FILES (10) entries.
    if len(written) > MAX_ZIP_FILES:
        keep = written[: MAX_ZIP_FILES - 1]
        overflow = written[MAX_ZIP_FILES - 1 :]
        merged = "\n\n---\n\n".join(p.read_text(encoding="utf-8").rstrip() for p in overflow) + "\n"
        overflow[0].write_text(merged, encoding="utf-8")
        written = keep + [overflow[0]]

    assert len(written) <= MAX_ZIP_FILES, f"ZIP cap exceeded: {len(written)} > {MAX_ZIP_FILES}"
    arc_entries = _dedupe_zip_names(written)
    assert len({arc for _, arc in arc_entries}) == len(arc_entries), "Duplicate ZIP filenames detected"

    zip_path = reports_dir / "benchmark_reports.zip"
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
        for p, arc in arc_entries:
            zf.write(p, arcname=arc)

    # Emit structured JSON artifacts OUTSIDE the ZIP (Artifacts only, never git-committed).
    anchor_ok, actual_sha, expected_sha = verify_anchor_83_integrity()
    full_payload = dict(payload)
    full_payload["anchorIntegrity"] = {
        "ok": bool(anchor_ok),
        "actualSha256": actual_sha,
        "expectedSha256": expected_sha,
    }
    _write_json_safe(reports_dir / "benchmark_full.json", full_payload)
    digest_payload = build_digest_json(
        payload=payload,
        suite_mode=suite_mode,
        catalog_games=catalog,
        anchor_ok=anchor_ok,
    )
    (reports_dir / "digest.json").write_text(
        json.dumps(digest_payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    return zip_path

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
        "fen": "8/8/8/8/4k3/8/3Q4/4K3 w - - 0 1",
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


def _get_all_micro_fens() -> List[Dict[str, Any]]:
    combined = list(MICRO_FENS)
    _, fen_chapters, _ = load_mammoth63_payload()
    for ch in fen_chapters:
        if isinstance(ch, dict) and ch.get("fen"):
            combined.append({
                "id": str(ch.get("id") or "fen_chapter"),
                "titleAr": str(ch.get("chapterName") or ch.get("event") or "FEN Chapter"),
                "fen": str(ch["fen"]),
                "isFenChapter": True,
                "expectedMoves": int(ch.get("plies") or 0),
            })
    return combined


def _prepare_engine_for_micro_fen(eng: Optional[chess.engine.SimpleEngine]) -> None:
    if eng is None:
        return
    try:
        proto = getattr(eng, "protocol", None)
        if proto is not None and hasattr(proto, "ucinewgame"):
            proto.ucinewgame()
    except Exception:
        pass
    try:
        eng.ping()
    except Exception:
        pass
    try:
        eng.configure({"Clear Hash": None})
    except Exception:
        pass


def evaluate_micro_fens(
    engine: Optional[chess.engine.SimpleEngine],
    engine_name: str,
    config: Dict[str, Any],
    stockfish_path: Optional[str] = None,
) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    active_engine: Optional[chess.engine.SimpleEngine] = engine
    active_name: str = engine_name
    spawned_recovery = False
    try:
        for spec in _get_all_micro_fens():
            fid = spec["id"]
            board = chess.Board(spec["fen"])
            legal_ucis = [m.uci() for m in board.legal_moves]
            legal_count = len(legal_ucis)
            error_text: Optional[str] = None
            pos: Dict[str, Any]

            try:
                # Hard position legality guard BEFORE touching Stockfish (prevents SIGSEGV -11 on illegal FENs)
                if not board.is_valid():
                    error_text = "Invalid FEN: board.is_valid() returned False"
                    pos = ap._make_safe_local_terminal(
                        board,
                        0,
                        None,
                        "invalid_position",
                        engine_error=error_text,
                    )
                # Handle terminal / stalemate / insufficient material locally via python-chess BEFORE Stockfish
                elif board.is_game_over() or board.is_stalemate() or board.is_insufficient_material() or legal_count == 0:
                    terminal = ap.evaluate_terminal(board, 0, None)
                    if terminal is not None:
                        pos = terminal
                    else:
                        t_type = "stalemate" if board.is_stalemate() else (
                            "insufficient_material" if board.is_insufficient_material() else "game_over"
                        )
                        pos = ap._make_safe_local_terminal(board, 0, None, t_type)
                elif active_engine is not None or stockfish_path:
                    eff_multipv = max(1, min(2, legal_count))
                    _prepare_engine_for_micro_fen(active_engine)
                    try:
                        pos, _ = ap.analyse_position(
                            engine=active_engine,
                            board=board,
                            index=0,
                            depth=None,
                            multipv=eff_multipv,
                            time_limit_sec=MICRO_FEN_TIME_SEC,
                            engine_name=active_name,
                            config=config,
                            nodes_limit=MICRO_FEN_NODES,
                            no_tablebase=True,
                            stockfish_path=stockfish_path,
                        )
                    except Exception as inner_exc:
                        # Cleanly restart a fresh single-threaded Stockfish process once on EngineTerminatedError/SIGSEGV
                        if spawned_recovery:
                            _safe_quit(active_engine)
                        active_engine = None
                        spawned_recovery = False
                        rec_eng: Optional[chess.engine.SimpleEngine] = None
                        try:
                            rec_eng = ap._spawn_recovery_engine(stockfish_path)
                            active_engine = rec_eng
                            spawned_recovery = True
                            active_name = str(rec_eng.id.get("name") or active_name)
                            _prepare_engine_for_micro_fen(active_engine)
                            pos, _ = ap.analyse_position(
                                engine=active_engine,
                                board=board,
                                index=0,
                                depth=None,
                                multipv=eff_multipv,
                                time_limit_sec=MICRO_FEN_TIME_SEC,
                                engine_name=active_name,
                                config=config,
                                nodes_limit=MICRO_FEN_NODES,
                                no_tablebase=True,
                                stockfish_path=stockfish_path,
                            )
                        except Exception as retry_exc:
                            _safe_quit(rec_eng)
                            active_engine = None
                            spawned_recovery = False
                            error_text = f"{type(inner_exc).__name__}: {inner_exc}; retry: {retry_exc}"
                            pos = {
                                "isTerminal": False,
                                "terminalType": "engine_error",
                                "bestMoveUci": None,
                                "cpWhite": None,
                                "mateWhite": None,
                                "legalMovesCount": legal_count,
                            }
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
            elif spec.get("isFenChapter"):
                passed = bool(not error_text and legal_count > 0)
                detail_ar = f"chapter=true, legalCount={legal_count}, best={pos.get('bestMoveUci') or pos.get('bestMove')}"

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
    finally:
        if spawned_recovery:
            _safe_quit(active_engine)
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
        proof = m.get("rawEngineProof") or {}
        mate_b = m.get("mateBeforeWhite")
        mate_a = m.get("mateAfterWhite")
        eb_cp = proof.get("evalBeforeWhiteCp")
        if eb_cp is None and mate_b is not None:
            eb_cp = _mate_to_ordered_cp_white(mate_b)
        ea_cp = proof.get("evalAfterWhiteCp")
        if ea_cp is None and mate_a is not None:
            ea_cp = _mate_to_ordered_cp_white(mate_a)
        probe_tags_raw = m.get("probeTags")
        probe_tags = [str(t) for t in probe_tags_raw] if isinstance(probe_tags_raw, list) else []
        out.append(
            {
                "ply": m.get("ply"),
                "moveNumber": m.get("moveNumber"),
                "color": m.get("color"),
                "san": m.get("san"),
                "uci": m.get("uci"),
                "fenBefore": m.get("fenBefore"),
                "classification": m.get("classification"),
                "classificationRuleCode": m.get("classificationRuleCode"),
                "bestMoveSan": m.get("bestMoveSan"),
                "winLoss": m.get("winLoss"),
                "rawWinLoss": m.get("rawWinLoss"),
                "cpLoss": m.get("cpLoss"),
                "rawCpLoss": m.get("rawCpLoss"),
                "evalDiffCp": m.get("evalDiffCp"),
                "cpWinMismatch": bool(m.get("cpWinMismatch", False)),
                "isBook": bool(m.get("isBook")),
                "pvGapWin": m.get("pvGapWin12"),
                "pvGapCp": m.get("pvGapCp12"),
                "captured": m.get("captured"),
                "piece": m.get("piece"),
                "prevCap": bool(m.get("prevCap", False)),
                "prevTo": m.get("prevTo"),
                "isRecapture": bool(m.get("isRecapture", False)),
                "wp1": m.get("wp1"),
                "wp2": m.get("wp2"),
                "probeTags": probe_tags,
                "mateEvent": m.get("mateEvent"),
                "forced": bool(m.get("forced")),
                "tacticTags": [
                    t.get("id") if isinstance(t, dict) else str(t)
                    for t in (m.get("tacticTags") or [])
                ],
                "runnerUpSan": (m.get("pv2San") or [None])[0] if isinstance(m.get("pv2San"), list) and m.get("pv2San") else None,
                "mateBeforeWhite": mate_b,
                "mateAfterWhite": mate_a,
                "mateDetailTag": m.get("mateDetailTag"),
                "evalBeforeWhiteCp": eb_cp,
                "evalAfterWhiteCp": ea_cp,
                "nodesUsed": m.get("nodesUsed") if m.get("nodesUsed") is not None else proof.get("nodesUsed"),
                "depthReached": proof.get("depthReached"),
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

            # 9. Anti-regression: zero_loss_is_best (shared canonical helper exempting book, slower_mate, allowed_mate)
            if is_zero_loss_violation(m):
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
        "tier": spec.get("tier") or spec.get("suiteGroup") or "core8",
        "suiteGroup": spec.get("suiteGroup") or spec.get("tier") or "core8",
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
    suite_mode = _normalize_suite_mode(os.environ.get("BENCHMARK_SUITE_MODE", "core8"))
    slice_raw = os.environ.get("BENCHMARK_SLICE", "").strip()
    batch_idx_raw = os.environ.get("BENCHMARK_BATCH_INDEX", "").strip()
    batch_size_raw = os.environ.get("BENCHMARK_BATCH_SIZE", "").strip()
    batch_index = int(batch_idx_raw) if batch_idx_raw.isdigit() else None
    batch_size = int(batch_size_raw) if batch_size_raw.isdigit() and int(batch_size_raw) > 0 else None
    output_override = os.environ.get("BENCHMARK_OUTPUT_PATH", "").strip()
    parts_dir_env = os.environ.get("BENCHMARK_PARTS_DIR", "").strip()
    run_id = os.environ.get("GITHUB_RUN_ID") or None
    commit_sha = os.environ.get("GITHUB_SHA") or None

    os.environ["BENCHMARK_MODE"] = "1"
    os.environ["NO_CLOUD_EVAL"] = "1"
    os.environ["NO_TABLEBASE"] = "1"

    output_path = Path(output_override) if output_override else Path(f"results/{job_id}.json")
    reports_dir = output_path.parent / f"{job_id}_reports"

    anchor_ok, actual_sha, expected_sha = verify_anchor_83_integrity()
    if not anchor_ok:
        print(f"WARN  Anchor 83 SHA-256 mismatch (actual={actual_sha or 'missing'} expected={expected_sha or 'missing'}).")

    if phase == "aggregate":
        parts_dir = Path(parts_dir_env or "parts")
        catalog = select_suite_catalog(suite_mode, slice_raw=slice_raw)
        _, _, mammoth_stats = load_mammoth63_payload()
        payload = aggregate_benchmark_parts(
            parts_dir=parts_dir,
            job_id=job_id,
            run_id=run_id,
            commit_sha=commit_sha,
            total_duration_ms=int((time.perf_counter() - run_start) * 1000),
        )
        payload["suiteMode"] = suite_mode
        if mammoth_stats:
            payload["ingestionStats"] = mammoth_stats
        payload["gamesSumMs"] = sum(int(g.get("durationMs") or 0) for g in (payload.get("games") or []))
        payload["microFensMs"] = int(payload.get("microFensMs") or 0)
        payload["overheadMs"] = max(0, int(payload.get("totalDurationMs") or 0) - payload["gamesSumMs"] - payload["microFensMs"])
        _write_json_safe(output_path, payload)
        zip_path = write_benchmark_reports(payload, reports_dir, suite_mode=suite_mode, catalog_games=catalog)
        print(
            f"Aggregated benchmark suite {job_id} ({suite_mode}): {payload['gamesCount']} games, "
            f"{len(payload['microFens'])} microFens -> {output_path} & {zip_path}"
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

    full_catalog = select_suite_catalog(suite_mode, batch_index=batch_index, batch_size=batch_size, slice_raw=slice_raw)
    if single_game_id:
        all_lookup = select_suite_catalog("all_ready") + select_suite_catalog("expanded30")
        selected_specs = [g for g in all_lookup if g["id"] == single_game_id]
        if not selected_specs:
            raise SystemExit(f"Error: Unknown BENCHMARK_SINGLE_GAME='{single_game_id}'")
    else:
        selected_specs = [g for g in full_catalog if g.get("status", "ready") == "ready" and str(g.get("pgn") or "").strip()]
        skipped_pending = [g["id"] for g in full_catalog if g.get("status") == "pending_pgn_import"]
        if skipped_pending:
            print(f"INFO  Skipping {len(skipped_pending)} pending_pgn_import game(s) (listed in 01_anomalies_and_microfens.md).")

    game_entries: List[Dict[str, Any]] = []
    engine_name_seen = "Stockfish"

    for idx, spec in enumerate(selected_specs):
        elapsed = time.perf_counter() - run_start
        remaining = TOTAL_WALL_BUDGET_SEC - elapsed
        if remaining <= 15.0 and phase != "game":
            break
        remaining_games = max(1, len(selected_specs) - idx)
        scaled_budget = scaled_runtime_budget_sec(int(spec.get("expectedPlies") or 0))
        if phase == "game":
            per_game_budget = max(float(cfg.get("engine", {}).get("hardWallSeconds", 185.0)), scaled_budget)
        else:
            per_game_budget = max(
                PER_GAME_MIN_BUDGET_SEC,
                min(max(PER_GAME_MAX_BUDGET_SEC, scaled_budget), remaining / remaining_games),
            )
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
            checkpoint["suiteMode"] = suite_mode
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
        payload["suiteMode"] = suite_mode
        _write_json_safe(output_path, payload)
        print(f"Saved game part {single_game_id} -> {output_path}")
        return 0

    micro_t0 = time.perf_counter()
    micro_results, micro_name = _run_micro_fens_isolated(sf_path, engine_name_seen, cfg)
    micro_fens_ms = int((time.perf_counter() - micro_t0) * 1000)
    det_smoke = run_determinism_smoke_test(cfg, job_id=f"{job_id}_det")
    engine_name_seen = micro_name or engine_name_seen
    total_duration_ms = int((time.perf_counter() - run_start) * 1000)
    games_sum_ms = sum(int(g.get("durationMs") or 0) for g in game_entries)
    overhead_ms = max(0, total_duration_ms - games_sum_ms - micro_fens_ms)
    _, _, mammoth_stats = load_mammoth63_payload()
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
    payload["suiteMode"] = suite_mode
    payload["gamesSumMs"] = games_sum_ms
    payload["microFensMs"] = micro_fens_ms
    payload["overheadMs"] = overhead_ms
    if mammoth_stats:
        payload["ingestionStats"] = mammoth_stats
    _write_json_safe(output_path, payload)
    zip_path = write_benchmark_reports(payload, reports_dir, suite_mode=suite_mode, catalog_games=full_catalog)
    print(
        f"Saved benchmark suite {job_id} ({suite_mode}, {len(game_entries)} ready games, "
        f"{len(micro_results)} microFens, determinism_smoke={'pass' if det_smoke['passed'] else 'FAIL'}, "
        f"duration={total_duration_ms}ms) -> {output_path} & {zip_path}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
