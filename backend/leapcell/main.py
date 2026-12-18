import io
import math
import os
import platform
import shutil
import time
from typing import Any, Dict, List, Optional

import chess
import chess.engine
import chess.pgn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

SCHEMA_VERSION = "2.1"
PROVIDER_ID = "leapcell"
PASS1_DEPTH = 14
PASS1_MULTIPV = 2
PASS2_MULTIPV = 3
_CACHED_ENGINE_IDENTITY: Optional[Dict[str, Optional[str]]] = None


def find_stockfish_binary() -> str:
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
    raise RuntimeError("Stockfish binary not found on host.")


def get_cached_engine_identity(sf_path: str) -> Dict[str, Optional[str]]:
    global _CACHED_ENGINE_IDENTITY
    if _CACHED_ENGINE_IDENTITY is not None:
        return _CACHED_ENGINE_IDENTITY
    engine = chess.engine.SimpleEngine.popen_uci(sf_path)
    try:
        _CACHED_ENGINE_IDENTITY = {
            "name": engine.id.get("name"),
            "author": engine.id.get("author"),
        }
        return _CACHED_ENGINE_IDENTITY
    finally:
        engine.quit()


def clamp(lo: float, hi: float, val: float) -> float:
    return max(lo, min(hi, val))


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


def evaluate_terminal_position(
    board: chess.Board,
    index: int,
    engine_name: Optional[str],
    played_move_uci: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    if not board.is_game_over():
        return None
    if board.is_checkmate():
        cp = -10000 if board.turn == chess.WHITE else 10000
        mate = 0
        win_w = 100.0 if cp > 0 else 0.0
        raw_score: int = mate
        raw_type = "mate"
    else:
        cp = 0
        mate = None
        win_w = 50.0
        raw_score = 0
        raw_type = "cp"

    score = {"cp": cp, "mate": mate}
    return {
        "index": index,
        "fen": board.fen(),
        "schemaVersion": SCHEMA_VERSION,
        "rawScore": raw_score,
        "rawScoreType": raw_type,
        "rawPerspective": "white",
        "cpWhite": cp,
        "mateWhite": mate,
        "winPercentWhite": round(win_w, 2),
        "bestScoreCpWhite": cp,
        "secondBestScoreCpWhite": None,
        "thirdBestScoreCpWhite": None,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": None,
        "bestMove": None,
        "pv": [],
        "pv2": [],
        "pv3": [],
        "depth": 99,
        "seldepth": None,
        "nodes": None,
        "nps": None,
        "timeMs": 0,
        "multiPV": 1,
        "source": PROVIDER_ID,
        "engineName": engine_name,
        "cp": cp,
        "eval": round(cp / 100.0, 2) if cp is not None else None,
        "mate": mate,
        "winPercent": round(win_w, 2),
        "score": score,
        "lines": [],
        "bestMoveUci": None,
    }


def analyse_position_with_engine(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    index: int,
    depth: int,
    multipv: int,
    engine_name: Optional[str],
    played_move_uci: Optional[str] = None,
) -> Dict[str, Any]:
    terminal = evaluate_terminal_position(board, index, engine_name, played_move_uci)
    if terminal is not None:
        return terminal

    t0 = time.perf_counter()
    infos = engine.analyse(board, chess.engine.Limit(depth=depth), multipv=multipv)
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
        moves_uci = [m.uci() for m in pv_moves[:6]]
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
                "movesUci": moves_uci,
            }
        )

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
    third_cp_equiv = score_dict_to_cp_equiv(pv3["score"]) if pv3 else None
    win_w = round(white_score_to_win_percent(pv1_score, True), 2) if (cp_w is not None or mate_w is not None) else None

    raw_score: Optional[int] = mate_w if mate_w is not None else cp_w
    raw_type: Optional[str] = "mate" if mate_w is not None else ("cp" if cp_w is not None else None)

    played_score_cp_w: Optional[int] = None
    if played_move_uci:
        if played_move_uci == best_move:
            played_score_cp_w = best_cp_equiv
        elif pv2 and pv2["movesUci"] and played_move_uci == pv2["movesUci"][0]:
            played_score_cp_w = second_cp_equiv
        elif pv3 and pv3["movesUci"] and played_move_uci == pv3["movesUci"][0]:
            played_score_cp_w = third_cp_equiv

    return {
        "index": index,
        "fen": board.fen(),
        "schemaVersion": SCHEMA_VERSION,
        "rawScore": raw_score,
        "rawScoreType": raw_type,
        "rawPerspective": "white",
        "cpWhite": cp_w,
        "mateWhite": mate_w,
        "winPercentWhite": win_w,
        "bestScoreCpWhite": best_cp_equiv,
        "secondBestScoreCpWhite": second_cp_equiv,
        "thirdBestScoreCpWhite": third_cp_equiv,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": played_score_cp_w,
        "bestMove": best_move,
        "pv": pv1["movesUci"] if pv1 else [],
        "pv2": pv2["movesUci"] if pv2 else [],
        "pv3": pv3["movesUci"] if pv3 else [],
        "depth": pv1["depth"] if pv1 else depth,
        "seldepth": seldepth_val,
        "nodes": nodes_val,
        "nps": nps_val,
        "timeMs": elapsed_ms,
        "multiPV": max(1, len(lines)),
        "source": PROVIDER_ID,
        "engineName": engine_name,
        "cp": cp_w,
        "eval": round(cp_w / 100.0, 2) if cp_w is not None else None,
        "mate": mate_w,
        "winPercent": win_w,
        "score": pv1_score,
        "lines": lines,
        "bestMoveUci": best_move,
    }


def evaluate_played_root_move(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    played_mv: chess.Move,
    depth: int,
) -> Optional[int]:
    if board.is_game_over() or played_mv not in board.legal_moves:
        return None
    try:
        info = engine.analyse(
            board,
            chess.engine.Limit(depth=depth),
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
        return score_dict_to_cp_equiv(score_to_white_dict(pov))
    except Exception:
        return None


def is_sacrifice_candidate(board_before: chess.Board, move: chess.Move) -> bool:
    piece_values = {
        chess.PAWN: 1,
        chess.KNIGHT: 3,
        chess.BISHOP: 3,
        chess.ROOK: 5,
        chess.QUEEN: 9,
        chess.KING: 0,
    }
    moved_piece = board_before.piece_at(move.from_square)
    if not moved_piece:
        return False
    moved_val = piece_values.get(moved_piece.piece_type, 0)
    if moved_val < 3:
        return False

    captured = board_before.piece_at(move.to_square)
    captured_val = piece_values.get(captured.piece_type, 0) if captured else 0

    after = board_before.copy()
    after.push(move)
    attackers = after.attackers(after.turn, move.to_square)
    return bool(attackers and moved_val - captured_val >= 2)


class AnalyzeRequest(BaseModel):
    pgn: str
    initial_fen: Optional[str] = None
    base_depth: int = Field(default=PASS1_DEPTH, ge=8, le=18)
    deep_depth: int = Field(default=18, ge=18, le=20)


app = FastAPI(title="Chess Analyzer Leapcell Engine", version="2.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> Dict[str, Any]:
    try:
        sf_path = find_stockfish_binary()
        ident = get_cached_engine_identity(sf_path)
        return {
            "status": "ok",
            "schemaVersion": SCHEMA_VERSION,
            "engine": "stockfish",
            "engineName": ident.get("name"),
            "engineAuthor": ident.get("author"),
            "path": sf_path,
            "architecture": platform.machine() or "unknown",
            "threads": max(2, os.cpu_count() or 2),
            "hashMB": 256,
        }
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/analyze")
def analyze_game(req: AnalyzeRequest) -> Dict[str, Any]:
    run_start = time.perf_counter()
    if not req.pgn or not req.pgn.strip():
        raise HTTPException(status_code=400, detail="PGN is required")

    game = chess.pgn.read_game(io.StringIO(req.pgn))
    if game is None:
        raise HTTPException(status_code=400, detail="Invalid PGN payload")

    board = game.board()
    if req.initial_fen:
        board.set_fen(req.initial_fen)

    moves = list(game.mainline_moves())
    if len(moves) == 0:
        raise HTTPException(status_code=400, detail="PGN contains zero moves")

    boards: List[chess.Board] = [board.copy()]
    for mv in moves:
        board.push(mv)
        boards.append(board.copy())

    sf_path = find_stockfish_binary()
    threads = max(2, os.cpu_count() or 2)
    hash_mb = 256
    arch = platform.machine() or "unknown"
    target_pass1 = max(12, min(16, req.base_depth))
    target_pass2 = max(18, min(20, req.deep_depth))

    engine = chess.engine.SimpleEngine.popen_uci(sf_path)
    try:
        engine_name = engine.id.get("name")
        engine_author = engine.id.get("author")
        engine.configure({"Threads": threads, "Hash": hash_mb})

        # Pass 1: Uniform scan at depth 14 with MultiPV=2
        positions: List[Dict[str, Any]] = [
            analyse_position_with_engine(
                engine,
                b,
                idx,
                target_pass1,
                multipv=PASS1_MULTIPV,
                engine_name=engine_name,
                played_move_uci=moves[idx].uci() if idx < len(moves) else None,
            )
            for idx, b in enumerate(boards)
        ]

        # Symmetric critical-pair detection
        critical_indices = set()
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
                critical_indices.add(i)
                critical_indices.add(i + 1)

        # Pass 2: Symmetric MultiPV=3 deepening + root_moves=[played_move] check
        root_move_evals_count = 0
        for idx in sorted(critical_indices):
            if boards[idx].is_game_over():
                continue
            played_uci = moves[idx].uci() if idx < len(moves) else None
            deep_pos = analyse_position_with_engine(
                engine,
                boards[idx],
                idx,
                target_pass2,
                multipv=PASS2_MULTIPV,
                engine_name=engine_name,
                played_move_uci=played_uci,
            )
            if idx < len(moves) and played_uci and played_uci != deep_pos.get("bestMove"):
                root_cp = evaluate_played_root_move(engine, boards[idx], moves[idx], target_pass2)
                if root_cp is not None:
                    deep_pos["playedMoveScoreCpWhite"] = root_cp
                    root_move_evals_count += 1
            positions[idx] = deep_pos

        now_ms = int(time.time() * 1000)
        duration_ms = int((time.perf_counter() - run_start) * 1000)

        return {
            "schemaVersion": SCHEMA_VERSION,
            "depth": target_pass2 if critical_indices else target_pass1,
            "baseDepth": target_pass1,
            "deepDepth": target_pass2,
            "pass1Depth": target_pass1,
            "pass2Depth": target_pass2,
            "multiPVPass1": PASS1_MULTIPV,
            "multiPVPass2": PASS2_MULTIPV,
            "criticalCount": len(critical_indices),
            "rootMoveEvalsCount": root_move_evals_count,
            "createdAt": now_ms,
            "engineMeta": {
                "schemaVersion": SCHEMA_VERSION,
                "provider": PROVIDER_ID,
                "engineName": engine_name,
                "engineAuthor": engine_author,
                "enginePathOrUrl": sf_path,
                "architecture": arch,
                "threads": threads,
                "hashMB": hash_mb,
                "pass1Depth": target_pass1,
                "pass2Depth": target_pass2,
                "multiPVPass1": PASS1_MULTIPV,
                "multiPVPass2": PASS2_MULTIPV,
                "targetDepth": target_pass2,
                "multiPVRequested": PASS2_MULTIPV,
                "jobId": None,
                "runId": os.environ.get("GITHUB_RUN_ID") or None,
                "commitSha": os.environ.get("GITHUB_SHA") or None,
                "analyzedAt": now_ms,
                "durationMs": duration_ms,
            },
            "positions": positions,
        }
    finally:
        engine.quit()
