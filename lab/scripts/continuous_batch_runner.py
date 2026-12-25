#!/usr/bin/env python3
"""
Continuous Fast 10-Game Batch Runner for ChessLab v5.0 (scriptRev = 520).
- Runs game after game up to MAX_SESSION_MINUTES = 35 (workflow timeout-minutes: 45).
- Selects games randomly from lab/pool/unified_games.jsonl (preferring unanalyzed),
  harvests fresh web/engine-vs-engine games via match_factory when needed,
  and guarantees zero duplicate move hashes inside a session.
- Keeps Stockfish 17.1 alive per worker (ucinewgame + Clear Hash between games)
  using ThreadPoolExecutor(max_workers=min(2, os.cpu_count() or 1)).
- Two-tier node budget:
    * Exploratory continuous batches: fastPass1Nodes=150000 / fastPass2Nodes=400000
    * Patch verification / core8 / anchor83: strict 750000 / 2000000 (nodeMode=true)
- Saves progress after EVERY game to lab/state/current_batch.json and updates watchdog heartbeat.
- Emits ONE aggregated report per BATCH_SIZE=10 games in lab/reports/batches/batch_<ts>_<id>.json,
  sends it via Telegram sendDocument with compact numeric summary + ai_analyst.generate_batch_summary().
- Feeds top recurring defect to patch_writer.generate_patch_for_defect() after each batch,
  logs explicit real outcomes in learning_log.jsonl (never silent skip),
  and performs ONE [skip ci] commit/push per batch.
"""
from __future__ import annotations

import hashlib
import json
import os
import queue
import random
import shutil
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from ai_analyst import generate_batch_summary
from manifest_builder import build_status_manifest
from match_factory import load_unified_pool, run_factory_harvest, save_unified_pool
from patch_writer import generate_patch_for_defect
from run_benchmark import analyze_game_with_engine, find_stockfish, load_config
from state_guard import archive_old_logs, safe_read_json, safe_write_json
from telegram_notify import send_document, send_message, validate_credentials

SCRIPT_REV = 530
SCHEMA_VERSION = "5.0"
DEFAULT_BATCH_SIZE = 10
DEFAULT_MAX_SESSION_MINUTES = 35
DEFAULT_FAST_P1_NODES = 150000
DEFAULT_FAST_P2_NODES = 400000
DEFAULT_MAX_CONSECUTIVE_CHAINS = 12

POOL_FILE = REPO_ROOT / "lab" / "pool" / "unified_games.jsonl"
CURRENT_BATCH_FILE = REPO_ROOT / "lab" / "state" / "current_batch.json"
WATCHDOG_FILE = REPO_ROOT / "lab" / "state" / "active_run_watchdog.json"
REMOTE_CONTROL_FILE = REPO_ROOT / "lab" / "state" / "remote_control.json"
LOCK_FILE = REPO_ROOT / "lab" / "state" / "lock_state.json"
LEARNING_LOG_FILE = REPO_ROOT / "lab" / "state" / "learning_log.jsonl"
BATCHES_DIR = REPO_ROOT / "lab" / "reports" / "batches"


def _now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _ts_slug() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")


def update_watchdog(active: bool, run_id: str, mode: str = "continuous_batch", max_minutes: int = 25) -> None:
    prev = safe_read_json(WATCHDOG_FILE, {})
    now = _now_utc()
    payload = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "active": bool(active),
        "runId": str(run_id),
        "mode": str(mode),
        "startedUtc": prev.get("startedUtc") if (active and prev.get("runId") == run_id and prev.get("startedUtc")) else now,
        "lastHeartbeatUtc": now,
        "maxMinutes": int(max_minutes),
        "alertSentForRunId": str(prev.get("alertSentForRunId") or "") if active else "",
    }
    safe_write_json(WATCHDOG_FILE, payload)


def _is_stopped() -> Tuple[bool, str]:
    remote = safe_read_json(REMOTE_CONTROL_FILE, {})
    if remote.get("paused") is True:
        return True, "تم الإيقاف المؤقت من تليجرام (/pause)"
    lock = safe_read_json(LOCK_FILE, {})
    if lock.get("emergencyStop") is True:
        return True, "توقف طوارئ مفعل في lab/state/lock_state.json"
    return False, ""


def select_next_batch_games(
    pool_records: List[Dict[str, Any]],
    batch_size: int = DEFAULT_BATCH_SIZE,
    session_seen_hashes: Optional[Set[str]] = None,
    rng: Optional[random.Random] = None,
) -> List[Dict[str, Any]]:
    """
    Randomly selects up to batch_size games from the unified pool without duplicate move hashes.
    Prioritizes unanalyzed games (analyzedCount == 0), then least-analyzed games.
    """
    seen = set(session_seen_hashes or set())
    r = rng or random.Random()
    available = [
        g for g in pool_records
        if isinstance(g, dict) and g.get("pgn") and str(g.get("pgnSha256") or g.get("id") or "") not in seen
    ]
    unanalyzed = [g for g in available if int(g.get("analyzedCount") or 0) == 0]
    previously_analyzed = [g for g in available if int(g.get("analyzedCount") or 0) > 0]
    r.shuffle(unanalyzed)
    previously_analyzed.sort(key=lambda x: (int(x.get("analyzedCount") or 0), r.random()))

    ordered = unanalyzed + previously_analyzed
    picked: List[Dict[str, Any]] = []
    for g in ordered:
        h = str(g.get("pgnSha256") or hashlib.sha256(str(g.get("pgn") or "").encode("utf-8")).hexdigest())
        if h in seen:
            continue
        seen.add(h)
        picked.append(g)
        if len(picked) >= batch_size:
            break
    return picked


def extract_game_defects(result: Dict[str, Any]) -> List[str]:
    defects: List[str] = []
    if result.get("error"):
        defects.append("engine_error")
        return defects
    plies = max(1, int(result.get("plies") or 1))
    hp_count = int(result.get("horizonProtectedCount") or 0)
    if (hp_count / plies) > 0.12:
        defects.append("horizon_protected_high")
    if int(result.get("allowedMateDowngrades") or 0) > 0:
        defects.append("allowed_mate_downgrade")
    if float(result.get("criticalAccuracy") or 0.0) == 0.0 and plies >= 12:
        defects.append("critical_accuracy_zero")
    counts = result.get("counts") or {}
    if int(counts.get("blunder") or 0) >= max(4, plies // 8):
        defects.append("blunder_spike")
    return defects


def aggregate_batch_report(
    batch_id: str,
    game_results: List[Dict[str, Any]],
    pass1_nodes: int,
    pass2_nodes: int,
    session_total_games: int,
    max_workers: int,
    elapsed_sec: float,
) -> Dict[str, Any]:
    valid = [g for g in game_results if not g.get("error") and "caps" in g]
    errors = [g for g in game_results if g.get("error")]
    agg_counts: Dict[str, int] = {"best": 0, "good": 0, "inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0, "great": 0, "brilliant": 0}
    defect_freq: Dict[str, int] = {}
    total_plies = 0
    total_hp = 0
    total_am = 0
    for g in game_results:
        for d in extract_game_defects(g):
            defect_freq[d] = defect_freq.get(d, 0) + 1
    for g in valid:
        total_plies += int(g.get("plies") or 0)
        total_hp += int(g.get("horizonProtectedCount") or 0)
        total_am += int(g.get("allowedMateDowngrades") or 0)
        for k, v in (g.get("counts") or {}).items():
            agg_counts[k] = agg_counts.get(k, 0) + int(v)

    mean_caps = round(sum(float(g["caps"]) for g in valid) / max(1, len(valid)), 2) if valid else 0.0
    mean_acpl = round(sum(float(g["acpl"]) for g in valid) / max(1, len(valid)), 2) if valid else 0.0
    mean_crit = round(sum(float(g["criticalAccuracy"]) for g in valid) / max(1, len(valid)), 2) if valid else 0.0
    hp_ratio = round(total_hp / max(1, total_plies), 4)
    ranked_defects = sorted(defect_freq.items(), key=lambda kv: (-kv[1], kv[0]))
    top_defect = ranked_defects[0][0] if ranked_defects else None

    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "batchId": batch_id,
        "timestampUtc": _now_utc(),
        "batchGamesRequested": len(game_results),
        "completedGames": len(valid),
        "errorCount": len(errors),
        "totalSessionGames": int(session_total_games),
        "elapsedSec": round(elapsed_sec, 2),
        "performance": {
            "mode": "fast_exploratory" if pass1_nodes <= 250000 else "strict_verification",
            "pass1Nodes": int(pass1_nodes),
            "pass2Nodes": int(pass2_nodes),
            "maxWorkers": int(max_workers),
            "persistentEngine": True,
            "hashClearedBetweenGames": True,
        },
        "summaryMetrics": {
            "meanCaps": mean_caps,
            "meanAcpl": mean_acpl,
            "criticalAccuracy": mean_crit,
            "horizonProtectedRatio": hp_ratio,
            "allowedMateDowngrades": total_am,
            "totalPlies": total_plies,
        },
        "classificationCounts": agg_counts,
        "defects": dict(ranked_defects),
        "topDefect": top_defect,
        "games": [
            {
                "id": g.get("id"),
                "category": g.get("category"),
                "plies": g.get("plies"),
                "caps": g.get("caps"),
                "acpl": g.get("acpl"),
                "criticalAccuracy": g.get("criticalAccuracy"),
                "blunders": (g.get("counts") or {}).get("blunder", 0),
                "great": (g.get("counts") or {}).get("great", 0),
                "brilliant": (g.get("counts") or {}).get("brilliant", 0),
                "horizonProtectedCount": g.get("horizonProtectedCount", 0),
                "durationMs": g.get("durationMs", 0),
                "defects": extract_game_defects(g),
                "error": g.get("error"),
            }
            for g in game_results
        ],
    }


def format_batch_telegram_summary(report: Dict[str, Any], ai_text: str = "", patch_note: str = "") -> str:
    m = report.get("summaryMetrics") or {}
    cnts = report.get("classificationCounts") or {}
    defects = report.get("defects") or {}
    top_d = report.get("topDefect") or "لا يوجد"
    lines = [
        f"📦 تقرير دفعة {report.get('batchId')} — rev {SCRIPT_REV}",
        f"المباريات: {report.get('completedGames')}/{report.get('batchGamesRequested')} | أخطاء: {report.get('errorCount', 0)} | إجمالي الجلسة: {report.get('totalSessionGames')}",
        f"الزمن: {report.get('elapsedSec')}ث | CAPS: {m.get('meanCaps')} | ACPL: {m.get('meanAcpl')} | crit: {m.get('criticalAccuracy')} | HP: {m.get('horizonProtectedRatio')}",
        f"التصنيف: Blunder={cnts.get('blunder', 0)} | Mistake={cnts.get('mistake', 0)} | Great={cnts.get('great', 0)} | Brilliant={cnts.get('brilliant', 0)}",
        f"أكثر عيب تكراراً: {top_d}" + (f" ({defects.get(top_d, 0)}×)" if top_d in defects else ""),
    ]
    if patch_note:
        lines.append(f"التطوير الذاتي: {patch_note}")
    if ai_text.strip():
        lines.append("--- تحليل ذكي ---")
        lines.append(ai_text.strip()[:900])
    return "\n".join(lines)[:3800]


def should_chain_next_run(
    auto_loop_enabled: bool,
    continuous_mode: bool,
    paused: bool,
    emergency_stop: bool,
    consecutive_chains: int,
    max_chains: int = DEFAULT_MAX_CONSECUTIVE_CHAINS,
) -> Tuple[bool, str]:
    if not auto_loop_enabled:
        return False, "AUTO_LOOP_ENABLED != 'true'"
    if not continuous_mode:
        return False, "continuousMode غير مفعّل (فعّله بأمر /continuous)"
    if paused:
        return False, "المختبر موقوف مؤقتاً (/pause)"
    if emergency_stop:
        return False, "توقف الطوارئ مفعّل"
    if consecutive_chains >= max_chains:
        return False, f"بلوغ حد السلاسل المتتالية ({consecutive_chains}/{max_chains})"
    return True, "ok"


def _analyze_batch_parallel(
    games: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    pass1_nodes: int,
    pass2_nodes: int,
    max_workers: int,
    on_game_done: Any,
) -> List[Dict[str, Any]]:
    sf = find_stockfish()
    if not sf:
        results = [{"id": g["id"], "category": g.get("category"), "error": "stockfish_not_found"} for g in games]
        for r in results:
            on_game_done(r)
        return results

    import chess.engine  # type: ignore

    workers = max(1, min(max_workers, len(games)))
    eng_pool: "queue.Queue[Any]" = queue.Queue()
    created_engines: List[Any] = []
    pool_lock = threading.Lock()

    def _spawn_engine() -> Any:
        eng = chess.engine.SimpleEngine.popen_uci(sf)
        eng.configure({"Threads": 1, "Hash": int((cfg.get("engine") or {}).get("hashMb", 64))})
        with pool_lock:
            created_engines.append(eng)
        return eng

    for _ in range(workers):
        eng_pool.put(_spawn_engine())

    def _run_one(g: Dict[str, Any]) -> Dict[str, Any]:
        eng = eng_pool.get()
        try:
            res = analyze_game_with_engine(
                eng,
                g,
                cfg,
                pass1_nodes=pass1_nodes,
                pass2_nodes=pass2_nodes,
                clear_hash=True,
            )
            res["category"] = g.get("category")
            res["pgnSha256"] = g.get("pgnSha256")
            return res
        except Exception as exc:
            # Replace broken engine instance safely
            try:
                eng.quit()
            except Exception:
                pass
            try:
                eng = _spawn_engine()
            except Exception:
                eng = None
            return {"id": g["id"], "category": g.get("category"), "pgnSha256": g.get("pgnSha256"), "error": f"{type(exc).__name__}"}
        finally:
            if eng is not None:
                eng_pool.put(eng)

    results: List[Dict[str, Any]] = []
    try:
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(_run_one, g) for g in games]
            for fut in as_completed(futs):
                res = fut.result()
                results.append(res)
                on_game_done(res)
    finally:
        for eng in created_engines:
            try:
                eng.quit()
            except Exception:
                pass
    return results


def _mark_pool_analyzed(pool_records: List[Dict[str, Any]], game_results: List[Dict[str, Any]]) -> None:
    done_hashes = {str(g.get("pgnSha256") or "") for g in game_results if not g.get("error") and g.get("pgnSha256")}
    done_ids = {str(g.get("id") or "") for g in game_results if not g.get("error") and g.get("id")}
    now = _now_utc()
    changed = False
    for r in pool_records:
        if str(r.get("pgnSha256") or "") in done_hashes or str(r.get("id") or "") in done_ids:
            r["analyzedCount"] = int(r.get("analyzedCount") or 0) + 1
            r["lastAnalyzedUtc"] = now
            changed = True
    if changed:
        save_unified_pool(pool_records, POOL_FILE)


def _git_commit_batch(batch_id: str) -> None:
    if os.environ.get("CONTINUOUS_AUTO_COMMIT", "false").strip().lower() != "true":
        return
    try:
        subprocess.run(
            ["git", "add", "lab/pool/unified_games.jsonl", "lab/state/", "lab/reports/batches/"],
            cwd=str(REPO_ROOT),
            check=False,
        )
        diff = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=str(REPO_ROOT))
        if diff.returncode == 0:
            return
        subprocess.run(
            ["git", "commit", "-m", f"chore(lab): batch {batch_id} [skip ci]"],
            cwd=str(REPO_ROOT),
            check=False,
        )
        subprocess.run(["git", "pull", "--rebase", "origin", "main"], cwd=str(REPO_ROOT), check=False)
        subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=str(REPO_ROOT), check=False)
    except Exception as exc:
        print(f"BATCH_GIT_WARN: {type(exc).__name__}")


def _send_batch_telegram(report_path: Path, summary_text: str) -> None:
    ok, token, chat_id, reason = validate_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    if not ok:
        print(f"BATCH_TELEGRAM_SKIP: {reason}")
        return
    send_message(token, chat_id, summary_text)
    if report_path.is_file():
        send_document(token, chat_id, report_path, caption=f"تقرير الدفعة {report_path.stem}")


def run_continuous_session() -> int:
    cfg = load_config()
    cont_cfg = cfg.get("continuous") or {}
    batch_size = int(os.environ.get("BATCH_SIZE") or cont_cfg.get("batchSize", DEFAULT_BATCH_SIZE))
    max_minutes = int(os.environ.get("MAX_SESSION_MINUTES") or cont_cfg.get("maxSessionMinutes", DEFAULT_MAX_SESSION_MINUTES))
    p1_nodes = int(cont_cfg.get("fastPass1Nodes", DEFAULT_FAST_P1_NODES))
    p2_nodes = int(cont_cfg.get("fastPass2Nodes", DEFAULT_FAST_P2_NODES))
    max_workers = min(int(cont_cfg.get("maxWorkers", 2)), max(1, os.cpu_count() or 1))
    max_batches_env = os.environ.get("MAX_BATCHES_PER_SESSION", "").strip()
    max_batches = int(max_batches_env) if max_batches_env.isdigit() and int(max_batches_env) > 0 else 999
    run_id = os.environ.get("GITHUB_RUN_ID", f"local_{int(time.time())}").strip()

    t_session = time.monotonic()
    deadline = t_session + max(1, max_minutes) * 60
    session_seen_hashes: Set[str] = set()
    total_session_games = 0
    batch_num = 0
    BATCHES_DIR.mkdir(parents=True, exist_ok=True)

    update_watchdog(True, run_id, mode="continuous_batch", max_minutes=int(cont_cfg.get("watchdogMaxMinutes", 25)))
    print(f"CONTINUOUS_START: batchSize={batch_size} maxMinutes={max_minutes} workers={max_workers} nodes={p1_nodes}/{p2_nodes}")

    try:
        while time.monotonic() < deadline and batch_num < max_batches:
            stopped, stop_reason = _is_stopped()
            if stopped:
                print(f"CONTINUOUS_STOPPED: {stop_reason}")
                break

            pool_records = load_unified_pool(POOL_FILE)
            selected = select_next_batch_games(pool_records, batch_size=batch_size, session_seen_hashes=session_seen_hashes)
            if len(selected) < batch_size:
                print(f"CONTINUOUS_HARVEST: pool_available={len(selected)} < {batch_size}, invoking match_factory")
                run_factory_harvest(max_add=max(batch_size, 12), allow_engine_gen=True)
                pool_records = load_unified_pool(POOL_FILE)
                selected = select_next_batch_games(pool_records, batch_size=batch_size, session_seen_hashes=session_seen_hashes)

            if not selected:
                print("CONTINUOUS_STOPPED: لا توجد مباريات متاحة في المخزن الموحّد بعد محاولة المصنع")
                break

            batch_num += 1
            batch_id = f"{_ts_slug()}_{uuid.uuid4().hex[:6]}"
            batch_games_done: List[Dict[str, Any]] = []
            batch_defects: Dict[str, int] = {}
            lock = threading.Lock()
            for g in selected:
                if g.get("pgnSha256"):
                    session_seen_hashes.add(str(g["pgnSha256"]))

            safe_write_json(CURRENT_BATCH_FILE, {
                "schemaVersion": SCHEMA_VERSION,
                "scriptRev": SCRIPT_REV,
                "batchId": batch_id,
                "status": "running",
                "batchSize": len(selected),
                "completedInBatch": 0,
                "totalSessionGames": total_session_games,
                "startedUtc": _now_utc(),
                "updatedUtc": _now_utc(),
                "games": [],
                "defects": {},
                "lastReportPath": None,
            })

            def _on_done(res: Dict[str, Any]) -> None:
                nonlocal total_session_games
                with lock:
                    batch_games_done.append(res)
                    total_session_games += 1
                    for d in extract_game_defects(res):
                        batch_defects[d] = batch_defects.get(d, 0) + 1
                    safe_write_json(CURRENT_BATCH_FILE, {
                        "schemaVersion": SCHEMA_VERSION,
                        "scriptRev": SCRIPT_REV,
                        "batchId": batch_id,
                        "status": "running",
                        "batchSize": len(selected),
                        "completedInBatch": len(batch_games_done),
                        "totalSessionGames": total_session_games,
                        "startedUtc": _now_utc(),
                        "updatedUtc": _now_utc(),
                        "games": [
                            {"id": x.get("id"), "caps": x.get("caps"), "acpl": x.get("acpl"), "defects": extract_game_defects(x), "error": x.get("error")}
                            for x in batch_games_done
                        ],
                        "defects": batch_defects,
                        "lastReportPath": None,
                    })
                    update_watchdog(True, run_id, mode="continuous_batch", max_minutes=int(cont_cfg.get("watchdogMaxMinutes", 25)))

            t_batch = time.perf_counter()
            results = _analyze_batch_parallel(selected, cfg, p1_nodes, p2_nodes, max_workers, _on_done)
            elapsed_batch = time.perf_counter() - t_batch

            _mark_pool_analyzed(pool_records, results)
            report = aggregate_batch_report(batch_id, results, p1_nodes, p2_nodes, total_session_games, max_workers, elapsed_batch)
            report_path = BATCHES_DIR / f"batch_{batch_id}.json"
            safe_write_json(report_path, report)

            # Optional self-evolution patch attempt on top recurring defect
            patch_note = "لا توجد عيوب متكررة تستدعي تعديلاً"
            top_defect = report.get("topDefect")
            if top_defect and top_defect != "engine_error":
                try:
                    patch_res = generate_patch_for_defect(str(top_defect), report)
                    patch_note = str(patch_res.get("message") or patch_res.get("status") or "تم تقييم العيب")
                except Exception as exc:
                    patch_note = f"تعذّر توليد تعديل آلي: {type(exc).__name__}"

            ai_res = generate_batch_summary(report, patch_note=patch_note)
            ai_text = str(ai_res.get("summary") or "")
            if not ai_res.get("ok") and ai_res.get("error"):
                ai_text = str(ai_res.get("error"))

            summary_text = format_batch_telegram_summary(report, ai_text=ai_text, patch_note=patch_note)
            _send_batch_telegram(report_path, summary_text)

            with LEARNING_LOG_FILE.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "schemaVersion": SCHEMA_VERSION,
                    "scriptRev": SCRIPT_REV,
                    "timestampUtc": _now_utc(),
                    "kind": "continuous_batch",
                    "batchId": batch_id,
                    "games": report["completedGames"],
                    "topDefect": top_defect,
                    "decision": "REPORTED",
                    "reason": patch_note,
                    "reportPath": str(report_path.relative_to(REPO_ROOT)),
                }, ensure_ascii=False) + "\n")
            archive_old_logs(LEARNING_LOG_FILE)

            safe_write_json(CURRENT_BATCH_FILE, {
                "schemaVersion": SCHEMA_VERSION,
                "scriptRev": SCRIPT_REV,
                "batchId": batch_id,
                "status": "completed",
                "batchSize": len(selected),
                "completedInBatch": len(results),
                "totalSessionGames": total_session_games,
                "startedUtc": report["timestampUtc"],
                "updatedUtc": _now_utc(),
                "games": report["games"],
                "defects": report["defects"],
                "lastReportPath": str(report_path.relative_to(REPO_ROOT)),
            })
            build_status_manifest(extra_note=f"دفعة {batch_id}: {report['completedGames']}/{report['batchGamesRequested']} مباراة | العيب: {top_defect or 'لا يوجد'}")
            _git_commit_batch(batch_id)
            print(f"BATCH_DONE: id={batch_id} games={report['completedGames']}/{report['batchGamesRequested']} topDefect={top_defect} elapsed={report['elapsedSec']}s")
    finally:
        update_watchdog(False, run_id, mode="continuous_batch")

    print(f"CONTINUOUS_DONE: batches={batch_num} totalGames={total_session_games}")
    return 0


def main() -> int:
    return run_continuous_session()


if __name__ == "__main__":
    raise SystemExit(main())
