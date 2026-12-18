#!/usr/bin/env python3
"""
Adaptive 2-stage symmetric Stockfish PGN analyzer for GitHub Actions background execution (Schema 2.2).
Pass 1: All non-terminal positions at depth 16 with MultiPV=2 (with per-step time limit).
Pass 2: Up to 35 critical move pairs deepened symmetrically to depth 20-22 with MultiPV=3,
plus root_moves=[played_move] evaluation, threat refutation trace, materialTrace, and <=7-piece tablebase lookup.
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
from typing import Any, Dict, List, Optional, Tuple

import chess
import chess.engine
import chess.pgn

SCHEMA_VERSION = "2.2"
PROVIDER_ID = "github-actions"
PASS1_DEPTH = 16
MPV_PASS1 = 2
PASS2_DEFAULT_DEPTH = 20
MPV_PASS2 = 3
HASH_MB = 512
MAX_CRITICAL_MOVES = 35

PASS1_TIME_LIMIT_SEC = 1.5
PASS2_TIME_LIMIT_SEC = 3.5
ROOT_MOVE_TIME_LIMIT_SEC = 2.0
THREAT_TIME_LIMIT_SEC = 1.5
TABLEBASE_TIMEOUT_SEC = 2.0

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

    # Simulate opponent reply (either PV[0] or lowest-value attacker recapture)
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


def lookup_tablebase(board: chess.Board) -> Optional[Dict[str, Any]]:
    if board.is_game_over() or len(board.piece_map()) > 7:
        return None
    fen_encoded = urllib.parse.quote(board.fen(), safe="")
    url = f"https://tablebase.lichess.ovh/standard?fen={fen_encoded}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "chess-analyzer-actions/2.2", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=TABLEBASE_TIMEOUT_SEC) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None

    if not isinstance(data, dict) or not data.get("category"):
        return None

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
    }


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

    # Strict 2.2 terminal isolation: source=local-terminal, depth=0, mateWhite=None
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
) -> Tuple[Dict[str, Any], bool]:
    played_uci = played_mv.uci() if played_mv is not None else None
    terminal = evaluate_terminal(board, index, played_uci)
    if terminal is not None:
        return terminal, False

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

    tb_queried = False
    tb_data = cached_tb
    if tb_data is None and len(board.piece_map()) <= 7:
        tb_data = lookup_tablebase(board)
        tb_queried = tb_data is not None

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
    return pos, tb_queried


def evaluate_played_root_move(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    played_mv: chess.Move,
    depth: int,
) -> Optional[Tuple[Optional[int], Optional[int], List[str]]]:
    if board.is_game_over() or played_mv not in board.legal_moves:
        return None
    try:
        info = engine.analyse(
            board,
            chess.engine.Limit(depth=depth, time=ROOT_MOVE_TIME_LIMIT_SEC),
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

    sf_path = find_stockfish()
    threads = max(2, os.cpu_count() or 2)
    hash_mb = HASH_MB
    arch = platform.machine() or "unknown"
    target_pass2 = max(PASS2_DEFAULT_DEPTH, min(22, deep_depth))
    target_pass1 = max(14, min(18, base_depth))

    engine = chess.engine.SimpleEngine.popen_uci(sf_path)
    try:
        engine_name = engine.id.get("name")
        engine_author = engine.id.get("author")
        engine.configure({"Threads": threads, "Hash": hash_mb})

        # Pass 1: Uniform MultiPV=2 scan at depth 16 for all positions
        positions: List[Dict[str, Any]] = []
        tablebase_lookups = 0
        tb_cache: Dict[int, Optional[Dict[str, Any]]] = {}

        for idx, b in enumerate(boards):
            played_mv = moves[idx] if idx < len(moves) else None
            pos, queried_tb = analyse_position(
                engine=engine,
                board=b,
                index=idx,
                depth=target_pass1,
                multipv=MPV_PASS1,
                time_limit_sec=PASS1_TIME_LIMIT_SEC,
                engine_name=engine_name,
                played_mv=played_mv,
            )
            if queried_tb:
                tablebase_lookups += 1
            tb_cache[idx] = pos.get("tablebase")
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

        # Pass 2: Symmetric MultiPV=3 deepening on selected critical pairs + root_moves
        root_move_checks = 0
        for idx in sorted(critical_pos_indices):
            if boards[idx].is_game_over():
                continue
            played_mv = moves[idx] if idx < len(moves) else None
            played_uci = played_mv.uci() if played_mv is not None else None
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
            )

            # Single-tree root_moves=[played_move] whenever playedMove is not already covered in MultiPV 1..3
            if (
                played_mv is not None
                and played_uci
                and played_uci != deep_pos.get("bestMove")
                and deep_pos.get("playedMoveEvalMethod") is None
            ):
                root_res = evaluate_played_root_move(engine, boards[idx], played_mv, target_pass2)
                if root_res is not None:
                    root_cp, root_mate, root_pv = root_res
                    deep_pos["playedMoveScoreCpWhite"] = root_cp
                    deep_pos["playedMoveMateWhite"] = root_mate
                    deep_pos["playedMovePv"] = root_pv
                    deep_pos["playedMoveEvalMethod"] = "root_moves"
                    root_move_checks += 1

            positions[idx] = deep_pos

        # Populate threatMoveUci, threatRefutationPv, threatCpWhite and refine materialTrace with reply PV
        threat_checks = 0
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

            if (i in selected_critical_moves or cp_drop >= 60) and not boards[i + 1].is_game_over():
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
            "tablebaseLookups": tablebase_lookups,
            "rootMoveChecks": root_move_checks,
            "threatChecks": threat_checks,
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
                "tablebaseLookups": tablebase_lookups,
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
