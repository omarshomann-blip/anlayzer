import io
import json
import math
import os
import platform
import shutil
import time
import chess
import chess.engine
import chess.pgn

PIECE_VALUES = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}

SCHEMA_VERSION = "2.1"
PASS1_DEPTH = 14
MPV_PASS1 = 2
MPV_PASS2 = 3
HASH_MB = 256
PASS1_TIME_LIMIT = 6.0
PASS2_TIME_LIMIT = 10.0
ROOT_TIME_LIMIT = 8.0


def mate_to_cp(mate_val: int) -> int:
    if mate_val > 0:
        return 10000 - min(mate_val, 999)
    if mate_val < 0:
        return -10000 + min(abs(mate_val), 999)
    return 0


def cp_to_win_percent(cp: int) -> float:
    clamped = max(-10000, min(10000, cp))
    val = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * clamped)) - 1.0)
    return max(0.0, min(100.0, val))


def extract_score_fields(score_obj, turn: bool):
    score_white = score_obj.white()
    if score_white.is_mate():
        mate_val = score_white.mate()
        if mate_val is None or mate_val == 0:
            cp_val = -10000 if turn == chess.WHITE else 10000
            win_val = 0.0 if turn == chess.WHITE else 100.0
            return cp_val, None, cp_val, "cp", win_val
        cp_val = mate_to_cp(mate_val)
        win_val = 100.0 if mate_val > 0 else 0.0
        return cp_val, mate_val, mate_val, "mate", round(win_val, 2)

    cp_val = int(score_white.score() or 0)
    win_val = cp_to_win_percent(cp_val)
    return cp_val, None, cp_val, "cp", round(win_val, 2)


def is_sacrifice_candidate(board_before: chess.Board, move: chess.Move) -> bool:
    moved_piece = board_before.piece_at(move.from_square)
    if not moved_piece:
        return False
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0)
    if moved_val < 3:
        return False
    captured_piece = board_before.piece_at(move.to_square)
    captured_val = PIECE_VALUES.get(captured_piece.piece_type, 0) if captured_piece else 0
    board_after = board_before.copy(stack=False)
    board_after.push(move)
    attacked = board_after.is_attacked_by(not board_before.turn, move.to_square)
    return bool(attacked and moved_val > captured_val)


def build_terminal_position(board: chess.Board, idx: int, played_move_uci):
    if board.is_checkmate():
        cp_white = -10000 if board.turn == chess.WHITE else 10000
        win_white = 0.0 if board.turn == chess.WHITE else 100.0
    else:
        cp_white = 0
        win_white = 50.0

    return {
        "index": idx,
        "fen": board.fen(),
        "cpWhite": cp_white,
        "mateWhite": None,
        "rawScore": cp_white,
        "rawScoreType": "cp",
        "rawPerspective": "white",
        "winPercentWhite": win_white,
        "bestScoreCpWhite": cp_white,
        "secondBestScoreCpWhite": None,
        "thirdBestScoreCpWhite": None,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": None,
        "bestMove": None,
        "pv": [],
        "pv2": [],
        "pv3": [],
        "depth": 0,
        "seldepth": 0,
        "nodes": 0,
        "nps": 0,
        "timeMs": 0,
        "multiPV": 0,
        "source": "local-terminal",
        "engineName": "Terminal Position",
        "cp": cp_white,
        "eval": round(cp_white / 100.0, 2),
        "mate": None,
        "winPercent": win_white,
    }


def build_engine_position(
    info_list,
    board: chess.Board,
    idx: int,
    played_move_uci,
    engine_name: str,
    elapsed_ms: float,
    fallback_depth: int,
):
    best_info = info_list[0]
    cp1, mate1, raw_score, raw_type, win1 = extract_score_fields(best_info["score"], board.turn)

    cp2 = None
    pv2 = []
    if len(info_list) > 1 and "score" in info_list[1]:
        cp2, _, _, _, _ = extract_score_fields(info_list[1]["score"], board.turn)
        pv2 = [m.uci() for m in info_list[1].get("pv", [])[:6]]

    cp3 = None
    pv3 = []
    if len(info_list) > 2 and "score" in info_list[2]:
        cp3, _, _, _, _ = extract_score_fields(info_list[2]["score"], board.turn)
        pv3 = [m.uci() for m in info_list[2].get("pv", [])[:6]]

    pv1 = [m.uci() for m in best_info.get("pv", [])[:8]]
    best_move = pv1[0] if pv1 else None
    depth = int(best_info.get("depth", fallback_depth))
    seldepth = int(best_info["seldepth"]) if "seldepth" in best_info else None
    nodes = int(best_info["nodes"]) if "nodes" in best_info else None
    nps = int(best_info["nps"]) if "nps" in best_info else None
    reported_ms = int(round(best_info["time"] * 1000)) if "time" in best_info else 0
    time_ms = reported_ms if reported_ms > 0 else int(round(elapsed_ms))

    return {
        "index": idx,
        "fen": board.fen(),
        "cpWhite": cp1,
        "mateWhite": mate1,
        "rawScore": raw_score,
        "rawScoreType": raw_type,
        "rawPerspective": "white",
        "winPercentWhite": win1,
        "bestScoreCpWhite": cp1,
        "secondBestScoreCpWhite": cp2,
        "thirdBestScoreCpWhite": cp3,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": cp1 if (played_move_uci and played_move_uci == best_move) else None,
        "bestMove": best_move,
        "pv": pv1,
        "pv2": pv2,
        "pv3": pv3,
        "depth": depth,
        "seldepth": seldepth,
        "nodes": nodes,
        "nps": nps,
        "timeMs": time_ms,
        "multiPV": len(info_list),
        "source": "github-actions",
        "engineName": engine_name,
        "cp": cp1,
        "eval": round(cp1 / 100.0, 2),
        "mate": mate1,
        "winPercent": win1,
    }


def main():
    started_at = time.perf_counter()
    pgn_text = os.environ.get("PGN_INPUT", "")
    job_id = os.environ.get("JOB_ID", "test_job").strip() or "test_job"
    depth_raw = os.environ.get("DEPTH", "18").strip()
    target_depth = int(depth_raw) if depth_raw.isdigit() else 18
    pass2_depth = max(18, min(target_depth, 20))

    if not pgn_text.strip():
        raise ValueError("Empty PGN_INPUT")

    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if not game:
        raise ValueError("Invalid PGN")

    moves = list(game.mainline_moves())
    boards = [game.board()]
    for mv in moves:
        nxt = boards[-1].copy()
        nxt.push(mv)
        boards.append(nxt)

    engine_path = shutil.which("stockfish") or "/usr/games/stockfish"
    threads = max(1, os.cpu_count() or 2)
    positions = []
    deep_indices = set()
    root_checks_done = 0

    with chess.engine.SimpleEngine.popen_uci(engine_path) as engine:
        raw_engine_name = engine.id.get("name")
        engine_name = raw_engine_name if raw_engine_name else "غير مُصرّح به من المصدر"
        engine_author = engine.id.get("author")

        config = {}
        if "Threads" in engine.options:
            opt = engine.options["Threads"]
            if opt.min is not None and opt.max is not None:
                config["Threads"] = max(opt.min, min(opt.max, threads))
        if "Hash" in engine.options:
            opt = engine.options["Hash"]
            if opt.min is not None and opt.max is not None:
                config["Hash"] = max(opt.min, min(opt.max, HASH_MB))
        if config:
            engine.configure(config)

        applied_threads = config.get("Threads", threads)
        applied_hash = config.get("Hash", HASH_MB)
        print(
            f"Engine={engine_name} | Moves={len(moves)} | Threads={applied_threads} | Hash={applied_hash}MB | Pass1={PASS1_DEPTH}/MPV{MPV_PASS1} | Pass2={pass2_depth}/MPV{MPV_PASS2}",
            flush=True,
        )

        # المرحلة 1: مسح متكافئ لجميع الوضعيات بعمق 14 و MultiPV = 2
        t1 = time.perf_counter()
        for idx, board in enumerate(boards):
            played_uci = moves[idx].uci() if idx < len(moves) else None
            if board.is_game_over(claim_draw=False):
                positions.append(build_terminal_position(board, idx, played_uci))
                continue

            step_start = time.perf_counter()
            info_list = engine.analyse(
                board,
                chess.engine.Limit(depth=PASS1_DEPTH, time=PASS1_TIME_LIMIT),
                multipv=MPV_PASS1,
            )
            elapsed_ms = (time.perf_counter() - step_start) * 1000.0
            positions.append(
                build_engine_position(
                    info_list,
                    board,
                    idx,
                    played_uci,
                    engine_name,
                    elapsed_ms,
                    PASS1_DEPTH,
                )
            )
        print(f"Pass1 finished in {time.perf_counter() - t1:.1f}s", flush=True)

        # تحديد الوضعيات الحرجة لتعميق متناظر للطرفين قبل وبعد النقلة
        for idx in range(len(moves)):
            pos_before = positions[idx]
            pos_after = positions[idx + 1]
            if pos_before["source"] == "local-terminal":
                continue

            win_diff = abs(pos_before["winPercentWhite"] - pos_after["winPercentWhite"])
            cp_diff = abs(pos_before["cpWhite"] - pos_after["cpWhite"])
            mate_involved = (pos_before["mateWhite"] is not None) or (pos_after["mateWhite"] is not None)
            sac_candidate = is_sacrifice_candidate(boards[idx], moves[idx])
            played_uci = moves[idx].uci()
            is_non_best = pos_before["bestMove"] is not None and played_uci != pos_before["bestMove"]
            sharp_gap = (
                pos_before["secondBestScoreCpWhite"] is not None
                and pos_before["bestScoreCpWhite"] is not None
                and abs(pos_before["bestScoreCpWhite"] - pos_before["secondBestScoreCpWhite"]) >= 40
            )
            sharp_non_best = is_non_best and abs(pos_before["cpWhite"]) <= 250 and (cp_diff >= 35 or sharp_gap)

            if win_diff >= 2.5 or cp_diff >= 60 or mate_involved or sac_candidate or sharp_non_best:
                if boards[idx].legal_moves.count() > 1:
                    deep_indices.add(idx)
                if pos_after["source"] != "local-terminal" and boards[idx + 1].legal_moves.count() > 1:
                    deep_indices.add(idx + 1)

        # المرحلة 2: تعميق متناظر بعمق 18-20 و MultiPV = 3
        t2 = time.perf_counter()
        for idx in sorted(deep_indices):
            board = boards[idx]
            played_uci = moves[idx].uci() if idx < len(moves) else None
            step_start = time.perf_counter()
            info_list = engine.analyse(
                board,
                chess.engine.Limit(depth=pass2_depth, time=PASS2_TIME_LIMIT),
                multipv=MPV_PASS2,
            )
            elapsed_ms = (time.perf_counter() - step_start) * 1000.0
            positions[idx] = build_engine_position(
                info_list,
                board,
                idx,
                played_uci,
                engine_name,
                elapsed_ms,
                pass2_depth,
            )
        print(f"Pass2 ({len(deep_indices)} positions) finished in {time.perf_counter() - t2:.1f}s", flush=True)

        # فحص root_moves للنقلة الملعوبة داخل نفس شجرة البحث والعمق لإزالة أثر الأفق
        t3 = time.perf_counter()
        for idx in sorted(deep_indices):
            if idx >= len(moves):
                continue
            pos = positions[idx]
            if pos["source"] == "local-terminal":
                continue
            played_move = moves[idx]
            played_uci = played_move.uci()
            if pos["bestMove"] == played_uci:
                pos["playedMoveScoreCpWhite"] = pos["bestScoreCpWhite"]
                continue
            if boards[idx + 1].is_checkmate():
                pos["playedMoveScoreCpWhite"] = 10000 if boards[idx].turn == chess.WHITE else -10000
                continue
            if boards[idx].legal_moves.count() <= 1:
                pos["playedMoveScoreCpWhite"] = pos["bestScoreCpWhite"]
                continue

            search_depth = pos["depth"] if pos["depth"] >= PASS1_DEPTH else pass2_depth
            root_info = engine.analyse(
                boards[idx],
                chess.engine.Limit(depth=search_depth, time=ROOT_TIME_LIMIT),
                multipv=1,
                root_moves=[played_move],
            )
            if root_info and "score" in root_info[0]:
                cp_r, _, _, _, _ = extract_score_fields(root_info[0]["score"], boards[idx].turn)
                pos["playedMoveScoreCpWhite"] = cp_r
                root_checks_done += 1
        print(f"Root checks ({root_checks_done}) finished in {time.perf_counter() - t3:.1f}s", flush=True)

    total_ms = int(round((time.perf_counter() - started_at) * 1000))
    payload = {
        "schemaVersion": SCHEMA_VERSION,
        "jobId": job_id,
        "engineMeta": {
            "schemaVersion": SCHEMA_VERSION,
            "provider": "github-actions",
            "engineName": engine_name,
            "engineDeclared": bool(raw_engine_name),
            "engineAuthor": engine_author,
            "enginePathOrUrl": engine_path,
            "threads": applied_threads,
            "hashMB": applied_hash,
            "machine": platform.machine(),
            "targetDepth": pass2_depth,
            "pass1Depth": PASS1_DEPTH,
            "pass2Depth": pass2_depth,
            "multiPVPass1": MPV_PASS1,
            "multiPVPass2": MPV_PASS2,
            "multiPVRequested": MPV_PASS2,
            "deepenedPositions": len(deep_indices),
            "rootMoveChecks": root_checks_done,
            "jobId": job_id,
            "runId": os.environ.get("GITHUB_RUN_ID") or None,
            "commitSha": os.environ.get("GITHUB_SHA") or None,
            "analyzedAt": int(time.time() * 1000),
            "durationMs": total_ms,
        },
        "positions": positions,
    }

    os.makedirs("results", exist_ok=True)
    out_path = os.path.join("results", f"{job_id}.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2, allow_nan=False)
    print(f"Saved {out_path} in {total_ms / 1000:.1f}s", flush=True)


if __name__ == "__main__":
    main()
            
