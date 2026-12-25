#!/usr/bin/env python3
"""
Internal AI Report Analyst for ChessLab v5.0 (scriptRev = 530).
- Augments (NEVER replaces) raw numeric reports with a compact Arabic summary (<= 5 lines).
- Uses Groq -> OpenRouter -> Gemini order via api_quota_tracker (live model discovery + 24h cache).
- NEVER hides real provider failures behind a vague message; always appends exact HTTP codes & snippets.
- Adds generate_batch_summary() for 10-game continuous batch reports.
- Strictly isolated from lab/data/holdout/ and never prints or leaks any secret/token.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from api_quota_tracker import (
    FAST_PROVIDER_ORDER,
    call_with_fallback,
    format_attempts_detail_ar,
    get_quota_snapshot,
)
from smart_observer import assert_not_holdout, extract_top_3_defects
from state_guard import safe_read_json, safe_write_json
from telegram_notify import mask_token

SCRIPT_REV = 532
SCHEMA_VERSION = "5.0"
ANALYST_PROVIDER_ORDER: Tuple[str, ...] = FAST_PROVIDER_ORDER
MAX_SUMMARY_LINES = 5

STATE_DIR = REPO_ROOT / "lab" / "state"
DIGEST_FILE = STATE_DIR / "digest.json" if (STATE_DIR / "digest.json").is_file() else (STATE_DIR / "latest_digest.json")
LEARNING_LOG_FILE = STATE_DIR / "learning_log.jsonl"
LEDGER_FILE = STATE_DIR / "api_quota_ledger.json"
UNIFIED_POOL_FILE = REPO_ROOT / "lab" / "pool" / "unified_games.jsonl"
MANIFEST_FILE = STATE_DIR / "status_manifest.json"
REMOTE_CONTROL_FILE = STATE_DIR / "remote_control.json"
ANALYST_STATE_FILE = STATE_DIR / "ai_analyst_state.json"


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_json(path: Path) -> Dict[str, Any]:
    obj = safe_read_json(path, default={})
    return obj if isinstance(obj, dict) else {}


def _save_json(path: Path, data: Dict[str, Any]) -> None:
    safe_write_json(path, data)


def _count_unified_pool() -> int:
    if not UNIFIED_POOL_FILE.is_file():
        return 0
    try:
        return sum(1 for ln in UNIFIED_POOL_FILE.read_text(encoding="utf-8").splitlines() if ln.strip())
    except Exception:
        return 0


def _load_learning_rows(path: Optional[Path] = None) -> List[Dict[str, Any]]:
    target = path or LEARNING_LOG_FILE
    if not target.is_file():
        return []
    rows: List[Dict[str, Any]] = []
    for line in target.read_text(encoding="utf-8").splitlines():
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


def load_analyst_state(path: Optional[Path] = None) -> Dict[str, Any]:
    obj = _load_json(path or ANALYST_STATE_FILE)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "lastDigestSha": str(obj.get("lastDigestSha") or ""),
        "lastCommitSha": str(obj.get("lastCommitSha") or ""),
        "lastCommitsToday": int(obj.get("lastCommitsToday") or 0),
        "lastLearningCount": int(obj.get("lastLearningCount") or 0),
        "lastErrorSig": str(obj.get("lastErrorSig") or ""),
        "lastRunUtc": str(obj.get("lastRunUtc") or ""),
        "lastSummary": str(obj.get("lastSummary") or ""),
        "previousDigestSnapshot": obj.get("previousDigestSnapshot") if isinstance(obj.get("previousDigestSnapshot"), dict) else {},
    }


def save_analyst_state(state: Dict[str, Any], path: Optional[Path] = None) -> None:
    state["schemaVersion"] = SCHEMA_VERSION
    state["scriptRev"] = SCRIPT_REV
    _save_json(path or ANALYST_STATE_FILE, state)


def compute_digest_fingerprint(digest: Dict[str, Any]) -> str:
    if not digest:
        return ""
    existing = str(digest.get("contentSha256") or "").strip()
    if len(existing) == 64:
        return existing
    raw = json.dumps(digest, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def extract_digest_snapshot(digest: Dict[str, Any]) -> Dict[str, Any]:
    if not digest:
        return {}
    metrics = digest.get("summaryMetrics") or {}
    aud = digest.get("auditChecks") or {}
    canary = digest.get("canarySummary") or {}
    return {
        "overallStatus": digest.get("overallStatus"),
        "suiteMode": digest.get("suiteMode"),
        "completedGames": digest.get("completedGames"),
        "expectedGames": digest.get("expectedGames"),
        "crashCount": int(digest.get("crashCount") or 0),
        "allowedMateDowngrades": int(digest.get("allowedMateDowngrades") or 0),
        "auditPassed": aud.get("passedCount"),
        "auditTotal": aud.get("totalCount"),
        "meanCaps": metrics.get("meanCaps"),
        "meanAcpl": metrics.get("meanAcpl"),
        "criticalAccuracy": metrics.get("criticalAccuracy"),
        "horizonProtectedRatio": metrics.get("horizonProtectedRatio"),
        "canaryPassed": canary.get("passed"),
        "canaryTotal": canary.get("total"),
        "canaryFailedIds": list(canary.get("failedIds") or []),
    }


def compute_error_signature(digest: Dict[str, Any], learning_rows: List[Dict[str, Any]]) -> str:
    parts: List[str] = []
    if digest:
        crashes = int(digest.get("crashCount") or 0)
        if crashes > 0:
            parts.append(f"crash:{crashes}")
        am = int(digest.get("allowedMateDowngrades") or 0)
        if am > 0:
            parts.append(f"am:{am}")
        aud = digest.get("auditChecks") or {}
        failed_ids = sorted(str(c.get("id") or "") for c in (aud.get("checks") or []) if not c.get("passed"))
        if failed_ids:
            parts.append("aud:" + ",".join(failed_ids[:6]))
        canary = digest.get("canarySummary") or {}
        if int(canary.get("total") or 0) > 0 and int(canary.get("passed") or 0) < int(canary.get("total") or 0):
            parts.append(f"canary:{canary.get('passed')}/{canary.get('total')}")
    if learning_rows:
        last_r = learning_rows[-1]
        dec = str(last_r.get("decision") or "").upper()
        if dec in ("REJECTED", "CRASHED", "FAILED", "ERROR"):
            parts.append(f"round:{last_r.get('round')}:{dec}:{last_r.get('failedGate') or ''}")
    return "|".join(parts)


def get_head_commit_sha() -> str:
    env_sha = os.environ.get("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha[:12]
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--short=12", "HEAD"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=5,
        )
        if proc.returncode == 0:
            return proc.stdout.strip()[:12]
    except Exception:
        pass
    return ""


def trim_to_max_lines(text: str, max_lines: int = MAX_SUMMARY_LINES) -> str:
    safe = mask_token(str(text or "")).replace("\r\n", "\n").replace("\r", "\n")
    lines = [ln.strip() for ln in safe.split("\n") if ln.strip()]
    if not lines:
        return ""
    return "\n".join(lines[:max_lines])[:1200]


def should_run_analyst(
    digest: Dict[str, Any],
    today_summary: Optional[Dict[str, Any]] = None,
    learning_rows: Optional[List[Dict[str, Any]]] = None,
    state_path: Optional[Path] = None,
    head_sha: Optional[str] = None,
) -> Tuple[bool, str, Dict[str, Any]]:
    rows = learning_rows if learning_rows is not None else _load_learning_rows()
    state = load_analyst_state(state_path)
    cur_digest_sha = compute_digest_fingerprint(digest)
    cur_error_sig = compute_error_signature(digest, rows)
    cur_commit = head_sha if head_sha is not None else get_head_commit_sha()
    cur_commits_today = int((today_summary or {}).get("commitsToday") or 0)
    cur_learning_count = len(rows)

    markers = {
        "digestSha": cur_digest_sha,
        "errorSig": cur_error_sig,
        "commitSha": cur_commit,
        "commitsToday": cur_commits_today,
        "learningCount": cur_learning_count,
    }

    if not state["lastRunUtc"]:
        return True, "first_run", markers
    if cur_digest_sha and cur_digest_sha != state["lastDigestSha"]:
        return True, "digest_changed", markers
    if cur_error_sig and cur_error_sig != state["lastErrorSig"]:
        return True, "new_error", markers
    if cur_commit and state["lastCommitSha"] and cur_commit != state["lastCommitSha"]:
        return True, "new_commit", markers
    if cur_commits_today > state["lastCommitsToday"]:
        return True, "new_commits_today", markers
    if cur_learning_count > state["lastLearningCount"]:
        return True, "new_learning_round", markers
    return False, "no_change", markers


def build_analyst_context(
    digest: Optional[Dict[str, Any]] = None,
    today_summary: Optional[Dict[str, Any]] = None,
    state_path: Optional[Path] = None,
    ledger_path: Optional[Path] = None,
) -> Dict[str, Any]:
    d = digest if digest is not None else _load_json(assert_not_holdout(str(DIGEST_FILE)))
    state = load_analyst_state(state_path)
    rows = _load_learning_rows()
    manifest = _load_json(MANIFEST_FILE)
    remote = _load_json(REMOTE_CONTROL_FILE)
    quota = get_quota_snapshot(ledger_path=ledger_path)

    cur_snap = extract_digest_snapshot(d)
    prev_snap = state.get("previousDigestSnapshot") or {}
    deltas: Dict[str, float] = {}
    for k in ("meanCaps", "meanAcpl", "criticalAccuracy", "horizonProtectedRatio"):
        try:
            if cur_snap.get(k) is not None and prev_snap.get(k) is not None:
                deltas[k] = round(float(cur_snap[k]) - float(prev_snap[k]), 3)
        except (TypeError, ValueError):
            pass

    top_defects = extract_top_3_defects(d) if d else []
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "paused": bool(remote.get("paused")),
        "poolCount": _count_unified_pool(),
        "manifestStatus": manifest.get("latestDigestStatus"),
        "currentDigest": cur_snap,
        "previousDigest": prev_snap,
        "deltas": deltas,
        "topDefects": [
            {"signature": x.get("signature"), "proposedChange": str(x.get("proposedChange") or "")[:140]}
            for x in top_defects[:3]
        ],
        "recentRounds": [
            {"round": r.get("round"), "decision": r.get("decision"), "delta": r.get("delta"), "failedGate": r.get("failedGate")}
            for r in rows[-3:]
        ],
        "today": today_summary or {},
        "quota": {
            p: {"status": info.get("status"), "lastErrorCode": info.get("lastErrorCode"), "workingModel": info.get("workingModel")}
            for p, info in (quota.get("providers") or {}).items()
        },
    }


def _build_report_prompt(context: Dict[str, Any]) -> str:
    return (
        "أنت محلل تقارير داخلي لمشروع ChessLab v5.0. "
        "قواعد إلزامية صارمة:\n"
        "- اكتب بالعربية الفصحى المختصرة فقط.\n"
        "- الحد الأقصى 5 أسطر قصيرة فقط دون مقدمات أو جداول أو Markdown.\n"
        "- ممنوع اختراع أو تخمين أي رقم غير موجود حرفياً في بيانات JSON التالية؛ إذا غاب رقم قل 'غير متاح'.\n"
        "- قارن أرقام الجلسة الحالية بـ previousDigest وتحقق من ثبات cpLossCap قبل وصف أي رقم بأنه 'انهيار' أو تراجع خطير.\n"
        "- غطِّ النقاط الثلاث فقط: (1) ما تحسّن أو تراجع مقارنة بالسابق، "
        "(2) أخطر عيب حالياً وسببه المرجح، "
        "(3) هل يتطلب الأمر تدخلاً/تحديثاً من Google AI Studio أم تُترك الحلقة تكمل عملها.\n"
        f"البيانات:\n{json.dumps(context, ensure_ascii=False)}"
    )


def _build_batch_prompt(batch_summary: Dict[str, Any]) -> str:
    return (
        "أنت محلل دفعات 10 مباريات لمشروع ChessLab v5.0. "
        "اكتب بالعربية الفصحى المركزة (الحد الأقصى 5 أسطر فقط دون جداول أو Markdown أو اختراع أرقام):\n"
        "(1) أهم الأنماط المتكررة في المباريات العشرة،\n"
        "(2) أخطر عيب وتكراره،\n"
        "(3) السبب المرجح،\n"
        "(4) خطة التعديل التالية.\n"
        f"ملخص الدفعة:\n{json.dumps(batch_summary, ensure_ascii=False)}"
    )


def _build_ask_prompt(question: str, context: Dict[str, Any]) -> str:
    clean_q = mask_token(str(question or "")).strip()[:500]
    return (
        "أنت مساعد تشخيصي مختصر لمطور ChessLab v5.0. "
        "أجب بالعربية بإيجاز ودقة (بحد أقصى 5 أسطر قصيرة) اعتماداً فقط على البيانات التالية. "
        "ممنوع اختراع أي أرقام أو تفاصيل غير موجودة في البيانات، وممنوع ذكر أي أسرار أو مفاتيح.\n"
        f"سؤال المطور: {clean_q}\n"
        f"حالة المختبر:\n{json.dumps(context, ensure_ascii=False)}"
    )


def generate_analyst_summary(
    digest: Optional[Dict[str, Any]] = None,
    today_summary: Optional[Dict[str, Any]] = None,
    force: bool = False,
    state_path: Optional[Path] = None,
    ledger_path: Optional[Path] = None,
    call_fn: Optional[Callable[..., Any]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
    head_sha: Optional[str] = None,
) -> Dict[str, Any]:
    d = digest if digest is not None else _load_json(assert_not_holdout(str(DIGEST_FILE)))
    rows = _load_learning_rows()
    should_run, reason, markers = should_run_analyst(
        digest=d,
        today_summary=today_summary,
        learning_rows=rows,
        state_path=state_path,
        head_sha=head_sha,
    )
    if not force and not should_run:
        return {"ran": False, "ok": True, "reason": reason, "provider": None, "summary": "", "notice": ""}

    ctx = build_analyst_context(digest=d, today_summary=today_summary, state_path=state_path, ledger_path=ledger_path)
    prompt = _build_report_prompt(ctx)
    provider, raw_reply, attempts = call_with_fallback(
        prompt=prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        notify_fn=notify_fn,
        order=ANALYST_PROVIDER_ORDER,
    )
    if not provider or not raw_reply:
        diag = format_attempts_detail_ar(attempts)
        return {
            "ran": True,
            "ok": False,
            "reason": "all_providers_failed",
            "provider": None,
            "summary": "",
            "notice": f"⚠️ تعذر تشغيل المحلل الذكي — أُرسل التقرير الرقمي الخام.\nأسباب المزودين الحقيقية:\n{diag}",
            "attempts": attempts,
        }

    summary = trim_to_max_lines(raw_reply, MAX_SUMMARY_LINES)
    state = load_analyst_state(state_path)
    if markers["digestSha"] and markers["digestSha"] != state["lastDigestSha"] and state.get("previousDigestSnapshot") != ctx["currentDigest"]:
        state["previousDigestSnapshot"] = ctx["currentDigest"]
    state["lastDigestSha"] = markers["digestSha"]
    state["lastErrorSig"] = markers["errorSig"]
    state["lastCommitSha"] = markers["commitSha"]
    state["lastCommitsToday"] = markers["commitsToday"]
    state["lastLearningCount"] = markers["learningCount"]
    state["lastRunUtc"] = _now_iso()
    state["lastSummary"] = summary
    save_analyst_state(state, state_path)

    return {
        "ran": True,
        "ok": True,
        "reason": "forced" if force else reason,
        "provider": provider,
        "summary": summary,
        "notice": "",
        "attempts": attempts,
    }


def generate_batch_summary(
    batch_report: Dict[str, Any],
    ledger_path: Optional[Path] = None,
    call_fn: Optional[Callable[..., Any]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
) -> Dict[str, Any]:
    compact = {
        "batchId": batch_report.get("batchId"),
        "gamesCount": batch_report.get("gamesCount"),
        "realGames": batch_report.get("realGamesCount"),
        "edgeCases": batch_report.get("edgeGamesCount"),
        "meanCaps": batch_report.get("meanCaps"),
        "meanAcpl": batch_report.get("meanAcpl"),
        "criticalAccuracy": batch_report.get("meanCriticalAccuracy"),
        "horizonProtectedRatio": batch_report.get("horizonProtectedRatio"),
        "defectCounts": batch_report.get("defectCounts"),
        "worstGames": batch_report.get("worstGames", [])[:3],
    }
    prompt = _build_batch_prompt(compact)
    provider, raw_reply, attempts = call_with_fallback(
        prompt=prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        notify_fn=notify_fn,
        order=ANALYST_PROVIDER_ORDER,
    )
    if not provider or not raw_reply:
        diag = format_attempts_detail_ar(attempts)
        return {
            "ok": False,
            "provider": None,
            "summary": "",
            "notice": f"⚠️ تعذر توليد ملخص AI للدفعة — تستمر الحلقة بالملخص الرقمي الخام.\n{diag}",
            "attempts": attempts,
        }
    return {
        "ok": True,
        "provider": provider,
        "summary": trim_to_max_lines(raw_reply, MAX_SUMMARY_LINES),
        "notice": "",
        "attempts": attempts,
    }


def answer_free_question(
    question: str,
    today_summary: Optional[Dict[str, Any]] = None,
    state_path: Optional[Path] = None,
    ledger_path: Optional[Path] = None,
    call_fn: Optional[Callable[..., Any]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
) -> Dict[str, Any]:
    clean_q = str(question or "").strip()
    if not clean_q:
        return {"ok": False, "provider": None, "answer": "اكتب سؤالك بعد /ask، مثال: /ask ما أخطر عيب حالياً؟"}
    ctx = build_analyst_context(today_summary=today_summary, state_path=state_path, ledger_path=ledger_path)
    prompt = _build_ask_prompt(clean_q, ctx)
    provider, raw_reply, attempts = call_with_fallback(
        prompt=prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        notify_fn=notify_fn,
        order=ANALYST_PROVIDER_ORDER,
    )
    if not provider or not raw_reply:
        diag = format_attempts_detail_ar(attempts)
        return {
            "ok": False,
            "provider": None,
            "answer": f"⚠️ تعذر الإجابة الآن — استخدم /status أو /test_keys.\nأسباب المزودين:\n{diag}",
        }
    return {
        "ok": True,
        "provider": provider,
        "answer": trim_to_max_lines(raw_reply, MAX_SUMMARY_LINES),
    }


def main() -> int:
    force = os.environ.get("AI_ANALYST_FORCE", "").strip() == "1"
    question = os.environ.get("AI_ANALYST_QUESTION", "").strip()
    if question:
        res = answer_free_question(question)
        print(mask_token(res["answer"]))
        return 0
    res = generate_analyst_summary(force=force)
    if res["ok"] and res["summary"]:
        print(f"AI_ANALYST_OK provider={res['provider']} reason={res['reason']}\n{mask_token(res['summary'])}")
    elif not res["ran"]:
        print(f"AI_ANALYST_SKIP reason={res['reason']}")
    else:
        print(f"AI_ANALYST_FALLBACK {mask_token(res['notice'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
