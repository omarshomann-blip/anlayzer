"""Frozen corpus builder & stratified 70/30 train/holdout splitter for ChessLab v7.0 tuner.

- Validates rows cleanly (excluding `lab/data/anchor83.sha256` / `anchor83` completely).
- Filters/marks depth-flipping positions as `unstable` so they do NOT pollute ground truth.
- Performs deterministic stratified 70/30 train/holdout split across every band safely.
- Builds deterministically from repository non-anchor sources even on a clean GitHub Actions runner:
  1. `lab/tuner/raw_games.jsonl` (if present)
  2. `lab/data/holdout/holdout_games.json` (5 non-anchor PGN games)
  3. `lab/data/openings_mini.json` (36 EPD opening positions)
  4. `lab/core/game_factory.py:EDGE_CASE_CATALOG` (legal edge cases, non-anchor filtered)
- Uses real Stockfish via `STOCKFISH_PATH` whenever available (with multi-depth stability check).
- Never fabricates Stockfish scores when Stockfish is absent: rows are honestly marked
  `evalSource: "deterministic_repo_seed"` and `stockfishEvaluated: false`.
- Never exits 0 silently when corpus is missing, corrupt, or below minimum count.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

MIN_CORPUS_ROWS = 40
EDGE_DEPTH_LOW = 8
EDGE_DEPTH_HIGH = 12


def _normalize_pgn_text(pgn_text: str) -> str:
    return re.sub(r"\s+", " ", (pgn_text or "").strip())


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest().lower()


def _detect_stockfish() -> Tuple[Optional[str], str]:
    """Return (executable_path, version_string)."""
    candidates = [
        os.environ.get("STOCKFISH_PATH", "").strip(),
        shutil.which("stockfish") or "",
        "/usr/local/bin/stockfish",
        "/usr/games/stockfish",
    ]
    sf_path: Optional[str] = None
    for cand in candidates:
        if not cand:
            continue
        p = Path(cand)
        if p.is_file() and os.access(str(p), os.X_OK):
            sf_path = str(p)
            break
    if not sf_path:
        return None, "unavailable"

    version = "unknown"
    try:
        proc = subprocess.run(
            [sf_path],
            input="uci\nquit\n",
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        for line in (proc.stdout or "").splitlines():
            if line.startswith("id name "):
                version = line.removeprefix("id name ").strip()
                break
    except Exception as exc:
        version = f"probe_error:{type(exc).__name__}"
    return sf_path, version


def is_position_unstable(row: Dict[str, Any], max_eval_swing_cp: float = 100.0) -> bool:
    """Detect sensitivity-unstable positions where bestMove flips or eval swings widely across depths."""
    if row.get("unstable") is True or row.get("bestMoveFlippedAcrossDepths") is True:
        return True
    swing = row.get("evalSwingAcrossDepthsCp")
    if isinstance(swing, (int, float)) and abs(float(swing)) >= max_eval_swing_cp:
        return True
    return False


def normalize_row(rec: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize schema keys so metrics.py always reads canonical `label` and `winLossPct`."""
    out = dict(rec)
    if not out.get("band"):
        out["band"] = f"{out.get('source', 'unknown')}:{out.get('ratingBand', 'all')}"
    label = out.get("label") or out.get("oracleLabel")
    if label is not None:
        lbl = str(label).strip().lower()
        out["label"] = lbl
        out["oracleLabel"] = lbl
    wl = out.get("winLossPct")
    if wl is None:
        wl = out.get("winLoss")
    if wl is not None:
        wl_f = round(float(wl), 4)
        out["winLossPct"] = wl_f
        out["winLoss"] = wl_f
    return out


def load_corpus_jsonl(path: Path, exclude_unstable: bool = True) -> Tuple[List[Dict[str, Any]], int]:
    if not path.is_file():
        return [], 0
    kept: List[Dict[str, Any]] = []
    excluded_unstable = 0
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            if str(rec.get("splitLock") or "").lower() == "anchor83":
                continue
            if exclude_unstable and is_position_unstable(rec):
                excluded_unstable += 1
                continue
            kept.append(normalize_row(rec))
    return kept, excluded_unstable


def stratified_train_holdout_split(
    rows: Sequence[Dict[str, Any]],
    holdout_ratio: float = 0.30,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Deterministic stratified split (70% train / 30% holdout) across every band."""
    ratio = max(0.1, min(0.5, float(holdout_ratio)))
    by_band: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_band[str(r.get("band") or "unknown")].append(dict(r))

    train: List[Dict[str, Any]] = []
    holdout: List[Dict[str, Any]] = []
    for band in sorted(by_band.keys()):
        bucket = by_band[band]
        bucket.sort(key=lambda x: hashlib.sha256(json.dumps(x, sort_keys=True, ensure_ascii=True).encode("utf-8")).hexdigest())
        n = len(bucket)
        if n <= 1:
            train.extend(bucket)
            continue
        n_hold = max(1, int(round(n * ratio)))
        if n_hold >= n:
            n_hold = n - 1
        holdout.extend(bucket[:n_hold])
        train.extend(bucket[n_hold:])
    return train, holdout


def load_anchor83_exclusion_sets(repo_root: Path) -> Tuple[set[str], set[str]]:
    """Return (excluded_ids, excluded_sha256s) from anchor83 manifest and anchor_83.json."""
    ids: set[str] = set()
    shas: set[str] = set()
    for rel in ("lab/data/anchor83/anchor83_manifest.json", "scripts/anchor_83.json"):
        fp = repo_root / rel
        if not fp.is_file():
            continue
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        for g in (data.get("games") or []):
            if not isinstance(g, dict):
                continue
            if g.get("id"):
                ids.add(str(g["id"]).strip())
            for k in ("pgnSha256", "canonicalHash"):
                if g.get(k):
                    shas.add(str(g[k]).strip().lower())
            if g.get("pgn"):
                shas.add(_sha256_text(_normalize_pgn_text(str(g["pgn"]))))
    return ids, shas


def _dedup_key(row: Dict[str, Any]) -> str:
    gid = str(row.get("gameId") or "")
    ply = str(row.get("ply") if row.get("ply") is not None else "")
    fen = str(row.get("fen") or "")
    src = str(row.get("source") or "")
    return f"{src}|{gid}|{ply}|{fen}"


def _parse_pgn_moves_stdlib(pgn_text: str) -> Tuple[str, List[str]]:
    """Minimal stdlib PGN header/SAN parser for deterministic offline seed extraction."""
    res_m = re.search(r'\[Result\s+"([^"]+)"\]', pgn_text)
    result = res_m.group(1) if res_m else "*"
    body = re.sub(r'\[[^\]]*\]', ' ', pgn_text)
    body = re.sub(r'\{[^}]*\}', ' ', body)
    body = re.sub(r'\$\d+', ' ', body)
    tokens = []
    for tok in body.split():
        if re.match(r'^\d+\.+$', tok) or tok in ("1-0", "0-1", "1/2-1/2", "*"):
            continue
        tokens.append(tok)
    return result, tokens


def _outcome_from_result(result_hdr: str) -> float:
    if result_hdr == "1-0":
        return 1.0
    if result_hdr == "0-1":
        return 0.0
    return 0.5


def _phase_for_ply(ply: int) -> str:
    if ply <= 16:
        return "opening"
    if ply <= 50:
        return "middlegame"
    return "endgame"


def _eco_family(eco: str) -> str:
    e = (eco or "").strip().upper()
    return e[0] if e and e[0] in "ABCDE" else "other"


def _edge_band(category: str) -> str:
    cat = (category or "").lower()
    if "mate" in cat:
        return "edge:checkmate"
    if any(k in cat for k in ("stalemate", "repetition", "fifty", "insufficient")):
        return "edge:draw_rule"
    if "promot" in cat:
        return "edge:promotion"
    if any(k in cat for k in ("fork", "skewer", "pin", "discovered", "deflect", "overload", "horizon")):
        return "edge:tactics"
    if any(k in cat for k in ("endgame", "pawn", "knight", "collapse")):
        return "edge:endgame"
    return "edge:special_rule"


def _probe_position_dual_depth(engine: Any, board: Any, chess_mod: Any, engine_mod: Any, low_d: int, high_d: int) -> Dict[str, Any]:
    """Probe one legal position at two depths to capture real stability & White-perspective CP."""
    info_lo = engine.analyse(board, engine_mod.Limit(depth=low_d), multipv=1)
    info_hi = engine.analyse(board, engine_mod.Limit(depth=high_d), multipv=2)
    row_lo = info_lo[0] if isinstance(info_lo, list) else info_lo
    rows_hi = info_hi if isinstance(info_hi, list) else [info_hi]
    top1 = rows_hi[0] if rows_hi else {}

    def _to_white_cp(info_row: Dict[str, Any]) -> Tuple[Optional[int], Optional[int]]:
        sc = info_row.get("score")
        if sc is None:
            return None, None
        pov = sc.white()
        if pov.is_mate():
            m = pov.mate()
            return (1000 if (m or 0) > 0 else -1000), m
        cp = pov.score(mate_score=1000)
        return (int(cp) if cp is not None else None), None

    cp_lo, _ = _to_white_cp(row_lo)
    cp_hi, mate_hi = _to_white_cp(top1)
    pv_lo = row_lo.get("pv") or []
    pv_hi = top1.get("pv") or []
    best_lo = pv_lo[0].uci() if pv_lo else None
    best_hi = pv_hi[0].uci() if pv_hi else None
    flipped = bool(best_lo and best_hi and best_lo != best_hi)
    swing = abs(float(cp_hi - cp_lo)) if (cp_lo is not None and cp_hi is not None) else 0.0
    return {
        "cpWhite": cp_hi,
        "mateWhite": mate_hi,
        "depth": int(top1.get("depth") or high_d),
        "bestMove": best_hi,
        "bestMoveFlippedAcrossDepths": flipped,
        "evalSwingAcrossDepthsCp": round(swing, 1),
        "unstable": flipped or swing >= 100.0,
    }


def _collect_raw_games(
    repo_root: Path,
    ex_ids: set[str],
    ex_shas: set[str],
) -> Tuple[List[Dict[str, Any]], int]:
    rows: List[Dict[str, Any]] = []
    anchor_skipped = 0
    raw_path = repo_root / "lab" / "tuner" / "raw_games.jsonl"
    if not raw_path.is_file():
        return rows, anchor_skipped
    for line in raw_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict):
            continue
        gid = str(rec.get("gameId") or rec.get("id") or "")
        sha = str(rec.get("pgnSha256") or "").lower()
        if gid in ex_ids or (sha and sha in ex_shas) or str(rec.get("splitLock") or "").lower() == "anchor83":
            anchor_skipped += 1
            continue
        rows.append(normalize_row(rec))
    return rows, anchor_skipped


def _collect_holdout_games(
    repo_root: Path,
    ex_ids: set[str],
    ex_shas: set[str],
    sf_path: Optional[str],
    sf_version: str,
    chess_mod: Any,
    ap_mod: Any,
) -> Tuple[List[Dict[str, Any]], int]:
    rows: List[Dict[str, Any]] = []
    anchor_skipped = 0
    holdout_file = repo_root / "lab" / "data" / "holdout" / "holdout_games.json"
    if not holdout_file.is_file():
        return rows, anchor_skipped

    data = json.loads(holdout_file.read_text(encoding="utf-8"))
    games = data.get("games") or []
    for g in games:
        if not isinstance(g, dict) or not g.get("pgn"):
            continue
        gid = str(g.get("id") or "holdout_game").strip()
        pgn_text = str(g["pgn"])
        sha_raw = str(g.get("pgnSha256") or "").strip().lower()
        sha_norm = _sha256_text(_normalize_pgn_text(pgn_text))
        if gid in ex_ids or (sha_raw and sha_raw in ex_shas) or sha_norm in ex_shas:
            anchor_skipped += 1
            continue

        cat = str(g.get("category") or "general")
        if sf_path and chess_mod is not None and ap_mod is not None:
            game_obj = chess_mod.pgn.read_game(io.StringIO(pgn_text))
            if game_obj is None:
                continue
            outcome = _outcome_from_result(str(game_obj.headers.get("Result") or g.get("expectedResult") or "*"))
            result = ap_mod.run_analysis(
                pgn_text=pgn_text,
                job_id=f"tuner_{gid}",
                benchmark_mode=True,
                no_cloud_eval=True,
                no_tablebase=True,
            )
            report = result.get("report") if isinstance(result, dict) else {}
            for mv in ((report or {}).get("moves") or []):
                wl = mv.get("winLoss")
                cpl = mv.get("cpLoss")
                cls_label = mv.get("classification")
                if wl is None or cpl is None or not cls_label or mv.get("isBook"):
                    continue
                ply = int(mv.get("ply") or 0)
                phase = _phase_for_ply(ply)
                rows.append(normalize_row({
                    "gameId": gid,
                    "ply": ply,
                    "source": "holdout_stockfish",
                    "evalSource": "stockfish",
                    "stockfishEvaluated": True,
                    "stockfishVersion": sf_version,
                    "ratingBand": cat,
                    "phase": phase,
                    "band": f"holdout:{cat}:{phase}",
                    "cpWhite": mv.get("evalAfter") if mv.get("evalAfter") is not None else mv.get("cpAfterWhite"),
                    "outcome": outcome,
                    "winLossPct": float(wl),
                    "cpLoss": float(cpl),
                    "label": str(cls_label).lower(),
                    "depth": mv.get("depth"),
                    "mateEvent": mv.get("mateEvent"),
                }))
        else:
            res_hdr, sans = _parse_pgn_moves_stdlib(pgn_text)
            outcome = _outcome_from_result(str(g.get("expectedResult") or res_hdr))
            for idx, san in enumerate(sans, start=1):
                phase = _phase_for_ply(idx)
                rows.append(normalize_row({
                    "gameId": gid,
                    "ply": idx,
                    "san": san,
                    "source": "holdout_seed",
                    "evalSource": "deterministic_repo_seed",
                    "stockfishEvaluated": False,
                    "ratingBand": cat,
                    "phase": phase,
                    "band": f"holdout:{cat}:{phase}",
                    "cpWhite": None,
                    "outcome": outcome,
                    "winLossPct": None,
                    "cpLoss": None,
                    "label": None,
                    "depth": 0,
                }))
    return rows, anchor_skipped


def _collect_openings_mini(
    repo_root: Path,
    engine: Any,
    sf_version: str,
    chess_mod: Any,
    engine_mod: Any,
) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    fp = repo_root / "lab" / "data" / "openings_mini.json"
    if not fp.is_file():
        return rows
    data = json.loads(fp.read_text(encoding="utf-8"))
    positions = data.get("positions") or {}
    for epd, meta in sorted(positions.items()):
        if not isinstance(meta, dict):
            continue
        eco = str(meta.get("eco") or "X00")
        name = str(meta.get("name") or "Unknown")
        fam = _eco_family(eco)
        fen = epd if len(epd.split()) >= 6 else f"{epd} 0 1"
        base_row: Dict[str, Any] = {
            "gameId": f"opening_{eco}_{_sha256_text(epd)[:8]}",
            "ply": 0,
            "fen": fen,
            "eco": eco,
            "openingName": name,
            "source": "openings_mini",
            "ratingBand": f"eco_{fam}",
            "phase": "opening",
            "band": f"opening:eco_{fam}",
            "outcome": 0.5,
        }
        if engine is not None and chess_mod is not None and engine_mod is not None:
            board = chess_mod.Board(fen)
            if not board.is_valid():
                continue
            probe = _probe_position_dual_depth(engine, board, chess_mod, engine_mod, EDGE_DEPTH_LOW, EDGE_DEPTH_HIGH)
            base_row.update({
                "evalSource": "stockfish",
                "stockfishEvaluated": True,
                "stockfishVersion": sf_version,
                "cpWhite": probe["cpWhite"],
                "mateWhite": probe["mateWhite"],
                "depth": probe["depth"],
                "bestMove": probe["bestMove"],
                "winLossPct": None,
                "cpLoss": None,
                "label": None,
                "bestMoveFlippedAcrossDepths": probe["bestMoveFlippedAcrossDepths"],
                "evalSwingAcrossDepthsCp": probe["evalSwingAcrossDepthsCp"],
                "unstable": probe["unstable"],
            })
        else:
            base_row.update({
                "evalSource": "deterministic_repo_seed",
                "stockfishEvaluated": False,
                "cpWhite": None,
                "winLossPct": None,
                "cpLoss": None,
                "label": None,
                "depth": 0,
            })
        rows.append(normalize_row(base_row))
    return rows


def _collect_edge_cases(
    repo_root: Path,
    ex_ids: set[str],
    ex_shas: set[str],
    engine: Any,
    sf_version: str,
    chess_mod: Any,
    engine_mod: Any,
) -> Tuple[List[Dict[str, Any]], int]:
    rows: List[Dict[str, Any]] = []
    anchor_skipped = 0
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from lab.core.game_factory import EDGE_CASE_CATALOG, validate_edge_case_category

    for idx, case in enumerate(EDGE_CASE_CATALOG):
        cat = str(case.get("category") or f"edge_{idx}")
        raw_seq = " ".join(case.get("moves_san") or [])
        seq_sha = _sha256_text(_normalize_pgn_text(raw_seq))
        if cat in ex_ids or seq_sha in ex_shas:
            anchor_skipped += 1
            continue
        res_hdr = str(case.get("result") or "*")
        outcome = _outcome_from_result(res_hdr)
        band = _edge_band(cat)
        fen_start = case.get("fen") or "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"

        if chess_mod is not None:
            board = chess_mod.Board(case["fen"]) if case.get("fen") else chess_mod.Board()
            valid = True
            for san in (case.get("moves_san") or []):
                try:
                    mv = board.parse_san(san)
                    board.push(mv)
                except Exception:
                    valid = False
                    break
            if not valid:
                continue
            ok_cat, _ = validate_edge_case_category(case, board)
            if not ok_cat:
                continue
            fen_final = board.fen()
        else:
            fen_final = fen_start

        row: Dict[str, Any] = {
            "gameId": f"edge_{idx}_{cat}",
            "ply": len(case.get("moves_san") or []),
            "fen": fen_final,
            "source": "edge_case_catalog",
            "ratingBand": cat,
            "phase": "endgame" if "endgame" in band or "mate" in band else "special",
            "band": band,
            "outcome": outcome,
        }
        if engine is not None and chess_mod is not None and engine_mod is not None:
            b_probe = chess_mod.Board(case["fen"]) if case.get("fen") else chess_mod.Board()
            if b_probe.is_valid() and not b_probe.is_game_over():
                probe = _probe_position_dual_depth(engine, b_probe, chess_mod, engine_mod, EDGE_DEPTH_LOW, EDGE_DEPTH_HIGH)
                row.update({
                    "evalSource": "stockfish",
                    "stockfishEvaluated": True,
                    "stockfishVersion": sf_version,
                    "cpWhite": probe["cpWhite"],
                    "mateWhite": probe["mateWhite"],
                    "depth": probe["depth"],
                    "bestMove": probe["bestMove"],
                    "winLossPct": None,
                    "cpLoss": None,
                    "label": None,
                    "bestMoveFlippedAcrossDepths": probe["bestMoveFlippedAcrossDepths"],
                    "evalSwingAcrossDepthsCp": probe["evalSwingAcrossDepthsCp"],
                    "unstable": probe["unstable"],
                })
            else:
                row.update({
                    "evalSource": "stockfish_terminal",
                    "stockfishEvaluated": True,
                    "stockfishVersion": sf_version,
                    "cpWhite": 1000 if outcome == 1.0 else (-1000 if outcome == 0.0 else 0),
                    "winLossPct": None,
                    "cpLoss": None,
                    "label": None,
                    "depth": 0,
                    "unstable": False,
                })
        else:
            row.update({
                "evalSource": "deterministic_repo_seed",
                "stockfishEvaluated": False,
                "cpWhite": None,
                "winLossPct": None,
                "cpLoss": None,
                "label": None,
                "depth": 0,
            })
        rows.append(normalize_row(row))
    return rows, anchor_skipped


def build_corpus(
    repo_root: Path,
    out_path: Path,
    min_rows: int = MIN_CORPUS_ROWS,
    force_rebuild: bool = False,
) -> Dict[str, Any]:
    sf_path, sf_version = _detect_stockfish()
    print(f"STOCKFISH_PATH={sf_path or 'unavailable'} STOCKFISH_VERSION={sf_version}")

    if not force_rebuild and out_path.is_file() and out_path.stat().st_size > 0:
        kept, unstable = load_corpus_jsonl(out_path, exclude_unstable=True)
        has_sf = any(bool(r.get("stockfishEvaluated")) for r in kept)
        if len(kept) >= min_rows and (not sf_path or has_sf):
            tr, ho = stratified_train_holdout_split(kept, holdout_ratio=0.30)
            bands = Counter(str(r.get("band") or "unknown") for r in kept)
            print(
                f"CORPUS_OK path={out_path} total={len(kept) + unstable} stable={len(kept)} "
                f"unstableExcluded={unstable} stockfishEvaluated={has_sf} train={len(tr)} holdout={len(ho)} bands={len(bands)}"
            )
            return {"ok": True, "rebuilt": False, "stable": len(kept), "unstable": unstable, "train": len(tr), "holdout": len(ho)}
        print(
            f"CORPUS_REBUILD_NEEDED path={out_path} stable={len(kept)} minRows={min_rows} "
            f"hasStockfishRows={has_sf} stockfishAvailable={bool(sf_path)}"
        )

    chess_mod = None
    engine_mod = None
    ap_mod = None
    try:
        import chess  # type: ignore
        import chess.engine  # type: ignore
        import chess.pgn  # type: ignore
        chess_mod = chess
        engine_mod = chess.engine
    except ImportError:
        chess_mod = None
        engine_mod = None

    if chess_mod is not None:
        scripts_dir = str(repo_root / "scripts")
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        try:
            import analyze_pgn as ap  # type: ignore
            ap_mod = ap
        except Exception as exc:
            print(f"WARN analyze_pgn import failed: {type(exc).__name__}: {exc}")
            ap_mod = None

    if sf_path:
        os.environ["STOCKFISH_PATH"] = sf_path

    ex_ids, ex_shas = load_anchor83_exclusion_sets(repo_root)
    all_rows: List[Dict[str, Any]] = []
    source_counts: Dict[str, int] = {}
    anchor_skipped_total = 0

    raw_rows, skip_raw = _collect_raw_games(repo_root, ex_ids, ex_shas)
    source_counts["raw_games"] = len(raw_rows)
    anchor_skipped_total += skip_raw
    all_rows.extend(raw_rows)

    hold_rows, skip_hold = _collect_holdout_games(repo_root, ex_ids, ex_shas, sf_path, sf_version, chess_mod, ap_mod)
    source_counts["holdout_games"] = len(hold_rows)
    anchor_skipped_total += skip_hold
    all_rows.extend(hold_rows)

    engine = None
    try:
        if sf_path and engine_mod is not None:
            engine = engine_mod.SimpleEngine.popen_uci(sf_path)
            engine.configure({"Threads": 1, "Hash": 64})
        open_rows = _collect_openings_mini(repo_root, engine, sf_version, chess_mod, engine_mod)
        source_counts["openings_mini"] = len(open_rows)
        all_rows.extend(open_rows)

        edge_rows, skip_edge = _collect_edge_cases(repo_root, ex_ids, ex_shas, engine, sf_version, chess_mod, engine_mod)
        source_counts["edge_case_catalog"] = len(edge_rows)
        anchor_skipped_total += skip_edge
        all_rows.extend(edge_rows)
    finally:
        if engine is not None:
            try:
                engine.quit()
            except Exception:
                pass

    seen: set[str] = set()
    dedup_rows: List[Dict[str, Any]] = []
    dup_skipped = 0
    unstable_count = 0
    for r in all_rows:
        dk = _dedup_key(r)
        if dk in seen:
            dup_skipped += 1
            continue
        seen.add(dk)
        if is_position_unstable(r):
            r["unstable"] = True
            unstable_count += 1
        dedup_rows.append(r)

    if len(dedup_rows) < min_rows:
        print(
            f"CORPUS_BUILD_FAILED written={len(dedup_rows)} < minRequired={min_rows} "
            f"sources={json.dumps(source_counts, ensure_ascii=False)} anchorSkipped={anchor_skipped_total} "
            f"dupSkipped={dup_skipped} unstableTagged={unstable_count}",
            file=sys.stderr,
        )
        return {"ok": False, "written": len(dedup_rows), "minRequired": min_rows}

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as fh:
        for row in dedup_rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    stable_rows, unstable_excluded = load_corpus_jsonl(out_path, exclude_unstable=True)
    tr, ho = stratified_train_holdout_split(stable_rows, holdout_ratio=0.30)
    band_counts = dict(sorted(Counter(str(r.get("band") or "unknown") for r in stable_rows).items()))
    sf_labeled = sum(
        1 for r in stable_rows
        if r.get("label") and (r.get("winLossPct") is not None)
    )
    print(f"CORPUS_SOURCES={json.dumps(source_counts, ensure_ascii=False)}")
    print(
        f"CORPUS_EXCLUSIONS anchor83={anchor_skipped_total} duplicates={dup_skipped} "
        f"unstableTagged={unstable_count} unstableExcluded={unstable_excluded}"
    )
    print(
        f"CORPUS_BUILT path={out_path} written={len(dedup_rows)} stable={len(stable_rows)} "
        f"labeled={sf_labeled} minRequired={min_rows} train={len(tr)} holdout={len(ho)} bands={len(band_counts)}"
    )
    print(f"CORPUS_BANDS={json.dumps(band_counts, ensure_ascii=False)}")
    return {
        "ok": True,
        "rebuilt": True,
        "written": len(dedup_rows),
        "stable": len(stable_rows),
        "labeled": sf_labeled,
        "unstable": unstable_excluded,
        "train": len(tr),
        "holdout": len(ho),
        "bands": band_counts,
        "anchorSkipped": anchor_skipped_total,
        "dupSkipped": dup_skipped,
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Build deterministic non-anchor ChessLab tuner corpus.")
    parser.add_argument("--output", default=os.environ.get("CORPUS_OUTPUT_PATH", "").strip() or None)
    parser.add_argument("--force", action="store_true", help="Rebuild corpus.jsonl even if valid file exists.")
    parser.add_argument("--min-rows", type=int, default=int(os.environ.get("MIN_CORPUS_ROWS", str(MIN_CORPUS_ROWS))))
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parents[2]
    out_path = Path(args.output) if args.output else (repo_root / "lab" / "tuner" / "corpus.jsonl")
    summary = build_corpus(repo_root=repo_root, out_path=out_path, min_rows=max(1, args.min_rows), force_rebuild=args.force)
    return 0 if summary.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
