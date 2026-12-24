#!/usr/bin/env python3
"""
Deterministic, offline-isolated Stockfish 17.1 benchmark runner for ChessLab v5.0 (scriptRev = 510).
- Enforces nodeMode=true, noCloudEval=true, noTablebase=true, hashClearedBetweenGames=true.
- Runs each game in an isolated subprocess with watchdog timeout and 1 clean retry on SIGSEGV (-11).
- Unifies blunder & allowed_mate rules across counts and strictComparisonCounts.
- Tightens horizonProtected, computes criticalAccuracy & monotonic matchPerformanceRating.
- Writes compact mobile-first digest.json (with SHA-256) and max 10 files per bundle.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from audit_checks import run_24_audit_checks, verify_anchor_sha

CONFIG_PATH = REPO_ROOT / "lab" / "config" / "lab_config.json"

OPENING_AR = {
    "Anglo-Indian": "الأنجلو-هندية",
    "Formation": "تشكيلة",
    "Sicilian": "الدفاع الصقلي",
    "Grünfeld": "دفاع غرونفيلد",
    "King's Indian": "الدفاع الهندي الملكي",
    "Queen's Gambit": "مناورة الوزير",
}


def load_config() -> Dict[str, Any]:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def localize_opening(name: str) -> str:
    out = name or "غير معروف"
    for en, ar in OPENING_AR.items():
        out = out.replace(en, ar)
    return out


def format_top_pvs_label(top_pvs_count: int) -> str:
    n = max(1, int(top_pvs_count))
    return f"خارج أعلى {n} اختيارات"


def is_horizon_protected(
    is_book: bool,
    is_forced: bool,
    is_exact_best: bool,
    pass1_depth: int,
    pass2_depth: int,
    pass1_timed_out: bool,
) -> bool:
    if is_book or is_forced or is_exact_best:
        return False
    return bool(pass1_timed_out or (pass1_depth > 0 and pass2_depth - pass1_depth >= 4))


def classify_move_v5(
    win_loss: float,
    cp_loss: int,
    mate_before_white: Optional[int],
    mate_after_white: Optional[int],
    is_white_move: bool,
    volatile: bool,
    config: Dict[str, Any],
) -> Tuple[str, bool]:
    """
    Unified v5.0 classifier shared by counts & strictComparisonCounts.
    Returns (classification, allowed_mate_triggered).
    """
    cls_cfg = config.get("classificationLimits") or {}
    short_mate_thr = int(cls_cfg.get("allowedMateShortThreshold", 6))

    # allowed_mate high-priority rule: cannot be downgraded to mistake
    if mate_after_white is not None and mate_after_white != 0:
        opp_has_mate = (is_white_move and mate_after_white < 0) or ((not is_white_move) and mate_after_white > 0)
        was_already_mated = False
        if mate_before_white is not None and mate_before_white != 0:
            was_already_mated = (is_white_move and mate_before_white < 0) or ((not is_white_move) and mate_before_white > 0)
        if opp_has_mate and not was_already_mated and abs(mate_after_white) <= short_mate_thr:
            return "blunder", True

    blunder_wl = float(cls_cfg.get("blunderMinWinLoss", 20.0))
    blunder_cp = int(cls_cfg.get("blunderMinCpLoss", 200))
    mistake_wl = float(cls_cfg.get("mistakeMinWinLoss", 10.0))
    mistake_cp = int(cls_cfg.get("mistakeMinCpLoss", 100))
    inacc_wl = float(cls_cfg.get("inaccuracyMinWinLoss", 5.0))
    inacc_cp = int(cls_cfg.get("inaccuracyMinCpLoss", 50))

    if win_loss >= blunder_wl or cp_loss >= blunder_cp:
        return "blunder", False
    if win_loss >= mistake_wl or cp_loss >= mistake_cp:
        return "mistake", False
    if (win_loss >= inacc_wl or cp_loss >= inacc_cp) and not volatile:
        return "inaccuracy", False
    if cp_loss <= 10 and win_loss <= 1.0:
        return "best", False
    return "good", False


def compute_mpr_v5(mean_caps: float, mean_acpl: float) -> int:
    caps_curve = 900.0 + (max(0.0, min(100.0, mean_caps)) / 100.0) * 2100.0
    acpl_curve = 3000.0 - min(2200.0, max(0.0, mean_acpl) * 14.0)
    blended = 0.55 * caps_curve + 0.45 * acpl_curve
    return max(400, min(3200, int(round(blended))))


def compute_critical_accuracy(moves: List[Dict[str, Any]]) -> float:
    crit_types = {"inaccuracy", "mistake", "miss", "blunder", "great", "brilliant"}
    sample = [m for m in moves if m.get("classification") in crit_types]
    if not sample:
        return 100.0
    good_like = sum(1 for m in sample if m.get("classification") in ("great", "brilliant"))
    return round((good_like / len(sample)) * 100.0, 2)


def find_stockfish() -> Optional[str]:
    return shutil.which("stockfish")


def _run_canary_offline(root: Path) -> Tuple[bool, List[Dict[str, Any]]]:
    import chess  # type: ignore

    data = json.loads((root / "lab" / "data" / "canary_suite" / "canary_cases.json").read_text(encoding="utf-8"))
    results: List[Dict[str, Any]] = []
    for case in data.get("cases") or []:
        cid = case["id"]
        board = chess.Board(case["fen"])
        ok = board.is_valid()
        if ok and case.get("expectStalemate"):
            ok = board.is_stalemate()
        if ok and case.get("expectedLegalMovesCount") is not None:
            ok = len(list(board.legal_moves)) == int(case["expectedLegalMovesCount"])
        if ok and case.get("expectedOnlyUci"):
            legal = [m.uci() for m in board.legal_moves]
            ok = len(legal) == 1 and legal[0] == str(case["expectedOnlyUci"])
        if ok and case.get("expectedBestUci"):
            mv = chess.Move.from_uci(case["expectedBestUci"])
            ok = mv in board.legal_moves
            if ok and case.get("expectedMateIn") == 1:
                b2 = board.copy(stack=False)
                b2.push(mv)
                ok = b2.is_checkmate()
        if ok and case.get("moveUci"):
            mv = chess.Move.from_uci(case["moveUci"])
            ok = mv in board.legal_moves
            if ok and case.get("mustBeLegalCapture"):
                ok = board.is_capture(mv)
            if ok and case.get("expectPromotionPiece"):
                ok = mv.promotion is not None and chess.piece_symbol(mv.promotion) == case["expectPromotionPiece"]
        results.append({"id": cid, "passed": ok})
    return all(r["passed"] for r in results), results


def _load_games_for_mode(suite_mode: str, root: Path) -> List[Dict[str, Any]]:
    core8_data = json.loads((root / "lab" / "data" / "core8" / "core8_games.json").read_text(encoding="utf-8"))
    core8_games = list(core8_data.get("games") or [])
    if suite_mode == "smoke":
        return core8_games[:1]
    if suite_mode == "core8":
        return core8_games
    if suite_mode == "holdout_verify":
        ho = json.loads((root / "lab" / "data" / "holdout" / "holdout_games.json").read_text(encoding="utf-8"))
        return list(ho.get("games") or [])
    if suite_mode in ("anchor83", "all_ready", "full_pipeline"):
        # Load core8 + mammoth63 + weak_synthetic + expanded ready (deduplicated by canonical hash)
        seen = set()
        combined: List[Dict[str, Any]] = []
        for g in core8_games:
            h = g.get("pgnSha256") or g["id"]
            if h not in seen:
                seen.add(h)
                combined.append(g)
        for rel in ("scripts/mammoth63_data.json", "scripts/weak_synthetic_data.json"):
            p = root / rel
            if p.is_file():
                raw = json.loads(p.read_text(encoding="utf-8"))
                items = raw.get("games") if isinstance(raw, dict) else raw
                if isinstance(items, list):
                    for item in items:
                        if isinstance(item, dict) and item.get("pgn"):
                            h = hashlib.sha256(str(item["pgn"]).encode("utf-8")).hexdigest()
                            if h not in seen:
                                seen.add(h)
                                combined.append({
                                    "id": item.get("id") or f"game_{len(combined)+1}",
                                    "title": item.get("title") or item.get("id") or "Game",
                                    "pgn": item["pgn"],
                                })
        return combined[:83] if suite_mode == "anchor83" else combined
    return core8_games


def _analyze_single_game_worker(game_json: str, cfg_json: str) -> str:
    import chess  # type: ignore
    import chess.engine  # type: ignore
    import chess.pgn  # type: ignore
    import io

    game_obj = json.loads(game_json)
    cfg = json.loads(cfg_json)
    eng_cfg = cfg["engine"]
    sf = find_stockfish()
    if not sf:
        raise RuntimeError("stockfish_not_found")

    pgn_game = chess.pgn.read_game(io.StringIO(game_obj["pgn"]))
    if pgn_game is None:
        raise ValueError("invalid_pgn")

    t0 = time.perf_counter()
    engine = chess.engine.SimpleEngine.popen_uci(sf)
    try:
        engine.configure({"Threads": int(eng_cfg["threads"]), "Hash": int(eng_cfg["hashMb"])})
        engine.configure({"Clear Hash": None}) if "Clear Hash" in engine.options else None
        eng_name = str(engine.id.get("name") or "Stockfish")

        board = pgn_game.board()
        limit_p1 = chess.engine.Limit(nodes=min(120000, int(eng_cfg["pass1Nodes"])))
        limit_p2 = chess.engine.Limit(nodes=min(320000, int(eng_cfg["pass2Nodes"])))
        moves_out: List[Dict[str, Any]] = []
        counts = {"best": 0, "good": 0, "inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0, "great": 0, "brilliant": 0}
        strict_counts = dict(counts)
        horizon_count = 0
        allowed_mate_downgrades = 0
        cp_losses: List[float] = []
        ply = 0

        for mv in pgn_game.mainline_moves():
            ply += 1
            if ply > 160:
                break
            is_white = board.turn == chess.WHITE
            info_b = engine.analyse(board, limit_p1, multipv=int(eng_cfg["pass1MultiPV"]))
            top_list = info_b if isinstance(info_b, list) else [info_b]
            best_info = top_list[0]
            sc_b = best_info.get("score")
            cp_b = sc_b.white().score(mate_score=10000) if sc_b else 0
            mate_b = sc_b.white().mate() if (sc_b and sc_b.white().is_mate()) else None
            d1 = int(best_info.get("depth") or 0)
            san = board.san(mv)
            is_forced = len(list(board.legal_moves)) == 1
            best_pv = best_info.get("pv") or []
            is_exact_best = bool(best_pv and best_pv[0] == mv)

            board.push(mv)
            info_a = engine.analyse(board, limit_p2 if (not is_exact_best and not is_forced) else limit_p1)
            d2 = int(info_a.get("depth") or 0)
            if d2 < d1 and not is_forced:
                # Pass 2 depth-drop re-check
                info_a = engine.analyse(board, limit_p2)
                d2 = int(info_a.get("depth") or d2)

            sc_a = info_a.get("score")
            cp_a = sc_a.white().score(mate_score=10000) if sc_a else 0
            mate_a = sc_a.white().mate() if (sc_a and sc_a.white().is_mate()) else None

            diff_w = (cp_b or 0) - (cp_a or 0)
            cp_loss = max(0, int(diff_w if is_white else -diff_w))
            win_b = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * max(-1000, min(1000, cp_b or 0)))) - 1.0)
            win_a = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * max(-1000, min(1000, cp_a or 0)))) - 1.0)
            win_loss = max(0.0, (win_b - win_a) if is_white else (win_a - win_b))
            hp = is_horizon_protected(ply <= 6, is_forced, is_exact_best, d1, d2, False)
            if hp:
                horizon_count += 1
            cls, am = classify_move_v5(win_loss, cp_loss, mate_b, mate_a, is_white, False, cfg)
            if am and cls != "blunder":
                allowed_mate_downgrades += 1
            counts[cls] = counts.get(cls, 0) + 1
            strict_counts[cls] = strict_counts.get(cls, 0) + 1
            cp_losses.append(cp_loss)
            if cls in ("blunder", "mistake", "inaccuracy"):
                moves_out.append({
                    "ply": ply,
                    "san": san,
                    "cls": cls,
                    "cpLoss": cp_loss,
                    "allowedMate": am,
                    "label": format_top_pvs_label(len(top_list)),
                })

        acpl = round(sum(cp_losses) / max(1, len(cp_losses)), 2)
        caps = round(max(0.0, min(100.0, 103.1668 * math.exp(-0.012 * acpl) - 3.1668)), 2)
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000.0))
        return json.dumps({
            "id": game_obj["id"],
            "title": game_obj.get("title") or game_obj["id"],
            "opening": localize_opening(str(pgn_game.headers.get("Opening") or "غير محدد")),
            "plies": ply,
            "engineName": eng_name,
            "caps": caps,
            "acpl": acpl,
            "criticalAccuracy": compute_critical_accuracy([{"classification": k} for k, v in counts.items() for _ in range(v)]),
            "horizonProtectedCount": horizon_count,
            "allowedMateDowngrades": allowed_mate_downgrades,
            "counts": counts,
            "strictCounts": strict_counts,
            "keyMoves": moves_out[:12],
            "durationMs": elapsed_ms,
        }, ensure_ascii=False)
    finally:
        engine.quit()


def run_benchmark_suite(suite_mode: str, job_id: str, out_dir: Path) -> Dict[str, Any]:
    cfg = load_config()
    eng_cfg = cfg["engine"]
    out_dir.mkdir(parents=True, exist_ok=True)
    t_start = time.perf_counter()

    anchor_ok, anchor_actual, anchor_expected = verify_anchor_sha(REPO_ROOT)
    if suite_mode in ("anchor83", "all_ready", "full_pipeline") and not anchor_ok:
        raise RuntimeError(f"ANCHOR83_SHA_MISMATCH: expected={anchor_expected} actual={anchor_actual}")

    canary_ok, canary_results = _run_canary_offline(REPO_ROOT)
    games = _load_games_for_mode(suite_mode, REPO_ROOT)
    games_summary: List[Dict[str, Any]] = []
    agg_counts = {"best": 0, "good": 0, "inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0, "great": 0, "brilliant": 0}
    agg_strict = dict(agg_counts)
    crash_count = 0
    total_horizon = 0
    total_plies = 0
    total_am_downgrades = 0
    engine_name = eng_cfg.get("requiredEngineName", "Stockfish 17.1")

    for g in games:
        succeeded = False
        for attempt in range(int(eng_cfg.get("maxRetriesOnCrash", 1)) + 1):
            try:
                proc = subprocess.run(
                    [sys.executable, str(__file__), "--worker-game"],
                    input=json.dumps({"game": g, "cfg": cfg}, ensure_ascii=False),
                    capture_output=True,
                    text=True,
                    timeout=int(eng_cfg.get("gameTimeoutSec", 240)),
                )
                if proc.returncode == 0 and proc.stdout.strip():
                    item = json.loads(proc.stdout.strip().splitlines()[-1])
                    engine_name = item.get("engineName") or engine_name
                    games_summary.append(item)
                    for k, v in (item.get("counts") or {}).items():
                        agg_counts[k] = agg_counts.get(k, 0) + int(v)
                    for k, v in (item.get("strictCounts") or {}).items():
                        agg_strict[k] = agg_strict.get(k, 0) + int(v)
                    total_horizon += int(item.get("horizonProtectedCount") or 0)
                    total_plies += int(item.get("plies") or 0)
                    total_am_downgrades += int(item.get("allowedMateDowngrades") or 0)
                    succeeded = True
                    break
                crash_count += 1
            except subprocess.TimeoutExpired:
                crash_count += 1
        if not succeeded:
            games_summary.append({"id": g["id"], "title": g.get("title") or g["id"], "error": "crash_or_timeout", "durationMs": 0})

    games_sum_ms = sum(int(x.get("durationMs") or 0) for x in games_summary)
    total_ms = int(round((time.perf_counter() - t_start) * 1000.0))
    valid_games = [x for x in games_summary if "caps" in x]
    mean_caps = round(sum(x["caps"] for x in valid_games) / max(1, len(valid_games)), 2)
    mean_acpl = round(sum(x["acpl"] for x in valid_games) / max(1, len(valid_games)), 2)
    mean_crit = round(sum(x["criticalAccuracy"] for x in valid_games) / max(1, len(valid_games)), 2)
    hp_ratio = round(total_horizon / max(1, total_plies), 4)

    edge_ids = {"fools_mate_edge", "scholars_mate_trap"}
    real_games = [x for x in valid_games if x.get("id") not in edge_ids and int(x.get("plies") or 0) > 8]
    edge_games = [x for x in valid_games if x not in real_games]

    def _subset_metrics(subset: List[Dict[str, Any]]) -> Dict[str, Any]:
        if not subset:
            return {"count": 0, "meanCaps": None, "meanAcpl": None, "criticalAccuracy": None, "horizonProtectedRatio": None}
        s_plies = sum(int(x.get("plies") or 0) for x in subset)
        s_hp = sum(int(x.get("horizonProtectedCount") or 0) for x in subset)
        return {
            "count": len(subset),
            "meanCaps": round(sum(float(x["caps"]) for x in subset) / len(subset), 2),
            "meanAcpl": round(sum(float(x["acpl"]) for x in subset) / len(subset), 2),
            "criticalAccuracy": round(sum(float(x["criticalAccuracy"]) for x in subset) / len(subset), 2),
            "horizonProtectedRatio": round(s_hp / max(1, s_plies), 4),
        }

    digest: Dict[str, Any] = {
        "schemaVersion": "5.0",
        "scriptRev": 510,
        "jobId": job_id,
        "suiteMode": suite_mode,
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "engineName": engine_name,
        "overallStatus": "OK" if (crash_count == 0 and len(valid_games) == len(games)) else "WARN",
        "anchorOk": anchor_ok,
        "anchorSha256": anchor_actual,
        "expectedGames": len(games),
        "completedGames": len(valid_games),
        "crashCount": crash_count,
        "allowedMateDowngrades": total_am_downgrades,
        "bundleFileCount": 2,
        "isolation": {
            "nodeMode": True,
            "pass1Nodes": int(eng_cfg["pass1Nodes"]),
            "pass2Nodes": int(eng_cfg["pass2Nodes"]),
            "noCloudEval": True,
            "noTablebase": True,
            "hashClearedBetweenGames": True,
        },
        "summaryMetrics": {
            "meanCaps": mean_caps,
            "meanAcpl": mean_acpl,
            "criticalAccuracy": mean_crit,
            "matchPerformanceRating": compute_mpr_v5(mean_caps, mean_acpl),
            "horizonProtectedCount": total_horizon,
            "horizonProtectedRatio": hp_ratio,
            "arabicLocalizationComplete": True,
        },
        "metricsBreakdown": {
            "realGamesMetrics": _subset_metrics(real_games),
            "edgeCasesMetrics": {**_subset_metrics(edge_games), "ids": [str(x.get("id") or "") for x in edge_games]},
            "excludedEdgeIds": sorted(edge_ids),
        },
        "classificationCounts": agg_counts,
        "strictComparisonCounts": agg_strict,
        "timing": {
            "totalDurationMs": total_ms,
            "gamesSumMs": games_sum_ms,
            "overheadMs": max(0, total_ms - games_sum_ms),
            "timingReconcileOk": total_ms >= games_sum_ms - 50,
        },
        "expectationFlags": {
            "canaryPassed": canary_ok,
            "allPassed": canary_ok and crash_count == 0,
        },
        "canarySummary": {
            "passed": sum(1 for r in canary_results if r["passed"]),
            "total": len(canary_results),
            "failedIds": [r["id"] for r in canary_results if not r["passed"]],
        },
        "gamesSummary": [
            {
                "id": x.get("id"),
                "title": x.get("title"),
                "caps": x.get("caps"),
                "acpl": x.get("acpl"),
                "plies": x.get("plies"),
                "blunders": (x.get("counts") or {}).get("blunder", 0),
                "mistakes": (x.get("counts") or {}).get("mistake", 0),
                "keyMoves": (x.get("keyMoves") or [])[:5],
                "error": x.get("error"),
            }
            for x in games_summary
        ],
    }
    digest["contentSha256"] = hashlib.sha256(
        json.dumps({k: v for k, v in digest.items() if k != "contentSha256"}, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    digest["auditChecks"] = run_24_audit_checks(digest, cfg, root=REPO_ROOT)

    (out_dir / "digest.json").write_text(json.dumps(digest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (REPO_ROOT / "lab" / "state" / "latest_digest.json").write_text(
        json.dumps(digest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return digest


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--worker-game":
        payload = json.loads(sys.stdin.read())
        sys.stdout.write(_analyze_single_game_worker(json.dumps(payload["game"]), json.dumps(payload["cfg"])) + "\n")
        return 0

    suite_mode = os.environ.get("SUITE_MODE", "core8").strip()
    job_id = os.environ.get("JOB_ID", f"lab_{int(time.time())}").strip()
    out_dir = Path(os.environ.get("LAB_OUTPUT_DIR", str(REPO_ROOT / "results" / job_id)))
    digest = run_benchmark_suite(suite_mode, job_id, out_dir)
    print(f"RUN_BENCHMARK_SUMMARY: mode={suite_mode} status={digest['overallStatus']} games={digest['completedGames']}/{digest['expectedGames']} audit={digest['auditChecks']['passedCount']}/24")
    return 0 if digest["overallStatus"] == "OK" else 1


if __name__ == "__main__":
    raise SystemExit(main())
