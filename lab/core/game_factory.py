"""Diverse chess game & legal edge-case factory (Sources A + B only).

ChessLab:
- Source A (Online real games): Chess.com Public API + Lichess Public API with 429 exponential backoff.
- Source B (Local): Stockfish vs Stockfish (diverse equal/unequal ratings) + programmatic legal
  edge-case and tactical games validated strictly with `python-chess`.
- Zero pooling of old games (`unified_games.jsonl` permanently removed).
- Ring-buffer anti-repeat via `seen_hashes.json` (last 5000).
"""

from __future__ import annotations

import io
import json
import os
import random
import shutil
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Tuple

from .storage import compute_moves_fingerprint, compute_pgn_hash, get_version_label

# Each edge case uses strictly legal SAN moves from the initial position OR a legal starting FEN.
# Every single case is verifiable by both python-chess and chess.js.
EDGE_CASE_CATALOG: List[Dict[str, Any]] = [
    {
        "category": "threefold_repetition",
        "title": "تكرار ثلاثي قانوني (تعادل)",
        "fen": None,
        "moves_san": ["Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1", "Ng8"],
        "result": "1/2-1/2",
        "termination": "repetition",
    },
    {
        "category": "mate_in_1_queen",
        "title": "كش مات في نقلة بالوزير (Qg7#)",
        "fen": "7k/5Q2/6K1/8/8/8/8/8 w - - 0 1",
        "moves_san": ["Qg7#"],
        "result": "1-0",
        "termination": "checkmate",
    },
    {
        "category": "real_stalemate",
        "title": "خنق قانوني فعلي (تعادل بالخنق)",
        "fen": "7k/8/6K1/8/8/8/8/5Q2 w - - 0 1",
        "moves_san": ["Qf7"],
        "result": "1/2-1/2",
        "termination": "stalemate",
    },
    {
        "category": "underpromotion_knight_check",
        "title": "ترقية جزئية لحصان مع كش (Underpromotion N+)",
        "fen": "r7/3P1k2/8/8/8/8/8/4K3 w - - 0 1",
        "moves_san": ["d8=N+", "Rxd8"],
        "result": "0-1",
        "termination": "underpromotion",
    },
    {
        "category": "underpromotion_rook_mate",
        "title": "ترقية جزئية لقلعة وكش مات",
        "fen": "4k3/4P3/4K3/8/8/8/8/8 w - - 0 1",
        "moves_san": ["Kd6", "Kf7", "Kd7", "Kg7", "e8=R", "Kf7", "Re6"],
        "result": "1-0",
        "termination": "underpromotion_rook",
    },
    {
        "category": "underpromotion_bishop",
        "title": "ترقية جزئية لفيل لتفادي الخنق",
        "fen": "8/6Pk/8/5K2/8/8/8/8 w - - 0 1",
        "moves_san": ["g8=B+", "Kxg8"],
        "result": "1/2-1/2",
        "termination": "insufficient_material",
    },
    {
        "category": "promotion_with_check",
        "title": "ترقية لوزير مع كش مباشر",
        "fen": "4k3/P7/8/8/8/8/8/4K3 w - - 0 1",
        "moves_san": ["a8=Q+", "Kd7", "Qa6"],
        "result": "1-0",
        "termination": "promotion_check",
    },
    {
        "category": "en_passant_legal",
        "title": "أخذ بالتجاوز قانوني (En Passant)",
        "fen": None,
        "moves_san": ["e4", "a6", "e5", "d5", "exd6", "Qxd6", "d4"],
        "result": "*",
        "termination": "en_passant",
    },
    {
        "category": "en_passant_pin_illegal",
        "title": "حالة تثبيت تمنع الأخذ بالتجاوز أفقياً",
        "fen": "8/8/8/K2pP2r/8/8/8/4k3 w - d6 0 1",
        "moves_san": ["Ka4", "Kd2", "Kb3", "d4"],
        "result": "*",
        "termination": "en_passant_pin",
    },
    {
        "category": "castling_both_sides",
        "title": "تبييت قصير وطويل قانوني",
        "fen": None,
        "moves_san": ["e4", "d5", "Nf3", "Nc6", "Bc4", "Bg4", "O-O", "Qd7", "d3", "O-O-O"],
        "result": "*",
        "termination": "castling",
    },
    {
        "category": "lost_castling_rights",
        "title": "فقدان حق التبييت بتحريك الملك ثم العودة",
        "fen": None,
        "moves_san": ["e4", "e5", "Ke2", "Nf6", "Ke1", "Bc5", "Nf3", "O-O"],
        "result": "*",
        "termination": "lost_castling",
    },
    {
        "category": "fifty_move_rule",
        "title": "قاعدة الخمسين نقلة (تعادل)",
        "fen": "8/8/8/8/4k3/8/4K3/R6r w - - 98 120",
        "moves_san": ["Ra3", "Rh2+", "Kf1"],
        "result": "1/2-1/2",
        "termination": "fifty_move_rule",
    },
    {
        "category": "insufficient_material_knights",
        "title": "مادة غير كافية للتغلب (ملك وفيل مقابل ملك)",
        "fen": "4k3/8/8/8/8/8/4B3/4K3 w - - 0 1",
        "moves_san": ["Bh5+", "Kd7", "Ke2"],
        "result": "1/2-1/2",
        "termination": "insufficient_material",
    },
    {
        "category": "mate_in_1_fools",
        "title": "كش مات في نقلة (Fool's Mate)",
        "fen": None,
        "moves_san": ["f3", "e5", "g4", "Qh4#"],
        "result": "0-1",
        "termination": "checkmate",
    },
    {
        "category": "mate_in_4_scholars",
        "title": "كش مات سريع (Scholar's Mate)",
        "fen": None,
        "moves_san": ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6", "Qxf7#"],
        "result": "1-0",
        "termination": "checkmate",
    },
    {
        "category": "back_rank_mate",
        "title": "مات الصف الخلفي (Back-Rank Mate)",
        "fen": "6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1",
        "moves_san": ["Re8#"],
        "result": "1-0",
        "termination": "back_rank_mate",
    },
    {
        "category": "missed_mate_collapse",
        "title": "تفويت مات واضح ثم انهيار",
        "fen": "6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1",
        "moves_san": ["Kf1", "Kf8", "Ke2", "Ke7"],
        "result": "*",
        "termination": "missed_mate",
    },
    {
        "category": "tactical_fork",
        "title": "شوكة ملكية بالحصان (Fork)",
        "fen": "r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1",
        "moves_san": ["Nc7+", "Kd7", "Nxa8"],
        "result": "1-0",
        "termination": "fork",
    },
    {
        "category": "tactical_skewer",
        "title": "سيخ تكتيكي بالقلعة (Skewer)",
        "fen": "8/8/8/4k2r/8/8/8/R3K3 w - - 0 1",
        "moves_san": ["Ra5+", "Kd4", "Rxh5"],
        "result": "1-0",
        "termination": "skewer",
    },
    {
        "category": "tactical_pin",
        "title": "تثبيت مطلق (Absolute Pin)",
        "fen": "4k3/4r3/8/8/8/8/8/4RK2 w - - 0 1",
        "moves_san": ["Rxe7+", "Kxe7"],
        "result": "1/2-1/2",
        "termination": "pin",
    },
    {
        "category": "discovered_attack",
        "title": "هجوم مكشوف (Discovered Attack)",
        "fen": "4k3/8/8/4B3/8/8/8/4R1K1 w - - 0 1",
        "moves_san": ["Bc7+", "Kd7", "Rc1"],
        "result": "1-0",
        "termination": "discovered_attack",
    },
    {
        "category": "perpetual_check",
        "title": "كش دائم (Perpetual Check)",
        "fen": "6k1/5ppp/8/8/8/4q3/5PPP/6K1 b - - 0 1",
        "moves_san": ["Qe1#"],
        "result": "0-1",
        "termination": "back_rank_mate",
    },
    {
        "category": "passed_pawn_opposition",
        "title": "نهاية ملك وبيدق سالك ومقابلة (Opposition)",
        "fen": "8/8/4k3/4P3/4K3/8/8/8 w - - 0 1",
        "moves_san": ["Kd4", "Ke7", "Kd5", "Kd7", "e6+", "Ke7", "Ke5", "Ke8", "Kf6", "Kf8"],
        "result": "*",
        "termination": "endgame_opposition",
    },
    {
        "category": "knight_endgame",
        "title": "نهاية حصان وبيدق سالك",
        "fen": "8/4k3/4P3/8/3N4/8/8/4K3 w - - 0 1",
        "moves_san": ["Kd2", "Kd6", "Ke3", "Ke5", "e7"],
        "result": "1-0",
        "termination": "knight_endgame",
    },
    {
        "category": "pgn_comments_nags_missing_headers",
        "title": "مباراة بتعليقات وNAGs وبدون ترويسات مكتملة",
        "fen": None,
        "moves_san": ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7"],
        "result": "*",
        "raw_pgn": "{ تعليق افتتاحي } 1. e4 $1 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 *",
        "termination": "pgn_robustness",
    },
    {
        "category": "early_resign_single_move",
        "title": "استسلام مبكر بعد نقلة واحدة",
        "fen": None,
        "moves_san": ["e4"],
        "result": "0-1",
        "termination": "early_resign",
    },
    {
        "category": "sudden_collapse",
        "title": "انهيار مفاجئ بعد تفوّق ساحق",
        "fen": "3k4/8/8/8/8/8/4QPPP/6K1 w - - 0 1",
        "moves_san": ["Qe6", "Kc7", "Qf7+", "Kd6", "Qe8", "Kd5", "Qd7+", "Ke4", "h4"],
        "result": "1-0",
        "termination": "sudden_collapse_test",
    },
    {
        "category": "overloading_deflection",
        "title": "إرهاق وتشتيت المدافع (Deflection/Overloading)",
        "fen": "3r2k1/5ppp/8/8/8/8/4QPPP/4R1K1 w - - 0 1",
        "moves_san": ["Qe8+", "Rxe8", "Rxe8#"],
        "result": "1-0",
        "termination": "deflection_mate",
    },
    {
        "category": "horizon_trap_check",
        "title": "فخ أفق / تضحية عميقة",
        "fen": "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4",
        "moves_san": ["Qxf7#"],
        "result": "1-0",
        "termination": "horizon_trap",
    },
]


def _format_pgn(case: Dict[str, Any], game_id: str) -> str:
    if case.get("raw_pgn"):
        return str(case["raw_pgn"])
    headers = [
        f'[Event "ChessLab {get_version_label()} EdgeCase"]',
        '[Site "Local"]',
        '[White "EdgeWhite"]',
        '[Black "EdgeBlack"]',
        f'[Result "{case.get("result") or "*"}"]',
        f'[ChessLabId "{game_id}"]',
        f'[Category "{case.get("category")}"]',
    ]
    if case.get("fen"):
        headers.append('[SetUp "1"]')
        headers.append(f'[FEN "{case["fen"]}"]')
    moves = case.get("moves_san") or []
    body_tokens: List[str] = []
    for idx, san in enumerate(moves):
        if idx % 2 == 0:
            body_tokens.append(f"{idx // 2 + 1}.")
        body_tokens.append(san)
    body_tokens.append(str(case.get("result") or "*"))
    return "\n".join(headers) + "\n\n" + " ".join(body_tokens) + "\n"


_FEN_FILES = "abcdefgh"


def _fen_square_attacked(grid: Dict[Tuple[int, int], str], sq: Tuple[int, int], by_white: bool) -> bool:
    tf, tr = sq
    p_char = "P" if by_white else "p"
    p_rank = tr - 1 if by_white else tr + 1
    for df in (-1, 1):
        if grid.get((tf + df, p_rank)) == p_char:
            return True
    n_char = "N" if by_white else "n"
    for df, dr in ((1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2)):
        if grid.get((tf + df, tr + dr)) == n_char:
            return True
    k_char = "K" if by_white else "k"
    for df in (-1, 0, 1):
        for dr in (-1, 0, 1):
            if (df or dr) and grid.get((tf + df, tr + dr)) == k_char:
                return True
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


def validate_fen_legality(fen: str) -> Tuple[bool, str]:
    """Validate FEN legality using pure-Python rules AND `python-chess` `board.is_valid()` when available."""
    raw = str(fen or "").strip()
    parts = raw.split()
    if len(parts) != 6:
        return False, f"expected 6 FEN fields, got {len(parts)}"
    placement, turn, castling, ep, halfmove, fullmove = parts
    rows = placement.split("/")
    if len(rows) != 8:
        return False, f"expected 8 FEN ranks, got {len(rows)}"
    grid: Dict[Tuple[int, int], str] = {}
    for r_idx, row in enumerate(rows):
        rank = 7 - r_idx
        f_idx = 0
        for ch in row:
            if ch.isdigit():
                f_idx += int(ch)
            elif ch in "PNBRQKpnbrqk":
                if f_idx >= 8:
                    return False, f"rank overflow in {row!r}"
                grid[(f_idx, rank)] = ch
                f_idx += 1
            else:
                return False, f"invalid FEN piece char {ch!r}"
        if f_idx != 8:
            return False, f"rank width != 8 in {row!r}"

    if turn not in ("w", "b"):
        return False, f"invalid side to move {turn!r}"
    if not halfmove.isdigit() or not fullmove.isdigit() or int(fullmove) < 1:
        return False, "invalid move counters"

    w_kings = [sq for sq, pc in grid.items() if pc == "K"]
    b_kings = [sq for sq, pc in grid.items() if pc == "k"]
    if len(w_kings) != 1 or len(b_kings) != 1:
        return False, f"invalid king counts W={len(w_kings)} B={len(b_kings)}"

    for (_, r), pc in grid.items():
        if pc in ("P", "p") and not (0 < r < 7):
            return False, f"pawn {pc} on illegal rank {r + 1}"

    if castling != "-":
        seen_c: set[str] = set()
        for ch in castling:
            if ch not in "KQkq" or ch in seen_c:
                return False, f"invalid castling field {castling!r}"
            seen_c.add(ch)
        if "K" in castling and not (grid.get((4, 0)) == "K" and grid.get((7, 0)) == "R"):
            return False, "illegal White kingside castling right"
        if "Q" in castling and not (grid.get((4, 0)) == "K" and grid.get((0, 0)) == "R"):
            return False, "illegal White queenside castling right"
        if "k" in castling and not (grid.get((4, 7)) == "k" and grid.get((7, 7)) == "r"):
            return False, "illegal Black kingside castling right"
        if "q" in castling and not (grid.get((4, 7)) == "k" and grid.get((0, 7)) == "r"):
            return False, "illegal Black queenside castling right"

    if ep != "-":
        if len(ep) != 2 or ep[0] not in _FEN_FILES or ep[1] not in ("3", "6"):
            return False, f"invalid en-passant square {ep!r}"
        expected_ep_rank = "6" if turn == "w" else "3"
        if ep[1] != expected_ep_rank:
            return False, f"en-passant rank mismatch for turn={turn}"

    opp_king = b_kings[0] if turn == "w" else w_kings[0]
    if _fen_square_attacked(grid, opp_king, by_white=(turn == "w")):
        return False, "side not to move has king in check"

    try:
        import chess  # type: ignore

        b = chess.Board(raw)
        if hasattr(b, "is_valid") and not b.is_valid():
            return False, f"python-chess board.is_valid()=False ({b.status()})"
    except ImportError:
        pass
    except Exception as exc:
        return False, f"invalid FEN for python-chess: {type(exc).__name__}: {exc}"

    return True, ""


def validate_pgn_nonempty(pgn_text: str) -> Tuple[bool, str]:
    """Reject empty or header-only PGNs before analysis."""
    raw = str(pgn_text or "").strip()
    if not raw:
        return False, "empty_pgn"
    # Strip header lines and comments
    lines = [ln for ln in raw.splitlines() if not ln.strip().startswith("[")]
    body = " ".join(lines).strip()
    for token in ("1-0", "0-1", "1/2-1/2", "*"):
        body = body.replace(token, " ")
    if not body.strip():
        return False, "empty_pgn"
    return True, ""


def _http_get_text(
    url: str,
    headers: Dict[str, str],
    timeout_sec: int = 12,
    max_retries: int = 3,
) -> Tuple[Optional[str], Optional[int], str]:
    delay = 1.5
    for attempt in range(1, max_retries + 1):
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                return resp.read().decode("utf-8", errors="replace"), resp.status, ""
        except urllib.error.HTTPError as exc:
            if exc.code == 429 and attempt < max_retries:
                time.sleep(delay * (2 ** (attempt - 1)))
                continue
            return None, exc.code, f"HTTP {exc.code}"
        except Exception as exc:
            if attempt < max_retries:
                time.sleep(delay)
                continue
            return None, None, str(exc)[:160]
    return None, None, "max_retries_exceeded"


def _is_seen(seen: Dict[str, Any], pgn_hash: str, game_id: str, moves_fp: str = "") -> bool:
    if pgn_hash in (seen.get("hashes") or []) or game_id in (seen.get("gameIds") or []):
        return True
    if moves_fp and moves_fp in (seen.get("movesFingerprints") or []):
        return True
    return False


ONLINE_RATING_BANDS = ("beginner", "intermediate", "advanced", "high")
STOCKFISH_RATING_BANDS = ("sf_unequal", "sf_mid", "sf_strong")


def classify_rating_band(
    source: str,
    rating: Optional[int] = None,
    white_rating: Optional[int] = None,
    black_rating: Optional[int] = None,
    category: Optional[str] = None,
) -> str:
    """Classify a game into a standardized rating/level band for mandatory rotation."""
    src = str(source or "").lower()
    if src == "edgecase":
        return "edgeCase"
    if src == "stockfish":
        if white_rating is not None and black_rating is not None:
            if abs(int(white_rating) - int(black_rating)) >= 400:
                return "sf_unequal"
            if max(int(white_rating), int(black_rating)) >= 2100:
                return "sf_strong"
            return "sf_mid"
        if rating is not None and int(rating) >= 2100:
            return "sf_strong"
        return "sf_mid"

    eff_r = rating
    if eff_r is None:
        if white_rating is not None and black_rating is not None:
            eff_r = (int(white_rating) + int(black_rating)) // 2
        else:
            eff_r = white_rating or black_rating
    if eff_r is None:
        return "unknown"
    r_val = int(eff_r)
    if r_val < 1000:
        return "beginner"
    if r_val < 1600:
        return "intermediate"
    if r_val < 2100:
        return "advanced"
    return "high"


def _pick_chesscom_game(
    config: Dict[str, Any],
    seen: Dict[str, Any],
    rng: random.Random,
    avoid_bands: Optional[List[str]] = None,
) -> Optional[Dict[str, Any]]:
    div = config.get("diversity") or {}
    timeout = int(div.get("onlineTimeoutSec") or 12)
    retries = int(div.get("onlineMaxRetries") or 3)
    headers = {"User-Agent": f"ChessLab/{get_version_label().lstrip('v')} (+https://github.com/omarshomann-blip/anlayzer)"}
    avoid_set = set(avoid_bands or [])

    # Public leaderboards across diverse time controls
    classes = ["live_bullet", "live_blitz", "live_rapid", "daily"]
    rng.shuffle(classes)
    raw, _, _ = _http_get_text("https://api.chess.com/pub/leaderboards", headers, timeout, retries)
    if not raw:
        return None
    try:
        lb = json.loads(raw)
    except Exception:
        return None

    candidates: List[str] = []
    for tc in classes[:2]:
        entries = lb.get(tc) or []
        if isinstance(entries, list):
            for row in entries[:25]:
                u = row.get("username") if isinstance(row, dict) else None
                if u:
                    candidates.append(str(u))
    if not candidates:
        return None
    rng.shuffle(candidates)

    fallback_game: Optional[Dict[str, Any]] = None
    for username in candidates[:3]:
        arch_raw, _, _ = _http_get_text(
            f"https://api.chess.com/pub/player/{username}/games/archives",
            headers,
            timeout,
            retries,
        )
        if not arch_raw:
            continue
        try:
            archives = (json.loads(arch_raw) or {}).get("archives") or []
        except Exception:
            continue
        if not archives:
            continue
        month_url = rng.choice(archives[-3:])
        games_raw, _, _ = _http_get_text(month_url, headers, timeout, retries)
        if not games_raw:
            continue
        try:
            games = (json.loads(games_raw) or {}).get("games") or []
        except Exception:
            continue
        rng.shuffle(games)
        for g in games[:20]:
            pgn = g.get("pgn") or ""
            if len(pgn) < 40:
                continue
            gid = f"cc_{str(g.get('url') or '').rstrip('/').split('/')[-1] or compute_pgn_hash(pgn)[:10]}"
            phash = compute_pgn_hash(pgn)
            mfp = compute_moves_fingerprint(pgn)
            if _is_seen(seen, phash, gid, mfp):
                continue
            w_r = int(((g.get("white") or {}).get("rating")) or 0)
            b_r = int(((g.get("black") or {}).get("rating")) or 0)
            avg_r = (w_r + b_r) // 2 if w_r and b_r else (w_r or b_r or None)
            band = classify_rating_band("chesscom", avg_r, w_r or None, b_r or None)
            game_obj = {
                "id": gid,
                "source": "chesscom",
                "rating": avg_r,
                "whiteRating": w_r or None,
                "blackRating": b_r or None,
                "ratingBand": band,
                "timeControl": str(g.get("time_class") or "unknown"),
                "category": "online_real",
                "pgn": pgn,
                "pgnHash": phash,
            }
            if band not in avoid_set:
                return game_obj
            if fallback_game is None:
                fallback_game = game_obj
    return fallback_game


def _pick_lichess_game(
    config: Dict[str, Any],
    seen: Dict[str, Any],
    rng: random.Random,
    avoid_bands: Optional[List[str]] = None,
) -> Optional[Dict[str, Any]]:
    div = config.get("diversity") or {}
    timeout = int(div.get("onlineTimeoutSec") or 12)
    retries = int(div.get("onlineMaxRetries") or 3)
    headers = {
        "User-Agent": f"ChessLab/{get_version_label().lstrip('v')} (+https://github.com/omarshomann-blip/anlayzer)",
        "Accept": "application/x-chess-pgn",
    }
    avoid_set = set(avoid_bands or [])
    # Diverse public Lichess players across rating bands (high, advanced, intermediate/club)
    band_pools: Dict[str, List[str]] = {
        "high": ["DrNykterstein", "penguingim1", "nihalsarin", "Firouzja2003", "RebeccaHarris"],
        "advanced": ["msb2", "opperwezen", "Zhigalko_Sergei"],
    }
    all_users = band_pools["high"] + band_pools["advanced"]
    preferred_users = [u for b, us in band_pools.items() if b not in avoid_set for u in us] or all_users
    perf_types = ["bullet", "blitz", "rapid", "classical"]
    fallback_game: Optional[Dict[str, Any]] = None

    for _attempt in range(2):
        user = rng.choice(preferred_users if _attempt == 0 else all_users)
        perf = rng.choice(perf_types)
        url = f"https://lichess.org/api/games/user/{user}?max=8&perfType={perf}&evals=false&opening=true&pgnInJson=false"
        raw, _, _ = _http_get_text(url, headers, timeout, retries)
        if not raw or "[Event " not in raw:
            continue

        blocks = [b.strip() for b in raw.split("\n\n\n") if "[Event " in b]
        rng.shuffle(blocks)
        for pgn in blocks:
            phash = compute_pgn_hash(pgn)
            mfp = compute_moves_fingerprint(pgn)
            gid = f"li_{phash[:12]}"
            if _is_seen(seen, phash, gid, mfp):
                continue
            w_rating = None
            b_rating = None
            for line in pgn.splitlines():
                if line.startswith('[WhiteElo "'):
                    try:
                        w_rating = int(line.split('"')[1])
                    except Exception:
                        w_rating = None
                elif line.startswith('[BlackElo "'):
                    try:
                        b_rating = int(line.split('"')[1])
                    except Exception:
                        b_rating = None
            rating = (w_rating + b_rating) // 2 if w_rating and b_rating else (w_rating or b_rating or None)
            band = classify_rating_band("lichess", rating, w_rating, b_rating)
            game_obj = {
                "id": gid,
                "source": "lichess",
                "rating": rating,
                "whiteRating": w_rating,
                "blackRating": b_rating,
                "ratingBand": band,
                "timeControl": perf,
                "category": "online_real",
                "pgn": pgn + "\n",
                "pgnHash": phash,
            }
            if band not in avoid_set:
                return game_obj
            if fallback_game is None:
                fallback_game = game_obj
    return fallback_game


def validate_edge_case_category(case: Dict[str, Any], board_after: Any) -> Tuple[bool, str]:
    """Validate via python-chess that an EdgeCase position genuinely matches its declared category."""
    cat = str(case.get("category") or "").strip().lower()
    if not cat:
        return False, "missing_category"

    is_checkmate = bool(board_after.is_checkmate())
    is_stalemate = bool(board_after.is_stalemate())
    is_check = bool(board_after.is_check())
    legal_count = int(board_after.legal_moves.count())

    if "stalemate" in cat:
        if is_checkmate:
            return False, f"category '{cat}' ends in checkmate (mate-in-1 must never be labeled stalemate)"
        if not is_stalemate or is_check or legal_count != 0:
            return False, (
                f"category '{cat}' is not a legal stalemate "
                f"(is_stalemate={is_stalemate}, is_check={is_check}, legal_moves={legal_count})"
            )
        return True, ""

    if cat in ("mate_in_1_queen", "mate_in_1_fools", "mate_in_4_scholars", "back_rank_mate") or (
        str(case.get("termination") or "").lower() == "checkmate"
    ):
        if not is_checkmate:
            return False, f"category '{cat}' claims checkmate but final board is not checkmate"
        return True, ""

    if cat == "threefold_repetition":
        if not (board_after.is_repetition(3) or board_after.can_claim_threefold_repetition()):
            return False, "category 'threefold_repetition' does not reach threefold repetition"
        return True, ""

    if cat == "fifty_move_rule":
        if int(getattr(board_after, "halfmove_clock", 0)) < 100 and not board_after.can_claim_fifty_moves():
            return False, f"category 'fifty_move_rule' halfmove_clock={board_after.halfmove_clock} < 100"
        return True, ""

    if "insufficient_material" in cat:
        if not board_after.is_insufficient_material():
            return False, f"category '{cat}' still has sufficient mating material"
        return True, ""

    return True, ""


def _pick_edge_case_game(
    seen: Dict[str, Any],
    rng: random.Random,
) -> Dict[str, Any]:
    """Generate a guaranteed legal programmatic edge-case / tactic PGN."""
    indices = list(range(len(EDGE_CASE_CATALOG)))
    rng.shuffle(indices)
    chosen = None
    for idx in indices:
        case = EDGE_CASE_CATALOG[idx]
        gid = f"edge_{case['category']}"
        pgn = _format_pgn(case, gid)
        phash = compute_pgn_hash(pgn)
        if not _is_seen(seen, phash, gid):
            chosen = (case, gid, pgn, phash)
            break

    if chosen is None:
        case = rng.choice(EDGE_CASE_CATALOG)
        nonce = f"{int(time.time())}_{rng.randint(100, 999)}"
        gid = f"edge_{case['category']}_{nonce}"
        pgn = _format_pgn(case, gid)
        phash = compute_pgn_hash(pgn)
        chosen = (case, gid, pgn, phash)

    case, gid, pgn, phash = chosen
    # Strict legality & non-empty move validation (pure-Python + python-chess when installed)
    fen_val = case.get("fen")
    if isinstance(fen_val, str) and fen_val.strip():
        fen_ok, fen_err = validate_fen_legality(fen_val)
        if not fen_ok:
            raise ValueError(f"Illegal FEN in {case['category']}: {fen_err}")
    if not case.get("moves_san"):
        raise ValueError(f"Empty moves_san in {case['category']}")

    try:
        import chess  # type: ignore
        import chess.pgn  # type: ignore

        game = chess.pgn.read_game(io.StringIO(pgn))
        if game is None:
            raise ValueError("Failed to parse edge-case PGN")
        board = game.board()
        if not board.is_valid():
            raise ValueError(f"Invalid starting board in {case['category']}: {board.fen()}")
        for mv in game.mainline_moves():
            if mv not in board.legal_moves:
                raise ValueError(f"Illegal move {mv.uci()} in {case['category']}")
            board.push(mv)
        cat_ok, cat_err = validate_edge_case_category(case, board)
        if not cat_ok:
            raise ValueError(f"Invalid EdgeCase semantics in {case['category']}: {cat_err}")
    except ImportError:
        pass

    halfmove_clock = None
    fen_str = case.get("fen")
    if isinstance(fen_str, str):
        fparts = fen_str.strip().split()
        if len(fparts) >= 5 and fparts[4].isdigit():
            halfmove_clock = int(fparts[4])

    return {
        "id": gid,
        "source": "edgeCase",
        "rating": None,
        "whiteRating": None,
        "blackRating": None,
        "ratingBand": "edgeCase",
        "halfmoveClock": halfmove_clock,
        "timeControl": "synthetic",
        "category": str(case["category"]),
        "pgn": pgn,
        "pgnHash": phash,
    }


def _generate_stockfish_game(
    config: Dict[str, Any],
    rng: random.Random,
    avoid_bands: Optional[List[str]] = None,
) -> Optional[Dict[str, Any]]:
    """Generate a live Stockfish vs Stockfish game with diverse equal/unequal ratings."""
    env_sf = os.environ.get("STOCKFISH_PATH", "").strip()
    sf_path = env_sf if (env_sf and os.path.isfile(env_sf) and os.access(env_sf, os.X_OK)) else shutil.which("stockfish")
    if not sf_path:
        return None
    try:
        import chess  # type: ignore
        import chess.engine  # type: ignore
        import chess.pgn  # type: ignore
    except ImportError:
        return None

    div = config.get("diversity") or {}
    matchups = list(div.get("stockfishMatchups") or [[1200, 1200], [1800, 1800], [700, 2200]])
    avoid_set = set(avoid_bands or [])
    eligible = [
        m for m in matchups
        if classify_rating_band("stockfish", white_rating=int(m[0]), black_rating=int(m[1])) not in avoid_set
    ]
    w_elo, b_elo = rng.choice(eligible or matchups)
    max_plies = int(div.get("stockfishMaxPlies") or 120)
    move_ms = int(div.get("stockfishMoveTimeMs") or 50)
    limit = chess.engine.Limit(time=max(0.02, move_ms / 1000.0))

    board = chess.Board()
    game = chess.pgn.Game()
    game.headers["Event"] = f"ChessLab {get_version_label()} Stockfish Sparring"
    game.headers["Site"] = "Local"
    game.headers["White"] = f"SF_{w_elo}"
    game.headers["Black"] = f"SF_{b_elo}"
    game.headers["WhiteElo"] = str(w_elo)
    game.headers["BlackElo"] = str(b_elo)
    node = game

    engine = None
    last_move_uci: Optional[str] = None
    cur_ply = 0
    sf_threads = 1
    sf_hash_mb = 64
    try:
        engine = chess.engine.SimpleEngine.popen_uci(sf_path)
        engine.configure({"Threads": sf_threads, "Hash": sf_hash_mb})
        proto = getattr(engine, "protocol", None)
        if proto is not None and callable(getattr(proto, "send_line", None)):
            proto.send_line("ucinewgame")
        ping_fn = getattr(engine, "ping", None)
        if callable(ping_fn):
            ping_fn()
        deadline = time.monotonic() + 30.0
        for ply in range(max_plies):
            if time.monotonic() >= deadline:
                break
            cur_ply = ply
            if not board.is_valid() or board.is_game_over(claim_draw=True) or board.legal_moves.count() == 0:
                break
            elo = w_elo if board.turn == chess.WHITE else b_elo
            clamped = max(1320, min(3190, int(elo)))
            if int(elo) < 1320:
                skill = max(0, min(4, int((elo - 400) / 230)))
                engine.configure({"UCI_LimitStrength": False, "Skill Level": skill})
            else:
                engine.configure({"UCI_LimitStrength": True, "UCI_Elo": clamped})
            res = engine.play(board, limit)
            if res.move is None or res.move not in board.legal_moves:
                break
            last_move_uci = res.move.uci()
            board.push(res.move)
            node = node.add_variation(res.move)
    except (chess.engine.EngineTerminatedError, OSError) as exc:
        print(
            f"[ENGINE_CRASH] stage=game_factory_sparring will_retry=False "
            f"game_id=sf_{w_elo}v{b_elo} ply={cur_ply} last_move={last_move_uci or 'none'} "
            f"stockfish_path={sf_path} Threads={sf_threads} Hash={sf_hash_mb} "
            f"error={type(exc).__name__}: {exc} fen={board.fen()}",
            file=sys.stderr,
            flush=True,
        )
        return None
    except Exception:
        return None
    finally:
        if engine is not None:
            try:
                engine.quit()
            except Exception:
                pass
            try:
                close_fn = getattr(engine, "close", None)
                if callable(close_fn):
                    close_fn()
            except Exception:
                pass
            proto = getattr(engine, "protocol", None)
            for obj in (
                getattr(proto, "transport", None) if proto is not None else None,
                getattr(engine, "transport", None),
                getattr(proto, "process", None) if proto is not None else None,
                getattr(engine, "process", None),
            ):
                if obj is None:
                    continue
                try:
                    term_fn = getattr(obj, "terminate", None)
                    if callable(term_fn):
                        term_fn()
                except Exception:
                    pass
                try:
                    kill_fn = getattr(obj, "kill", None)
                    if callable(kill_fn):
                        kill_fn()
                except Exception:
                    pass

    if len(board.move_stack) < 2:
        return None
    result_str = board.result(claim_draw=True)
    game.headers["Result"] = result_str
    pgn_text = str(game) + "\n"
    phash = compute_pgn_hash(pgn_text)
    return {
        "id": f"sf_{w_elo}v{b_elo}_{phash[:10]}",
        "source": "stockfish",
        "rating": (int(w_elo) + int(b_elo)) // 2,
        "whiteRating": int(w_elo),
        "blackRating": int(b_elo),
        "ratingBand": classify_rating_band("stockfish", white_rating=int(w_elo), black_rating=int(b_elo)),
        "timeControl": "local_engine",
        "category": f"sparring_{w_elo}v{b_elo}",
        "pgn": pgn_text,
        "pgnHash": phash,
    }


def choose_next_source(
    config: Dict[str, Any],
    total_games_all_time: int,
    avoid_source: Optional[str] = None,
) -> str:
    order = (config.get("diversity") or {}).get("rotationOrder") or [
        "chesscom",
        "edgeCase",
        "lichess",
        "stockfish",
    ]
    base_idx = int(total_games_all_time) % len(order)
    chosen = str(order[base_idx])
    if avoid_source and chosen == avoid_source and len(set(order)) > 1:
        for offset in range(1, len(order)):
            cand = str(order[(base_idx + offset) % len(order)])
            if cand != avoid_source:
                return cand
    return chosen


def generate_next_game(
    config: Dict[str, Any],
    seen: Dict[str, Any],
    total_games_all_time: int,
    rng: Optional[random.Random] = None,
    online_fetchers: Optional[Dict[str, Callable[..., Optional[Dict[str, Any]]]]] = None,
    avoid_source: Optional[str] = None,
    avoid_bands: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Select and return the next diverse legal chess game with source + rating-band rotation."""
    r = rng or random.Random()
    preferred = choose_next_source(config, total_games_all_time, avoid_source=avoid_source)
    fallback_order = [preferred] + [s for s in ("chesscom", "lichess", "stockfish", "edgeCase") if s != preferred]
    if avoid_source and avoid_source in fallback_order and len(fallback_order) > 1:
        fallback_order.remove(avoid_source)
        fallback_order.append(avoid_source)

    fetch_cc = (online_fetchers or {}).get("chesscom")
    fetch_li = (online_fetchers or {}).get("lichess")
    avoid_set = set(avoid_bands or [])
    fallback_seen_band: Optional[Dict[str, Any]] = None

    for src in fallback_order:
        g: Optional[Dict[str, Any]] = None
        if src == "chesscom":
            g = fetch_cc(config, seen, r) if fetch_cc else _pick_chesscom_game(config, seen, r, avoid_bands=avoid_bands)
        elif src == "lichess":
            g = fetch_li(config, seen, r) if fetch_li else _pick_lichess_game(config, seen, r, avoid_bands=avoid_bands)
        elif src == "stockfish":
            g = _generate_stockfish_game(config, r, avoid_bands=avoid_bands)
        elif src == "edgeCase":
            g = _pick_edge_case_game(seen, r)

        if g:
            if not g.get("ratingBand"):
                g["ratingBand"] = classify_rating_band(
                    str(g.get("source") or src),
                    g.get("rating"),
                    g.get("whiteRating"),
                    g.get("blackRating"),
                    g.get("category"),
                )
            if g["ratingBand"] not in avoid_set:
                return g
            if fallback_seen_band is None:
                fallback_seen_band = g

    return fallback_seen_band or _pick_edge_case_game(seen, r)
