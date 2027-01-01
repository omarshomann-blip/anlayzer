#!/usr/bin/env python3
"""
Headless PGN Validator & Merger for Expanded Benchmark Suite (09-38).
Reads configuration strictly from os.environ (zero legacy CLI flags):
  PGN_INPUT_PATH   - Path to a .pgn file (single or multi-game) to validate & merge.
  EXPANDED_OUT     - Optional output JSON path (default: scripts/expanded_pgns.json).
Validates every move's legality, terminal/declared Result, and approximate ply count
with python-chess before accepting any PGN. Zero fabricated moves, zero network calls.
"""

from __future__ import annotations

import io
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import chess  # type: ignore
import chess.pgn  # type: ignore
import benchmark_runner as br  # type: ignore


def _match_game_spec(headers: chess.pgn.Headers, specs: List[Dict[str, Any]]) -> Dict[str, Any] | None:
    w_hdr = str(headers.get("White") or "").lower()
    b_hdr = str(headers.get("Black") or "").lower()
    date_hdr = str(headers.get("Date") or "")
    year_hdr = int(date_hdr[:4]) if len(date_hdr) >= 4 and date_hdr[:4].isdigit() else None

    for spec in specs:
        w_tokens = [t for t in str(spec.get("white") or "").lower().split() if len(t) >= 3]
        b_tokens = [t for t in str(spec.get("black") or "").lower().split() if len(t) >= 3]
        if not w_tokens or not b_tokens:
            continue
        if any(t in w_hdr for t in w_tokens) and any(t in b_hdr for t in b_tokens):
            if year_hdr is None or year_hdr == int(spec.get("year") or 0):
                return spec
    return None


def main() -> int:
    input_path_str = os.environ.get("PGN_INPUT_PATH", "").strip()
    if not input_path_str:
        print("Set PGN_INPUT_PATH to a verified .pgn file (single or multi-game).")
        return 1
    input_path = Path(input_path_str)
    if not input_path.exists():
        print(f"PGN file not found: {input_path}")
        return 1

    out_path = Path(os.environ.get("EXPANDED_OUT", "").strip() or (SCRIPT_DIR / "expanded_pgns.json"))
    existing: Dict[str, str] = {}
    if out_path.exists():
        try:
            loaded = json.loads(out_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = {str(k): str(v) for k, v in loaded.items() if isinstance(v, str)}
        except Exception:
            existing = {}

    raw_pgn = input_path.read_text(encoding="utf-8", errors="replace")
    handle = io.StringIO(raw_pgn)
    specs = list(br.EXPANDED_BENCHMARK_GAMES)

    accepted = 0
    rejected = 0
    while True:
        game = chess.pgn.read_game(handle)
        if game is None:
            break
        spec = _match_game_spec(game.headers, specs)
        if spec is None:
            rejected += 1
            print(f"SKIP unmatched: {game.headers.get('White')} vs {game.headers.get('Black')} ({game.headers.get('Date')})")
            continue
        board = game.board()
        plies = 0
        illegal = False
        for mv in game.mainline_moves():
            if not board.is_legal(mv):
                illegal = True
                break
            board.push(mv)
            plies += 1
        if illegal or plies == 0:
            rejected += 1
            print(f"REJECT {spec['id']}: illegal move or empty game")
            continue
        decl_res = str(game.headers.get("Result") or "").strip()
        exp_res = str(spec.get("result") or spec.get("expectedResult") or "").strip()
        if decl_res and decl_res != "*" and exp_res and decl_res != exp_res:
            rejected += 1
            print(f"REJECT {spec['id']}: declared result {decl_res} != expected {exp_res}")
            continue
        if board.is_checkmate():
            term_res = "0-1" if board.turn == chess.WHITE else "1-0"
            if exp_res and term_res != exp_res:
                rejected += 1
                print(f"REJECT {spec['id']}: checkmate result {term_res} != expected {exp_res}")
                continue
        exp_plies = int(spec.get("expectedPlies") or 0)
        if exp_plies > 0 and abs(plies - exp_plies) > 2:
            rejected += 1
            print(f"REJECT {spec['id']}: ply count {plies} != expected {exp_plies}")
            continue

        exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
        existing[spec["id"]] = game.accept(exporter).strip()
        accepted += 1
        print(f"ACCEPT {spec['id']}: {plies} plies ({exp_res})")

    out_path.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Done: accepted={accepted}, rejected={rejected}, total_saved={len(existing)} -> {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
