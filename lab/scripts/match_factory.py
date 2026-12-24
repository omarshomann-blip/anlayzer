#!/usr/bin/env python3
"""
Phase 3 scheduled Match Factory for ChessLab v5.0 (scriptRev = 500).
Fetches legal public PGNs (plus optional PLAYER_USERNAME), validates every move via python-chess,
deduplicates against seen_hashes.json, Anchor 83, and Holdout (zero data leakage),
classifies games, and writes a capped batch to lab/data/queue/pending_games.json.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Set, Tuple

REPO_ROOT = Path(__file__).resolve().parents[2]
QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
SEEN_FILE = REPO_ROOT / "lab" / "data" / "queue" / "seen_hashes.json"
ANCHOR_FILE = REPO_ROOT / "lab" / "data" / "anchor83" / "anchor83_manifest.json"
HOLDOUT_FILE = REPO_ROOT / "lab" / "data" / "holdout" / "holdout_games.json"


def _load_json(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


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


def _fetch_text_safe(url: str, timeout: int = 12) -> str:
    req = urllib.request.Request(url, headers={"Accept": "application/x-chess-pgn", "User-Agent": "ChessLabMatchFactory/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError):
        return ""


def ingest_pgn_text(pgn_text: str, source: str, max_add: int = 20) -> Dict[str, Any]:
    import chess.pgn  # type: ignore

    pgn_hashes, fen_hashes = _load_protected_hashes()
    queue = _load_json(QUEUE_FILE, {"schemaVersion": "5.0", "scriptRev": 500, "count": 0, "games": []})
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

    # Cap total queue size for lightweight Android phone sync
    items = items[-60:]
    QUEUE_FILE.parent.mkdir(parents=True, exist_ok=True)
    QUEUE_FILE.write_text(json.dumps({
        "schemaVersion": "5.0",
        "scriptRev": 500,
        "count": len(items),
        "updatedUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "games": items,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    SEEN_FILE.write_text(json.dumps({
        "schemaVersion": "5.0",
        "pgnHashes": sorted(pgn_hashes)[-5000:],
        "fenHashes": sorted(fen_hashes)[-5000:],
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"added": added, "skipped": skipped, "invalid": invalid, "queueCount": len(items)}


def main() -> int:
    max_add = int(os.environ.get("FACTORY_MAX_GAMES", "15") or 15)
    player = os.environ.get("PLAYER_USERNAME", "").strip()
    sources: List[Tuple[str, str]] = []
    if player:
        sources.append(("player", f"https://lichess.org/api/games/user/{player}?max={max_add}&pgnInJson=false"))
    sources.append(("lichess_tv", f"https://lichess.org/api/tv/classical?nb={max_add}&pgnInJson=false"))

    total_added = 0
    for src_name, url in sources:
        txt = _fetch_text_safe(url)
        if not txt.strip():
            print(f"FACTORY_SKIP: source={src_name} empty_or_unreachable")
            continue
        res = ingest_pgn_text(txt, source=src_name, max_add=max(1, max_add - total_added))
        total_added += res["added"]
        print(f"FACTORY_SOURCE: {src_name} added={res['added']} skipped={res['skipped']} invalid={res['invalid']} queue={res['queueCount']}")
        if total_added >= max_add:
            break
    print(f"FACTORY_DONE: totalAdded={total_added}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
