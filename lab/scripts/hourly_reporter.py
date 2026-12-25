#!/usr/bin/env python3
"""
Hourly Telegram Reporter & Google AI Studio Update Detector for ChessLab v5.0 (scriptRev = 510).
- Sends a compact Arabic hourly report covering:
  1) System heartbeat (alive/paused/warn + last activity time)
  2) Status of GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY
  3) Today's changes since midnight Cairo time (UTC+2): commits, PRs, evolution rounds, metric deltas
  4) Match factory queue size
  5) Top 3 current defects
- Runs the Google AI Studio update detector on 4 explicit triggers:
  * schemaVersion mismatch or broken digest.json contract
  * Two consecutive failed runs
  * Missing required file from the lab bundle
  * All 3 AI API keys exhausted/invalid
  When triggered, sends an alert titled "مطلوب تحديث من Google AI Studio" with a ready-to-copy prompt.
- Strictly avoids holdout files and never leaks any secret/token.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from ai_analyst import generate_analyst_summary
from api_quota_tracker import CAIRO_TZ, format_quota_report_ar, get_quota_snapshot
from match_factory import count_unified_pool
from smart_observer import extract_top_3_defects
from state_guard import safe_write_json
from telegram_notify import clean_credential, mask_token, send_event_alert

SCRIPT_REV = 531
EXPECTED_SCHEMA_VERSION = "5.0"
REQUIRED_DIGEST_KEYS = (
    "schemaVersion",
    "summaryMetrics",
    "auditChecks",
    "classificationCounts",
    "timing",
    "expectationFlags",
    "canarySummary",
)
REQUIRED_LAB_FILES = (
    "lab/config/lab_config.json",
    "lab/config/PROTECTED_PATHS.txt",
    "lab/data/anchor83.sha256",
    "lab/data/anchor83/anchor83_manifest.json",
    "lab/data/core8/core8_games.json",
    "lab/data/canary_suite/canary_cases.json",
    "lab/pool/unified_games.jsonl",
    "lab/scripts/telegram_notify.py",
    "lab/scripts/telegram_commander.py",
    "lab/scripts/hourly_reporter.py",
    "lab/scripts/hourly_auditor.py",
    "lab/scripts/api_quota_tracker.py",
    "lab/scripts/ai_analyst.py",
    "lab/scripts/state_guard.py",
    "lab/scripts/run_benchmark.py",
    "lab/scripts/continuous_batch_runner.py",
    "lab/scripts/audit_checks.py",
    "lab/scripts/judges.py",
    "lab/scripts/match_factory.py",
    "lab/scripts/smart_observer.py",
    "lab/scripts/patch_writer.py",
    "lab/scripts/evolution_loop.py",
    "lab/scripts/manifest_builder.py",
)

STATE_DIR = REPO_ROOT / "lab" / "state"
QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
MANIFEST_FILE = STATE_DIR / "status_manifest.json"
DIGEST_FILE = (STATE_DIR / "digest.json") if (STATE_DIR / "digest.json").is_file() else (STATE_DIR / "latest_digest.json")
HOURLY_AUDIT_FILE = STATE_DIR / "hourly_audit.json"
TUNED_PARAMS_FILE = STATE_DIR / "tuned_params.json"
HYPOTHESIS_FILE = STATE_DIR / "hypothesis.json"
LEARNING_LOG_FILE = STATE_DIR / "learning_log.jsonl"
REMOTE_CONTROL_FILE = STATE_DIR / "remote_control.json"
LAST_REPORT_FILE = STATE_DIR / "last_hourly_report.json"
WATCHDOG_FILE = STATE_DIR / "active_run_watchdog.json"

BOT_COMMIT_PREFIXES = (
    "chore(auto-evolution)",
    "chore(lab-v5)",
    "chore(lab)",
    "chore(factory)",
    "chore(hourly-auditor)",
    "chore(telegram-actions)",
    "chore(telegram-report)",
    "revert: auto-rollback",
)


def check_active_run_watchdog(
    watchdog_path: Optional[Path] = None,
    now: Optional[datetime] = None,
    max_minutes_default: int = 25,
) -> Dict[str, Any]:
    """
    Alerts immediately if an active run exceeds maxMinutes without completion/heartbeat.
    """
    p = watchdog_path or WATCHDOG_FILE
    data = _load_json(p) or {}
    if not data.get("active"):
        return {"alert": False, "reason": "no_active_run"}
    run_id = str(data.get("runId") or "unknown")
    if str(data.get("alertSentForRunId") or "") == run_id:
        return {"alert": False, "reason": "already_alerted", "runId": run_id}
    ts_str = str(data.get("lastHeartbeatUtc") or data.get("startedUtc") or "")
    dt_last = _parse_iso_utc(ts_str)
    if not dt_last:
        return {"alert": False, "reason": "invalid_timestamp"}
    dt_now = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    max_mins = int(data.get("maxMinutes") or max_minutes_default)
    elapsed_mins = (dt_now - dt_last).total_seconds() / 60.0
    if elapsed_mins < max_mins:
        return {"alert": False, "reason": "within_window", "elapsedMinutes": round(elapsed_mins, 1)}
    data["alertSentForRunId"] = run_id
    safe_write_json(p, data)
    mode = str(data.get("mode") or "unknown")
    msg = (
        f"تشغيل معلّق/صامت تجاوز {max_mins} دقيقة بدون رسالة إكمال!\n"
        f"• رقم التشغيل: {run_id}\n"
        f"• الوضع: {mode}\n"
        f"• منذ آخر نبضة: {elapsed_mins:.1f} دقيقة"
    )
    return {"alert": True, "runId": run_id, "mode": mode, "elapsedMinutes": round(elapsed_mins, 1), "message": msg}


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _load_learning_rows() -> List[Dict[str, Any]]:
    if not LEARNING_LOG_FILE.is_file():
        return []
    rows: List[Dict[str, Any]] = []
    for line in LEARNING_LOG_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                rows.append(obj)
        except Exception:
            continue
    return rows


def _parse_iso_utc(ts: str) -> Optional[datetime]:
    raw = (ts or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def cairo_midnight_utc(now: Optional[datetime] = None) -> datetime:
    cur_cairo = (now.astimezone(CAIRO_TZ) if now else datetime.now(CAIRO_TZ))
    midnight_cairo = cur_cairo.replace(hour=0, minute=0, second=0, microsecond=0)
    return midnight_cairo.astimezone(timezone.utc)


def _github_get_json(url: str) -> Any:
    token = clean_credential(os.environ.get("GH_PAT", "") or os.environ.get("GITHUB_TOKEN", ""))
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "ChessLab-v5-Commander",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, urllib.error.HTTPError, ValueError, OSError):
        return None


def is_bot_auto_commit(author: str, message: str) -> bool:
    au = (author or "").strip().lower()
    msg = (message or "").strip().lower()
    if "chesslab-v5-bot" in au or "github-actions[bot]" in au:
        return True
    if any(msg.startswith(pref) for pref in BOT_COMMIT_PREFIXES):
        return True
    return False


def _count_commits_today_split_local(since_utc: datetime) -> Tuple[int, int]:
    bot_c = 0
    manual_c = 0
    try:
        since_str = since_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
        proc = subprocess.run(
            ["git", "log", f"--since={since_str}", "--pretty=format:%an\t%s"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=8,
        )
        if proc.returncode == 0:
            for ln in proc.stdout.splitlines():
                if not ln.strip():
                    continue
                parts = ln.split("\t", 1)
                author = parts[0] if parts else ""
                subject = parts[1] if len(parts) > 1 else ""
                if is_bot_auto_commit(author, subject):
                    bot_c += 1
                else:
                    manual_c += 1
    except Exception:
        pass
    return bot_c, manual_c


def collect_today_summary(now: Optional[datetime] = None) -> Dict[str, Any]:
    since_utc = cairo_midnight_utc(now)
    since_iso = since_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    cairo_day = (now.astimezone(CAIRO_TZ) if now else datetime.now(CAIRO_TZ)).strftime("%Y-%m-%d")

    rows = _load_learning_rows()
    today_rows = []
    for r in rows:
        dt = _parse_iso_utc(str(r.get("timestampUtc") or ""))
        if dt and dt >= since_utc:
            today_rows.append(r)

    rounds_today = len(today_rows)
    rejected_today = sum(1 for r in today_rows if str(r.get("decision") or "").upper() in ("REJECTED", "CRASHED"))
    merged_rounds_today = sum(1 for r in today_rows if str(r.get("decision") or "").upper() == "MERGED")

    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    bot_commits, manual_commits = _count_commits_today_split_local(since_utc)
    open_prs = 0
    merged_prs_today = 0

    if repo and "/" in repo:
        commits_api = _github_get_json(f"https://api.github.com/repos/{repo}/commits?sha=main&since={since_iso}&per_page=100")
        if isinstance(commits_api, list):
            api_bot = 0
            api_manual = 0
            for item in commits_api:
                c = (item or {}).get("commit") or {}
                au = ((c.get("author") or {}).get("name") or "")
                msg = str(c.get("message") or "").splitlines()[0] if c.get("message") else ""
                if is_bot_auto_commit(au, msg):
                    api_bot += 1
                else:
                    api_manual += 1
            if (api_bot + api_manual) >= (bot_commits + manual_commits):
                bot_commits, manual_commits = api_bot, api_manual
        pulls_open = _github_get_json(f"https://api.github.com/repos/{repo}/pulls?state=open&per_page=50")
        if isinstance(pulls_open, list):
            open_prs = len(pulls_open)
        pulls_closed = _github_get_json(f"https://api.github.com/repos/{repo}/pulls?state=closed&per_page=50")
        if isinstance(pulls_closed, list):
            for pr in pulls_closed:
                merged_at = _parse_iso_utc(str((pr or {}).get("merged_at") or ""))
                if merged_at and merged_at >= since_utc:
                    merged_prs_today += 1

    # Unified single-source reads
    d_path = (STATE_DIR / "digest.json") if (STATE_DIR / "digest.json").is_file() else (STATE_DIR / "latest_digest.json")
    digest = _load_json(d_path) or {}
    hourly_audit = _load_json(HOURLY_AUDIT_FILE) or {}
    tuned = _load_json(TUNED_PARAMS_FILE) or {}
    metrics = digest.get("summaryMetrics") or {}
    real_m = ((digest.get("metricsBreakdown") or {}).get("realGamesMetrics") or {})
    canary = digest.get("canarySummary") or {}

    return {
        "cairoDay": cairo_day,
        "sinceUtc": since_iso,
        "roundsToday": rounds_today,
        "commitsToday": bot_commits + manual_commits,
        "botAutoCommitsToday": bot_commits,
        "manualSyncCommitsToday": manual_commits,
        "openPrs": open_prs,
        "mergedPrsToday": max(merged_prs_today, merged_rounds_today),
        "rejectedHypothesesToday": rejected_today,
        "hourlyAuditVerdict": str(hourly_audit.get("verdict") or "UNKNOWN"),
        "tunedParamsActive": bool(isinstance(tuned.get("params"), dict) and tuned["params"]),
        "tunedParamsCpLossCap": ((tuned.get("params") or {}).get("cpLossCap", "-")),
        "metrics": {
            "caps": real_m.get("meanCaps") if real_m.get("meanCaps") is not None else metrics.get("meanCaps", "-"),
            "acpl": real_m.get("meanAcpl") if real_m.get("meanAcpl") is not None else metrics.get("meanAcpl", "-"),
            "criticalAccuracy": real_m.get("criticalAccuracy") if real_m.get("criticalAccuracy") is not None else metrics.get("criticalAccuracy", "-"),
            "horizonProtected": real_m.get("horizonProtectedRatio") if real_m.get("horizonProtectedRatio") is not None else metrics.get("horizonProtectedRatio", "-"),
            "canary": f"{canary.get('passed', '-')}/{canary.get('total', '-')}" if canary else "-",
        },
    }


def format_today_summary_ar(summary: Dict[str, Any]) -> str:
    m = summary["metrics"]
    bot_c = summary.get("botAutoCommitsToday", 0)
    man_c = summary.get("manualSyncCommitsToday", 0)
    tp_txt = f"مفعّل (cpLossCap={summary.get('tunedParamsCpLossCap', '-')})" if summary.get("tunedParamsActive") else "مفقود ⚠️"
    return "\n".join([
        f"📅 ملخص تعديلات اليوم (القاهرة {summary['cairoDay']})",
        f"• الجولات: {summary['roundsToday']} | مدمجة اليوم: {summary['mergedPrsToday']} | فرضيات مرفوضة: {summary['rejectedHypothesesToday']}",
        f"• التزامات البوت التلقائية: {bot_c} | مزامنة/يدوية: {man_c} | PRs مفتوحة: {summary['openPrs']}",
        f"• المراجع الساعي: {summary.get('hourlyAuditVerdict', 'UNKNOWN')} | tuned_params: {tp_txt}",
        f"• المباريات الحقيقية: CAPS={m['caps']} | ACPL={m['acpl']} | crit={m['criticalAccuracy']} | HP={m['horizonProtected']} | Canary={m['canary']}",
    ])


def detect_studio_update_needed(
    repo_root: Optional[Path] = None,
    digest: Optional[Dict[str, Any]] = None,
    quota_snapshot: Optional[Dict[str, Any]] = None,
    learning_rows: Optional[List[Dict[str, Any]]] = None,
    required_files: Tuple[str, ...] = REQUIRED_LAB_FILES,
) -> Dict[str, Any]:
    root = repo_root or REPO_ROOT
    d = digest if digest is not None else _load_json(root / "lab" / "state" / "latest_digest.json")
    q = quota_snapshot if quota_snapshot is not None else get_quota_snapshot(root / "lab" / "state" / "api_quota_ledger.json")
    rows = learning_rows if learning_rows is not None else _load_learning_rows()

    reasons: List[str] = []

    # Trigger 1: schemaVersion mismatch or broken digest contract
    if isinstance(d, dict) and d:
        sv = str(d.get("schemaVersion") or "")
        if sv and sv != EXPECTED_SCHEMA_VERSION:
            reasons.append(f"تغيّر schemaVersion في digest.json ({sv} بدلاً من {EXPECTED_SCHEMA_VERSION})")
        missing_keys = [k for k in REQUIRED_DIGEST_KEYS if k not in d]
        if missing_keys:
            reasons.append(f"بنية digest.json ناقصة الحقول: {', '.join(missing_keys)}")

    # Trigger 2: Two consecutive failed runs
    if len(rows) >= 2:
        last_two = rows[-2:]
        failed_states = {"FAILED", "CRASHED", "ERROR", "REJECTED_CRITICAL"}
        if all(str(r.get("decision") or "").upper() in failed_states for r in last_two):
            reasons.append("تكرار الفشل مرتين متتاليتين في سجل الجولات")
    if isinstance(d, dict) and int(d.get("crashCount") or 0) > 0:
        prev_fail = _load_json(root / "lab" / "state" / "last_hourly_report.json") or {}
        if int(prev_fail.get("lastCrashCount") or 0) > 0:
            reasons.append("تكرار انهيار المحرك (crashCount > 0) في جولتين متتاليتين")

    # Trigger 3: Missing required file from lab bundle
    missing_files = [rel for rel in required_files if not (root / rel).is_file()]
    if missing_files:
        preview = ", ".join(missing_files[:4])
        extra = f" (+{len(missing_files) - 4})" if len(missing_files) > 4 else ""
        reasons.append(f"ملفات مفقودة من حزمة المختبر: {preview}{extra}")

    # Trigger 4: All 3 AI API keys exhausted/unavailable
    if isinstance(q, dict) and q.get("allExhausted") is True:
        # Only raise if at least one key was configured or explicitly marked exhausted/invalid
        p_map = q.get("providers") or {}
        if any((p_map.get(k) or {}).get("status") in ("exhausted_402", "invalid_401", "rate_limited_429") for k in ("gemini", "groq", "openrouter")):
            reasons.append("نفاد أو تعطل جميع مفاتيح الذكاء الاصطناعي الثلاثة (Gemini / Groq / OpenRouter)")

    needed = len(reasons) > 0
    ready_prompt = ""
    if needed:
        joined = "؛ ".join(reasons)
        ready_prompt = (
            f"مطلوب إصلاح جذري في مشروع ChessLab v{EXPECTED_SCHEMA_VERSION} (scriptRev {SCRIPT_REV}) "
            f"على المستودع omarshomann-blip/anlayzer:\n"
            f"الأسباب المرصودة: {joined}.\n"
            f"افحص ملفات lab/scripts/ وlab/state/ وعقد الواجهة src/components/lab/، "
            f"وأصلح السبب الجذري ثم حدّث labBundle.ts وتحقق بالاختبارات والبناء دون كسر أي ميزة قائمة."
        )

    return {
        "needed": needed,
        "title": "مطلوب تحديث من Google AI Studio" if needed else "لا حاجة لتحديث من Google AI Studio",
        "reasons": reasons,
        "readyPrompt": ready_prompt,
        "missingFiles": missing_files,
    }


def _collect_top3_defects() -> List[Dict[str, Any]]:
    hyp = _load_json(HYPOTHESIS_FILE)
    if hyp and isinstance(hyp.get("topDefects"), list) and hyp["topDefects"]:
        return list(hyp["topDefects"])[:3]
    digest = _load_json(DIGEST_FILE)
    if digest:
        return extract_top_3_defects(digest)[:3]
    return []


def build_hourly_report(
    now: Optional[datetime] = None,
    run_analyst: bool = True,
    analyst_state_path: Optional[Path] = None,
    analyst_ledger_path: Optional[Path] = None,
    analyst_call_fn: Optional[Any] = None,
    analyst_notify_fn: Optional[Any] = None,
    analyst_head_sha: Optional[str] = None,
) -> Tuple[str, Dict[str, Any], Dict[str, Any]]:
    dt = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    manifest = _load_json(MANIFEST_FILE) or {}
    remote = _load_json(REMOTE_CONTROL_FILE) or {}
    queue = _load_json(QUEUE_FILE) or {}
    digest = _load_json(DIGEST_FILE) or {}
    quota = get_quota_snapshot(ledger_path=analyst_ledger_path, check_openrouter_api=(analyst_call_fn is None), now=dt)
    today = collect_today_summary(now=dt)
    studio = detect_studio_update_needed(digest=digest, quota_snapshot=quota)
    top3 = _collect_top3_defects()

    paused = bool(remote.get("paused"))
    last_activity = str(manifest.get("updatedUtc") or digest.get("timestampUtc") or "غير متاح")
    if paused:
        pulse = "⏸ متوقف مؤقتاً (/pause)"
    elif int(digest.get("crashCount") or 0) > 0:
        pulse = "⚠️ يحتاج فحصاً (انهيار مسجل)"
    else:
        pulse = "🟢 شغال"

    lines = [
        f"🕐 التقرير الساعي — المختبر v{EXPECTED_SCHEMA_VERSION} rev{SCRIPT_REV}",
        f"• النبض: {pulse} | آخر نشاط: {last_activity}",
        f"• مخزن المباريات الموحّد: {count_unified_pool()} مباراة",
        "",
        format_quota_report_ar(quota),
        "",
        format_today_summary_ar(today),
        "",
        "🐞 أعلى 3 عيوب قائمة:",
    ]
    if top3:
        for i, d in enumerate(top3, 1):
            lines.append(f"{i}. {d.get('signature') or d.get('id')}: {str(d.get('proposedChange') or '')[:110]}")
    else:
        lines.append("• لا توجد عيوب حرجة مرصودة حالياً.")

    ai_meta: Dict[str, Any] = {"ran": False, "ok": True, "reason": "disabled"}
    if run_analyst:
        ai_res = generate_analyst_summary(
            digest=digest,
            today_summary=today,
            force=False,
            state_path=analyst_state_path,
            ledger_path=analyst_ledger_path,
            call_fn=analyst_call_fn,
            notify_fn=analyst_notify_fn,
            head_sha=analyst_head_sha,
        )
        ai_meta = {
            "ran": bool(ai_res.get("ran")),
            "ok": bool(ai_res.get("ok")),
            "reason": str(ai_res.get("reason") or ""),
            "provider": ai_res.get("provider"),
        }
        if ai_res.get("ok") and ai_res.get("summary"):
            lines.extend([
                "",
                f"🧠 ملخص ذكي ({ai_res.get('provider')}):",
                str(ai_res["summary"]),
            ])
        elif ai_res.get("ran") and not ai_res.get("ok") and ai_res.get("notice"):
            lines.extend(["", str(ai_res["notice"])])

    if studio["needed"]:
        lines.extend([
            "",
            "⚠️ مطلوب تحديث من Google AI Studio — استخدم /studio_check للحصول على البرومبت الجاهز.",
        ])

    meta = {
        "schemaVersion": EXPECTED_SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "sentUtc": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "paused": paused,
        "lastCrashCount": int(digest.get("crashCount") or 0),
        "studioUpdateNeeded": studio["needed"],
        "studioReasons": studio["reasons"],
        "aiAnalyst": ai_meta,
    }
    return "\n".join(lines), studio, meta


def main() -> int:
    dry_run = os.environ.get("HOURLY_DRY_RUN", "").strip() == "1"
    wd = check_active_run_watchdog()
    if wd.get("alert"):
        if dry_run:
            print(mask_token(str(wd.get("message") or "")))
        else:
            send_event_alert("watchdog_alert", str(wd.get("message") or ""))

    text, studio, meta = build_hourly_report()
    if dry_run:
        print(mask_token(text))
        if studio["needed"]:
            print("\n" + mask_token(studio["readyPrompt"]))
        return 0

    send_event_alert("hourly_report", text)

    if studio["needed"]:
        alert_body = (
            "الأسباب:\n"
            + "\n".join(f"• {r}" for r in studio["reasons"])
            + "\n\nبرومبت جاهز للنسخ:\n"
            + studio["readyPrompt"]
        )
        send_event_alert("studio_update_required", alert_body)

    LAST_REPORT_FILE.parent.mkdir(parents=True, exist_ok=True)
    LAST_REPORT_FILE.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"HOURLY_REPORT_DONE: studioUpdateNeeded={studio['needed']} reasons={len(studio['reasons'])} watchdogAlert={wd.get('alert')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
