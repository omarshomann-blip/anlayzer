#!/usr/bin/env python3
"""
Phase 3: Scheduled PGN Game Factory.

Fetches diverse legal PGNs (optional Lichess API for a configured user or local PGN inbox),
validates legality strictly via python-chess, deduplicates by canonical SAN SHA-256 against
Anchor 83, Blind Holdout, and the existing queue, and writes to queue/pending_games.json
(strictly isolated from scripts/anchor_83.json and holdout/).

Env vars (os.environ only):
  GAME_FACTORY_LICHESS_USER   Optional Lichess username to pull recent games from
  GAME_FACTORY_LOCAL_PGN      Optional local PGN file path to ingest
  GAME_FACTORY_MAX_GAMES      Max new games to add per run (default: 15)
  GAME_FACTORY_QUEUE_PATH     Optional output queue path (default: queue/pending_games.json)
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
from typing import Any, Dict, List, Set

import chess
import chess.pgn

REPO_ROOT = Path(__file__).resolve().parent.parent
ANCHOR_FILE = REPO_ROOT / "scripts" / "anchor_83.json"
HOLDOUT_FILE = REPO_ROOT / "holdout" / "holdout_games.json"
DEFAULT_QUEUE_PATH = REPO_ROOT / "queue" / "pending_games.json"
DEFAULT_MANIFEST_PATH = REPO_ROOT / "queue" / "factory_manifest.json"


def canonical_san_sha256(pgn_text: str) -> str:
    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if game is None:
        return ""
    board = game.board()
    sans: List[str] = []
    for mv in game.mainline_moves():
        if mv not in board.legal_moves:
            return ""
        sans.append(board.san(mv))
        board.push(mv)
    if len(sans) < 4:
        return ""
    return hashlib.sha256(" ".join(sans).encode("utf-8")).hexdigest()


def _load_existing_hashes() -> Set[str]:
    hashes: Set[str] = set()
    if ANCHOR_FILE.is_file():
        try:
            data = json.loads(ANCHOR_FILE.read_text(encoding="utf-8"))
            for g in data.get("games") or []:
                if isinstance(g, dict) and g.get("pgnSha256"):
                    hashes.add(str(g["pgnSha256"]))
        except Exception:
            pass
    if HOLDOUT_FILE.is_file():
        try:
            data = json.loads(HOLDOUT_FILE.read_text(encoding="utf-8"))
            for g in data.get("games") or []:
                if isinstance(g, dict) and g.get("pgn"):
                    h = canonical_san_sha256(str(g["pgn"]))
                    if h:
                        hashes.add(h)
        except Exception:
            pass
    return hashes


def _fetch_lichess_user_pgns(username: str, max_games: int) -> str:
    if not username:
        return ""
    url = f"https://lichess.org/api/games/user/{username}?max={max(1, min(30, max_games))}&pgnInJson=false&clocks=false&evals=false"
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/x-chess-pgn", "User-Agent": "chess-lab-factory/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            if resp.status == 200:
                return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError) as exc:
        print(f"FACTORY_WARN: Lichess fetch skipped ({type(exc).__name__}).")
    return ""


def ingest_pgn_stream(
    pgn_blob: str,
    seen_hashes: Set[str],
    max_new: int,
    source_label: str,
) -> List[Dict[str, Any]]:
    added: List[Dict[str, Any]] = []
    stream = io.StringIO(pgn_blob or "")
    while len(added) < max_new:
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        board = game.board()
        plies = 0
        legal = True
        for mv in game.mainline_moves():
            if mv not in board.legal_moves:
                legal = False
                break
            board.push(mv)
            plies += 1
        if not legal or plies < 8:
            continue
        exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
        pgn_clean = game.accept(exporter)
        san_hash = canonical_san_sha256(pgn_clean)
        if not san_hash or san_hash in seen_hashes:
            continue
        seen_hashes.add(san_hash)
        headers = game.headers
        result = headers.get("Result", "*")
        if result not in ("1-0", "0-1", "1/2-1/2"):
            result = "1/2-1/2"
        added.append({
            "id": f"q_{san_hash[:12]}",
            "source": source_label,
            "sanSha256": san_hash,
            "white": headers.get("White", "Unknown"),
            "black": headers.get("Black", "Unknown"),
            "result": result,
            "pliesCount": plies,
            "pgn": pgn_clean,
            "addedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        })
    return added


def main() -> int:
    queue_path = Path(os.environ.get("GAME_FACTORY_QUEUE_PATH", str(DEFAULT_QUEUE_PATH)))
    local_pgn_path = os.environ.get("GAME_FACTORY_LOCAL_PGN", "").strip()
    lichess_user = os.environ.get("GAME_FACTORY_LICHESS_USER", "").strip()
    max_raw = os.environ.get("GAME_FACTORY_MAX_GAMES", "15").strip()
    max_games = int(max_raw) if max_raw.isdigit() else 15

    queue_path.parent.mkdir(parents=True, exist_ok=True)
    existing_queue: List[Dict[str, Any]] = []
    if queue_path.is_file():
        try:
            loaded = json.loads(queue_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("games"), list):
                existing_queue = loaded["games"]
        except Exception:
            existing_queue = []

    seen = _load_existing_hashes()
    for g in existing_queue:
        if isinstance(g, dict) and g.get("sanSha256"):
            seen.add(str(g["sanSha256"]))

    newly_added: List[Dict[str, Any]] = []
    if local_pgn_path and Path(local_pgn_path).is_file():
        blob = Path(local_pgn_path).read_text(encoding="utf-8", errors="replace")
        newly_added.extend(ingest_pgn_stream(blob, seen, max_games, "local_pgn"))

    remaining = max(0, max_games - len(newly_added))
    if lichess_user and remaining > 0:
        blob = _fetch_lichess_user_pgns(lichess_user, remaining)
        if blob:
            newly_added.extend(ingest_pgn_stream(blob, seen, remaining, f"lichess:{lichess_user}"))

    merged = existing_queue + newly_added
    payload = {
        "schemaVersion": "1.0",
        "updatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "isolatedFromAnchorAndHoldout": True,
        "count": len(merged),
        "games": merged,
    }
    queue_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    manifest = {
        "updatedAtUtc": payload["updatedAtUtc"],
        "queueTotal": len(merged),
        "addedThisRun": len(newly_added),
        "sourceLichessUserConfigured": bool(lichess_user),
        "sourceLocalPgnUsed": bool(local_pgn_path and Path(local_pgn_path).is_file()),
    }
    DEFAULT_MANIFEST_PATH.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"FACTORY_SUMMARY: added={len(newly_added)} total={len(merged)} queue={queue_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
