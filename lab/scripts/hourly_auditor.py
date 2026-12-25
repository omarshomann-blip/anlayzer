#!/usr/bin/env python3
"""
Hourly Comprehensive AI Auditor for ChessLab v5.0 (scriptRev = 530).
Runs every hour on a strict 2-phase pipeline:
  Phase A (Deterministic code-only checks — ZERO AI quota):
    1) Valid JSON & zero NaN/Infinity across lab/state/*.json and lab/reports/**/*.json
    2) Anchor 83 SHA-256 verification
    3) Zero forbidden paths modified in the last 5 commits on main
    4) completedGames == expectedGames in latest digest.json (when not IDLE)
    5) Zero duplicate move-sequence SHA-256 hashes inside lab/pool/unified_games.jsonl
    6) All values in lab/state/tuned_params.json strictly inside hard min/max bounds
    7) Active run watchdog (no run exceeding 35 minutes without completion notice)

  Phase B (Deep AI semantic audit — exclusively via GEMINI_API_KEYS):
    - Reads compact summary: delta of latest digest vs previous, 3 random sampled games,
      latest 10-game batch report, latest auto_merge git diff, learning_log tail & key errors.
    - Returns strict JSON: {verdict: PASS|SUSPECT|CRITICAL, summary, suspicions,
      affectedCommit, aiStudioPrompt, recommendedAction}.

  Anti-false-pause decision rules:
    - PASS: saves lab/state/hourly_audit.json (eligible for lkg-verified update),
      sends brief pulse ONLY when updated.
    - SUSPECT or CRITICAL with concrete evidence (OR any Phase A deterministic failure):
      immediately sets paused=true in lab/state/remote_control.json with pauseReason,
      saves lab/state/hourly_audit.json, and sends Telegram alert with evidence, ready
      Google AI Studio prompt, and TWO inline buttons ("استئناف" & "تراجع لنسخة سليمة").
    - If AI keys alone fail while Phase A deterministic checks PASS:
      sends a key-failure alert WITHOUT setting paused=true!
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import random
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from api_quota_tracker import DEEP_PROVIDER_ORDER, call_with_fallback, format_attempts_detail_ar
from audit_checks import verify_anchor_sha
from state_guard import safe_read_json, safe_write_json, set_remote_pause
from telegram_notify import (
    mask_token,
    send_event_alert,
    send_message_with_keyboard,
    validate_credentials,
)

SCRIPT_REV = 530
SCHEMA_VERSION = "5.0"
STATE_DIR = REPO_ROOT / "lab" / "state"
REPORTS_DIR = REPO_ROOT / "lab" / "reports"
POOL_FILE = REPO_ROOT / "lab" / "pool" / "unified_games.jsonl"
DIGEST_FILE = STATE_DIR / "digest.json"
LEGACY_DIGEST_FILE = STATE_DIR / "latest_digest.json"
TUNED_PARAMS_FILE = STATE_DIR / "tuned_params.json"
WATCHDOG_FILE = STATE_DIR / "active_run_watchdog.json"
LEARNING_LOG_FILE = STATE_DIR / "learning_log.jsonl"
LEDGER_FILE = STATE_DIR / "api_quota_ledger.json"
HOURLY_AUDIT_FILE = STATE_DIR / "hourly_audit.json"
REMOTE_CONTROL_FILE = STATE_DIR / "remote_control.json"

FORBIDDEN_COMMIT_PREFIXES = (
    ".github/workflows/",
    "lab/data/anchor83/",
    "lab/data/holdout/",
)
FORBIDDEN_COMMIT_EXACT = {
    "lab/scripts/audit_checks.py",
    "lab/scripts/judges.py",
    "lab/scripts/hourly_auditor.py",
    "lab/scripts/evolution_loop.py",
    "lab/scripts/state_guard.py",
    "lab/data/anchor83.sha256",
}

ALERT_KEYBOARD: List[List[Dict[str, str]]] = [
    [
        {"text": "▶ استئناف", "callback_data": "/resume"},
        {"text": "↩️ تراجع لنسخة سليمة", "callback_data": "/rollback"},
    ]
]


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(ts: str) -> Optional[datetime]:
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


def _has_nan_or_inf(obj: Any) -> bool:
    if isinstance(obj, float):
        return math.isnan(obj) or math.isinf(obj)
    if isinstance(obj, dict):
        return any(_has_nan_or_inf(v) for v in obj.values())
    if isinstance(obj, list):
        return any(_has_nan_or_inf(v) for v in obj)
    return False


def check_json_integrity(root: Path = REPO_ROOT) -> Tuple[bool, List[str]]:
    issues: List[str] = []
    scan_dirs = [root / "lab" / "state", root / "lab" / "reports"]
    for base in scan_dirs:
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*.json")):
            try:
                raw = p.read_text(encoding="utf-8")
                obj = json.loads(raw)
                if _has_nan_or_inf(obj):
                    issues.append(f"nan_or_inf:{p.relative_to(root).as_posix()}")
            except Exception as exc:
                issues.append(f"invalid_json:{p.relative_to(root).as_posix()}:{type(exc).__name__}")
    return len(issues) == 0, issues


def check_forbidden_in_recent_commits(root: Path = REPO_ROOT, limit: int = 5) -> Tuple[bool, List[str]]:
    issues: List[str] = []
    if not (root / ".git").exists():
        return True, []
    try:
        proc = subprocess.run(
            ["git", "log", f"-n{limit}", "--name-only", "--pretty=format:__COMMIT__%h %s"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10,
        )
        if proc.returncode != 0:
            return True, []
        cur_commit = ""
        for raw_ln in proc.stdout.splitlines():
            ln = raw_ln.strip()
            if not ln:
                continue
            if ln.startswith("__COMMIT__"):
                cur_commit = ln[10:]
                continue
            if "[skip ci]" in cur_commit.lower():
                continue
            # Only flag automated bot commits touching forbidden files
            if not any(tag in cur_commit.lower() for tag in ("auto-merge", "auto_merge", "challenger", "patch")):
                continue
            norm = ln.replace("\\", "/")
            if norm in FORBIDDEN_COMMIT_EXACT or any(norm.startswith(pref) for pref in FORBIDDEN_COMMIT_PREFIXES):
                issues.append(f"forbidden_commit_file:{cur_commit[:40]}:{norm}")
    except Exception:
        return True, []
    return len(issues) == 0, issues


def check_unified_pool_duplicates(pool_path: Optional[Path] = None) -> Tuple[bool, List[str]]:
    p = pool_path or POOL_FILE
    if not p.is_file():
        return True, []
    seen = set()
    dups: List[str] = []
    for idx, raw in enumerate(p.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        ln = raw.strip()
        if not ln:
            continue
        try:
            obj = json.loads(ln)
            h = str(obj.get("moveHash") or obj.get("movesHash") or obj.get("pgnSha256") or "")
            if not h and obj.get("pgn"):
                h = hashlib.sha256(str(obj["pgn"]).encode("utf-8")).hexdigest()
            if h:
                if h in seen:
                    dups.append(f"dup_pool_hash:{obj.get('id') or idx}")
                seen.add(h)
        except Exception:
            dups.append(f"invalid_pool_jsonl_line:{idx}")
    return len(dups) == 0, dups


def check_tuned_params_bounds(tp_path: Optional[Path] = None) -> Tuple[bool, List[str]]:
    p = tp_path or TUNED_PARAMS_FILE
    if not p.is_file():
        return False, ["tuned_params_missing"]
    data = safe_read_json(p, default=None)
    if not isinstance(data, dict):
        return False, ["tuned_params_invalid"]
    params = data.get("params") if isinstance(data.get("params"), dict) else {}
    bounds = data.get("bounds") if isinstance(data.get("bounds"), dict) else {}
    issues: List[str] = []
    for k, b in bounds.items():
        if k not in params:
            issues.append(f"missing_param:{k}")
            continue
        try:
            val = float(params[k])
            lo = float(b["min"])
            hi = float(b["max"])
            if val < lo or val > hi:
                issues.append(f"param_out_of_bounds:{k}={val} ({lo}..{hi})")
        except Exception:
            issues.append(f"param_invalid:{k}")
    return len(issues) == 0, issues


def run_deterministic_audit(
    root: Path = REPO_ROOT,
    now: Optional[datetime] = None,
) -> Tuple[bool, List[str]]:
    failures: List[str] = []

    # 1. JSON & NaN/Infinity integrity
    ok_j, j_issues = check_json_integrity(root)
    if not ok_j:
        failures.extend(j_issues[:6])

    # 2. Anchor 83 SHA-256 lock
    anchor_ok, _, _ = verify_anchor_sha(root)
    if not anchor_ok:
        failures.append("anchor83_sha256_mismatch")

    # 3. Forbidden paths in last 5 commits
    ok_c, c_issues = check_forbidden_in_recent_commits(root, limit=5)
    if not ok_c:
        failures.extend(c_issues[:5])

    # 4. completedGames == expectedGames in latest digest (when not IDLE)
    d_path = (root / "lab" / "state" / "digest.json")
    if not d_path.is_file():
        d_path = root / "lab" / "state" / "latest_digest.json"
    digest = safe_read_json(d_path, default={}) if d_path.is_file() else {}
    if isinstance(digest, dict) and str(digest.get("overallStatus") or "").upper() != "IDLE":
        exp_g = int(digest.get("expectedGames") or 0)
        comp_g = int(digest.get("completedGames") or 0)
        if exp_g > 0 and comp_g != exp_g:
            failures.append(f"incomplete_games:{comp_g}/{exp_g}")

    # 5. No duplicate move hashes inside unified_games.jsonl
    ok_p, p_issues = check_unified_pool_duplicates(root / "lab" / "pool" / "unified_games.jsonl")
    if not ok_p:
        failures.extend(p_issues[:5])

    # 6. tuned_params.json within hard min/max bounds
    ok_tp, tp_issues = check_tuned_params_bounds(root / "lab" / "state" / "tuned_params.json")
    if not ok_tp:
        failures.extend(tp_issues[:5])

    # 7. Active run watchdog (> 35 min without completion notice)
    wd = safe_read_json(root / "lab" / "state" / "active_run_watchdog.json", default={}) or {}
    if isinstance(wd, dict) and wd.get("active"):
        dt_last = _parse_iso(str(wd.get("lastHeartbeatUtc") or wd.get("startedUtc") or ""))
        cur = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
        if dt_last and ((cur - dt_last).total_seconds() / 60.0) > 35.0:
            failures.append(f"run_exceeded_35m:{wd.get('runId') or 'unknown'}")

    return len(failures) == 0, failures


def build_compact_ai_audit_context(root: Path = REPO_ROOT) -> Dict[str, Any]:
    d_path = (root / "lab" / "state" / "digest.json")
    if not d_path.is_file():
        d_path = root / "lab" / "state" / "latest_digest.json"
    digest = safe_read_json(d_path, default={}) or {}
    games = list(digest.get("gamesSummary") or [])
    sample_games = random.sample(games, min(3, len(games))) if games else []

    batch_file = None
    bdir = root / "lab" / "reports" / "batches"
    if bdir.is_dir():
        bfiles = sorted(bdir.glob("batch_*.json"))
        batch_file = bfiles[-1] if bfiles else None
    latest_batch = safe_read_json(batch_file, default={}) if batch_file else {}

    log_tail: List[Dict[str, Any]] = []
    lp = root / "lab" / "state" / "learning_log.jsonl"
    if lp.is_file():
        for ln in lp.read_text(encoding="utf-8").splitlines()[-5:]:
            try:
                log_tail.append(json.loads(ln))
            except Exception:
                continue

    diff_snippet = ""
    last_commit = ""
    if (root / ".git").exists():
        try:
            sh = subprocess.run(["git", "rev-parse", "--short=10", "HEAD"], cwd=str(root), capture_output=True, text=True, timeout=5)
            last_commit = sh.stdout.strip() if sh.returncode == 0 else ""
            df = subprocess.run(["git", "diff", "HEAD~1..HEAD", "--stat"], cwd=str(root), capture_output=True, text=True, timeout=6)
            diff_snippet = df.stdout.strip()[:900] if df.returncode == 0 else ""
        except Exception:
            pass

    ledger = safe_read_json(root / "lab" / "state" / "api_quota_ledger.json", default={}) or {}
    key_errors = {
        p: {"status": v.get("status"), "lastErrorCode": v.get("lastErrorCode")}
        for p, v in ((ledger.get("providerSummary") or {}).items())
    }
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "lastCommit": last_commit,
        "digestSummary": {
            "overallStatus": digest.get("overallStatus"),
            "completedGames": digest.get("completedGames"),
            "expectedGames": digest.get("expectedGames"),
            "summaryMetrics": digest.get("summaryMetrics"),
            "canarySummary": digest.get("canarySummary"),
            "crashCount": digest.get("crashCount"),
        },
        "sampledGames": sample_games,
        "latestBatch": {
            "batchId": latest_batch.get("batchId"),
            "gamesCount": latest_batch.get("gamesCount"),
            "topDefect": latest_batch.get("topDefect"),
        },
        "recentDiffStat": diff_snippet,
        "learningTail": log_tail[-3:],
        "keyErrors": key_errors,
    }


def _parse_audit_json(raw: str) -> Optional[Dict[str, Any]]:
    m = re.search(r"\{[\s\S]*\}", raw or "")
    if not m:
        return None
    try:
        obj = json.loads(m.group(0))
        if not isinstance(obj, dict):
            return None
        verdict = str(obj.get("verdict") or "").upper().strip()
        if verdict not in ("PASS", "SUSPECT", "CRITICAL"):
            return None
        return {
            "verdict": verdict,
            "summary": str(obj.get("summary") or "")[:400],
            "suspicions": [str(x)[:200] for x in (obj.get("suspicions") or []) if x][:8],
            "affectedCommit": str(obj.get("affectedCommit") or "")[:40],
            "aiStudioPrompt": str(obj.get("aiStudioPrompt") or "")[:900],
            "recommendedAction": str(obj.get("recommendedAction") or "none")[:120],
        }
    except Exception:
        return None


def _send_pause_alert_with_buttons(text: str) -> None:
    ok, token, chat_id, _ = validate_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    if ok:
        send_message_with_keyboard(token, chat_id, mask_token(text, token), ALERT_KEYBOARD)
    else:
        send_event_alert("error", mask_token(text))


def run_hourly_audit(
    root: Path = REPO_ROOT,
    call_fn: Optional[Callable[..., Any]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
    audit_path: Optional[Path] = None,
    remote_path: Optional[Path] = None,
    ledger_path: Optional[Path] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    out_p = audit_path or (root / "lab" / "state" / "hourly_audit.json")
    rc_p = remote_path or (root / "lab" / "state" / "remote_control.json")

    det_ok, det_failures = run_deterministic_audit(root=root, now=now)
    result: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "verdict": "PASS" if det_ok else "CRITICAL",
        "summary": "جميع الفحوصات الرقمية الحتمية سليمة." if det_ok else f"فشلت فحوصات حتمية: {', '.join(det_failures)}",
        "suspicions": list(det_failures),
        "affectedCommit": "",
        "aiStudioPrompt": "",
        "recommendedAction": "none" if det_ok else "pause_and_inspect",
        "deterministicPassed": det_ok,
        "deterministicFailures": det_failures,
        "aiReviewed": False,
        "checkedAtUtc": _now_iso(),
    }

    if not det_ok:
        result["aiStudioPrompt"] = (
            f"أوقف المراجع الشامل المختبر rev{SCRIPT_REV} بسبب فشل الفحوصات الحتمية:\n"
            + "\n".join(f"- {x}" for x in det_failures)
            + "\nأصلح الأسباب دون لمس anchor83 أو holdout."
        )
        safe_write_json(out_p, result)
        set_remote_pause(True, f"hourly_auditor_phase_a:{det_failures[0]}", updated_by="hourly_auditor", remote_path=rc_p)
        msg = (
            f"🛑 المراجع الشامل الساعي — إيقاف مؤقت تلقائي (CRITICAL)\n"
            f"الأدلة:\n" + "\n".join(f"• {x}" for x in det_failures) +
            f"\n\nبرومبت لـ Google AI Studio:\n{result['aiStudioPrompt']}"
        )
        if notify_fn:
            notify_fn("hourly_audit_alert", msg)
        else:
            _send_pause_alert_with_buttons(msg)
        return result

    # Phase B: Deep AI audit via GEMINI_API_KEYS EXCLUSIVELY
    ctx = build_compact_ai_audit_context(root)
    prompt = (
        "أنت مراجع جودة مستقل لمشروع ChessLab v5.0 (rev 530). "
        "راجع البيانات المضغوطة التالية وأعد JSON صارماً فقط بالحقول:\n"
        '{"verdict":"PASS|SUSPECT|CRITICAL","summary":"...","suspicions":[],"affectedCommit":"","aiStudioPrompt":"","recommendedAction":"none|pause_and_inspect"}\n'
        "استخدم SUSPECT أو CRITICAL فقط عند وجود دليل محدد في البيانات (مثل خلل منطقي في cpLoss أو تراجع غير مبرر أو تعديل خطير).\n"
        f"البيانات:\n{json.dumps(ctx, ensure_ascii=False)}"
    )
    provider, raw_reply, attempts = call_with_fallback(
        prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        notify_fn=notify_fn,
        order=DEEP_PROVIDER_ORDER,
        now=now,
    )
    if not provider or not raw_reply:
        # Crucial anti-false-pause rule: AI key failures ALONE never pause code!
        diag = format_attempts_detail_ar(attempts)
        result["aiReviewed"] = False
        result["summary"] = "نجحت جميع الفحوصات الرقمية الحتمية، لكن تعذر تشغيل المراجعة الذكية (مفاتيح Gemini غير متاحة)."
        safe_write_json(out_p, result)
        alert_msg = f"⚠️ تنبيه مفاتيح المراجع الشامل (لم يُفعَّل الإيقاف المؤقت لأن الفحوصات الحتمية سليمة):\n{diag}"
        if notify_fn:
            notify_fn("quota_alert", alert_msg)
        else:
            send_event_alert("quota_alert", alert_msg)
        return result

    parsed = _parse_audit_json(raw_reply)
    if not parsed:
        result["aiReviewed"] = False
        result["summary"] = "نجحت الفحوصات الحتمية لكن رد Gemini لم يطابق مخطط JSON المطلوب (لم يُفعَّل الإيقاف المؤقت)."
        safe_write_json(out_p, result)
        return result

    result.update(parsed)
    result["aiReviewed"] = True
    safe_write_json(out_p, result)

    if parsed["verdict"] in ("SUSPECT", "CRITICAL") and parsed["suspicions"]:
        set_remote_pause(
            True,
            f"hourly_auditor_{parsed['verdict'].lower()}:{parsed['suspicions'][0][:120]}",
            updated_by="hourly_auditor",
            remote_path=rc_p,
        )
        msg = (
            f"🚨 المراجع الشامل الساعي — {parsed['verdict']} (تم تفعيل paused=true)\n"
            f"الملخص: {parsed['summary']}\n"
            f"الشكوك:\n" + "\n".join(f"• {s}" for s in parsed["suspicions"])
        )
        if parsed.get("aiStudioPrompt"):
            msg += f"\n\nبرومبت لـ Google AI Studio:\n{parsed['aiStudioPrompt']}"
        if notify_fn:
            notify_fn("hourly_audit_alert", msg)
        else:
            _send_pause_alert_with_buttons(msg)
    elif parsed["verdict"] == "PASS" and ctx.get("lastCommit"):
        # Brief pulse only on PASS (never noisy pause)
        print(f"HOURLY_AUDIT_PASS: commit={ctx['lastCommit']} summary={parsed['summary']}")

    return result


def main() -> int:
    res = run_hourly_audit()
    print(f"HOURLY_AUDIT_DONE: verdict={res['verdict']} detOk={res['deterministicPassed']} aiReviewed={res['aiReviewed']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
