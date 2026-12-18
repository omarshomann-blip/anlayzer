import io
import json
import math
import os
import platform
import shutil
import time
import urllib.parse
import urllib.request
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

SCHEMA_VERSION = "2.2"
PASS1_DEPTH = 16
PASS2_DEFAULT_DEPTH = 20
MPV_PASS1 = 2
MPV_PASS2 = 3
HASH_MB = 512
PASS1_TIME_LIMIT = 3.5
PASS2_TIME_LIMIT = 6.5
ROOT_TIME_LIMIT = 4.0
THREAT_DEPTH = 10
THREAT_TIME_LIMIT = 0.45
MAX_CRITICAL_MOVES = 35


def clamp_cp(cp: int, limit: int = 1000) -> int:
    return max(-limit, min(limit, int(cp)))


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
            return cp_val, None, cp_val, "cp", round(win_val, 2)
        cp_val = mate_to_cp(mate_val)
        win_val = 100.0 if mate_val > 0 else 0.0
        return cp_val, mate_val, mate_val, "mate", round(win_val, 2)

    cp_val = int(score_white.score() or 0)
    win_val = cp_to_win_percent(cp_val)
    return cp_val, None, cp_val, "cp", round(win_val, 2)


def material_diff_for_color(board: chess.Board, color: bool) -> int:
    total = 0
    for piece in board.piece_map().values():
        val = PIECE_VALUES.get(piece.piece_type, 0)
        total += val if piece.color == color else -val
    return total


def compute_material_trace(board_before: chess.Board, played_move: chess.Move, played_pv: list):
    mover = board_before.turn
    before_diff = material_diff_for_color(board_before, mover)
    temp = board_before.copy(stack=False)
    temp.push(played_move)
    after_move_diff = material_diff_for_color(temp, mover)
    after_reply_diff = after_move_diff
    after_pv2_diff = after_move_diff

    start_idx = 1 if (played_pv and played_pv[0] == played_move.uci()) else 0
    if len(played_pv) > start_idx:
        try:
            rep = chess.Move.from_uci(played_pv[start_idx])
            if rep in temp.legal_moves:
                temp.push(rep)
                after_reply_diff = material_diff_for_color(temp, mover)
                if len(played_pv) > start_idx + 1:
                    follow = chess.Move.from_uci(played_pv[start_idx + 1])
                    if follow in temp.legal_moves:
                        temp.push(follow)
                        after_pv2_diff = material_diff_for_color(temp, mover)
        except Exception:
            pass

    moved_piece = board_before.piece_at(played_move.from_square)
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0) if moved_piece else 0
    temp_after = board_before.copy(stack=False)
    temp_after.push(played_move)
    left_attacked = temp_after.is_attacked_by(not mover, played_move.to_square)
    net_loss_reply = after_reply_diff - before_diff
    net_loss_pv2 = after_pv2_diff - before_diff
    is_real_sac = bool(moved_val >= 3 and (net_loss_reply <= -2 or (left_attacked and net_loss_pv2 <= -2)))

    return {
        "materialBeforeDiffMover": before_diff,
        "materialAfterMoveDiffMover": after_move_diff,
        "materialAfterReplyDiffMover": after_reply_diff,
        "materialAfterPv2DiffMover": after_pv2_diff,
        "netLossAfterReply": net_loss_reply,
        "netLossAfterPv2": net_loss_pv2,
        "movedPieceAttacked": bool(left_attacked),
        "isRealSacrificeCandidate": is_real_sac,
    }


def fetch_tablebase(board: chess.Board, cache: dict):
    if len(board.piece_map()) > 7 or board.is_game_over(claim_draw=False):
        return None
    key = " ".join(board.fen().split(" ")[:4])
    if key in cache:
        return cache[key]
    url = "https://tablebase.lichess.ovh/standard?fen=" + urllib.parse.quote(board.fen(), safe="")
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "chess-analyzer-actions/2.2"})
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            if resp.status != 200:
                cache[key] = None
                return None
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        cache[key] = None
        return None

    cat = data.get("category", "unknown")
    dtm = data.get("dtm")
    dtz = data.get("dtz")
    flip = {
        "win": "loss",
        "loss": "win",
        "cursed-win": "blessed-loss",
        "blessed-loss": "cursed-win",
        "maybe-win": "maybe-loss",
        "maybe-loss": "maybe-win",
        "draw": "draw",
        "unknown": "unknown",
    }
    cat_white = cat if board.turn == chess.WHITE else flip.get(cat, "unknown")
    dtm_white = (dtm if board.turn == chess.WHITE else -dtm) if isinstance(dtm, int) else None
    moves_list = data.get("moves") or []
    res = {
        "category": cat,
        "categoryWhite": cat_white,
        "dtm": dtm,
        "dtmWhite": dtm_white,
        "dtz": dtz,
        "bestMove": moves_list[0].get("uci") if moves_list else None,
    }
    cache[key] = res
    return res


def terminal_type_of(board: chess.Board) -> str:
    if board.is_checkmate():
        return "checkmate"
    if board.is_stalemate():
        return "stalemate"
    if board.is_insufficient_material():
        return "insufficient_material"
    if board.is_seventyfive_moves():
        return "seventyfive_moves"
    if board.is_fivefold_repetition():
        return "fivefold_repetition"
    return "draw"


def build_terminal_position(board: chess.Board, idx: int):
    t_type = terminal_type_of(board)
    is_mate = t_type == "checkmate"
    if is_mate:
        cp_white = -10000 if board.turn == chess.WHITE else 10000
        win_white = 0.0 if board.turn == chess.WHITE else 100.0
    else:
        cp_white = 0
        win_white = 50.0

    return {
        "index": idx,
        "fen": board.fen(),
        "isTerminal": True,
        "terminalType": t_type,
        "legalMovesCount": board.legal_moves.count(),
        "cpWhite": cp_white,
        "cpWhiteClamped": clamp_cp(cp_white),
        "mateWhite": None,
        "rawScore": cp_white,
        "rawScoreType": "cp",
        "rawPerspective": "white",
        "winPercentWhite": win_white,
        "bestScoreCpWhite": cp_white,
        "secondBestScoreCpWhite": None,
        "secondBestMateWhite": None,
        "thirdBestScoreCpWhite": None,
        "thirdBestMateWhite": None,
        "playedMoveUci": None,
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
    tablebase_info,
):
    best_info = info_list[0]
    cp1, mate1, raw_score, raw_type, win1 = extract_score_fields(best_info["score"], board.turn)

    cp2, mate2, pv2 = None, None, []
    if len(info_list) > 1 and "score" in info_list[1]:
        cp2, mate2, _, _, _ = extract_score_fields(info_list[1]["score"], board.turn)
        pv2 = [m.uci() for m in info_list[1].get("pv", [])[:6]]

    cp3, mate3, pv3 = None, None, []
    if len(info_list) > 2 and "score" in info_list[2]:
        cp3, mate3, _, _, _ = extract_score_fields(info_list[2]["score"], board.turn)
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
        "isTerminal": False,
        "terminalType": None,
        "legalMovesCount": board.legal_moves.count(),
        "cpWhite": cp1,
        "cpWhiteClamped": clamp_cp(cp1),
        "mateWhite": mate1,
        "rawScore": raw_score,
        "rawScoreType": raw_type,
        "rawPerspective": "white",
        "winPercentWhite": win1,
        "bestScoreCpWhite": cp1,
        "secondBestScoreCpWhite": cp2,
        "secondBestMateWhite": mate2,
        "thirdBestScoreCpWhite": cp3,
        "thirdBestMateWhite": mate3,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": None,
        "playedMoveMateWhite": None,
        "playedMovePv": [],
        "playedMoveEvalMethod": None,
        "materialTrace": None,
        "tablebase": tablebase_info,
        "threatMoveUci": None,
        "threatRefutationPv": [],
        "threatCpWhite": None,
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


def attach_played_move_eval(engine, pos: dict, board: chess.Board, next_board: chess.Board, played_move: chess.Move):
    played_uci = played_move.uci()
    if pos["bestMove"] == played_uci:
        pos["playedMoveScoreCpWhite"] = pos["bestScoreCpWhite"]
        pos["playedMoveMateWhite"] = pos["mateWhite"]
        pos["playedMovePv"] = pos["pv"]
        pos["playedMoveEvalMethod"] = "best_move"
        pos["materialTrace"] = compute_material_trace(board, played_move, pos["pv"])
        return 0

    if next_board.is_checkmate():
        cp_m = 10000 if board.turn == chess.WHITE else -10000
        pos["playedMoveScoreCpWhite"] = cp_m
        pos["playedMoveMateWhite"] = 1 if board.turn == chess.WHITE else -1
        pos["playedMovePv"] = [played_uci]
        pos["playedMoveEvalMethod"] = "checkmate"
        pos["materialTrace"] = compute_material_trace(board, played_move, [played_uci])
        return 0

    if next_board.is_game_over(claim_draw=False):
        pos["playedMoveScoreCpWhite"] = 0
        pos["playedMoveMateWhite"] = None
        pos["playedMovePv"] = [played_uci]
        pos["playedMoveEvalMethod"] = "terminal_draw"
        pos["materialTrace"] = compute_material_trace(board, played_move, [played_uci])
        return 0

    if pos["legalMovesCount"] <= 1:
        pos["playedMoveScoreCpWhite"] = pos["bestScoreCpWhite"]
        pos["playedMoveMateWhite"] = pos["mateWhite"]
        pos["playedMovePv"] = pos["pv"]
        pos["playedMoveEvalMethod"] = "forced"
        pos["materialTrace"] = compute_material_trace(board, played_move, pos["pv"])
        return 0

    if pos["pv2"] and pos["pv2"][0] == played_uci and pos["secondBestScoreCpWhite"] is not None:
        pos["playedMoveScoreCpWhite"] = pos["secondBestScoreCpWhite"]
        pos["playedMoveMateWhite"] = pos["secondBestMateWhite"]
        pos["playedMovePv"] = pos["pv2"]
        pos["playedMoveEvalMethod"] = "multipv2"
        pos["materialTrace"] = compute_material_trace(board, played_move, pos["pv2"])
        return 0

    if pos["pv3"] and pos["pv3"][0] == played_uci and pos["thirdBestScoreCpWhite"] is not None:
        pos["playedMoveScoreCpWhite"] = pos["thirdBestScoreCpWhite"]
        pos["playedMoveMateWhite"] = pos["thirdBestMateWhite"]
        pos["playedMovePv"] = pos["pv3"]
        pos["playedMoveEvalMethod"] = "multipv3"
        pos["materialTrace"] = compute_material_trace(board, played_move, pos["pv3"])
        return 0

    search_depth = pos["depth"] if pos["depth"] >= PASS1_DEPTH else PASS1_DEPTH
    root_info = engine.analyse(
        board,
        chess.engine.Limit(depth=search_depth, time=ROOT_TIME_LIMIT),
        multipv=1,
        root_moves=[played_move],
    )
    if root_info and "score" in root_info[0]:
        cp_r, mate_r, _, _, _ = extract_score_fields(root_info[0]["score"], board.turn)
        pv_r = [m.uci() for m in root_info[0].get("pv", [])[:6]]
        pos["playedMoveScoreCpWhite"] = cp_r
        pos["playedMoveMateWhite"] = mate_r
        pos["playedMovePv"] = pv_r
        pos["playedMoveEvalMethod"] = "root_moves"
        pos["materialTrace"] = compute_material_trace(board, played_move, pv_r)
        return 1
    return 0


def attach_null_move_threat(engine, pos: dict, board: chess.Board) -> int:
    if board.is_check() or board.is_game_over(claim_draw=False):
        return 0
    try:
        null_b = board.copy(stack=False)
        null_b.push(chess.Move.null())
        if not null_b.is_valid() or null_b.is_game_over(claim_draw=False):
            return 0
        t_info = engine.analyse(
            null_b,
            chess.engine.Limit(depth=THREAT_DEPTH, time=THREAT_TIME_LIMIT),
            multipv=1,
        )
        if t_info and "score" in t_info[0]:
            t_cp, _, _, _, _ = extract_score_fields(t_info[0]["score"], null_b.turn)
            t_pv = [m.uci() for m in t_info[0].get("pv", [])[:4]]
            pos["threatMoveUci"] = t_pv[0] if t_pv else None
            pos["threatRefutationPv"] = t_pv
            pos["threatCpWhite"] = t_cp
            return 1
    except Exception:
        return 0
    return 0


def main():
    started_at = time.perf_counter()
    pgn_text = os.environ.get("PGN_INPUT", "")
    job_id = os.environ.get("JOB_ID", "test_job").strip() or "test_job"
    depth_raw = os.environ.get("DEPTH", str(PASS2_DEFAULT_DEPTH)).strip()
    target_depth = int(depth_raw) if depth_raw.isdigit() else PASS2_DEFAULT_DEPTH
    pass2_depth = max(PASS2_DEFAULT_DEPTH, min(target_depth, 22))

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
    tb_cache = {}
    tb_hits = 0
    root_checks_done = 0
    threat_checks_done = 0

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

        # المرحلة 1: مسح بعمق 16 و MultiPV=2 ومطابقة فورية داخل نفس الشجرة لكل نقلة غير أفضل
        for idx, board in enumerate(boards):
            played_move = moves[idx] if idx < len(moves) else None
            played_uci = played_move.uci() if played_move else None
            if board.is_game_over(claim_draw=False):
                positions.append(build_terminal_position(board, idx))
                continue

            tb_info = fetch_tablebase(board, tb_cache)
            if tb_info:
                tb_hits += 1

            step_start = time.perf_counter()
            info_list = engine.analyse(
                board,
                chess.engine.Limit(depth=PASS1_DEPTH, time=PASS1_TIME_LIMIT),
                multipv=MPV_PASS1,
            )
            elapsed_ms = (time.perf_counter() - step_start) * 1000.0
            pos = build_engine_position(
                info_list,
                board,
                idx,
                played_uci,
                engine_name,
                elapsed_ms,
                PASS1_DEPTH,
                tb_info,
            )
            if played_move is not None:
                root_checks_done += attach_played_move_eval(engine, pos, board, boards[idx + 1], played_move)
            positions.append(pos)

        # انتقاء أهم النقلات الحرجة (بحد أقصى 35 نقلة / 70 وضعية متناظرة) للتعميق إلى 20-22
        scored_moves = []
        for idx in range(len(moves)):
            pos_b = positions[idx]
            pos_a = positions[idx + 1]
            if pos_b["source"] == "local-terminal" or pos_b["legalMovesCount"] <= 1:
                continue
            played_cp = pos_b["playedMoveScoreCpWhite"] if pos_b["playedMoveScoreCpWhite"] is not None else pos_a["cpWhite"]
            best_cp = pos_b["bestScoreCpWhite"]
            cp_gap = abs(clamp_cp(best_cp) - clamp_cp(played_cp))
            win_gap = abs(cp_to_win_percent(best_cp) - cp_to_win_percent(played_cp))
            mate_flag = (pos_b["mateWhite"] is not None) or (pos_a["mateWhite"] is not None)
            sac_flag = bool((pos_b.get("materialTrace") or {}).get("isRealSacrificeCandidate"))
            sharp_flag = (
                pos_b["secondBestScoreCpWhite"] is not None
                and abs(clamp_cp(best_cp) - clamp_cp(pos_b["secondBestScoreCpWhite"])) >= 80
            )
            priority = win_gap * 10 + cp_gap * 0.1 + (200 if sac_flag else 0) + (150 if mate_flag else 0) + (80 if sharp_flag else 0)
            if win_gap >= 2.0 or cp_gap >= 40 or mate_flag or sac_flag or sharp_flag:
                scored_moves.append((priority, idx))

        scored_moves.sort(key=lambda item: item[0], reverse=True)
        selected_moves = [idx for _, idx in scored_moves[:MAX_CRITICAL_MOVES]]
        deep_indices = set()
        for idx in selected_moves:
            deep_indices.add(idx)
            if positions[idx + 1]["source"] != "local-terminal" and positions[idx + 1]["legalMovesCount"] > 1:
                deep_indices.add(idx + 1)

        # المرحلة 2: تعميق متناظر للوضعيات الحرجة مع فحص root_moves فوري والجدول ما زال ساخناً
        for idx in sorted(deep_indices):
            board = boards[idx]
            played_move = moves[idx] if idx < len(moves) else None
            played_uci = played_move.uci() if played_move else None
            tb_info = positions[idx].get("tablebase")

            step_start = time.perf_counter()
            info_list = engine.analyse(
                board,
                chess.engine.Limit(depth=pass2_depth, time=PASS2_TIME_LIMIT),
                multipv=MPV_PASS2,
            )
            elapsed_ms = (time.perf_counter() - step_start) * 1000.0
            pos = build_engine_position(
            
