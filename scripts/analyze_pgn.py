#!/usr/bin/env python3
"""
Adaptive 2-stage symmetric Stockfish PGN analyzer for GitHub Actions background execution (Schema 3.0).
Pass 1: All non-terminal positions at depth 16 with MultiPV=2 + uniform single-tree playedMove evaluation.
Pass 2: Up to 35 critical move pairs deepened symmetrically to depth 20-22 with MultiPV=3,
plus root_moves=[played_move] evaluation, threat refutation trace, materialTrace, <=7-piece tablebase lookup,
official Lichess chess-openings TSV recognition, and deterministic lichess-puzzler-style tactical tagging.
Reads PGN_INPUT, JOB_ID, DEPTH, GITHUB_RUN_ID, and GITHUB_SHA directly from os.environ.
"""

import io
import json
import math
import os
import platform
import shutil
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import chess
import chess.engine
import chess.pgn

SCHEMA_VERSION = "3.0"
PROVIDER_ID = "github-actions"
PASS1_DEPTH = 16
MPV_PASS1 = 2
PASS2_DEFAULT_DEPTH = 20
MPV_PASS2 = 3
HASH_MB = 512
MAX_CRITICAL_MOVES = 35

PASS1_TIME_LIMIT_SEC = 1.5
PASS2_TIME_LIMIT_SEC = 3.5
ROOT_TIME_LIMIT_PASS1 = 2.0
ROOT_TIME_LIMIT_PASS2 = 4.0
THREAT_TIME_LIMIT_SEC = 1.5
TABLEBASE_TIMEOUT_SEC = 2.0

VENDOR_OPENINGS_DIR = Path("vendor/chess-openings")
OPENINGS_TSV_FILES = ("a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv")
OPENINGS_CACHE_PATH = VENDOR_OPENINGS_DIR / "fen_map.json"

PIECE_VALUES = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}


def find_stockfish() -> str:
    env_path = os.environ.get("STOCKFISH_PATH")
    if env_path and os.path.exists(env_path):
        return env_path
    for candidate in (
        shutil.which("stockfish"),
        "/usr/games/stockfish",
        "/usr/bin/stockfish",
        "/usr/local/bin/stockfish",
    ):
        if candidate and os.path.exists(candidate):
            return candidate
    raise RuntimeError("Native Stockfish binary not found.")


def clamp(lo: float, hi: float, val: float) -> float:
    return max(lo, min(hi, val))


def fen_key4(board: chess.Board) -> str:
    return " ".join(board.fen().split()[:4])


def clamp_cp_white(cp_val: Optional[int], mate_val: Optional[int]) -> Optional[int]:
    if mate_val is not None:
        if mate_val > 0:
            return 1000
        if mate_val < 0:
            return -1000
        return 1000 if (cp_val or 0) >= 0 else -1000
    if cp_val is None:
        return None
    return int(clamp(-1000, 1000, float(cp_val)))


def score_to_white_dict(pov_score: chess.engine.PovScore) -> Dict[str, Optional[int]]:
    white = pov_score.white()
    if white.is_mate():
        return {"cp": None, "mate": int(white.mate())}
    cp = white.score(mate_score=10000)
    return {"cp": int(cp) if cp is not None else None, "mate": None}


def score_dict_to_cp_equiv(score: Dict[str, Optional[int]]) -> Optional[int]:
    mate = score.get("mate")
    cp = score.get("cp")
    if mate is not None:
        if mate == 0:
            return cp if cp is not None else 10000
        return 10000 if mate > 0 else -10000
    return int(cp) if cp is not None else None


def white_score_to_win_percent(score: Dict[str, Optional[int]], perspective_white: bool) -> float:
    mate = score.get("mate")
    cp = score.get("cp")
    if mate is not None:
        if mate == 0:
            w = 100.0 if (cp or 0) >= 0 else 0.0
        elif mate > 0:
            w = 100.0
        else:
            w = 0.0
        return w if perspective_white else 100.0 - w

    val_cp = float(cp or 0)
    if not perspective_white:
        val_cp = -val_cp
    clamped_cp = clamp(-4000.0, 4000.0, val_cp)
    raw = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * clamped_cp)) - 1.0)
    return clamp(0.0, 100.0, raw)


def _compute_tsv_signature() -> str:
    parts: List[str] = []
    for fname in OPENINGS_TSV_FILES:
        fpath = VENDOR_OPENINGS_DIR / fname
        if fpath.exists():
            stat = fpath.stat()
            parts.append(f"{fname}:{stat.st_size}:{int(stat.st_mtime)}")
    return "|".join(parts)


def load_lichess_openings_fen_map() -> Tuple[Dict[str, Dict[str, Any]], int]:
    """
    Loads official Lichess chess-openings TSV files (a.tsv..e.tsv) into a fenKey4 dictionary,
    reusing vendor/chess-openings/fen_map.json when up-to-date. Safe offline/missing fallback.
    """
    sig = _compute_tsv_signature()
    if not sig:
        return {}, 0

    if OPENINGS_CACHE_PATH.exists():
        try:
            cached = json.loads(OPENINGS_CACHE_PATH.read_text(encoding="utf-8"))
            if (
                isinstance(cached, dict)
                and cached.get("signature") == sig
                and isinstance(cached.get("map"), dict)
                and cached.get("map")
            ):
                loaded_map = cached["map"]
                return loaded_map, len(loaded_map)
        except Exception:
            pass

    fen_map: Dict[str, Dict[str, Any]] = {}
    for fname in OPENINGS_TSV_FILES:
        fpath = VENDOR_OPENINGS_DIR / fname
        if not fpath.exists():
            continue
        try:
            text = fpath.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        for line_idx, raw_line in enumerate(text.splitlines()):
            line = raw_line.strip()
            if not line:
                continue
            if line_idx == 0 and line.lower().startswith("eco\tname\tpgn"):
                continue
            cols = line.split("\t")
            if len(cols) < 3:
                continue
            eco = cols[0].strip()
            name = cols[1].strip()
            pgn_moves = cols[2].strip()
            if not eco or not name or not pgn_moves or eco.lower() == "eco":
                continue
            try:
                g = chess.pgn.read_game(io.StringIO(pgn_moves))
                if g is None:
                    continue
                b = g.board()
                ply_count = 0
                for mv in g.mainline_moves():
                    b.push(mv)
                    ply_count += 1
                if ply_count <= 0:
                    continue
                key = fen_key4(b)
                prev = fen_map.get(key)
                if prev is None or ply_count >= int(prev.get("plyCount", 0)):
                    fen_map[key] = {
                        "eco": eco,
                        "name": name,
                        "plyCount": ply_count,
                    }
            except Exception:
                continue

    if fen_map:
        try:
            VENDOR_OPENINGS_DIR.mkdir(parents=True, exist_ok=True)
            OPENINGS_CACHE_PATH.write_text(
                json.dumps(
                    {
                        "signature": sig,
                        "entriesCount": len(fen_map),
                        "map": fen_map,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
        except Exception:
            pass

    return fen_map, len(fen_map)


def trace_opening_from_map(
    boards: List[chess.Board],
    moves: List[chess.Move],
    fen_map: Dict[str, Dict[str, Any]],
    loaded_entries_count: int,
) -> Tuple[Dict[str, Any], Set[int]]:
    """
    Matches consecutive game plies (fen_after via fenKey4) against Lichess chess-openings map.
    Returns (opening_summary_dict, book_position_indices_set).
    """
    if not fen_map or not moves:
        return {
            "eco": "A00",
            "nameEn": "Unclassified Opening",
            "exitPly": 1 if moves else 0,
            "exitMoveSan": boards[0].san(moves[0]) if moves else None,
            "source": "local-fallback",
            "matchedPlies": 0,
            "loadedEntriesCount": loaded_entries_count,
        }, set()

    best_entry: Optional[Dict[str, Any]] = None
    matched_plies = 0
    book_pos_indices: Set[int] = set()

    for i in range(len(moves)):
        pos_after_idx = i + 1
        key = fen_key4(boards[pos_after_idx])
        found = fen_map.get(key)
        if not found:
            break
        best_entry = found
        matched_plies = pos_after_idx
        book_pos_indices.add(pos_after_idx)

    if matched_plies > 0:
        book_pos_indices.add(0)

    exit_ply = matched_plies + 1 if matched_plies < len(moves) else 0
    exit_move_san: Optional[str] = None
    if exit_ply > 0:
        try:
            exit_move_san = boards[exit_ply - 1].san(moves[exit_ply - 1])
        except Exception:
            exit_move_san = None

    return {
        "eco": best_entry["eco"] if best_entry else "A00",
        "nameEn": best_entry["name"] if best_entry else "Unclassified Opening",
        "exitPly": exit_ply,
        "exitMoveSan": exit_move_san,
        "source": "lichess-chess-openings" if matched_plies > 0 else "local-fallback",
        "matchedPlies": matched_plies,
        "loadedEntriesCount": loaded_entries_count,
    }, book_pos_indices


def material_balance_for_side(board: chess.Board, white_side: bool) -> int:
    total = 0
    for sq, piece in board.piece_map().items():
        _ = sq
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == (chess.WHITE if white_side else chess.BLACK):
            total += val
        else:
            total -= val
    return total


def compute_material_trace(
    board_before: chess.Board,
    move: Optional[chess.Move],
    reply_uci: Optional[str] = None,
    recapture_uci: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    if move is None or move not in board_before.legal_moves:
        return None

    mover_is_white = board_before.turn == chess.WHITE
    moved_piece = board_before.piece_at(move.from_square)
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0) if moved_piece else 0

    captured_piece = board_before.piece_at(move.to_square)
    if captured_piece:
        captured_val = PIECE_VALUES.get(captured_piece.piece_type, 0)
    elif board_before.is_en_passant(move):
        captured_val = 1
    else:
        captured_val = 0

    bal_before = material_balance_for_side(board_before, mover_is_white)
    after1 = board_before.copy()
    after1.push(move)
    bal_after1 = material_balance_for_side(after1, mover_is_white)
    immediate_delta = bal_after1 - bal_before

    chosen_reply: Optional[chess.Move] = None
    if reply_uci:
        try:
            cand = chess.Move.from_uci(reply_uci)
            if cand in after1.legal_moves:
                chosen_reply = cand
        except ValueError:
            chosen_reply = None

    if chosen_reply is None and not after1.is_game_over():
        attackers = after1.attackers(after1.turn, move.to_square)
        if attackers:
            best_attacker_val = 99
            for sq in attackers:
                for legal in after1.legal_moves:
                    if legal.from_square == sq and legal.to_square == move.to_square:
                        p = after1.piece_at(sq)
                        pval = PIECE_VALUES.get(p.piece_type, 99) if p else 99
                        if pval < best_attacker_val:
                            best_attacker_val = pval
                            chosen_reply = legal

    net_after_reply = immediate_delta
    net_after_two_plies: Optional[int] = None
    used_reply_uci: Optional[str] = None
    used_recapture_uci: Optional[str] = None

    if chosen_reply is not None:
        used_reply_uci = chosen_reply.uci()
        after2 = after1.copy()
        after2.push(chosen_reply)
        bal_after2 = material_balance_for_side(after2, mover_is_white)
        net_after_reply = bal_after2 - bal_before

        chosen_recap: Optional[chess.Move] = None
        if recapture_uci:
            try:
                cand2 = chess.Move.from_uci(recapture_uci)
                if cand2 in after2.legal_moves:
                    chosen_recap = cand2
            except ValueError:
                chosen_recap = None

        if chosen_recap is None and not after2.is_game_over():
            recap_sqs = after2.attackers(after2.turn, chosen_reply.to_square)
            if recap_sqs:
                best_recap_val = 99
                for sq in recap_sqs:
                    for legal in after2.legal_moves:
                        if legal.from_square == sq and legal.to_square == chosen_reply.to_square:
                            p = after2.piece_at(sq)
                            pval = PIECE_VALUES.get(p.piece_type, 99) if p else 99
                            if pval < best_recap_val:
                                best_recap_val = pval
                                chosen_recap = legal

        if chosen_recap is not None:
            used_recapture_uci = chosen_recap.uci()
            after3 = after2.copy()
            after3.push(chosen_recap)
            bal_after3 = material_balance_for_side(after3, mover_is_white)
            net_after_two_plies = bal_after3 - bal_before
        else:
            net_after_two_plies = net_after_reply

    risked_points = max(0, -net_after_reply)
    is_real_sac = bool(moved_val >= 3 and risked_points >= 2)

    return {
        "immediateDelta": immediate_delta,
        "netAfterReply": net_after_reply,
        "netAfterTwoPlies": net_after_two_plies,
        "riskedMaterialPoints": risked_points,
        "isRealSacrificeCandidate": is_real_sac,
        "capturedValue": captured_val,
        "movedPieceValue": moved_val,
        "replyMoveUci": used_reply_uci,
        "recaptureMoveUci": used_recapture_uci,
    }


def flip_tb_category(category: Optional[str]) -> Optional[str]:
    if category == "win":
        return "loss"
    if category == "loss":
        return "win"
    if category == "cursed-win":
        return "blessed-loss"
    if category == "blessed-loss":
        return "cursed-win"
    return category


def lookup_tablebase(board: chess.Board) -> Tuple[Optional[Dict[str, Any]], str]:
    """Returns (tablebase_data_or_None, status='hit'|'miss'|'error')."""
    if board.is_game_over() or len(board.piece_map()) > 7:
        return None, "miss"
    fen_encoded = urllib.parse.quote(board.fen(), safe="")
    url = f"https://tablebase.lichess.ovh/standard?fen={fen_encoded}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "chess-analyzer-actions/3.0", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=TABLEBASE_TIMEOUT_SEC) as resp:
            if resp.status != 200:
                return None, "miss"
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None, "error"

    if not isinstance(data, dict) or not data.get("category"):
        return None, "miss"

    raw_cat = data.get("category")
    white_turn = board.turn == chess.WHITE
    cat_white = raw_cat if white_turn else flip_tb_category(raw_cat)
    raw_dtm = data.get("dtm")
    dtm_int = int(raw_dtm) if isinstance(raw_dtm, (int, float)) else None
    dtm_white = dtm_int if (dtm_int is None or white_turn) else -dtm_int
    raw_dtz = data.get("dtz")
    dtz_int = int(raw_dtz) if isinstance(raw_dtz, (int, float)) else None
    moves_list = data.get("moves") or []
    best_move = None
    if isinstance(moves_list, list) and moves_list and isinstance(moves_list[0], dict):
        best_move = moves_list[0].get("uci")

    return {
        "category": raw_cat,
        "categoryWhite": cat_white,
        "dtm": dtm_int,
        "dtmWhite": dtm_white,
        "dtz": dtz_int,
        "bestMove": best_move,
    }, "hit"


def detect_terminal_type(board: chess.Board) -> Optional[str]:
    if not board.is_game_over():
        return None
    if board.is_checkmate():
        return "checkmate"
    if board.is_stalemate():
        return "stalemate"
    if board.is_insufficient_material():
        return "insufficient_material"
    if board.is_repetition(3):
        return "threefold_repetition"
    return "fifty_move_rule"


def evaluate_terminal(
    board: chess.Board,
    index: int,
    played_move_uci: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    terminal_type = detect_terminal_type(board)
    if terminal_type is None:
        return None

    if terminal_type == "checkmate":
        cp = -10000 if board.turn == chess.WHITE else 10000
        win_w = 100.0 if cp > 0 else 0.0
    else:
        cp = 0
        win_w = 50.0

    # Strict terminal isolation: source=local-terminal, depth=0, mateWhite=None
    score = {"cp": cp, "mate": None}
    clamped = clamp_cp_white(cp, None)
    return {
        "index": index,
        "fen": board.fen(),
        "schemaVersion": SCHEMA_VERSION,
        "rawScore": cp,
        "rawScoreType": "cp",
        "rawPerspective": "white",
        "cpWhite": cp,
        "cpWhiteClamped": clamped,
        "mateWhite": None,
        "winPercentWhite": round(win_w, 2),
        "bestScoreCpWhite": cp,
        "secondBestScoreCpWhite": None,
        "secondBestMateWhite": None,
        "thirdBestScoreCpWhite": None,
        "thirdBestMateWhite": None,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": None,
        "playedMoveMateWhite": None,
        "playedMovePv": [],
        "playedMoveEvalMethod": None,
        "materialTrace": None,
        "tablebase": None,
        "threatMoveUci": None,
        "threatRefutationPv": [],
        "threatCpWhite": None,
        "moveTactics": [],
        "refutationTactics": [],
        "endgameType": None,
        "isBook": False,
        "bestMove": None,
        "pv": [],
        "pv2": [],
        "pv3": [],
        "depth": 0,
        "seldepth": None,
        "nodes": None,
        "nps": None,
        "timeMs": 0,
        "multiPV": 1,
        "legalMovesCount": 0,
        "isTerminal": True,
        "terminalType": terminal_type,
        "source": "local-terminal",
        "engineName": "chess.js (Terminal Rule)",
        # Compat keys
        "cp": cp,
        "eval": round(cp / 100.0, 2),
        "mate": None,
        "winPercent": round(win_w, 2),
        "score": score,
        "lines": [],
        "bestMoveUci": None,
    }


def build_engine_position(
    board: chess.Board,
    index: int,
    lines: List[Dict[str, Any]],
    depth_fallback: int,
    seldepth_val: Optional[int],
    nodes_val: Optional[int],
    nps_val: Optional[int],
    elapsed_ms: int,
    engine_name: Optional[str],
    played_move_uci: Optional[str] = None,
    material_trace: Optional[Dict[str, Any]] = None,
    tablebase_data: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    lines.sort(key=lambda x: x["multipv"])
    pv1 = lines[0] if lines else None
    pv2 = lines[1] if len(lines) > 1 else None
    pv3 = lines[2] if len(lines) > 2 else None

    pv1_score = pv1["score"] if pv1 else {"cp": None, "mate": None}
    cp_w = pv1_score.get("cp")
    mate_w = pv1_score.get("mate")
    best_move = pv1["movesUci"][0] if (pv1 and pv1["movesUci"]) else None
    best_cp_equiv = score_dict_to_cp_equiv(pv1_score)
    second_cp_equiv = score_dict_to_cp_equiv(pv2["score"]) if pv2 else None
    second_mate_w = pv2["score"].get("mate") if pv2 else None
    third_cp_equiv = score_dict_to_cp_equiv(pv3["score"]) if pv3 else None
    third_mate_w = pv3["score"].get("mate") if pv3 else None
    win_w = (
        round(white_score_to_win_percent(pv1_score, True), 2)
        if (cp_w is not None or mate_w is not None)
        else None
    )

    raw_score: Optional[int] = mate_w if mate_w is not None else cp_w
    raw_type: Optional[str] = "mate" if mate_w is not None else ("cp" if cp_w is not None else None)

    played_score_cp_w: Optional[int] = None
    played_mate_w: Optional[int] = None
    played_pv: List[str] = []
    played_method: Optional[str] = None

    if played_move_uci:
        if played_move_uci == best_move:
            played_score_cp_w = best_cp_equiv
            played_mate_w = mate_w
            played_pv = pv1["movesUci"] if pv1 else []
            played_method = "best_move"
        elif pv2 and pv2["movesUci"] and played_move_uci == pv2["movesUci"][0]:
            played_score_cp_w = second_cp_equiv
            played_mate_w = second_mate_w
            played_pv = pv2["movesUci"]
            played_method = "multipv2"
        elif pv3 and pv3["movesUci"] and played_move_uci == pv3["movesUci"][0]:
            played_score_cp_w = third_cp_equiv
            played_mate_w = third_mate_w
            played_pv = pv3["movesUci"]
            played_method = "multipv3"

    cp_white_clamped = clamp_cp_white(cp_w, mate_w)
    legal_count = board.legal_moves.count()

    return {
        "index": index,
        "fen": board.fen(),
        "schemaVersion": SCHEMA_VERSION,
        "rawScore": raw_score,
        "rawScoreType": raw_type,
        "rawPerspective": "white",
        "cpWhite": cp_w,
        "cpWhiteClamped": cp_white_clamped,
        "mateWhite": mate_w,
        "winPercentWhite": win_w,
        "bestScoreCpWhite": best_cp_equiv,
        "secondBestScoreCpWhite": second_cp_equiv,
        "secondBestMateWhite": second_mate_w,
        "thirdBestScoreCpWhite": third_cp_equiv,
        "thirdBestMateWhite": third_mate_w,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": played_score_cp_w,
        "playedMoveMateWhite": played_mate_w,
        "playedMovePv": played_pv,
        "playedMoveEvalMethod": played_method,
        "materialTrace": material_trace,
        "tablebase": tablebase_data,
        "threatMoveUci": None,
        "threatRefutationPv": [],
        "threatCpWhite": None,
        "moveTactics": [],
        "refutationTactics": [],
        "endgameType": None,
        "isBook": False,
        "bestMove": best_move,
        "pv": pv1["movesUci"] if pv1 else [],
        "pv2": pv2["movesUci"] if pv2 else [],
        "pv3": pv3["movesUci"] if pv3 else [],
        "depth": pv1["depth"] if pv1 else depth_fallback,
        "seldepth": seldepth_val,
        "nodes": nodes_val,
        "nps": nps_val,
        "timeMs": elapsed_ms,
        "multiPV": max(1, len(lines)),
        "legalMovesCount": legal_count,
        "isTerminal": False,
        "terminalType": None,
        "source": PROVIDER_ID,
        "engineName": engine_name,
        # Compat fields
        "cp": cp_w,
        "eval": round(cp_w / 100.0, 2) if cp_w is not None else None,
        "mate": mate_w,
        "winPercent": win_w,
        "score": pv1_score,
        "lines": lines,
        "bestMoveUci": best_move,
    }


def analyse_position(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    index: int,
    depth: int,
    multipv: int,
    time_limit_sec: float,
    engine_name: Optional[str],
    played_mv: Optional[chess.Move] = None,
    cached_tb: Optional[Dict[str, Any]] = None,
    tb_checked: bool = False,
) -> Tuple[Dict[str, Any], Optional[str]]:
    played_uci = played_mv.uci() if played_mv is not None else None
    terminal = evaluate_terminal(board, index, played_uci)
    if terminal is not None:
        return terminal, None

    t0 = time.perf_counter()
    infos = engine.analyse(
        board,
        chess.engine.Limit(depth=depth, time=time_limit_sec),
        multipv=multipv,
    )
    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    if not isinstance(infos, list):
        infos = [infos]

    lines: List[Dict[str, Any]] = []
    nodes_val: Optional[int] = None
    nps_val: Optional[int] = None
    seldepth_val: Optional[int] = None

    for idx, info in enumerate(infos):
        pov = info.get("score")
        if pov is None:
            continue
        pv_moves = info.get("pv") or []
        score_dict = score_to_white_dict(pov)
        line_depth = int(info.get("depth", depth))
        line_seldepth = info.get("seldepth")
        if idx == 0:
            if info.get("nodes") is not None:
                nodes_val = int(info.get("nodes"))
            if info.get("nps") is not None:
                nps_val = int(info.get("nps"))
            if line_seldepth is not None:
                seldepth_val = int(line_seldepth)

        lines.append(
            {
                "multipv": int(info.get("multipv", idx + 1)),
                "depth": line_depth,
                "seldepth": int(line_seldepth) if line_seldepth is not None else None,
                "cpWhite": score_dict["cp"],
                "mateWhite": score_dict["mate"],
                "score": score_dict,
                "movesUci": [m.uci() for m in pv_moves[:6]],
            }
        )

    tb_status: Optional[str] = None
    tb_data = cached_tb
    if not tb_checked and len(board.piece_map()) <= 7:
        tb_data, tb_status = lookup_tablebase(board)

    mat_trace = compute_material_trace(board, played_mv) if played_mv is not None else None
    pos = build_engine_position(
        board=board,
        index=index,
        lines=lines,
        depth_fallback=depth,
        seldepth_val=seldepth_val,
        nodes_val=nodes_val,
        nps_val=nps_val,
        elapsed_ms=elapsed_ms,
        engine_name=engine_name,
        played_move_uci=played_uci,
        material_trace=mat_trace,
        tablebase_data=tb_data,
    )
    return pos, tb_status


def evaluate_played_root_move(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    played_mv: chess.Move,
    depth: int,
    time_limit_sec: float = ROOT_TIME_LIMIT_PASS1,
) -> Optional[Tuple[Optional[int], Optional[int], List[str]]]:
    if board.is_game_over() or played_mv not in board.legal_moves:
        return None
    try:
        info = engine.analyse(
            board,
            chess.engine.Limit(depth=depth, time=time_limit_sec),
            multipv=1,
            root_moves=[played_mv],
        )
        if isinstance(info, list):
            info = info[0] if info else None
        if not info:
            return None
        pov = info.get("score")
        if pov is None:
            return None
        score_dict = score_to_white_dict(pov)
        cp_equiv = score_dict_to_cp_equiv(score_dict)
        mate_w = score_dict.get("mate")
        pv_moves = [m.uci() for m in (info.get("pv") or [])[:6]]
        return cp_equiv, mate_w, pv_moves
    except Exception:
        return None


def attach_played_move_eval(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    pos: Dict[str, Any],
    played_mv: Optional[chess.Move],
    depth: int,
    time_limit_sec: float,
) -> None:
    """
    Uniformly attaches playedMoveScoreCpWhite / playedMoveMateWhite / playedMovePv / playedMoveEvalMethod
    in strict priority order:
      best_move -> checkmate -> terminal_draw -> forced -> multipv2 -> multipv3 -> root_moves -> fallback_next_pos
    """
    if played_mv is None or pos.get("isTerminal"):
        return

    played_uci = played_mv.uci()
    best_move = pos.get("bestMove")
    if best_move and played_uci == best_move:
        pos["playedMoveEvalMethod"] = "best_move"
        pos["playedMoveScoreCpWhite"] = pos.get("bestScoreCpWhite")
        pos["playedMoveMateWhite"] = pos.get("mateWhite")
        pos["playedMovePv"] = list(pos.get("pv") or [played_uci])
        return

    after_board = board.copy()
    after_board.push(played_mv)
    mover_white = board.turn == chess.WHITE
    if after_board.is_checkmate():
        pos["playedMoveEvalMethod"] = "checkmate"
        pos["playedMoveScoreCpWhite"] = 10000 if mover_white else -10000
        pos["playedMoveMateWhite"] = 0
        pos["playedMovePv"] = [played_uci]
        return

    if after_board.is_game_over():
        pos["playedMoveEvalMethod"] = "terminal_draw"
        pos["playedMoveScoreCpWhite"] = 0
        pos["playedMoveMateWhite"] = None
        pos["playedMovePv"] = [played_uci]
        return

    if (pos.get("legalMovesCount") or board.legal_moves.count()) == 1:
        pos["playedMoveEvalMethod"] = "forced"
        pos["playedMoveScoreCpWhite"] = pos.get("bestScoreCpWhite")
        pos["playedMoveMateWhite"] = pos.get("mateWhite")
        pos["playedMovePv"] = list(pos.get("pv") or [played_uci])
        return

    pv2 = pos.get("pv2") or []
    if pv2 and pv2[0] == played_uci:
        pos["playedMoveEvalMethod"] = "multipv2"
        pos["playedMoveScoreCpWhite"] = pos.get("secondBestScoreCpWhite")
        pos["playedMoveMateWhite"] = pos.get("secondBestMateWhite")
        pos["playedMovePv"] = list(pv2)
        return

    pv3 = pos.get("pv3") or []
    if pv3 and pv3[0] == played_uci:
        pos["playedMoveEvalMethod"] = "multipv3"
        pos["playedMoveScoreCpWhite"] = pos.get("thirdBestScoreCpWhite")
        pos["playedMoveMateWhite"] = pos.get("thirdBestMateWhite")
        pos["playedMovePv"] = list(pv3)
        return

    root_res = evaluate_played_root_move(engine, board, played_mv, depth, time_limit_sec)
    if root_res is not None:
        root_cp, root_mate, root_pv = root_res
        pos["playedMoveScoreCpWhite"] = root_cp
        pos["playedMoveMateWhite"] = root_mate
        pos["playedMovePv"] = root_pv if root_pv else [played_uci]
        pos["playedMoveEvalMethod"] = "root_moves"
        return

    pos["playedMoveEvalMethod"] = "fallback_next_pos"


def evaluate_threat_on_board(
    engine: chess.engine.SimpleEngine,
    board_after: chess.Board,
    depth: int,
) -> Optional[Tuple[Optional[str], List[str], Optional[int]]]:
    if board_after.is_game_over():
        return None
    try:
        info = engine.analyse(
            board_after,
            chess.engine.Limit(depth=depth, time=THREAT_TIME_LIMIT_SEC),
            multipv=1,
        )
        if isinstance(info, list):
            info = info[0] if info else None
        if not info:
            return None
        pov = info.get("score")
        pv_moves = [m.uci() for m in (info.get("pv") or [])[:6]]
        threat_uci = pv_moves[0] if pv_moves else None
        cp_equiv = score_dict_to_cp_equiv(score_to_white_dict(pov)) if pov is not None else None
        return threat_uci, pv_moves, cp_equiv
    except Exception:
        return None


def is_sacrifice_candidate(board_before: chess.Board, move: chess.Move) -> bool:
    moved_piece = board_before.piece_at(move.from_square)
    if not moved_piece:
        return False
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0)
    if moved_val < 3:
        return False

    captured = board_before.piece_at(move.to_square)
    captured_val = PIECE_VALUES.get(captured.piece_type, 0) if captured else 0

    after = board_before.copy()
    after.push(move)
    attackers = after.attackers(after.turn, move.to_square)
    return bool(attackers and moved_val - captured_val >= 2)


# ---------------------------------------------------------------------------
# Self-Contained Lichess Puzzler Deterministic Tactical Tagger (Schema 3.0)
# ---------------------------------------------------------------------------


def classify_endgame_type(board: chess.Board) -> Optional[str]:
    pieces_w: List[int] = []
    pieces_b: List[int] = []
    non_pawn_w = 0
    non_pawn_b = 0
    for _, piece in board.piece_map().items():
        if piece.piece_type == chess.KING:
            continue
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == chess.WHITE:
            pieces_w.append(piece.piece_type)
            if piece.piece_type != chess.PAWN:
                non_pawn_w += val
        else:
            pieces_b.append(piece.piece_type)
            if piece.piece_type != chess.PAWN:
                non_pawn_b += val

    if non_pawn_w > 13 and non_pawn_b > 13 and (len([p for p in pieces_w + pieces_b if p != chess.PAWN]) > 4):
        return None

    non_pawns = {p for p in pieces_w + pieces_b if p != chess.PAWN}
    if not non_pawns:
        return "pawnEndgame"
    if non_pawns == {chess.ROOK}:
        return "rookAndPawn" if (chess.PAWN in pieces_w or chess.PAWN in pieces_b) else "rookEndgame"
    if non_pawns == {chess.QUEEN}:
        return "queenAndPawn" if (chess.PAWN in pieces_w or chess.PAWN in pieces_b) else "queenEndgame"
    if non_pawns <= {chess.BISHOP}:
        return "bishopEndgame"
    if non_pawns <= {chess.KNIGHT}:
        return "knightEndgame"
    if non_pawns <= {chess.BISHOP, chess.KNIGHT}:
        return "minorPieceEndgame"
    if chess.ROOK in non_pawns and non_pawns <= {chess.ROOK, chess.BISHOP, chess.KNIGHT}:
        return "rookAndMinorEndgame"
    if chess.QUEEN in non_pawns:
        return "queenAndMinorEndgame"
    return "endgame"


def _step_pv(board: chess.Board, pv_uci: List[str], max_plies: int = 4) -> List[Tuple[chess.Board, chess.Move, chess.Board]]:
    steps: List[Tuple[chess.Board, chess.Move, chess.Board]] = []
    cur = board.copy()
    for uci in pv_uci[:max_plies]:
        try:
            mv = chess.Move.from_uci(uci)
            if mv not in cur.legal_moves:
                break
            nxt = cur.copy()
            nxt.push(mv)
            steps.append((cur.copy(), mv, nxt))
            cur = nxt
        except Exception:
            break
    return steps


def _detect_fork(board_after: chess.Board, dest_sq: chess.Square, attacker_color: chess.Color) -> bool:
    mover_piece = board_after.piece_at(dest_sq)
    if not mover_piece or mover_piece.color != attacker_color:
        return False
    mover_val = PIECE_VALUES.get(mover_piece.piece_type, 0)
    opp_color = not attacker_color
    valuable_targets = 0
    for sq in board_after.attacks(dest_sq):
        target = board_after.piece_at(sq)
        if not target or target.color != opp_color:
            continue
        if target.piece_type == chess.KING:
            valuable_targets += 1
        else:
            tval = PIECE_VALUES.get(target.piece_type, 0)
            defended = board_after.is_attacked_by(opp_color, sq)
            if tval > mover_val or (not defended and tval >= 3):
                valuable_targets += 1
    return valuable_targets >= 2


def _detect_pin_or_skewer(
    board_after: chess.Board,
    slider_sq: chess.Square,
    attacker_color: chess.Color,
) -> Tuple[bool, bool]:
    slider = board_after.piece_at(slider_sq)
    if not slider or slider.color != attacker_color:
        return False, False
    if slider.piece_type not in (chess.BISHOP, chess.ROOK, chess.QUEEN):
        return False, False

    dirs: List[Tuple[int, int]] = []
    if slider.piece_type in (chess.BISHOP, chess.QUEEN):
        dirs.extend([(1, 1), (1, -1), (-1, 1), (-1, -1)])
    if slider.piece_type in (chess.ROOK, chess.QUEEN):
        dirs.extend([(1, 0), (-1, 0), (0, 1), (0, -1)])

    opp_color = not attacker_color
    s_file = chess.square_file(slider_sq)
    s_rank = chess.square_rank(slider_sq)
    s_val = PIECE_VALUES.get(slider.piece_type, 0)

    has_pin = False
    has_skewer = False
    for df, dr in dirs:
        first_opp: Optional[Tuple[int, chess.Piece]] = None
        step = 1
        while True:
            nf = s_file + df * step
            nr = s_rank + dr * step
            if not (0 <= nf <= 7 and 0 <= nr <= 7):
                break
            sq = chess.square(nf, nr)
            p = board_after.piece_at(sq)
            if p is not None:
                if p.color != opp_color:
                    break
                pval = 100 if p.piece_type == chess.KING else PIECE_VALUES.get(p.piece_type, 0)
                if first_opp is None:
                    first_opp = (pval, p)
                else:
                    front_val, front_piece = first_opp
                    back_val = pval
                    if front_piece.piece_type != chess.KING and (p.piece_type == chess.KING or (back_val > front_val and back_val >= s_val)):
                        has_pin = True
                    elif front_val >= 5 and (front_val > back_val or front_piece.piece_type == chess.KING) and back_val >= 3:
                        has_skewer = True
                    break
            step += 1

    return has_pin, has_skewer


def _valuable_slider_attacks(board: chess.Board, color: chess.Color) -> Set[Tuple[chess.Square, chess.Square]]:
    opp = not color
    out: Set[Tuple[chess.Square, chess.Square]] = set()
    for sq, piece in board.piece_map().items():
        if piece.color != color or piece.piece_type not in (chess.BISHOP, chess.ROOK, chess.QUEEN):
            continue
        for tsq in board.attacks(sq):
            tp = board.piece_at(tsq)
            if not tp or tp.color != opp:
                continue
            tval = PIECE_VALUES.get(tp.piece_type, 0)
            if tp.piece_type == chess.KING or tval >= 5 or (tval >= 3 and not board.is_attacked_by(opp, tsq)):
                out.add((sq, tsq))
    return out


def _detect_trapped_piece(
    board_after: chess.Board,
    victim_color: chess.Color,
    require_attacked_or_zero_safe: bool = True,
) -> bool:
    """
    Detects if any major/minor piece of `victim_color` has 0 safe destination squares
    (trapped by opponent pawns/pieces, including after tactical pawn pushes).
    """
    attacker_color = not victim_color
    pawn_attacks_cache = False
    for sq, piece in board_after.piece_map().items():
        if piece.color != victim_color or piece.piece_type in (chess.PAWN, chess.KING):
            continue
        pval = PIECE_VALUES.get(piece.piece_type, 0)
        is_under_attack = board_after.is_attacked_by(attacker_color, sq)
        attacked_by_cheaper = False
        if is_under_attack:
            for asq in board_after.attackers(attacker_color, sq):
                ap = board_after.piece_at(asq)
                if ap and PIECE_VALUES.get(ap.piece_type, 99) < pval:
                    attacked_by_cheaper = True
                    break
        if require_attacked_or_zero_safe and not (is_under_attack and (attacked_by_cheaper or not board_after.is_attacked_by(victim_color, sq))):
            # Also allow classic trapped bishop/knight attacked by pawn push or zero safe squares
            if not is_under_attack:
                continue

        # Check all pseudo-legal/legal escapes from `sq`
        has_safe_escape = False
        for dest in board_after.attacks(sq):
            occupant = board_after.piece_at(dest)
            if occupant and occupant.color == victim_color:
                continue
            cand = chess.Move(sq, dest)
            # Check legality when it's victim's turn
            if board_after.turn == victim_color and cand not in board_after.legal_moves:
                continue
            cap_val = PIECE_VALUES.get(occupant.piece_type, 0) if occupant else 0
            if cap_val >= pval - 1 and not board_after.is_attacked_by(attacker_color, dest):
                has_safe_escape = True
                break
            if not board_after.is_attacked_by(attacker_color, dest):
                has_safe_escape = True
                break
            # Attacked dest is safe only if attacker isn't cheaper and capture doesn't win big
            cheapest_dest_atk = 99
            for asq in board_after.attackers(attacker_color, dest):
                ap = board_after.piece_at(asq)
                if ap:
                    cheapest_dest_atk = min(cheapest_dest_atk, PIECE_VALUES.get(ap.piece_type, 99))
            if cheapest_dest_atk >= pval and cap_val >= 3:
                has_safe_escape = True
                break

        _ = pawn_attacks_cache
        if not has_safe_escape:
            return True
    return False


def _detect_back_rank_mate_threat(board_after: chess.Board, defender_color: chess.Color) -> bool:
    king_sq = board_after.king(defender_color)
    if king_sq is None:
        return False
    back_rank = 0 if defender_color == chess.WHITE else 7
    pawn_rank = 1 if defender_color == chess.WHITE else 6
    if chess.square_rank(king_sq) != back_rank:
        return False
    kf = chess.square_file(king_sq)
    blocked = 0
    for df in (-1, 0, 1):
        nf = kf + df
        if not (0 <= nf <= 7):
            blocked += 1
            continue
        p = board_after.piece_at(chess.square(nf, pawn_rank))
        if p and p.color == defender_color and p.piece_type == chess.PAWN:
            blocked += 1
    if blocked < 2:
        return False
    atk_color = not defender_color
    for f in range(8):
        rsq = chess.square(f, back_rank)
        if board_after.is_attacked_by(atk_color, rsq):
            occ = board_after.piece_at(rsq)
            if occ is None or occ.color == defender_color:
                return True
    return False


def detect_tactics_along_pv(
    board_before: chess.Board,
    first_move: chess.Move,
    pv_uci: List[str],
    attacker_color: chess.Color,
    mate_white: Optional[int] = None,
    material_trace: Optional[Dict[str, Any]] = None,
    win_after_attacker: Optional[float] = None,
    verify_pv: bool = True,
) -> List[str]:
    """
    Applies deterministic lichess-puzzler-style rules on `board_before -> first_move`
    and verifies realization across `pv_uci` when available.
    """
    if first_move not in board_before.legal_moves:
        return []

    tags: List[str] = []
    seen: Set[str] = set()

    def add_tag(tid: str) -> None:
        if tid not in seen:
            seen.add(tid)
            tags.append(tid)

    opp_color = not attacker_color
    board_after = board_before.copy()
    board_after.push(first_move)
    pv_steps = _step_pv(board_before, pv_uci if pv_uci and pv_uci[0] == first_move.uci() else [first_move.uci()] + pv_uci, max_plies=4)
    pv_confirms_follow_up = (len(pv_steps) >= 2) if verify_pv else True

    if board_after.is_checkmate():
        add_tag("checkmatePattern")
        if _detect_back_rank_mate_threat(board_after, opp_color):
            add_tag("backRankMate")

    # Promotion & Advanced pawn
    if first_move.promotion is not None:
        add_tag("promotion")
    moved_piece = board_before.piece_at(first_move.from_square)
    if moved_piece and moved_piece.piece_type == chess.PAWN:
        dest_rank = chess.square_rank(first_move.to_square)
        if (attacker_color == chess.WHITE and dest_rank >= 5) or (attacker_color == chess.BLACK and dest_rank <= 2):
            add_tag("advancedPawn")

    # Fork
    if _detect_fork(board_after, first_move.to_square, attacker_color):
        add_tag("fork")

    # Pin / Skewer
    has_pin, has_skewer = _detect_pin_or_skewer(board_after, first_move.to_square, attacker_color)
    if has_pin:
        add_tag("pin")
    if has_skewer:
        # Verify PV actually wins material or forces front piece to flee if steps exist
        if not verify_pv or len(pv_steps) >= 2 or board_after.is_check():
            add_tag("skewer")

    # Discovered attack / check
    before_sliders = _valuable_slider_attacks(board_before, attacker_color)
    after_sliders = _valuable_slider_attacks(board_after, attacker_color)
    for slider_sq, target_sq in after_sliders - before_sliders:
        if slider_sq != first_move.to_square:
            tp = board_after.piece_at(target_sq)
            if tp and tp.piece_type == chess.KING:
                add_tag("discoveredCheck")
            add_tag("discoveredAttack")
            break

    # Trapped piece (e.g., pawn push trapping opponent piece)
    if _detect_trapped_piece(board_after, opp_color, require_attacked_or_zero_safe=True):
        add_tag("trappedPiece")

    # Hanging piece targeted by move or left undefended
    for sq, p in board_after.piece_map().items():
        if p.color == opp_color and p.piece_type not in (chess.PAWN, chess.KING):
            if board_after.is_attacked_by(attacker_color, sq) and not board_after.is_attacked_by(opp_color, sq):
                add_tag("hangingPiece")
                break

    # Back-rank mate threat
    if _detect_back_rank_mate_threat(board_after, opp_color) and (board_after.is_check() or (mate_white is not None and ((mate_white > 0) == attacker_color))):
        add_tag("backRankMate")

    # Deflection / Attraction / Overloaded verified via PV continuation
    if len(pv_steps) >= 3 and pv_confirms_follow_up:
        _, m1, b1 = pv_steps[0]
        _, m2, b2 = pv_steps[1]
        _, m3, _ = pv_steps[2]
        dest_p1 = board_before.piece_at(m1.to_square)
        # Attraction: luring opponent King onto a check/fork square via sacrifice
        opp_king_after2 = b2.king(opp_color)
        if m2.from_square == b1.king(opp_color) and m2.to_square == m1.to_square and opp_king_after2 is not None:
            if b2.is_attacked_by(attacker_color, m3.to_square) or _detect_fork(pv_steps[2][2], m3.to_square, attacker_color):
                add_tag("attraction")
        # Deflection / Overloaded: forcing an opponent defender to leave/recapture, then capturing another piece
        if m2.is_capture if hasattr(m2, "is_capture") else b1.is_capture(m2):
            if b2.is_capture(m3) and m3.to_square != m2.to_square:
                add_tag("deflection")
                # Check if m2's moved piece was defending m3.to_square on board_before
                if b1.is_attacked_by(opp_color, m3.to_square) and not b2.is_attacked_by(opp_color, m3.to_square):
                    add_tag("overloaded")
        _ = dest_p1

    # Sacrifice
    if material_trace and material_trace.get("isRealSacrificeCandidate"):
        if win_after_attacker is None or win_after_attacker >= 45.0:
            add_tag("sacrifice")

    # Mate threat
    if mate_white is not None and mate_white != 0:
        if (mate_white > 0 and attacker_color == chess.WHITE) or (mate_white < 0 and attacker_color == chess.BLACK):
            if abs(mate_white) <= 5 and not board_after.is_checkmate():
                add_tag("mateThreat")

    return tags


def detect_move_and_refutation_tactics(
    board_before: chess.Board,
    played_mv: chess.Move,
    pos_before: Dict[str, Any],
    pos_after: Dict[str, Any],
    is_critical_or_error: bool,
) -> Tuple[List[str], List[str], Optional[str]]:
    """
    Produces (moveTactics, refutationTactics, endgameType) deterministically.
    """
    endgame_type = classify_endgame_type(board_before)
    if pos_before.get("isTerminal"):
        return [], [], endgame_type

    attacker = board_before.turn
    opp = not attacker
    board_after = board_before.copy()
    board_after.push(played_mv)

    win_after_w = pos_after.get("winPercentWhite")
    win_after_mover = (
        float(win_after_w) if (win_after_w is not None and attacker == chess.WHITE)
        else (100.0 - float(win_after_w)) if win_after_w is not None
        else None
    )

    played_pv = list(pos_before.get("playedMovePv") or [])
    move_tags = detect_tactics_along_pv(
        board_before=board_before,
        first_move=played_mv,
        pv_uci=played_pv,
        attacker_color=attacker,
        mate_white=pos_after.get("mateWhite"),
        material_trace=pos_before.get("materialTrace"),
        win_after_attacker=win_after_mover,
        verify_pv=bool(played_pv),
    )

    # Check if mover left any own non-pawn piece hanging on board_after
    for sq, p in board_after.piece_map().items():
        if p.color == attacker and p.piece_type not in (chess.PAWN, chess.KING):
            if board_after.is_attacked_by(opp, sq) and not board_after.is_attacked_by(attacker, sq):
                if "hangingPiece" not in move_tags:
                    move_tags.append("hangingPiece")
                break

    # Tablebase blunder detection
    tb_b = pos_before.get("tablebase")
    tb_a = pos_after.get("tablebase")
    if isinstance(tb_b, dict) and isinstance(tb_a, dict):
        cb = tb_b.get("category")
        ca = tb_a.get("category")
        if cb and ca:
            cb_low = str(cb).lower()
            ca_opp_low = str(ca).lower()
            # `cb` is mover perspective before; `ca` is opponent perspective after
            ca_mover = flip_tb_category(ca_opp_low)
            if (cb_low == "win" and ca_mover != "win") or (cb_low == "draw" and ca_mover == "loss"):
                if "tablebaseBlunder" not in move_tags:
                    move_tags.append("tablebaseBlunder")

    refutation_tags: List[str] = []
    if is_critical_or_error and not board_after.is_game_over():
        # 1) Tactics in opponent's refutation PV (what mover allowed)
        threat_uci = pos_before.get("threatMoveUci") or pos_after.get("bestMove")
        threat_pv = list(pos_before.get("threatRefutationPv") or pos_after.get("pv") or [])
        if threat_uci:
            try:
                th_mv = chess.Move.from_uci(threat_uci)
                if th_mv in board_after.legal_moves:
                    refutation_tags = detect_tactics_along_pv(
                        board_before=board_after,
                        first_move=th_mv,
                        pv_uci=threat_pv,
                        attacker_color=opp,
                        mate_white=pos_after.get("mateWhite"),
                        material_trace=None,
                        win_after_attacker=None,
                        verify_pv=bool(threat_pv),
                    )
            except Exception:
                pass
        # 2) Missed tactic from bestMove when mover didn't play bestMove
        best_uci = pos_before.get("bestMove")
        best_pv = list(pos_before.get("pv") or [])
        if best_uci and best_uci != played_mv.uci() and not refutation_tags:
            try:
                best_mv = chess.Move.from_uci(best_uci)
                if best_mv in board_before.legal_moves:
                    missed_tags = detect_tactics_along_pv(
                        board_before=board_before,
                        first_move=best_mv,
                        pv_uci=best_pv,
                        attacker_color=attacker,
                        mate_white=pos_before.get("mateWhite"),
                        material_trace=None,
                        win_after_attacker=None,
                        verify_pv=bool(best_pv),
                    )
                    for t in missed_tags:
                        if t not in refutation_tags:
                            refutation_tags.append(t)
            except Exception:
                pass

    return move_tags, refutation_tags, endgame_type


def run_analysis(
    pgn_text: str,
    deep_depth: int = PASS2_DEFAULT_DEPTH,
    base_depth: int = PASS1_DEPTH,
    job_id: Optional[str] = None,
) -> Dict[str, Any]:
    run_start = time.perf_counter()
    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if game is None:
        raise ValueError("Invalid PGN text")

    board = game.board()
    moves = list(game.mainline_moves())
    if not moves:
        raise ValueError("PGN has zero moves")

    boards: List[chess.Board] = [board.copy()]
    for mv in moves:
        board.push(mv)
        boards.append(board.copy())

    fen_map, loaded_openings_count = load_lichess_openings_fen_map()
    opening_meta, book_pos_indices = trace_opening_from_map(
        boards, moves, fen_map, loaded_openings_count
    )

    sf_path = find_stockfish()
    threads = max(2, os.cpu_count() or 2)
    hash_mb = HASH_MB
    arch = platform.machine() or "unknown"
    target_pass2 = max(PASS2_DEFAULT_DEPTH, min(22, deep_depth))
    target_pass1 = max(14, min(18, base_depth))

    eligible_tb_positions = sum(
        1 for b in boards if not b.is_game_over() and len(b.piece_map()) <= 7
    )
    min_piece_count = min(len(b.piece_map()) for b in boards)
    tb_hits = 0
    tb_misses = 0
    tb_errors = 0

    engine = chess.engine.SimpleEngine.popen_uci(sf_path)
    try:
        engine_name = engine.id.get("name")
        engine_author = engine.id.get("author")
        engine.configure({"Threads": threads, "Hash": hash_mb})

        # Pass 1: Uniform MultiPV=2 scan at depth 16 + uniform single-tree playedMove eval
        positions: List[Dict[str, Any]] = []
        tb_cache: Dict[int, Optional[Dict[str, Any]]] = {}
        tb_checked_indices: Set[int] = set()

        for idx, b in enumerate(boards):
            played_mv = moves[idx] if idx < len(moves) else None
            pos, tb_status = analyse_position(
                engine=engine,
                board=b,
                index=idx,
                depth=target_pass1,
                multipv=MPV_PASS1,
                time_limit_sec=PASS1_TIME_LIMIT_SEC,
                engine_name=engine_name,
                played_mv=played_mv,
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

            # v3.0 Fix: Evaluate EVERY non-best move inside the same Pass 1 tree (never leave playedMoveEvalMethod=None)
            if played_mv is not None and not pos.get("isTerminal") and pos.get("playedMoveEvalMethod") is None:
                attach_played_move_eval(
                    engine=engine,
                    board=b,
                    pos=pos,
                    played_mv=played_mv,
                    depth=target_pass1,
                    time_limit_sec=ROOT_TIME_LIMIT_PASS1,
                )

            pos["isBook"] = idx in book_pos_indices
            positions.append(pos)

        # Rank critical candidate moves and enforce MAX_CRITICAL_MOVES = 35
        candidate_scores: List[Tuple[float, int]] = []
        for i, mv in enumerate(moves):
            before = positions[i]
            after = positions[i + 1]
            is_white = boards[i].turn == chess.WHITE

            win_before = white_score_to_win_percent(before["score"], is_white)
            win_after = white_score_to_win_percent(after["score"], is_white)
            win_loss = max(0.0, win_before - win_after)

            best_cp = before.get("bestScoreCpWhite")
            after_cp = score_dict_to_cp_equiv(after["score"])
            cp_loss_mover = 0
            if best_cp is not None and after_cp is not None:
                raw_diff = (best_cp - after_cp) if is_white else (after_cp - best_cp)
                cp_loss_mover = max(0, raw_diff)

            best_uci = before.get("bestMove")
            played_uci = mv.uci()
            is_top = best_uci == played_uci
            cp_abs = abs(best_cp or 0)
            mate_threat = (
                before["score"].get("mate") is not None
                or after["score"].get("mate") is not None
            )
            sac = is_sacrifice_candidate(boards[i], mv)
            non_best_sharp = (not is_top) and (cp_abs <= 700)
            sharp_top = is_top and (80 <= cp_abs <= 650)

            if (
                win_loss >= 2.5
                or cp_loss_mover >= 60
                or mate_threat
                or sac
                or non_best_sharp
                or sharp_top
            ):
                priority = (
                    (1000.0 if mate_threat else 0.0)
                    + (500.0 if sac else 0.0)
                    + win_loss * 12.0
                    + min(1000, cp_loss_mover) * 0.1
                )
                candidate_scores.append((priority, i))

        candidate_scores.sort(key=lambda item: (-item[0], item[1]))
        selected_critical_moves = {i for _, i in candidate_scores[:MAX_CRITICAL_MOVES]}

        critical_pos_indices = set()
        for i in selected_critical_moves:
            critical_pos_indices.add(i)
            critical_pos_indices.add(i + 1)

        # Pass 2: Symmetric MultiPV=3 deepening on selected critical pairs + root_moves at Pass 2 depth
        for idx in sorted(critical_pos_indices):
            if boards[idx].is_game_over():
                continue
            played_mv = moves[idx] if idx < len(moves) else None
            deep_pos, _ = analyse_position(
                engine=engine,
                board=boards[idx],
                index=idx,
                depth=target_pass2,
                multipv=MPV_PASS2,
                time_limit_sec=PASS2_TIME_LIMIT_SEC,
                engine_name=engine_name,
                played_mv=played_mv,
                cached_tb=tb_cache.get(idx),
                tb_checked=idx in tb_checked_indices,
            )
            if played_mv is not None and not deep_pos.get("isTerminal") and deep_pos.get("playedMoveEvalMethod") is None:
                attach_played_move_eval(
                    engine=engine,
                    board=boards[idx],
                    pos=deep_pos,
                    played_mv=played_mv,
                    depth=target_pass2,
                    time_limit_sec=ROOT_TIME_LIMIT_PASS2,
                )
            deep_pos["isBook"] = idx in book_pos_indices
            positions[idx] = deep_pos

        # Threat checks, materialTrace with reply PV, and deterministic lichess-puzzler tactics
        threat_checks = 0
        tactics_summary: Dict[str, Dict[str, int]] = {"white": {}, "black": {}}

        for i, mv in enumerate(moves):
            before_pos = positions[i]
            if before_pos.get("isTerminal"):
                continue
            after_pos = positions[i + 1]
            reply_pv = after_pos.get("pv") or []
            reply_uci = reply_pv[0] if reply_pv else after_pos.get("bestMove")
            recap_uci = reply_pv[1] if len(reply_pv) > 1 else None
            before_pos["materialTrace"] = compute_material_trace(
                boards[i], mv, reply_uci=reply_uci, recapture_uci=recap_uci
            )

            is_white = boards[i].turn == chess.WHITE
            best_cp = before_pos.get("bestScoreCpWhite")
            after_cp = after_pos.get("bestScoreCpWhite")
            cp_drop = 0
            if best_cp is not None and after_cp is not None:
                cp_drop = max(0, (best_cp - after_cp) if is_white else (after_cp - best_cp))

            is_crit_move = i in selected_critical_moves or cp_drop >= 60
            if is_crit_move and not boards[i + 1].is_game_over():
                if reply_uci:
                    before_pos["threatMoveUci"] = reply_uci
                    before_pos["threatRefutationPv"] = reply_pv[:6]
                    before_pos["threatCpWhite"] = after_cp
                    threat_checks += 1
                else:
                    th = evaluate_threat_on_board(engine, boards[i + 1], min(target_pass2, 16))
                    if th is not None:
                        t_uci, t_pv, t_cp = th
                        before_pos["threatMoveUci"] = t_uci
                        before_pos["threatRefutationPv"] = t_pv
                        before_pos["threatCpWhite"] = t_cp
                        if t_uci:
                            threat_checks += 1

            # Deterministic tactics extraction (for non-book critical, best, or error moves)
            in_book_move = (i + 1) in book_pos_indices
            if not in_book_move and (is_crit_move or mv.uci() == before_pos.get("bestMove") or before_pos.get("playedMoveEvalMethod") == "checkmate"):
                m_tags, ref_tags, eg_type = detect_move_and_refutation_tactics(
                    board_before=boards[i],
                    played_mv=mv,
                    pos_before=before_pos,
                    pos_after=after_pos,
                    is_critical_or_error=is_crit_move,
                )
                before_pos["moveTactics"] = m_tags
                before_pos["refutationTactics"] = ref_tags
                before_pos["endgameType"] = eg_type
                color_key = "white" if is_white else "black"
                for tid in m_tags + ref_tags:
                    tactics_summary[color_key][tid] = tactics_summary[color_key].get(tid, 0) + 1
            else:
                before_pos["endgameType"] = classify_endgame_type(boards[i])

        root_move_checks = sum(
            1 for p in positions if p.get("playedMoveEvalMethod") == "root_moves"
        )

        if eligible_tb_positions == 0:
            tb_reason_ar = f"أقل عدد قطع في المباراة ({min_piece_count}) أكبر من حد 7 قطع"
        elif tb_hits > 0:
            tb_reason_ar = (
                f"تم جلب {tb_hits} من {eligible_tb_positions} وضعية مؤهلة (≤7 قطع) من جدول النهايات"
            )
        else:
            tb_reason_ar = (
                f"لم تتوفر بيانات جدول النهايات لـ {eligible_tb_positions} وضعية مؤهلة "
                f"(فشل/مهلة: {tb_errors})"
            )

        tablebase_stats = {
            "eligiblePositions": eligible_tb_positions,
            "hits": tb_hits,
            "misses": tb_misses,
            "errors": tb_errors,
            "minPieceCountInGame": min_piece_count,
            "reasonAr": tb_reason_ar,
        }

        now_ms = int(time.time() * 1000)
        duration_ms = int((time.perf_counter() - run_start) * 1000)

        return {
            "schemaVersion": SCHEMA_VERSION,
            "jobId": job_id,
            "depth": target_pass2 if critical_pos_indices else target_pass1,
            "baseDepth": target_pass1,
            "deepDepth": target_pass2,
            "pass1Depth": target_pass1,
            "pass2Depth": target_pass2,
            "multiPVPass1": MPV_PASS1,
            "multiPVPass2": MPV_PASS2,
            "criticalCount": len(critical_pos_indices),
            "tablebaseLookups": tb_hits,
            "rootMoveChecks": root_move_checks,
            "threatChecks": threat_checks,
            "opening": opening_meta,
            "tacticsSummary": tactics_summary,
            "createdAt": now_ms,
            "engineMeta": {
                "schemaVersion": SCHEMA_VERSION,
                "provider": PROVIDER_ID,
                "engineName": engine_name,
                "engineAuthor": engine_author,
                "enginePathOrUrl": sf_path,
                "architecture": arch,
                "machine": arch,
                "threads": threads,
                "hashMB": hash_mb,
                "pass1Depth": target_pass1,
                "pass2Depth": target_pass2,
                "multiPVPass1": MPV_PASS1,
                "multiPVPass2": MPV_PASS2,
                "targetDepth": target_pass2,
                "multiPVRequested": MPV_PASS2,
                "tablebaseLookups": tb_hits,
                "tablebaseStats": tablebase_stats,
                "rootMoveChecks": root_move_checks,
                "threatChecks": threat_checks,
                "jobId": job_id,
                "runId": os.environ.get("GITHUB_RUN_ID") or None,
                "commitSha": os.environ.get("GITHUB_SHA") or None,
                "analyzedAt": now_ms,
                "durationMs": duration_ms,
            },
            "positions": positions,
        }
    finally:
        engine.quit()


def main() -> None:
    job_id = os.environ.get("JOB_ID", "").strip()
    if not job_id:
        raise SystemExit("Error: JOB_ID environment variable is required")

    pgn_text = os.environ.get("PGN_INPUT", "").strip()
    if not pgn_text:
        raise SystemExit("Error: PGN_INPUT environment variable is empty")

    raw_depth = os.environ.get("DEPTH", str(PASS2_DEFAULT_DEPTH)).strip()
    try:
        parsed_depth = int(raw_depth) if raw_depth else PASS2_DEFAULT_DEPTH
    except ValueError:
        parsed_depth = PASS2_DEFAULT_DEPTH

    deep_depth = max(PASS2_DEFAULT_DEPTH, min(22, parsed_depth))
    result = run_analysis(
        pgn_text=pgn_text,
        deep_depth=deep_depth,
        base_depth=PASS1_DEPTH,
        job_id=job_id,
    )

    output_path = Path(f"results/{job_id}.json")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_text = json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False)
    output_path.write_text(output_text, encoding="utf-8")
    print(
        f"Saved schema {SCHEMA_VERSION} analysis for {job_id} to {output_path} "
        f"({len(result['positions'])} positions, engine={result['engineMeta']['engineName']})"
    )


if __name__ == "__main__":
    main()
