import io
import json
import os
import math
import chess
import chess.pgn
import chess.engine

def score_to_cp(score):
    if score.is_mate():
        mate = score.mate()
        return 10000 if mate > 0 else -10000
    return score.score()

def cp_to_win_percent(cp):
    return 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * cp)) - 1.0)

def main():
    pgn_text = os.environ.get("PGN_INPUT", "")
    job_id = os.environ.get("JOB_ID", "test_job")
    target_depth = int(os.environ.get("DEPTH", "16"))

    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if not game:
        raise ValueError("Invalid PGN")

    board = game.board()
    moves = list(game.mainline_moves())
    positions = []

    engine_path = "/usr/games/stockfish"
    with chess.engine.SimpleEngine.popen_uci(engine_path) as engine:
        engine.configure({"Threads": os.cpu_count() or 2, "Hash": 128})

        # المرحلة 1: مسح سريع
        for idx in range(len(moves) + 1):
            fen = board.fen()
            info = engine.analyse(board, chess.engine.Limit(depth=12), multipv=1)
            best = info[0]
            score_white = best["score"].white()
            cp = score_to_cp(score_white)
            mate = score_white.mate() if score_white.is_mate() else None
            pv = [m.uci() for m in best.get("pv", [])[:5]]
            positions.append({
                "index": idx,
                "fen": fen,
                "eval": cp / 100.0,
                "cp": cp,
                "mate": mate,
                "winPercent": round(cp_to_win_percent(cp), 2),
                "bestMove": pv[0] if pv else None,
                "pv": pv,
                "depth": 12,
                "source": "GitHub Actions (Stockfish)"
            })
            if idx < len(moves):
                board.push(moves[idx])

        # المرحلة 2: تعميق النقلات الحرجة
        board = game.board()
        for idx in range(len(moves)):
            prev_win = positions[idx]["winPercent"]
            next_win = positions[idx + 1]["winPercent"]
            diff = abs(prev_win - next_win)
            if diff >= 4.0 or positions[idx]["mate"] is not None:
                info = engine.analyse(board, chess.engine.Limit(depth=min(target_depth, 18)), multipv=2)
                best = info[0]
                score_white = best["score"].white()
                cp = score_to_cp(score_white)
                mate = score_white.mate() if score_white.is_mate() else None
                pv1 = [m.uci() for m in best.get("pv", [])[:6]]
                pv2 = [m.uci() for m in info[1].get("pv", [])[:4]] if len(info) > 1 else []
                positions[idx].update({
                    "eval": cp / 100.0,
                    "cp": cp,
                    "mate": mate,
                    "winPercent": round(cp_to_win_percent(cp), 2),
                    "bestMove": pv1[0] if pv1 else None,
                    "pv": pv1,
                    "pv2": pv2,
                    "depth": min(target_depth, 18),
                })
            board.push(moves[idx])

    os.makedirs("results", exist_ok=True)
    out_path = os.path.join("results", f"{job_id}.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"jobId": job_id, "positions": positions}, f, ensure_ascii=False, indent=2)

if __name__ == "__main__":
    main()
      
