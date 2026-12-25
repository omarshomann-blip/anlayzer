#!/usr/bin/env python3
"""
Multi-Source Match Factory + Engine-vs-Engine Generator for ChessLab v5.0 (scriptRev = 520).
Sources (in fallback & diversity order):
  1) Lichess public API (tv/classical, tv/blitz, tv/bullet, tv/rapid, tv/bot, optional PLAYER_USERNAME, broadcasts)
  2) Chess.com public monthly archives (PLAYER_USERNAME or public titled players)
  3) Open RSS feeds / public PGN links / reachable public YouTube descriptions
     (configured via FACTORY_RSS_URLS, FACTORY_YOUTUBE_URLS, FACTORY_PGN_URLS)
  4) Local Stockfish 17.1 vs Stockfish 17.1 generator (UCI_LimitStrength=true, Elo 1200..max, diverse openings)
All games are strictly validated, deduplicated by move-sequence SHA-256 (zero Holdout leakage),
tagged internally with group + Arabic category, and appended directly to lab/pool/unified_games.jsonl.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import random
import re
import shutil
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from state_guard import safe_read_json, safe_write_json

SCRIPT_REV = 530
SCHEMA_VERSION = "5.0"

POOL_FILE = REPO_ROOT / "lab" / "pool" / "unified_games.jsonl"
QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
SEEN_FILE = REPO_ROOT / "lab" / "data" / "queue" / "seen_hashes.json"
ANCHOR_FILE = REPO_ROOT / "lab" / "data" / "anchor83" / "anchor83_manifest.json"
HOLDOUT_FILE = REPO_ROOT / "lab" / "data" / "holdout" / "holdout_games.json"
LOCAL_RESERVE_FILE = REPO_ROOT / "lab" / "data" / "core8" / "core8_games.json"

DIVERSE_OPENINGS: List[List[str]] = [
    ["e2e4", "c7c5", "g1f3", "d7d6"],            # Sicilian
    ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5"],    # Ruy Lopez
    ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"],    # Italian
    ["e2e4", "e7e6", "d2d4", "d7d5"],            # French
    ["e2e4", "c7c6", "d2d4", "d7d5"],            # Caro-Kann
    ["d2d4", "d7d5", "c2c4", "e7e6"],            # Queen's Gambit Declined
    ["d2d4", "g8f6", "c2c4", "g7g6"],            # King's Indian / Grunfeld
    ["d2d4", "g8f6", "c2c4", "e7e6"],            # Nimzo / QID
    ["c2c4", "e7e5", "b1c3", "g8f6"],            # English
    ["g1f3", "d7d5", "g2g3", "g8f6"],            # Reti / KIA
    ["e2e4", "d7d5", "e4d5", "d8d5"],            # Scandinavian
    ["e2e4", "g7g6", "d2d4", "f8g7"],            # Modern
    ["d2d4", "f7f5", "g2g3", "g8f6"],            # Dutch
    ["e2e4", "e7e5", "f2f4", "e5f4"],            # King's Gambit
]

VALID_CATEGORIES = ("تكتيك", "تضحية", "افتتاح", "نهاية", "دفاع", "مات", "بوت ضد بوت")
PGN_URL_RE = re.compile(r"https?://[^\s<>\"']+\.pgn(?:\?[^\s<>\"']*)?", re.IGNORECASE)
PGN_MOVE_BLOCK_RE = re.compile(r"(?:^|\n)\s*1\.\s*[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?\s+[\s\S]{40,2500}")


def _now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_json(path: Path, default: Any) -> Any:
    return safe_read_json(path, default=default)


def load_unified_pool(pool_path: Path = POOL_FILE) -> List[Dict[str, Any]]:
    if not pool_path.is_file():
        return []
    records: List[Dict[str, Any]] = []
    for raw in pool_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict) and obj.get("pgn"):
                records.append(obj)
        except Exception:
            continue
    return records


def save_unified_pool(records: List[Dict[str, Any]], pool_path: Path = POOL_FILE) -> None:
    pool_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = pool_path.with_suffix(".jsonl.tmp")
    content = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records)
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(pool_path)


def count_unified_pool(pool_path: Path = POOL_FILE) -> int:
    if not pool_path.is_file():
        return 0
    return sum(1 for line in pool_path.read_text(encoding="utf-8", errors="replace").splitlines() if line.strip())


def _load_protected_hashes(pool_path: Path = POOL_FILE) -> Tuple[Set[str], Set[str]]:
    seen = _load_json(SEEN_FILE, {"pgnHashes": [], "fenHashes": []})
    pgn_hashes: Set[str] = set(seen.get("pgnHashes") or [])
    fen_hashes: Set[str] = set(seen.get("fenHashes") or [])

    for r in load_unified_pool(pool_path):
        if r.get("pgnSha256"):
            pgn_hashes.add(str(r["pgnSha256"]))

    anchor = _load_json(ANCHOR_FILE, {})
    for g in anchor.get("games") or []:
        if g.get("pgnSha256"):
            pgn_hashes.add(str(g["pgnSha256"]))

    holdout = _load_json(HOLDOUT_FILE, {})
    for g in holdout.get("games") or []:
        if g.get("pgnSha256"):
            pgn_hashes.add(str(g["pgnSha256"]))
        if g.get("pgn"):
            pgn_hashes.add(hashlib.sha256(str(g["pgn"]).strip().encode("utf-8")).hexdigest())
    return pgn_hashes, fen_hashes


def _classify_game(plies: int, has_sac: bool, source: str, ended_mate: bool = False) -> str:
    if source == "engine_vs_engine":
        return "بوت ضد بوت"
    if ended_mate or plies <= 18:
        return "مات" if ended_mate else "افتتاح"
    if has_sac:
        return "تضحية"
    if plies >= 80:
        return "نهاية"
    if plies <= 26:
        return "افتتاح"
    return "تكتيك"


def _fetch_text_safe(url: str, accept: str = "application/x-chess-pgn", timeout: int = 12) -> str:
    if not url or not url.startswith(("https://", "http://")):
        return ""
    req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": "ChessLabMatchFactory/5.20"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(2 * 1024 * 1024)
            return raw.decode("utf-8", errors="replace")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError):
        return ""


def fetch_lichess_public_pgns(channel: str = "classical", max_games: int = 10) -> str:
    ch = channel.strip().lower()
    if ch not in ("classical", "blitz", "bullet", "rapid", "bot"):
        ch = "classical"
    return _fetch_text_safe(f"https://lichess.org/api/tv/{ch}?nb={max(1, min(30, max_games))}&pgnInJson=false")


def fetch_lichess_broadcast_pgns(max_games: int = 6) -> str:
    raw = _fetch_text_safe("https://lichess.org/api/broadcast?nb=3", accept="application/x-ndjson")
    if not raw.strip():
        return ""
    pgns: List[str] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            tour = json.loads(line)
            rounds = tour.get("rounds") or []
            if rounds and isinstance(rounds[0], dict) and rounds[0].get("id"):
                rid = str(rounds[0]["id"])
                txt = _fetch_text_safe(f"https://lichess.org/api/broadcast/round/{rid}.pgn")
                if txt.strip():
                    pgns.append(txt)
                    if len(pgns) >= max_games:
                        break
        except Exception:
            continue
    return "\n\n".join(pgns)


def fetch_chesscom_pgns(username: str, max_games: int = 15) -> str:
    """
    Fetches latest public monthly archive PGNs from Chess.com for PLAYER_USERNAME or public titled players.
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


def fetch_rss_or_web_pgns(urls: List[str], max_games: int = 8) -> str:
    """
    Extracts public PGN links or inline PGN blocks from reachable RSS feeds,
    open PGN directories, or public YouTube video descriptions.
    Never scrapes private/login-gated content.
    """
    pgns: List[str] = []
    seen_urls: Set[str] = set()
    for raw_url in urls:
        u = raw_url.strip()
        if not u or not u.startswith(("https://", "http://")):
            continue
        body = _fetch_text_safe(u, accept="text/html,application/rss+xml,application/xml,text/plain,*/*", timeout=10)
        if not body:
            continue
        if u.lower().endswith(".pgn") and "1." in body:
            pgns.append(body)
        else:
            for m in PGN_URL_RE.findall(body):
                if m not in seen_urls and len(pgns) < max_games:
                    seen_urls.add(m)
                    fetched = _fetch_text_safe(m, timeout=10)
                    if fetched and "1." in fetched:
                        pgns.append(fetched)
            for block in PGN_MOVE_BLOCK_RE.findall(body):
                if len(pgns) >= max_games:
                    break
                pgns.append(f'[Event "WebHarvest"]\n[Result "*"]\n\n{block.strip()}\n')
        if len(pgns) >= max_games:
            break
    return "\n\n".join(pgns[:max_games])


def generate_engine_vs_engine_games(
    count: int = 2,
    max_plies: int = 110,
    move_time_sec: float = 0.04,
    elo_min: int = 1200,
    elo_max: int = 2800,
    seed: Optional[int] = None,
) -> str:
    """
    Generates fresh diverse games locally using Stockfish 17.1 vs Stockfish 17.1
    with UCI_LimitStrength=true, random Elo tiers (1200..max), and varied openings.
    Works completely offline even when external websites block requests.
    """
    sf = shutil.which("stockfish")
    if not sf:
        return ""
    try:
        import chess  # type: ignore
        import chess.engine  # type: ignore
        import chess.pgn  # type: ignore
    except ImportError:
        return ""

    rng = random.Random(seed)
    pgns: List[str] = []
    engine_w = None
    engine_b = None
    try:
        engine_w = chess.engine.SimpleEngine.popen_uci(sf)
        engine_b = chess.engine.SimpleEngine.popen_uci(sf)
        for idx in range(max(1, count)):
            elo_w = rng.randint(elo_min, elo_max)
            elo_b = rng.randint(elo_min, elo_max)
            for eng, elo in ((engine_w, elo_w), (engine_b, elo_b)):
                opts: Dict[str, Any] = {"Threads": 1, "Hash": 16}
                if "UCI_LimitStrength" in eng.options and "UCI_Elo" in eng.options:
                    min_opt = int(eng.options["UCI_Elo"].min or elo_min)
                    max_opt = int(eng.options["UCI_Elo"].max or elo_max)
                    opts["UCI_LimitStrength"] = True
                    opts["UCI_Elo"] = max(min_opt, min(max_opt, elo))
                eng.configure(opts)
                if "Clear Hash" in eng.options:
                    eng.configure({"Clear Hash": None})

            board = chess.Board()
            opening = rng.choice(DIVERSE_OPENINGS)
            for uci in opening:
                mv = chess.Move.from_uci(uci)
                if mv in board.legal_moves:
                    board.push(mv)

            limit = chess.engine.Limit(time=move_time_sec)
            while not board.is_game_over(claim_draw=True) and len(board.move_stack) < max_plies:
                eng = engine_w if board.turn == chess.WHITE else engine_b
                res = eng.play(board, limit)
                if res.move is None or res.move not in board.legal_moves:
                    break
                board.push(res.move)

            game = chess.pgn.Game.from_board(board)
            game.headers["Event"] = "ChessLab Engine vs Engine"
            game.headers["Site"] = "Local"
            game.headers["Date"] = datetime.now(timezone.utc).strftime("%Y.%m.%d")
            game.headers["White"] = f"Stockfish_{elo_w}"
            game.headers["Black"] = f"Stockfish_{elo_b}"
            game.headers["WhiteElo"] = str(elo_w)
            game.headers["BlackElo"] = str(elo_b)
            game.headers["Result"] = board.result(claim_draw=True)
            exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
            pgns.append(game.accept(exporter))
    except Exception:
        return "\n\n".join(pgns)
    finally:
        for eng in (engine_w, engine_b):
            if eng is not None:
                try:
                    eng.quit()
                except Exception:
                    pass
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


def ingest_pgn_text(
    pgn_text: str,
    source: str,
    max_add: int = 20,
    group: str = "web_random",
    pool_path: Path = POOL_FILE,
) -> Dict[str, Any]:
    import chess.pgn  # type: ignore

    pgn_hashes, fen_hashes = _load_protected_hashes(pool_path)
    pool_records = load_unified_pool(pool_path)
    queue = _load_json(QUEUE_FILE, {"schemaVersion": SCHEMA_VERSION, "scriptRev": SCRIPT_REV, "count": 0, "games": []})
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
        ended_mate = board.is_checkmate()
        has_sac = "x" in " ".join(sans[-8:])
        cat = _classify_game(len(sans), has_sac, source, ended_mate=ended_mate)
        exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
        pgn_clean = game.accept(exporter)
        try:
            elo_w = int(game.headers.get("WhiteElo", "0") or 0) or None
        except ValueError:
            elo_w = None
        try:
            elo_b = int(game.headers.get("BlackElo", "0") or 0) or None
        except ValueError:
            elo_b = None

        entry = {
            "id": f"fac_{p_hash[:12]}",
            "group": "engine_vs_engine" if source == "engine_vs_engine" else group,
            "category": cat,
            "source": source,
            "plies": len(sans),
            "pgnSha256": p_hash,
            "eloWhite": elo_w,
            "eloBlack": elo_b,
            "analyzedCount": 0,
            "lastAnalyzedUtc": None,
            "addedUtc": _now_utc(),
            "pgn": pgn_clean,
        }
        pool_records.append(entry)
        items.append({
            "id": entry["id"],
            "source": source,
            "category": cat,
            "plies": len(sans),
            "pgnSha256": p_hash,
            "addedUtc": entry["addedUtc"],
            "pgn": pgn_clean,
        })
        added += 1

    if added > 0:
        save_unified_pool(pool_records, pool_path)

    # Cap total queue size for lightweight Android phone sync with atomic .bak write
    items = items[-60:]
    safe_write_json(QUEUE_FILE, {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "count": len(items),
        "updatedUtc": _now_utc(),
        "games": items,
    })
    safe_write_json(SEEN_FILE, {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "pgnHashes": sorted(pgn_hashes)[-8000:],
        "fenHashes": sorted(fen_hashes)[-8000:],
    })
    return {"added": added, "skipped": skipped, "invalid": invalid, "queueCount": len(items), "poolCount": len(pool_records)}


def _parse_url_env(var_name: str) -> List[str]:
    raw = os.environ.get(var_name, "") or ""
    return [u.strip() for u in re.split(r"[,;\s]+", raw) if u.strip().startswith(("https://", "http://"))]


def run_factory_harvest(max_add: int = 12, allow_engine_gen: bool = True) -> Dict[str, Any]:
    player = os.environ.get("PLAYER_USERNAME", "").strip()
    rss_urls = _parse_url_env("FACTORY_RSS_URLS") + _parse_url_env("FACTORY_PGN_URLS")
    yt_urls = _parse_url_env("FACTORY_YOUTUBE_URLS")
    lichess_channels = ["classical", "rapid", "blitz", "bot"]
    random.shuffle(lichess_channels)

    sources: List[Tuple[str, str, Callable[[int], str]]] = [
        (f"lichess_tv_{lichess_channels[0]}", "web_random", lambda need, ch=lichess_channels[0]: fetch_lichess_public_pgns(ch, need)),
        (f"lichess_tv_{lichess_channels[1]}", "web_random", lambda need, ch=lichess_channels[1]: fetch_lichess_public_pgns(ch, need)),
        ("lichess_broadcast", "web_random", lambda need: fetch_lichess_broadcast_pgns(min(need, 6))),
    ]
    if player:
        sources.insert(0, ("lichess_player", "web_random", lambda need: _fetch_text_safe(f"https://lichess.org/api/games/user/{player}?max={need}&pgnInJson=false")))
        sources.insert(1, ("chesscom_archive", "web_random", lambda need: fetch_chesscom_pgns(player, max_games=need)))
    else:
        default_user = random.choice(["DrNykterstein", "Hikaru", "DanielNaroditsky", "EricRosen", "GothamChess"])
        sources.append(("chesscom_public", "web_random", lambda need, u=default_user: fetch_chesscom_pgns(u, max_games=min(need, 4))))
    if rss_urls:
        sources.append(("rss_pgn", "web_random", lambda need: fetch_rss_or_web_pgns(rss_urls, max_games=min(need, 6))))
    if yt_urls:
        sources.append(("youtube_desc", "web_random", lambda need: fetch_rss_or_web_pgns(yt_urls, max_games=min(need, 4))))
    if allow_engine_gen:
        sources.append(("engine_vs_engine", "engine_vs_engine", lambda need: generate_engine_vs_engine_games(count=min(need, 4))))

    total_added = 0
    details: List[Dict[str, Any]] = []
    for src_name, group, fetcher in sources:
        need = max(1, max_add - total_added)
        try:
            txt = fetcher(need)
        except Exception as exc:
            print(f"FACTORY_SKIP: source={src_name} err={type(exc).__name__}")
            continue
        if not txt.strip():
            print(f"FACTORY_SKIP: source={src_name} empty_or_unreachable")
            continue
        try:
            res = ingest_pgn_text(txt, source=src_name, max_add=need, group=group)
        except ImportError:
            print("FACTORY_SKIP: python_chess_not_installed")
            break
        total_added += res["added"]
        details.append({"source": src_name, **res})
        print(f"FACTORY_SOURCE: {src_name} added={res['added']} skipped={res['skipped']} invalid={res['invalid']} pool={res['poolCount']}")
        if total_added >= max_add:
            break

    pool_count = count_unified_pool()
    print(f"FACTORY_DONE: totalAdded={total_added} poolCount={pool_count}")
    return {"totalAdded": total_added, "poolCount": pool_count, "sources": details}


def main() -> int:
    max_add = int(os.environ.get("FACTORY_MAX_GAMES", "15") or 15)
    allow_eng = os.environ.get("FACTORY_ENGINE_GEN", "true").strip().lower() not in ("0", "false", "no")
    run_factory_harvest(max_add=max_add, allow_engine_gen=allow_eng)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
