#!/usr/bin/env python3
"""
Phase 3 scheduled Match Factory for ChessLab v5.0 (scriptRev = 510).
Fetches legal public PGNs (plus optional PLAYER_USERNAME), validates every move via python-chess,
deduplicates against seen_hashes.json, Anchor 83, and Holdout (zero data leakage),
classifies games, and writes a capped batch to lab/data/queue/pending_games.json.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Set, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from state_guard import safe_read_json, safe_write_json

QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
SEEN_FILE = REPO_ROOT / "lab" / "data" / "queue" / "seen_hashes.json"
ANCHOR_FILE = REPO_ROOT / "lab" / "data" / "anchor83" / "anchor83_manifest.json"
HOLDOUT_FILE = REPO_ROOT / "lab" / "data" / "holdout" / "holdout_games.json"
LOCAL_RESERVE_FILE = REPO_ROOT / "lab" / "data" / "core8" / "core8_games.json"


def _load_json(path: Path, default: Any) -> Any:
    return safe_read_json(path, default=default)


def _load_protected_hashes() -> Tuple[Set[str], Set[str]]:
    seen = _load_json(SEEN_FILE, {"pgnHashes": [], "fenHashes": []})
    pgn_hashes: Set[str] = set(seen.get("pgnHashes") or [])
    fen_hashes: Set[str] = set(seen.get("fenHashes") or [])

    anchor = _load_json(ANCHOR_FILE, {})
    for g in anchor.get("games") or []:
        if g.get("pgnSha256"):
            pgn_hashes.add(str(g["pgnSha256"]))
    holdout = _load_json(HOLDOUT_FILE, {})
    for g in holdout.get("games") or []:
        if g.get("pgnSha256"):
            pgn_hashes.add(str(g["pgnSha256"]))
    return pgn_hashes, fen_hashes


def _classify_game(plies: int, has_sac: bool, source: str) -> str:
    if source == "player":
        return "مباراة لاعب"
    if has_sac:
        return "تضحية"
    if plies <= 24:
        return "مات/افتتاح"
    if plies >= 80:
        return "نهاية"
    return "تكتيك"


def _fetch_text_safe(url: str, accept: str = "application/x-chess-pgn", timeout: int = 12) -> str:
    req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": "ChessLabMatchFactory/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError):
        return ""


def fetch_chesscom_pgns(username: str, max_games: int = 15) -> str:
    """
    Fetches latest public monthly archive PGNs from Chess.com for PLAYER_USERNAME.
    """
    clean_user = (username or "").strip().lower()
    if not clean_user:
        return ""
    arch_raw = _fetch_text_safe(f"https://api.chess.com/pub/player/{clean_user}/games/archives", accept="application/json")
    if not arch_raw:
        return ""
    try:
        archives = (json.loads(arch_raw) or {}).get("archives") or []
    except Exception:
        return ""
    if not isinstance(archives, list) or not archives:
        return ""
    latest_url = str(archives[-1]).rstrip("/")
    if not latest_url.startswith("https://api.chess.com/"):
        return ""
    games_raw = _fetch_text_safe(latest_url, accept="application/json")
    if not games_raw:
        return ""
    try:
        games = (json.loads(games_raw) or {}).get("games") or []
    except Exception:
        return ""
    pgns: List[str] = []
    for g in reversed(games):
        if isinstance(g, dict) and g.get("pgn"):
            pgns.append(str(g["pgn"]))
            if len(pgns) >= max_games:
                break
    return "\n\n".join(pgns)


def load_local_reserve_pgns(path: Path = LOCAL_RESERVE_FILE) -> str:
    """
    Safe local fallback reserve (never reads holdout).
    """
    if "holdout" in str(path).lower():
        return ""
    data = _load_json(path, {})
    pgns = [str(g["pgn"]) for g in (data.get("games") or []) if isinstance(g, dict) and g.get("pgn")]
    return "\n\n".join(pgns)


def ingest_pgn_text(pgn_text: str, source: str, max_add: int = 20) -> Dict[str, Any]:
    import chess.pgn  # type: ignore

    pgn_hashes, fen_hashes = _load_protected_hashes()
    queue = _load_json(QUEUE_FILE, {"schemaVersion": "5.0", "scriptRev": 510, "count": 0, "games": []})
    items: List[Dict[str, Any]] = list(queue.get("games") or [])
    added = 0
    skipped = 0
    invalid = 0
    stream = io.StringIO(pgn_text or "")

    while added < max_add:
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        board = game.board()
        sans: List[str] = []
        early_fen = ""
        mid_fen = ""
        try:
            for idx, mv in enumerate(game.mainline_moves(), start=1):
                if mv not in board.legal_moves:
                    raise ValueError("illegal_move")
                sans.append(board.san(mv))
                board.push(mv)
                if idx == 12:
                    early_fen = board.fen()
                elif idx == 30:
                    mid_fen = board.fen()
        except Exception:
            invalid += 1
            continue

        if len(sans) < 12:
            skipped += 1
            continue
        p_hash = hashlib.sha256(" ".join(sans).encode("utf-8")).hexdigest()
        f_hash = hashlib.sha256(f"{early_fen}|{mid_fen}".encode("utf-8")).hexdigest()
        if p_hash in pgn_hashes or (early_fen and f_hash in fen_hashes):
            skipped += 1
            continue

        pgn_hashes.add(p_hash)
        fen_hashes.add(f_hash)
        exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
        items.append({
            "id": f"fac_{p_hash[:12]}",
            "source": source,
            "category": _classify_game(len(sans), "x" in " ".join(sans[-6:]), source),
            "plies": len(sans),
            "pgnSha256": p_hash,
            "addedUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "pgn": game.accept(exporter),
        })
        added += 1

    # Cap total queue size for lightweight Android phone sync with atomic .bak write
    items = items[-60:]
    safe_write_json(QUEUE_FILE, {
        "schemaVersion": "5.0",
        "scriptRev": 510,
        "count": len(items),
        "updatedUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "games": items,
    })
    safe_write_json(SEEN_FILE, {
        "schemaVersion": "5.0",
        "pgnHashes": sorted(pgn_hashes)[-5000:],
        "fenHashes": sorted(fen_hashes)[-5000:],
    })
    return {"added": added, "skipped": skipped, "invalid": invalid, "queueCount": len(items)}


def main() -> int:
    max_add = int(os.environ.get("FACTORY_MAX_GAMES", "15") or 15)
    player = os.environ.get("PLAYER_USERNAME", "").strip()
    sources: List[Tuple[str, Any]] = []
    # Fallback source order:
    # 1) Public Lichess (+ player Lichess if configured)
    # 2) Chess.com public archive (when PLAYER_USERNAME is set)
    # 3) Local reserve fallback (deduplicated strictly by move-sequence SHA-256)
    sources.append(("lichess_tv", lambda need: _fetch_text_safe(f"https://lichess.org/api/tv/classical?nb={need}&pgnInJson=false")))
    if player:
        sources.append(("lichess_player", lambda need: _fetch_text_safe(f"https://lichess.org/api/games/user/{player}?max={need}&pgnInJson=false")))
        sources.append(("chesscom_archive", lambda need: fetch_chesscom_pgns(player, max_games=need)))
    sources.append(("local_reserve", lambda _need: load_local_reserve_pgns()))

    total_added = 0
    for src_name, fetcher in sources:
        need = max(1, max_add - total_added)
        txt = fetcher(need)
        if not txt.strip():
            print(f"FACTORY_SKIP: source={src_name} empty_or_unreachable")
            continue
        res = ingest_pgn_text(txt, source=src_name, max_add=need)
        total_added += res["added"]
        print(f"FACTORY_SOURCE: {src_name} added={res['added']} skipped={res['skipped']} invalid={res['invalid']} queue={res['queueCount']}")
        if total_added >= max_add:
            break
    print(f"FACTORY_DONE: totalAdded={total_added}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
