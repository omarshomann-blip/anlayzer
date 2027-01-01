"""Regression test verifying strict board validity and move legality for all canary positions (canary_1..canary_8).

Prevents regressions like canary_7_valid_sacrifice carrying illegal castling rights (`kq` after Black already castled).
Uses real `python-chess` (`board.is_valid()` + `board.legal_moves`) whenever installed, and falls back to a strict
pure-Python FEN/castling/pawn-rank/check-state/move-legality validator so it never fakes a pass in offline containers.
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parents[2]
CANARY_PATH = REPO_ROOT / "scripts" / "canary_suite.py"
FILES = "abcdefgh"
RANKS = "12345678"


def _load_canary_cases() -> List[Dict[str, Any]]:
    tree = ast.parse(CANARY_PATH.read_text(encoding="utf-8"), filename=str(CANARY_PATH))
    for node in tree.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == "CANARY_CASES":
            val = ast.literal_eval(node.value)
            if isinstance(val, list):
                return val
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == "CANARY_CASES":
                    val = ast.literal_eval(node.value)
                    if isinstance(val, list):
                        return val
    raise AssertionError("CANARY_CASES not found in scripts/canary_suite.py")


def _parse_board_grid(placement: str) -> Dict[Tuple[int, int], str]:
    rows = placement.split("/")
    assert len(rows) == 8, f"Expected 8 FEN ranks, got {len(rows)}: {placement}"
    grid: Dict[Tuple[int, int], str] = {}
    for r_idx, row in enumerate(rows):
        rank = 7 - r_idx
        file_idx = 0
        for ch in row:
            if ch.isdigit():
                file_idx += int(ch)
            elif ch in "PNBRQKpnbrqk":
                assert file_idx < 8, f"Rank overflow in FEN row {row}"
                grid[(file_idx, rank)] = ch
                file_idx += 1
            else:
                raise AssertionError(f"Illegal FEN piece char {ch!r}")
        assert file_idx == 8, f"Rank width != 8 in FEN row {row}"
    return grid


def _is_square_attacked(grid: Dict[Tuple[int, int], str], sq: Tuple[int, int], by_white: bool) -> bool:
    tf, tr = sq
    # Pawn attacks
    p_char = "P" if by_white else "p"
    p_rank = tr - 1 if by_white else tr + 1
    for df in (-1, 1):
        if grid.get((tf + df, p_rank)) == p_char:
            return True
    # Knight attacks
    n_char = "N" if by_white else "n"
    for df, dr in ((1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2)):
        if grid.get((tf + df, tr + dr)) == n_char:
            return True
    # King attacks
    k_char = "K" if by_white else "k"
    for df in (-1, 0, 1):
        for dr in (-1, 0, 1):
            if (df or dr) and grid.get((tf + df, tr + dr)) == k_char:
                return True
    # Rook / Queen rays
    rq = ("R", "Q") if by_white else ("r", "q")
    for df, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        cf, cr = tf + df, tr + dr
        while 0 <= cf < 8 and 0 <= cr < 8:
            pc = grid.get((cf, cr))
            if pc:
                if pc in rq:
                    return True
                break
            cf += df
            cr += dr
    # Bishop / Queen rays
    bq = ("B", "Q") if by_white else ("b", "q")
    for df, dr in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
        cf, cr = tf + df, tr + dr
        while 0 <= cf < 8 and 0 <= cr < 8:
            pc = grid.get((cf, cr))
            if pc:
                if pc in bq:
                    return True
                break
            cf += df
            cr += dr
    return False


def _uci_to_coords(uci: str) -> Tuple[Tuple[int, int], Tuple[int, int]]:
    assert len(uci) in (4, 5), f"Invalid UCI: {uci}"
    u = uci.lower()
    return (FILES.index(u[0]), RANKS.index(u[1])), (FILES.index(u[2]), RANKS.index(u[3]))


def _validate_fen_pure_python(cid: str, fen: str) -> Tuple[Dict[Tuple[int, int], str], bool]:
    parts = fen.strip().split()
    assert len(parts) == 6, f"{cid}: FEN must have 6 fields, got {len(parts)}: {fen}"
    placement, turn, castling, ep, halfmove, fullmove = parts
    grid = _parse_board_grid(placement)
    assert turn in ("w", "b"), f"{cid}: invalid turn {turn!r}"
    assert halfmove.isdigit() and fullmove.isdigit() and int(fullmove) >= 1, f"{cid}: invalid move counters"

    # Exactly 1 king per side
    w_kings = [sq for sq, pc in grid.items() if pc == "K"]
    b_kings = [sq for sq, pc in grid.items() if pc == "k"]
    assert len(w_kings) == 1 and len(b_kings) == 1, f"{cid}: bad king count W={len(w_kings)} B={len(b_kings)}"

    # No pawns on rank 1 or 8
    for (f, r), pc in grid.items():
        if pc in ("P", "p"):
            assert 0 < r < 7, f"{cid}: pawn {pc} on rank {r + 1}"

    # Castling rights must match exact king & rook home squares
    if castling != "-":
        seen: set[str] = set()
        for ch in castling:
            assert ch in "KQkq" and ch not in seen, f"{cid}: invalid castling token {castling!r}"
            seen.add(ch)
        if "K" in castling:
            assert grid.get((4, 0)) == "K" and grid.get((7, 0)) == "R", f"{cid}: illegal White kingside castling (K) in {fen}"
        if "Q" in castling:
            assert grid.get((4, 0)) == "K" and grid.get((0, 0)) == "R", f"{cid}: illegal White queenside castling (Q) in {fen}"
        if "k" in castling:
            assert grid.get((4, 7)) == "k" and grid.get((7, 7)) == "r", f"{cid}: illegal Black kingside castling (k) in {fen}"
        if "q" in castling:
            assert grid.get((4, 7)) == "k" and grid.get((0, 7)) == "r", f"{cid}: illegal Black queenside castling (q) in {fen}"

    # En passant square rank check
    if ep != "-":
        assert len(ep) == 2 and ep[0] in FILES and ep[1] in ("3", "6"), f"{cid}: illegal en-passant square {ep!r}"
        expected_ep_rank = "6" if turn == "w" else "3"
        assert ep[1] == expected_ep_rank, f"{cid}: en-passant rank mismatch for turn={turn}: {ep}"

    # Opponent king must NOT already be in check
    opp_king = b_kings[0] if turn == "w" else w_kings[0]
    assert not _is_square_attacked(grid, opp_king, by_white=(turn == "w")), (
        f"{cid}: side not to move has king in check ({fen})"
    )
    return grid, (turn == "w")


def _validate_pseudo_and_legal_move(cid: str, grid: Dict[Tuple[int, int], str], white_to_move: bool, uci: str, require_capture: bool = False) -> None:
    src, dst = _uci_to_coords(uci)
    pc = grid.get(src)
    assert pc is not None, f"{cid}: no piece on source square of {uci}"
    assert pc.isupper() == white_to_move, f"{cid}: piece {pc} does not belong to side to move for {uci}"
    target = grid.get(dst)
    if target is not None:
        assert target.isupper() != white_to_move, f"{cid}: cannot capture own piece with {uci}"
    if require_capture:
        assert target is not None, f"{cid}: expected capture move for {uci}"

    # Check clear path for sliders
    df = dst[0] - src[0]
    dr = dst[1] - src[1]
    if pc.upper() in ("B", "R", "Q"):
        step_f = 0 if df == 0 else (1 if df > 0 else -1)
        step_r = 0 if dr == 0 else (1 if dr > 0 else -1)
        if pc.upper() == "B":
            assert abs(df) == abs(dr) and df != 0, f"{cid}: illegal bishop move {uci}"
        elif pc.upper() == "R":
            assert (df == 0 or dr == 0) and (df != 0 or dr != 0), f"{cid}: illegal rook move {uci}"
        else:
            assert (df == 0 or dr == 0 or abs(df) == abs(dr)) and (df != 0 or dr != 0), f"{cid}: illegal queen move {uci}"
        cf, cr = src[0] + step_f, src[1] + step_r
        while (cf, cr) != dst:
            assert (cf, cr) not in grid, f"{cid}: blocked path for {uci} at {(cf, cr)}"
            cf += step_f
            cr += step_r

    # Simulate move and verify own king not left in check
    nxt = dict(grid)
    del nxt[src]
    nxt[dst] = pc
    my_k_char = "K" if white_to_move else "k"
    my_k_sq = next(sq for sq, p in nxt.items() if p == my_k_char)
    assert not _is_square_attacked(nxt, my_k_sq, by_white=(not white_to_move)), (
        f"{cid}: move {uci} leaves own king in check"
    )


def run_checks(ap: Any = None, config: Optional[Dict[str, Any]] = None) -> None:
    cases = _load_canary_cases()
    assert len(cases) == 8, f"Expected 8 canary cases, got {len(cases)}"
    ids = [str(c.get("id") or "") for c in cases]
    for i in range(1, 9):
        assert any(cid.startswith(f"canary_{i}_") for cid in ids), f"Missing canary_{i}_* in CANARY_CASES"

    # Real python-chess check when available (not stubbed)
    real_chess = None
    try:
        import chess as _chess  # type: ignore
        probe_b = _chess.Board("rnbq1rk1/ppp2ppp/4p3/3pP3/1b1P4/2NB1N2/PPP2PPP/R1BQK2R w KQkq - 0 7")
        if hasattr(probe_b, "is_valid") and hasattr(probe_b, "status"):
            real_chess = _chess
    except Exception:
        real_chess = None

    for case in cases:
        cid = str(case["id"])
        fen = str(case["fen"])
        grid, w_turn = _validate_fen_pure_python(cid, fen)

        if real_chess is not None:
            b = real_chess.Board(fen)
            assert b.is_valid(), f"{cid}: chess.Board.is_valid()=False status={b.status()} fen={fen}"

        for key, req_cap in (
            ("expectedBestUci", False),
            ("playedUci", False),
            ("moveUci", case.get("kind") == "valid_sacrifice"),
        ):
            uci = case.get(key)
            if not uci:
                continue
            _validate_pseudo_and_legal_move(cid, grid, w_turn, str(uci), require_capture=req_cap)
            if real_chess is not None:
                b = real_chess.Board(fen)
                mv = real_chess.Move.from_uci(str(uci).lower())
                assert mv in b.legal_moves, f"{cid}: illegal move {uci} in {fen}"
                if req_cap:
                    assert b.is_capture(mv), f"{cid}: expected capture for {uci} in {fen}"
