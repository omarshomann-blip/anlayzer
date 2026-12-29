"""analyzer_core.tactics_meta — Openings translation/tracing, sacrifice verification, endgame & tactical motif detection.

Mechanically extracted from scripts/analyze_pgn.py (ChessLab v8.0) with ZERO logic,
threshold, formula, or Arabic text changes.
"""

import io
import json
import logging
import math
import os
import platform
import shutil
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
import chess
import chess.engine
import chess.pgn

logging.getLogger("chess.engine").setLevel(logging.ERROR)


def _translate_opening_segment(segment: str, opening_map: Dict[str, Any], token_map: Dict[str, Any]) -> str:
    clean_seg = segment.strip()
    if not clean_seg:
        return ""
    low_seg = clean_seg.lower()
    # Exact segment match in full openings dict
    for eng, ar in sorted(opening_map.items(), key=lambda kv: -len(kv[0])):
        if low_seg == eng.lower():
            return str(ar)
    # Exact segment match in tokens dict
    for eng, ar in sorted(token_map.items(), key=lambda kv: -len(kv[0])):
        if low_seg == eng.lower():
            return str(ar)

    # Smart phrase replacement: reorder "... Variation" / "... Attack" / "... Defense" cleanly
    result = clean_seg
    # First replace multi-word tokens from longest to shortest
    combined: List[Tuple[str, str]] = []
    for k, v in token_map.items():
        combined.append((str(k), str(v)))
    for k, v in opening_map.items():
        if len(k) > 3:
            combined.append((str(k), str(v)))
    combined.sort(key=lambda kv: -len(kv[0]))

    # Special Arabic noun-first ordering for "<Name> Variation/Attack/Defense/System/Gambit"
    import re as _re

    head_nouns = {
        "variation": "تفريع",
        "attack": "هجوم",
        "defense": "دفاع",
        "defence": "دفاع",
        "system": "نظام",
        "gambit": "جامبيت",
        "opening": "افتتاح",
        "line": "خط",
        "game": "دور",
    }
    words = clean_seg.split()
    if len(words) >= 2 and words[-1].lower() in head_nouns:
        noun_ar = head_nouns[words[-1].lower()]
        prefix = " ".join(words[:-1])
        prefix_ar = _translate_opening_segment(prefix, opening_map, token_map)
        # Avoid double prefix like "دفاع دفاع كارو-كان"
        if prefix_ar.startswith(noun_ar + " ") or prefix_ar.startswith("ال" + noun_ar + " "):
            return prefix_ar
        return f"{noun_ar} {prefix_ar}".strip()

    for eng, ar in combined:
        pattern = r"\b" + _re.escape(eng) + r"\b"
        if _re.search(pattern, result, flags=_re.IGNORECASE):
            result = _re.sub(pattern, ar, result, flags=_re.IGNORECASE)
    return " ".join(result.split())


def translate_opening_name(name_en: str, config: Optional[Dict[str, Any]] = None) -> str:
    clean = (name_en or "").strip()
    if not clean:
        return "افتتاح غير مصنّف"
    cfg = config or DEFAULT_CONFIG
    trans = cfg.get("translations", {})
    mapping = trans.get("openings", {}) or {}
    token_map = trans.get("openingTokens", {}) or {}

    if clean in mapping:
        return str(mapping[clean])
    low = clean.lower()
    for eng, ar in sorted(mapping.items(), key=lambda kv: -len(kv[0])):
        if low == eng.lower():
            return str(ar)

    # Split by ':' first so base opening and variation(s) translate independently without leftover English
    if ":" in clean:
        colon_parts = [p.strip() for p in clean.split(":") if p.strip()]
        translated_parts: List[str] = []
        for idx, part in enumerate(colon_parts):
            if "," in part:
                comma_parts = [cp.strip() for cp in part.split(",") if cp.strip()]
                tr_commas = [
                    _translate_opening_segment(cp, mapping, token_map)
                    for cp in comma_parts
                ]
                translated_parts.append("، ".join(p for p in tr_commas if p))
            else:
                translated_parts.append(_translate_opening_segment(part, mapping, token_map))
        return ": ".join(p for p in translated_parts if p)

    if "," in clean:
        comma_parts = [cp.strip() for cp in clean.split(",") if cp.strip()]
        return "، ".join(_translate_opening_segment(cp, mapping, token_map) for cp in comma_parts if cp)

    return _translate_opening_segment(clean, mapping, token_map)


def _compute_tsv_signature() -> str:
    parts: List[str] = []
    for fname in OPENINGS_TSV_FILES:
        fpath = VENDOR_OPENINGS_DIR / fname
        if fpath.exists():
            stat = fpath.stat()
            parts.append(f"{fname}:{stat.st_size}:{int(stat.st_mtime)}")
    return "|".join(parts)


def load_lichess_openings_fen_map() -> Tuple[Dict[str, Dict[str, Any]], int]:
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


def query_lichess_opening_explorer(
    board: chess.Board,
    timeout_sec: float = 1.5,
) -> Optional[Dict[str, str]]:
    """Safe optional lookup for early book exit (< ply 12) capped strictly at 1.5s."""
    try:
        fen_enc = urllib.parse.quote(board.fen(), safe="")
        url = f"https://explorer.lichess.ovh/masters?fen={fen_enc}"
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "chess-analyzer-actions/4.3", "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=min(1.5, timeout_sec)) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
        opening = data.get("opening") if isinstance(data, dict) else None
        if isinstance(opening, dict) and opening.get("eco") and opening.get("name"):
            return {"eco": str(opening["eco"]), "name": str(opening["name"])}
    except Exception:
        return None
    return None


def trace_opening_from_map(
    boards: List[chess.Board],
    moves: List[chess.Move],
    fen_map: Dict[str, Dict[str, Any]],
    loaded_entries_count: int,
    config: Dict[str, Any],
    allow_network_explorer: bool = True,
) -> Tuple[Dict[str, Any], Set[int]]:
    if not moves:
        return {
            "eco": "A00",
            "nameEn": "Unclassified Opening",
            "nameAr": translate_opening_name("Unclassified Opening", config),
            "exitPly": 0,
            "exitMoveSan": None,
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

    # Optional safe Lichess Explorer refinement on early exit (< maxExitPly)
    explorer_max = int(config.get("engine", {}).get("openingExplorerMaxExitPly", 12))
    explorer_timeout = float(config.get("engine", {}).get("openingExplorerTimeoutSec", 1.5))
    source_label = "lichess-chess-openings" if matched_plies > 0 else "local-fallback"

    if allow_network_explorer and best_entry is None and matched_plies < explorer_max and len(boards) > 2:
        check_idx = min(4, len(boards) - 1)
        exp = query_lichess_opening_explorer(boards[check_idx], timeout_sec=explorer_timeout)
        if exp:
            best_entry = {"eco": exp["eco"], "name": exp["name"], "plyCount": check_idx}
            matched_plies = check_idx
            for k in range(1, check_idx + 1):
                book_pos_indices.add(k)
            source_label = "lichess-opening-explorer"

    if matched_plies > 0:
        book_pos_indices.add(0)

    exit_ply = matched_plies + 1 if matched_plies < len(moves) else 0
    exit_move_san: Optional[str] = None
    if exit_ply > 0:
        try:
            exit_move_san = boards[exit_ply - 1].san(moves[exit_ply - 1])
        except Exception:
            exit_move_san = None

    name_en = str(best_entry["name"]) if best_entry else "Unclassified Opening"
    return {
        "eco": str(best_entry["eco"]) if best_entry else "A00",
        "nameEn": name_en,
        "nameAr": translate_opening_name(name_en, config),
        "exitPly": exit_ply,
        "exitMoveSan": exit_move_san,
        "source": source_label,
        "matchedPlies": matched_plies,
        "loadedEntriesCount": loaded_entries_count,
    }, book_pos_indices


def material_balance_for_side(board: chess.Board, white_side: bool) -> int:
    total = 0
    for _, piece in board.piece_map().items():
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == (chess.WHITE if white_side else chess.BLACK):
            total += val
        else:
            total -= val
    return total


def _cheapest_legal_capture_on_square(board: chess.Board, target_sq: int) -> Optional[chess.Move]:
    if board.is_game_over():
        return None
    best_mv: Optional[chess.Move] = None
    best_val = 99
    for sq in board.attackers(board.turn, target_sq):
        p = board.piece_at(sq)
        pval = PIECE_VALUES.get(p.piece_type, 99) if p else 99
        for legal in board.legal_moves:
            if legal.from_square == sq and legal.to_square == target_sq:
                if pval < best_val:
                    best_val = pval
                    best_mv = legal
    return best_mv


def _single_square_trade_net_loss(
    board_before: chess.Board,
    after1: chess.Board,
    mover_is_white: bool,
    target_sq: int,
    piece_val: int,
    preferred_reply: Optional[chess.Move] = None,
    preferred_recap: Optional[chess.Move] = None,
) -> Tuple[int, bool, Optional[str], Optional[str]]:
    """
    Pure legal capture trade math strictly for the piece occupying target_sq on after1.
    Returns (net_loss_pawns_capped_at_piece_val, is_legally_capturable, reply_uci, recap_uci).
    """
    cap_mv = (
        preferred_reply
        if (preferred_reply is not None and preferred_reply.to_square == target_sq and preferred_reply in after1.legal_moves)
        else _cheapest_legal_capture_on_square(after1, target_sq)
    )
    if cap_mv is None:
        return 0, False, None, None

    bal_before = material_balance_for_side(board_before, mover_is_white)
    after_cap = after1.copy()
    after_cap.push(cap_mv)
    loss_after_cap = bal_before - material_balance_for_side(after_cap, mover_is_white)

    recap_mv = (
        preferred_recap
        if (preferred_recap is not None and preferred_recap.to_square == target_sq and preferred_recap in after_cap.legal_moves)
        else _cheapest_legal_capture_on_square(after_cap, target_sq)
    )
    used_recap_uci: Optional[str] = None
    if recap_mv is not None:
        used_recap_uci = recap_mv.uci()
        after_recap = after_cap.copy()
        after_recap.push(recap_mv)
        loss_after_recap = bal_before - material_balance_for_side(after_recap, mover_is_white)
        effective_loss = loss_after_recap
    else:
        effective_loss = loss_after_cap

    capped_loss = min(int(piece_val), max(0, int(effective_loss)))
    return capped_loss, True, cap_mv.uci(), used_recap_uci


def _piece_was_already_hanging_on_before(
    board_before: chess.Board,
    mover_is_white: bool,
    sq: int,
    piece_val: int,
) -> bool:
    """True if own piece on sq was already legally capturable on board_before for net loss >= 2."""
    if board_before.turn != (chess.WHITE if mover_is_white else chess.BLACK):
        return False
    probe = board_before.copy()
    probe.turn = not board_before.turn
    if probe.is_check():
        return False
    cap_before = _cheapest_legal_capture_on_square(probe, sq)
    if cap_before is None:
        return False
    bal0 = material_balance_for_side(probe, mover_is_white)
    probe.push(cap_before)
    loss1 = bal0 - material_balance_for_side(probe, mover_is_white)
    recap_b = _cheapest_legal_capture_on_square(probe, sq)
    if recap_b is not None:
        probe.push(recap_b)
        loss_eff = bal0 - material_balance_for_side(probe, mover_is_white)
    else:
        loss_eff = loss1
    return min(int(piece_val), max(0, int(loss_eff))) >= 2


def inspect_verified_sacrifice(
    board_before: chess.Board,
    move: Optional[chess.Move],
    reply_uci: Optional[str] = None,
    recapture_uci: Optional[str] = None,
    prev_hanging_keys: Optional[Set[Tuple[str, str]]] = None,
) -> Optional[Dict[str, Any]]:
    """
    Pure single-source-of-truth Sacrifice Helper.
    Inspects board material + legal captures and attributes netLossPawns strictly to the
    ACTUAL en-prise/capturable piece (moved piece or newly exposed/captured piece on another square).
    Returns immutable dict containing:
      piece, square, isMovedPiece, netLossPawns, isVerifiedSacrifice, tag, hangingKey,
      plus backward-compatible material trace fields.
    """
    if move is None or move not in board_before.legal_moves:
        return None

    mover_is_white = board_before.turn == chess.WHITE
    mover_color = chess.WHITE if mover_is_white else chess.BLACK
    moved_piece = board_before.piece_at(move.from_square)
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0) if moved_piece else 0
    moved_sym = chess.piece_symbol(moved_piece.piece_type).upper() if moved_piece else "P"
    moved_to_name = chess.square_name(move.to_square)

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

    preferred_reply: Optional[chess.Move] = None
    if reply_uci:
        try:
            cand = chess.Move.from_uci(reply_uci)
            if cand in after1.legal_moves:
                preferred_reply = cand
        except ValueError:
            preferred_reply = None

    preferred_recap: Optional[chess.Move] = None
    if recapture_uci and preferred_reply is not None:
        after2_tmp = after1.copy()
        after2_tmp.push(preferred_reply)
        try:
            cand2 = chess.Move.from_uci(recapture_uci)
            if cand2 in after2_tmp.legal_moves:
                preferred_recap = cand2
        except ValueError:
            preferred_recap = None

    # Compute overall board material delta along chosen reply / recapture for compatibility
    chosen_reply = preferred_reply or _cheapest_legal_capture_on_square(after1, move.to_square)
    net_after_reply = immediate_delta
    net_after_two_plies: Optional[int] = None
    used_reply_uci: Optional[str] = None
    used_recapture_uci: Optional[str] = None
    if chosen_reply is not None:
        used_reply_uci = chosen_reply.uci()
        after2 = after1.copy()
        after2.push(chosen_reply)
        net_after_reply = material_balance_for_side(after2, mover_is_white) - bal_before
        chosen_recap = (
            preferred_recap
            if (preferred_recap is not None and preferred_recap in after2.legal_moves)
            else _cheapest_legal_capture_on_square(after2, chosen_reply.to_square)
        )
        if chosen_recap is not None:
            used_recapture_uci = chosen_recap.uci()
            after3 = after2.copy()
            after3.push(chosen_recap)
            net_after_two_plies = material_balance_for_side(after3, mover_is_white) - bal_before
        else:
            net_after_two_plies = net_after_reply

    # Gather candidate sacrificed pieces strictly by square on after1
    # Priority:
    # 1) actual engine reply capture square (e.g. 26.Qxd4+ 26...Kxa5 captures R@a5, NOT Q@d4!)
    # 2) moved piece on move.to_square
    # 3) any other newly exposed/hanging own piece (value >= 3)
    prev_keys = prev_hanging_keys or set()
    candidates: List[Tuple[int, int, str, str, int, bool, Optional[str], Optional[str]]] = []
    # tuple: (priority, net_loss, sym, sq_name, piece_val, is_moved, rep_uci, rec_uci)

    def _evaluate_sq(sq: int, priority_bias: int) -> None:
        piece_obj = after1.piece_at(sq)
        if piece_obj is None or piece_obj.color != mover_color or piece_obj.piece_type == chess.KING:
            return
        pval = PIECE_VALUES.get(piece_obj.piece_type, 0)
        if pval < 3:
            return
        sym = chess.piece_symbol(piece_obj.piece_type).upper()
        sq_name = chess.square_name(sq)
        is_moved = (sq == move.to_square)
        # Skip already-hanging unchanged pieces on other squares
        if (not is_moved) and ((sym, sq_name) in prev_keys or _piece_was_already_hanging_on_before(board_before, mover_is_white, sq, pval)):
            return
        if is_moved and ((sym, sq_name) in prev_keys):
            return
        loss_p, is_cap, rep_u, rec_u = _single_square_trade_net_loss(
            board_before, after1, mover_is_white, sq, pval, preferred_reply=preferred_reply, preferred_recap=preferred_recap
        )
        if is_cap and loss_p >= 2 and loss_p <= pval:
            candidates.append((priority_bias, loss_p, sym, sq_name, pval, is_moved, rep_u, rec_u))

    seen_sqs: Set[int] = set()
    if preferred_reply is not None and after1.is_capture(preferred_reply):
        rsq = preferred_reply.to_square
        seen_sqs.add(rsq)
        _evaluate_sq(rsq, 0)

    if move.to_square not in seen_sqs:
        seen_sqs.add(move.to_square)
        _evaluate_sq(move.to_square, 1)

    for sq, piece_obj in after1.piece_map().items():
        if sq in seen_sqs or piece_obj.color != mover_color or piece_obj.piece_type == chess.KING:
            continue
        if PIECE_VALUES.get(piece_obj.piece_type, 0) >= 3:
            seen_sqs.add(sq)
            _evaluate_sq(sq, 2)

    # Sort: prefer reply-captured square, then moved piece, then highest valid net loss
    if candidates:
        candidates.sort(key=lambda item: (item[0], -item[1], -item[4]))
        _, sac_loss, sac_sym, sac_sq, sac_val, sac_is_moved, sac_rep, sac_rec = candidates[0]
        is_verified = bool(2 <= sac_loss <= sac_val)
        sac_tag = f"sacrifice({sac_sym},{sac_loss}p)" if sac_is_moved else f"sacrifice({sac_sym}@{sac_sq},{sac_loss}p)"
        hanging_key: Optional[Tuple[str, str]] = (sac_sym, sac_sq)
        if used_reply_uci is None:
            used_reply_uci = sac_rep
        if used_recapture_uci is None:
            used_recapture_uci = sac_rec
    else:
        sac_loss = 0
        sac_sym = moved_sym
        sac_sq = moved_to_name
        sac_val = moved_val
        sac_is_moved = True
        is_verified = False
        sac_tag = None
        hanging_key = None

    offered_capturable = _cheapest_legal_capture_on_square(after1, move.to_square) is not None
    return {
        # Pure canonical Sacrifice Helper contract
        "piece": sac_sym,
        "square": sac_sq,
        "isMovedPiece": sac_is_moved,
        "netLossPawns": int(sac_loss),
        "isVerifiedSacrifice": is_verified,
        "tag": sac_tag,
        "hangingKey": list(hanging_key) if hanging_key else None,
        # Backward-compatible materialTrace fields
        "immediateDelta": immediate_delta,
        "netAfterReply": net_after_reply,
        "netAfterTwoPlies": net_after_two_plies,
        "riskedMaterialPoints": int(sac_loss),
        "isRealSacrificeCandidate": is_verified,
        "capturedValue": captured_val,
        "movedPieceValue": moved_val,
        "movedPieceSymbol": moved_sym,
        "sacrificedPieceValue": int(sac_val),
        "offeredCapturable": bool(is_verified or offered_capturable),
        "replyMoveUci": used_reply_uci,
        "recaptureMoveUci": used_recapture_uci,
    }


def compute_material_trace(
    board_before: chess.Board,
    move: Optional[chess.Move],
    reply_uci: Optional[str] = None,
    recapture_uci: Optional[str] = None,
    prev_hanging_keys: Optional[Set[Tuple[str, str]]] = None,
) -> Optional[Dict[str, Any]]:
    return inspect_verified_sacrifice(
        board_before=board_before,
        move=move,
        reply_uci=reply_uci,
        recapture_uci=recapture_uci,
        prev_hanging_keys=prev_hanging_keys,
    )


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

    if non_pawn_w > 13 and non_pawn_b > 13 and len([p for p in pieces_w + pieces_b if p != chess.PAWN]) > 4:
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


def _step_pv(
    board: chess.Board,
    pv_uci: List[str],
    max_plies: int = 4,
) -> List[Tuple[chess.Board, chess.Move, chess.Board]]:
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
                    if front_piece.piece_type != chess.KING and (
                        p.piece_type == chess.KING or (back_val > front_val and back_val >= s_val)
                    ):
                        has_pin = True
                    elif (
                        front_val >= 5
                        and (front_val > back_val or front_piece.piece_type == chess.KING)
                        and back_val >= 3
                    ):
                        has_skewer = True
                    break
            step += 1

    return has_pin, has_skewer


def _valuable_slider_attacks(
    board: chess.Board,
    color: chess.Color,
) -> Set[Tuple[chess.Square, chess.Square]]:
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
    attacker_color = not victim_color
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
        if require_attacked_or_zero_safe and not (
            is_under_attack and (attacked_by_cheaper or not board_after.is_attacked_by(victim_color, sq))
        ):
            if not is_under_attack:
                continue

        has_safe_escape = False
        for dest in board_after.attacks(sq):
            occupant = board_after.piece_at(dest)
            if occupant and occupant.color == victim_color:
                continue
            cand = chess.Move(sq, dest)
            if board_after.turn == victim_color and cand not in board_after.legal_moves:
                continue
            cap_val = PIECE_VALUES.get(occupant.piece_type, 0) if occupant else 0
            if not board_after.is_attacked_by(attacker_color, dest):
                has_safe_escape = True
                break
            cheapest_dest_atk = 99
            for asq in board_after.attackers(attacker_color, dest):
                ap = board_after.piece_at(asq)
                if ap:
                    cheapest_dest_atk = min(cheapest_dest_atk, PIECE_VALUES.get(ap.piece_type, 99))
            if cheapest_dest_atk >= pval and cap_val >= 3:
                has_safe_escape = True
                break

        if not has_safe_escape:
            # Avoid noisy trappedPiece flags on trivially developing/undeveloped minor pieces with no capture pressure
            home_squares = {
                chess.WHITE: {chess.B1, chess.G1, chess.C1, chess.F1},
                chess.BLACK: {chess.B8, chess.G8, chess.C8, chess.F8},
            }
            if piece.piece_type in (chess.KNIGHT, chess.BISHOP) and sq in home_squares.get(victim_color, set()) and not attacked_by_cheaper:
                continue
            return True
    return False


def _is_king_trapped_on_back_rank(board_after: chess.Board, defender_color: chess.Color) -> Optional[int]:
    """Returns defender back_rank (0 or 7) iff king is physically boxed on back rank by own pawns."""
    king_sq = board_after.king(defender_color)
    if king_sq is None:
        return None
    back_rank = 0 if defender_color == chess.WHITE else 7
    pawn_rank = 1 if defender_color == chess.WHITE else 6
    if chess.square_rank(king_sq) != back_rank:
        return None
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
    if blocked < 3:
        return None
    return back_rank


def _detect_back_rank_mate_strict(
    board_after: chess.Board,
    first_move: chess.Move,
    defender_color: chess.Color,
    attacker_color: chess.Color,
) -> bool:
    """
    v4.0 Strict backRankMate check:
    1) Defender's king must be boxed in by own pawns/edges on rank 1 or 8.
    2) Checkmate or lethal back-rank check/rook-or-queen attack must occur ON THAT SAME back rank.
    """
    back_rank = _is_king_trapped_on_back_rank(board_after, defender_color)
    if back_rank is None:
        return False

    moved_piece = board_after.piece_at(first_move.to_square)
    move_on_back_rank = chess.square_rank(first_move.to_square) == back_rank
    is_major_slider = moved_piece is not None and moved_piece.piece_type in (chess.ROOK, chess.QUEEN)

    # Actual checkmate on the back rank by a major piece
    if board_after.is_checkmate() and move_on_back_rank and is_major_slider:
        return True

    # Direct check on the back rank where king has zero escape off the back rank
    if board_after.is_check() and move_on_back_rank and is_major_slider:
        king_sq = board_after.king(defender_color)
        if king_sq is not None:
            can_escape_rank = False
            for mv in board_after.legal_moves:
                if mv.from_square == king_sq and chess.square_rank(mv.to_square) != back_rank:
                    can_escape_rank = True
                    break
            if not can_escape_rank:
                return True

    # Immediate mate-in-1 threat on the back rank after a non-checking move
    if not board_after.is_game_over() and board_after.turn == defender_color:
        b_copy = board_after.copy()
        try:
            b_copy.push(chess.Move.null())
            for cand in b_copy.legal_moves:
                if chess.square_rank(cand.to_square) != back_rank:
                    continue
                cp_piece = b_copy.piece_at(cand.from_square)
                if not cp_piece or cp_piece.color != attacker_color or cp_piece.piece_type not in (chess.ROOK, chess.QUEEN):
                    continue
                b_copy.push(cand)
                is_m = b_copy.is_checkmate()
                b_copy.pop()
                if is_m:
                    return True
        except Exception:
            pass
    return False


def _attacker_holds_forced_mate(mate_white: Optional[int], attacker_color: chess.Color) -> bool:
    if mate_white is None or mate_white == 0:
        return False
    return (mate_white > 0 and attacker_color == chess.WHITE) or (
        mate_white < 0 and attacker_color == chess.BLACK
    )


def detect_tactics_along_pv(
    board_before: chess.Board,
    first_move: chess.Move,
    pv_uci: List[str],
    attacker_color: chess.Color,
    mate_white: Optional[int] = None,
    material_trace: Optional[Dict[str, Any]] = None,
    win_after_attacker: Optional[float] = None,
    verify_pv: bool = True,
    allow_mate_threat: bool = True,
    config: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    Deterministic lichess-puzzler tagger (Schema 4.0):
    - Enforces mateThreat polarity (ONLY for the side giving mate, never receiving).
    - Requires boxed king + back-rank mate/check/threat for backRankMate.
    """
    if first_move not in board_before.legal_moves:
        return []

    cfg = config or DEFAULT_CONFIG
    max_mate_dist = int(cfg.get("confidenceAndSharpness", {}).get("mateThreatMaxDistance", 5))

    tags: List[str] = []
    seen: Set[str] = set()

    def add_tag(tid: str) -> None:
        if tid not in seen:
            seen.add(tid)
            tags.append(tid)

    opp_color = not attacker_color
    board_after = board_before.copy()
    board_after.push(first_move)
    pv_input = pv_uci if (pv_uci and pv_uci[0] == first_move.uci()) else [first_move.uci()] + pv_uci
    pv_steps = _step_pv(board_before, pv_input, max_plies=4)
    pv_confirms_follow_up = (len(pv_steps) >= 2) if verify_pv else True

    if board_after.is_checkmate():
        add_tag("checkmatePattern")
        if _detect_back_rank_mate_strict(board_after, first_move, opp_color, attacker_color):
            add_tag("backRankMate")

    if first_move.promotion is not None:
        add_tag("promotion")

    moved_piece = board_before.piece_at(first_move.from_square)
    if moved_piece and moved_piece.piece_type == chess.PAWN:
        dest_rank = chess.square_rank(first_move.to_square)
        if (attacker_color == chess.WHITE and dest_rank >= 5) or (
            attacker_color == chess.BLACK and dest_rank <= 2
        ):
            add_tag("advancedPawn")

    if _detect_fork(board_after, first_move.to_square, attacker_color):
        add_tag("fork")

    has_pin, has_skewer = _detect_pin_or_skewer(board_after, first_move.to_square, attacker_color)
    if has_pin:
        add_tag("pin")
    if has_skewer and (not verify_pv or len(pv_steps) >= 2 or board_after.is_check()):
        add_tag("skewer")

    before_sliders = _valuable_slider_attacks(board_before, attacker_color)
    after_sliders = _valuable_slider_attacks(board_after, attacker_color)
    for slider_sq, target_sq in after_sliders - before_sliders:
        if slider_sq != first_move.to_square:
            tp = board_after.piece_at(target_sq)
            if tp and tp.piece_type == chess.KING:
                add_tag("discoveredCheck")
            add_tag("discoveredAttack")
            break

    if _detect_trapped_piece(board_after, opp_color, require_attacked_or_zero_safe=True):
        add_tag("trappedPiece")

    for sq, p in board_after.piece_map().items():
        if p.color == opp_color and p.piece_type not in (chess.PAWN, chess.KING):
            if board_after.is_attacked_by(attacker_color, sq) and not board_after.is_attacked_by(opp_color, sq):
                add_tag("hangingPiece")
                break

    if not board_after.is_checkmate() and _detect_back_rank_mate_strict(
        board_after, first_move, opp_color, attacker_color
    ):
        add_tag("backRankMate")

    if len(pv_steps) >= 3 and pv_confirms_follow_up:
        _, m1, b1 = pv_steps[0]
        _, m2, b2 = pv_steps[1]
        _, m3, _ = pv_steps[2]
        opp_king_after2 = b2.king(opp_color)
        if m2.from_square == b1.king(opp_color) and m2.to_square == m1.to_square and opp_king_after2 is not None:
            if b2.is_attacked_by(attacker_color, m3.to_square) or _detect_fork(
                pv_steps[2][2], m3.to_square, attacker_color
            ):
                add_tag("attraction")
        if b1.is_capture(m2) and b2.is_capture(m3) and m3.to_square != m2.to_square:
            add_tag("deflection")
            if b1.is_attacked_by(opp_color, m3.to_square) and not b2.is_attacked_by(opp_color, m3.to_square):
                add_tag("overloaded")

    if material_trace and material_trace.get("isRealSacrificeCandidate"):
        if win_after_attacker is None or win_after_attacker >= 45.0:
            add_tag("sacrifice")

    # Strict mateThreat polarity: ONLY if attacker actually holds forced mate (never receiving!)
    if (
        allow_mate_threat
        and not board_after.is_checkmate()
        and _attacker_holds_forced_mate(mate_white, attacker_color)
        and abs(int(mate_white or 0)) <= max_mate_dist
    ):
        add_tag("mateThreat")

    return tags


def detect_move_and_refutation_tactics(
    board_before: chess.Board,
    played_mv: chess.Move,
    pos_before: Dict[str, Any],
    pos_after: Dict[str, Any],
    is_critical_or_error: bool,
    mate_sequence_ply_count: int = 0,
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[List[str], List[str], Optional[str]]:
    cfg = config or DEFAULT_CONFIG
    endgame_type = classify_endgame_type(board_before)
    if pos_before.get("isTerminal") or played_mv not in board_before.legal_moves:
        return [], [], endgame_type

    attacker = board_before.turn
    opp = not attacker
    board_after = board_before.copy()
    board_after.push(played_mv)

    win_after_w = pos_after.get("winPercentWhite")
    win_after_mover = (
        float(win_after_w)
        if (win_after_w is not None and attacker == chess.WHITE)
        else (100.0 - float(win_after_w))
        if win_after_w is not None
        else None
    )

    mate_before_w = pos_before.get("mateWhite")
    mate_after_w = pos_after.get("mateWhite")
    attacker_had_mate_before = _attacker_holds_forced_mate(mate_before_w, attacker)
    attacker_has_mate_after = _attacker_holds_forced_mate(mate_after_w, attacker)
    max_seq_plies = int(cfg.get("confidenceAndSharpness", {}).get("mateThreatMaxSequencePlies", 3))

    # Only tag mateThreat on mover when mate ORIGINATES or within first 3 plies of sequence!
    allow_move_mate_threat = attacker_has_mate_after and (
        (not attacker_had_mate_before) or (mate_sequence_ply_count < max_seq_plies)
    )

    played_pv = list(pos_before.get("playedMovePv") or [])
    move_tags = detect_tactics_along_pv(
        board_before=board_before,
        first_move=played_mv,
        pv_uci=played_pv,
        attacker_color=attacker,
        mate_white=mate_after_w,
        material_trace=pos_before.get("materialTrace"),
        win_after_attacker=win_after_mover,
        verify_pv=bool(played_pv),
        allow_mate_threat=allow_move_mate_threat,
        config=cfg,
    )

    # Extra safety guard: NEVER allow mateThreat on mover if opponent holds mate against mover
    if _attacker_holds_forced_mate(mate_after_w, opp) and "mateThreat" in move_tags:
        move_tags = [t for t in move_tags if t != "mateThreat"]

    # Check if mover left any own non-pawn piece hanging on board_after
    # Suppress noisy hangingPiece on forced single legal moves or quiet opening king moves (<= ply 12)
    moved_piece_obj = board_before.piece_at(played_mv.from_square)
    is_forced_single = sum(1 for _ in board_before.legal_moves) == 1
    ply_est = (board_before.fullmove_number - 1) * 2 + (1 if attacker == chess.WHITE else 2)
    is_opening_king_move = bool(
        moved_piece_obj is not None
        and moved_piece_obj.piece_type == chess.KING
        and ply_est <= 12
        and not board_before.is_check()
    )
    if not is_forced_single and not is_opening_king_move:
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
            ca_mover = flip_tb_category(str(ca).lower())
            if (cb_low == "win" and ca_mover != "win") or (cb_low == "draw" and ca_mover == "loss"):
                if "tablebaseBlunder" not in move_tags:
                    move_tags.append("tablebaseBlunder")

    refutation_tags: List[str] = []
    if is_critical_or_error and not board_after.is_game_over():
        threat_uci = pos_before.get("threatMoveUci") or pos_after.get("bestMove")
        threat_pv = list(pos_before.get("threatRefutationPv") or pos_after.get("pv") or [])
        if threat_uci:
            try:
                th_mv = chess.Move.from_uci(threat_uci)
                if th_mv in board_after.legal_moves:
                    # Refutation belongs to OPPONENT attacking mover!
                    refutation_tags = detect_tactics_along_pv(
                        board_before=board_after,
                        first_move=th_mv,
                        pv_uci=threat_pv,
                        attacker_color=opp,
                        mate_white=mate_after_w,
                        material_trace=None,
                        win_after_attacker=None,
                        verify_pv=bool(threat_pv),
                        allow_mate_threat=_attacker_holds_forced_mate(mate_after_w, opp),
                        config=cfg,
                    )
            except Exception:
                pass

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
                        mate_white=mate_before_w,
                        material_trace=None,
                        win_after_attacker=None,
                        verify_pv=bool(best_pv),
                        allow_mate_threat=_attacker_holds_forced_mate(mate_before_w, attacker),
                        config=cfg,
                    )
                    for t in missed_tags:
                        if t not in refutation_tags:
                            refutation_tags.append(t)
            except Exception:
                pass

    return move_tags, refutation_tags, endgame_type


def detect_strict_game_phase(board: chess.Board, ply: int, is_book: bool) -> str:
    if is_book:
        return "opening"
    non_pawn_w = 0
    non_pawn_b = 0
    non_king_count = 0
    for _, piece in board.piece_map().items():
        if piece.piece_type == chess.KING:
            continue
        non_king_count += 1
        if piece.piece_type == chess.PAWN:
            continue
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == chess.WHITE:
            non_pawn_w += val
        else:
            non_pawn_b += val
    if non_pawn_w <= 13 or non_pawn_b <= 13 or non_king_count <= 4:
        return "endgame"
    if ply <= 20:
        return "opening"
    return "middlegame"


TACTIC_PRIORITY_ORDER = (
    "checkmatePattern",
    "backRankMate",
    "tablebaseBlunder",
    "mateThreat",
    "fork",
    "discoveredCheck",
    "discoveredAttack",
    "pin",
    "skewer",
    "trappedPiece",
    "hangingPiece",
    "deflection",
    "attraction",
    "overloaded",
    "sacrifice",
    "promotion",
    "advancedPawn",
)


def sanitize_move_tactics(
    tags: List[str],
    *,
    classification: str,
    cp_loss: int,
    win_loss: float,
    mover_white: bool,
    mate_after_white: Optional[int],
    delivered_checkmate: bool,
    is_critical_move: bool = False,
    mate_event: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    v4.1 Strict tactical tag hygiene:
      - NEVER tag 'sacrifice' on inaccuracy/mistake/miss/blunder OR cpLoss > 20 OR winLoss > 2.0.
      - NEVER tag 'checkmatePattern' unless mover literally delivered checkmate.
      - NEVER tag 'mateThreat' unless mover holds forced mate after the move (never receiving side).
      - Cap tags on non-critical moves / delayed_mate at max 2 highest-priority tags.
    """
    cfg_cs = (config or DEFAULT_CONFIG).get("confidenceAndSharpness", {})
    sac_max_cp = int(cfg_cs.get("sacrificeMaxCpLoss", 20))
    sac_max_wl = float(cfg_cs.get("sacrificeMaxWinLoss", 2.0))
    max_non_crit = int(cfg_cs.get("maxNonCriticalTacticTags", 2))

    bad_classes = ("inaccuracy", "mistake", "miss", "blunder")
    mover_holds_mate = _attacker_holds_forced_mate(mate_after_white, mover_white)

    cleaned: List[str] = []
    seen: Set[str] = set()
    for t in tags:
        if t in seen:
            continue
        if t == "sacrifice" and (classification in bad_classes or cp_loss > sac_max_cp or win_loss > sac_max_wl):
            continue
        if t == "checkmatePattern" and not delivered_checkmate:
            continue
        if t == "mateThreat" and not mover_holds_mate:
            continue
        seen.add(t)
        cleaned.append(t)

    prio = {tid: idx for idx, tid in enumerate(TACTIC_PRIORITY_ORDER)}
    cleaned.sort(key=lambda tid: prio.get(tid, 99))

    if (not is_critical_move or mate_event == "delayed_mate") and len(cleaned) > max_non_crit:
        cleaned = cleaned[:max_non_crit]
    return cleaned


# Cross-module bindings (loaded after local definitions to avoid circular imports)

from .engine_io import (
    DEFAULT_CONFIG,
    OPENINGS_CACHE_PATH,
    OPENINGS_TSV_FILES,
    PIECE_VALUES,
    VENDOR_OPENINGS_DIR,
    flip_tb_category,
)
from .scoring import (
    fen_key4,
)
