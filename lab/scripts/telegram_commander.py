#!/usr/bin/env python3
"""
Secure Telegram Action Executor for ChessLab v5.0 (scriptRev = 530).
- Compatible with Cloudflare Worker Webhook: NO getUpdates polling (eliminates HTTP 409 conflicts).
- Executes authorized actions dispatched by .github/workflows/telegram-actions.yml via env vars
  (TELEGRAM_COMMAND and TELEGRAM_TEXT) or directly via handle_command().
- NEVER hardcodes, prints, or leaks any token, secret, PAT, or API key.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from ai_analyst import answer_free_question, generate_analyst_summary
from api_quota_tracker import format_ping_report_ar, format_quota_report_ar, get_quota_snapshot, ping_all_keys
from hourly_reporter import collect_today_summary, detect_studio_update_needed, format_today_summary_ar
from match_factory import count_unified_pool
from state_guard import manual_rollback_to_lkg
from telegram_notify import (
    answer_callback_query,
    clean_credential,
    mask_token,
    send_message,
    send_message_with_keyboard,
    validate_credentials,
)

SCRIPT_REV = 531
SCHEMA_VERSION = "5.0"
STATE_DIR = REPO_ROOT / "lab" / "state"
OFFSET_FILE = STATE_DIR / "telegram_offset.json"
REMOTE_CONTROL_FILE = STATE_DIR / "remote_control.json"
PENDING_DISPATCH_FILE = STATE_DIR / "pending_dispatch.json"
MANIFEST_FILE = STATE_DIR / "status_manifest.json"
DIGEST_FILE = (STATE_DIR / "digest.json") if (STATE_DIR / "digest.json").is_file() else (STATE_DIR / "latest_digest.json")
HOURLY_AUDIT_FILE = STATE_DIR / "hourly_audit.json"
TUNED_PARAMS_FILE = STATE_DIR / "tuned_params.json"
QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
ANCHOR_SHA_FILE = REPO_ROOT / "lab" / "data" / "anchor83.sha256"

RUN_COMMAND_MAP = {
    "/run_core8": ("core8", "benchmark-suite.yml", "تشغيل فحص سريع"),
    "/run_anchor83": ("anchor83", "benchmark-suite.yml", "تشغيل المرجع الكامل"),
    "/run_factory": ("factory_run", "match-factory.yml", "تشغيل مصنع المباريات"),
    "/run_evolve": ("auto_loop_once", "auto-evolution.yml", "تشغيل جولة تطور ذاتي"),
    "/run_batch": ("continuous_batch", "auto-evolution.yml", "تشغيل دفعة مستمرة (10 مباريات)"),
}

MENU_KEYBOARD: List[List[Dict[str, str]]] = [
    [
        {"text": "📊 الحالة", "callback_data": "/status"},
        {"text": "🔑 رصيد المفاتيح", "callback_data": "/quota"},
    ],
    [
        {"text": "🧪 اختبار المفاتيح", "callback_data": "/test_keys"},
        {"text": "📅 ملخص اليوم", "callback_data": "/today"},
    ],
    [
        {"text": "♾️ تشغيل مستمر", "callback_data": "/continuous"},
        {"text": "🛑 إيقاف المستمر", "callback_data": "/stop_continuous"},
    ],
    [
        {"text": "🏭 المصنع", "callback_data": "/run_factory"},
        {"text": "🧬 جولة تطور", "callback_data": "/run_evolve"},
    ],
    [
        {"text": "⏸ إيقاف مؤقت", "callback_data": "/pause"},
        {"text": "▶ استئناف", "callback_data": "/resume"},
    ],
    [
        {"text": "🧠 ملخص ذكي الآن", "callback_data": "/smart_summary"},
        {"text": "🔍 فحص AI Studio", "callback_data": "/studio_check"},
    ],
    [
        {"text": "↩️ تراجع LKG", "callback_data": "/rollback"},
        {"text": "🔀 أحدث PR / دمج", "callback_data": "/approve_pr"},
    ],
]


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_json(path: Path) -> Dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_json(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_offset(path: Optional[Path] = None) -> int:
    obj = _load_json(path or OFFSET_FILE)
    try:
        return max(0, int(obj.get("lastUpdateId") or 0))
    except Exception:
        return 0


def save_offset(update_id: int, path: Optional[Path] = None) -> None:
    _save_json(path or OFFSET_FILE, {"lastUpdateId": max(0, int(update_id)), "updatedUtc": _now_iso()})


def load_remote_control(path: Optional[Path] = None) -> Dict[str, Any]:
    obj = _load_json(path or REMOTE_CONTROL_FILE)
    cont = bool(obj.get("continuousEnabled", obj.get("continuousMode", False)))
    ts = str(obj.get("updatedAtUtc") or obj.get("updatedUtc") or "")
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "paused": bool(obj.get("paused")),
        "pauseReason": str(obj.get("pauseReason") or ""),
        "updatedAtUtc": ts,
        "updatedUtc": ts,
        "updatedBy": str(obj.get("updatedBy") or "init"),
        "continuousEnabled": cont,
        "continuousMode": cont,
        "consecutiveChains": int(obj.get("consecutiveChains") or 0),
        "pendingCommands": list(obj.get("pendingCommands") or [])[-20:],
    }


def save_remote_control(state: Dict[str, Any], path: Optional[Path] = None) -> None:
    ts = _now_iso()
    cont = bool(state.get("continuousEnabled", state.get("continuousMode", False)))
    state["schemaVersion"] = SCHEMA_VERSION
    state["scriptRev"] = SCRIPT_REV
    state["updatedAtUtc"] = ts
    state["updatedUtc"] = ts
    state["continuousEnabled"] = cont
    state["continuousMode"] = cont
    state["pendingCommands"] = list(state.get("pendingCommands") or [])[-20:]
    _save_json(path or REMOTE_CONTROL_FILE, state)


def is_authorized_update(update: Dict[str, Any], expected_chat_id: str) -> Tuple[bool, str, Optional[str]]:
    """
    Returns (authorized, command_text, callback_query_id).
    Strictly checks sender matches expected_chat_id; never allows other users or groups.
    """
    exp = clean_credential(expected_chat_id)
    if not exp:
        return False, "", None

    if isinstance(update.get("callback_query"), dict):
        cq = update["callback_query"]
        from_id = str((cq.get("from") or {}).get("id") or "")
        msg = cq.get("message") or {}
        chat_id = str((msg.get("chat") or {}).get("id") or "")
        if chat_id == exp and from_id == exp:
            return True, str(cq.get("data") or "").strip(), str(cq.get("id") or "")
        return False, "", None

    if isinstance(update.get("message"), dict):
        msg = update["message"]
        chat_id = str((msg.get("chat") or {}).get("id") or "")
        from_id = str((msg.get("from") or {}).get("id") or "")
        if chat_id == exp and (not from_id or from_id == exp):
            return True, str(msg.get("text") or "").strip(), None
        return False, "", None

    return False, "", None


def _normalize_command(raw: str) -> str:
    tok = (raw or "").strip().split()[0] if (raw or "").strip() else ""
    if "@" in tok:
        tok = tok.split("@", 1)[0]
    return tok.lower()


def _gh_request(method: str, url: str, payload: Optional[Dict[str, Any]] = None) -> Tuple[bool, int, Any]:
    token = clean_credential(os.environ.get("GH_PAT", "") or os.environ.get("GITHUB_TOKEN", ""))
    if not token:
        return False, 0, {"message": "no_github_token"}
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "User-Agent": "ChessLab-v5-Commander",
    }
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            code = int(getattr(resp, "status", 200))
            raw = resp.read().decode("utf-8", errors="replace").strip()
            obj = json.loads(raw) if raw else {}
            return 200 <= code < 300, code, obj
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0))
        raw = exc.read().decode("utf-8", errors="replace") if hasattr(exc, "read") else ""
        try:
            obj = json.loads(raw) if raw else {}
        except Exception:
            obj = {"message": raw[:160]}
        return False, code, obj
    except (urllib.error.URLError, ValueError, OSError) as exc:
        return False, 0, {"message": type(exc).__name__}


def _try_dispatch_workflow(workflow_file: str, suite_mode: str) -> Tuple[bool, str]:
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    pat = clean_credential(os.environ.get("GH_PAT", ""))
    if not pat or not repo or "/" not in repo:
        return False, "local_same_run"
    url = f"https://api.github.com/repos/{repo}/actions/workflows/{workflow_file}/dispatches"
    if workflow_file == "benchmark-suite.yml":
        inputs = {"job_id": f"tg_{int(datetime.now(timezone.utc).timestamp())}_{suite_mode}", "suite_mode": suite_mode}
    elif workflow_file == "match-factory.yml":
        inputs = {"max_games": "15"}
    else:
        inputs = {"noise_margin": "12.0"}
    ok, code, _ = _gh_request("POST", url, {"ref": "main", "inputs": inputs})
    if ok:
        return True, f"dispatched_http_{code}"
    return False, f"dispatch_failed_http_{code}"


def _build_status_text() -> str:
    manifest = _load_json(MANIFEST_FILE)
    digest = _load_json(DIGEST_FILE)
    remote = load_remote_control()
    queue = _load_json(QUEUE_FILE)
    anchor_sha = ANCHOR_SHA_FILE.read_text(encoding="utf-8").strip().split()[0] if ANCHOR_SHA_FILE.is_file() else ""

    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    last_run_line = f"آخر حالة مسجلة: {digest.get('overallStatus') or manifest.get('latestDigestStatus') or 'غير متاح'}"
    if repo and "/" in repo:
        ok, _, obj = _gh_request("GET", f"https://api.github.com/repos/{repo}/actions/runs?per_page=1")
        if ok and isinstance(obj, dict) and obj.get("workflow_runs"):
            r0 = obj["workflow_runs"][0]
            last_run_line = f"آخر تشغيل: {r0.get('name')} — {r0.get('conclusion') or r0.get('status')}"

    paused_label = "متوقف مؤقتاً ⏸" if remote["paused"] else "يعمل 🟢"
    cont_label = "مفعّل ♾️" if remote.get("continuousEnabled") else "موقوف"
    pool_count = count_unified_pool()
    ha = _load_json(HOURLY_AUDIT_FILE)
    tp = _load_json(TUNED_PARAMS_FILE)
    tp_txt = f"مفعّل (cap={((tp.get('params') or {}).get('cpLossCap', '-'))})" if isinstance(tp.get("params"), dict) else "مفقود ⚠️"
    return "\n".join([
        f"📊 حالة النظام — المختبر v{SCHEMA_VERSION} rev{SCRIPT_REV}",
        f"• البوت: حي ✅ | الحالة: {paused_label} | الوضع المستمر: {cont_label}",
        f"• {last_run_line}",
        f"• المراجع الساعي: {ha.get('verdict') or 'UNKNOWN'} | tuned_params: {tp_txt}",
        f"• scriptRev: {SCRIPT_REV} | المرجع: {'موثّق ✅ (' + anchor_sha[:10] + '…)' if anchor_sha else 'غير موجود ⚠️'}",
        f"• مخزن المباريات الموحّد: {pool_count} مباراة",
        f"• آخر تحديث للمانيفست: {manifest.get('updatedUtc') or 'غير متاح'}",
    ])


def _handle_approve_pr() -> Tuple[str, Optional[List[List[Dict[str, str]]]]]:
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    if not repo or "/" not in repo:
        return "⚠️ اسم المستودع غير متاح لفحص طلبات الدمج.", None

    ok, code, prs = _gh_request("GET", f"https://api.github.com/repos/{repo}/pulls?state=open&per_page=5")
    if not ok or not isinstance(prs, list):
        return f"⚠️ تعذر جلب طلبات الدمج (HTTP {code}).", None
    if not prs:
        return "✅ لا توجد طلبات دمج (PR) مفتوحة حالياً.", None

    pr = prs[0]
    pr_num = int(pr.get("number") or 0)
    pr_title = str(pr.get("title") or "")[:120]
    pr_url = str(pr.get("html_url") or "")
    has_pat = bool(clean_credential(os.environ.get("GH_PAT", "")))

    if has_pat and pr_num > 0:
        m_ok, m_code, m_obj = _gh_request(
            "PUT",
            f"https://api.github.com/repos/{repo}/pulls/{pr_num}/merge",
            {"merge_method": "squash"},
        )
        if m_ok:
            return f"✅ تم دمج طلب الدمج #{pr_num}: {pr_title}\n{pr_url}", None
        msg = str((m_obj or {}).get("message") or "")[:140]
        return f"🔀 أحدث PR مفتوح #{pr_num}: {pr_title}\n{pr_url}\n⚠️ تعذر الدمج التلقائي (HTTP {m_code}: {msg}). راجع الصلاحية أو ادمج يدوياً.", None

    return (
        f"🔀 أحدث طلب دمج مفتوح #{pr_num}: {pr_title}\n{pr_url}\n"
        f"ℹ️ للدمج التلقائي من تليجرام، أضف سر GH_PAT بصلاحية pull_requests: write، أو افتح الرابط لدمجه يدوياً.",
        None,
    )


def handle_command(
    raw_command: str,
    remote_path: Optional[Path] = None,
    pending_path: Optional[Path] = None,
    analyst_state_path: Optional[Path] = None,
    analyst_ledger_path: Optional[Path] = None,
    analyst_call_fn: Optional[Any] = None,
    analyst_notify_fn: Optional[Any] = None,
) -> Tuple[str, Optional[List[List[Dict[str, str]]]], Optional[str]]:
    """
    Executes a single authorized command or free-text developer question.
    Returns (reply_text, inline_keyboard_or_none, same_run_action_or_none).
    """
    raw_text = str(raw_command or "").strip()
    cmd = _normalize_command(raw_text)

    if cmd in ("/start", "/menu", "/help"):
        return (
            f"🎛 مركز قيادة المختبر المرجعي v{SCHEMA_VERSION} (rev {SCRIPT_REV})\nاختر أمراً من الأزرار أو اكتب سؤالك مباشرة أو استخدم /ask <سؤال>:",
            MENU_KEYBOARD,
            None,
        )

    if cmd == "/smart_summary":
        ai_res = generate_analyst_summary(
            today_summary=collect_today_summary(),
            force=True,
            state_path=analyst_state_path,
            ledger_path=analyst_ledger_path,
            call_fn=analyst_call_fn,
            notify_fn=analyst_notify_fn,
        )
        if ai_res.get("ok") and ai_res.get("summary"):
            return f"🧠 ملخص ذكي الآن ({ai_res.get('provider')}):\n{ai_res['summary']}", MENU_KEYBOARD, None
        return str(ai_res.get("notice") or "⚠️ تعذر توليد الملخص الذكي الآن. استخدم /status لعرض الأرقام الخام."), MENU_KEYBOARD, None

    if cmd == "/ask":
        parts = raw_text.split(None, 1)
        question = parts[1].strip() if len(parts) > 1 else ""
        ans = answer_free_question(
            question,
            today_summary=collect_today_summary(),
            state_path=analyst_state_path,
            ledger_path=analyst_ledger_path,
            call_fn=analyst_call_fn,
            notify_fn=analyst_notify_fn,
        )
        prefix = f"🧠 إجابة ذكية ({ans['provider']}):\n" if ans.get("ok") and ans.get("provider") else ""
        return f"{prefix}{ans['answer']}", MENU_KEYBOARD, None

    if raw_text and not raw_text.startswith("/"):
        ans = answer_free_question(
            raw_text,
            today_summary=collect_today_summary(),
            state_path=analyst_state_path,
            ledger_path=analyst_ledger_path,
            call_fn=analyst_call_fn,
            notify_fn=analyst_notify_fn,
        )
        prefix = f"🧠 إجابة ذكية ({ans['provider']}):\n" if ans.get("ok") and ans.get("provider") else ""
        return f"{prefix}{ans['answer']}", MENU_KEYBOARD, None

    if cmd == "/rollback":
        ok_rb, rb_msg = manual_rollback_to_lkg()
        return rb_msg, MENU_KEYBOARD, None

    if cmd == "/status":
        return _build_status_text(), MENU_KEYBOARD, None

    if cmd == "/quota":
        snap = get_quota_snapshot(check_openrouter_api=True)
        return format_quota_report_ar(snap), MENU_KEYBOARD, None

    if cmd == "/test_keys":
        ping_res = ping_all_keys(ledger_path=analyst_ledger_path)
        return format_ping_report_ar(ping_res), MENU_KEYBOARD, None

    if cmd == "/continuous":
        state = load_remote_control(remote_path)
        state["continuousEnabled"] = True
        state["continuousMode"] = True
        state["paused"] = False
        state["consecutiveChains"] = 0
        state["pauseReason"] = ""
        state["updatedBy"] = "telegram_commander"
        save_remote_control(state, remote_path)
        dispatched, dispatch_note = _try_dispatch_workflow("auto-evolution.yml", "continuous_batch")
        if dispatched:
            return "♾️ تم تفعيل الوضع المستمر (continuousEnabled=true) وإطلاق جلسة دفعات جديدة فوراً (35 دقيقة / 10 مباريات لكل دفعة).", MENU_KEYBOARD, None
        return (
            "♾️ تم تفعيل الوضع المستمر (continuousEnabled=true) وتصفير عداد السلاسل.\n"
            f"سيبدأ تلقائياً في دورة auto-evolution الحالية أو التالية ({dispatch_note}).",
            MENU_KEYBOARD,
            "continuous_batch",
        )

    if cmd == "/stop_continuous":
        state = load_remote_control(remote_path)
        state["continuousEnabled"] = False
        state["continuousMode"] = False
        state["consecutiveChains"] = 0
        state["updatedBy"] = "telegram_commander"
        save_remote_control(state, remote_path)
        return "🛑 تم إيقاف الوضع المستمر (continuousEnabled=false). ستتوقف الدفعة الحالية بأمان بعد حفظ آخر مباراة.", MENU_KEYBOARD, None

    if cmd == "/today":
        return format_today_summary_ar(collect_today_summary()), MENU_KEYBOARD, None

    if cmd == "/studio_check":
        studio = detect_studio_update_needed()
        if not studio["needed"]:
            return "✅ لا حاجة لتحديث من Google AI Studio الآن. جميع الملفات والعقود والمفاتيح سليمة.", MENU_KEYBOARD, None
        body = (
            "🛠️ مطلوب تحديث من Google AI Studio\n"
            "الأسباب:\n"
            + "\n".join(f"• {r}" for r in studio["reasons"])
            + "\n\nبرومبت جاهز للنسخ:\n"
            + studio["readyPrompt"]
        )
        return body, MENU_KEYBOARD, None

    if cmd == "/pause":
        state = load_remote_control(remote_path)
        state["paused"] = True
        state["pauseReason"] = "telegram_pause_command"
        state["updatedBy"] = "telegram_commander"
        save_remote_control(state, remote_path)
        return "⏸ تم تفعيل الإيقاف المؤقت (paused=true) في remote_control.json. ستتوقف كل مسارات العمل بأمان حتى ترسل /resume.", MENU_KEYBOARD, None

    if cmd == "/resume":
        state = load_remote_control(remote_path)
        state["paused"] = False
        state["pauseReason"] = ""
        state["updatedBy"] = "telegram_commander"
        save_remote_control(state, remote_path)
        return "▶ تم استئناف عمل النظام (paused=false) في remote_control.json.", MENU_KEYBOARD, None

    if cmd in RUN_COMMAND_MAP:
        suite_mode, wf_file, label_ar = RUN_COMMAND_MAP[cmd]
        state = load_remote_control(remote_path)
        job_id = f"tg_{int(datetime.now(timezone.utc).timestamp())}_{suite_mode}"
        record = {
            "command": cmd,
            "suiteMode": suite_mode,
            "workflowFile": wf_file,
            "jobId": job_id,
            "requestedUtc": _now_iso(),
        }
        state.setdefault("pendingCommands", []).append(record)
        save_remote_control(state, remote_path)

        dispatched, dispatch_note = _try_dispatch_workflow(wf_file, suite_mode)
        if dispatched:
            return f"🚀 تم إطلاق {label_ar} عبر GitHub Actions (workflow_dispatch) فوراً.\nمعرّف: {job_id}", MENU_KEYBOARD, None

        _save_json(pending_path or PENDING_DISPATCH_FILE, record)
        return (
            f"🚀 تم قبول الأمر: {label_ar}\n"
            f"سيُنفّذ مباشرة داخل نفس سير العمل الحالي (بدون الحاجة لـ PAT إضافي).\n"
            f"معرّف: {job_id}",
            MENU_KEYBOARD,
            suite_mode,
        )

    if cmd == "/approve_pr":
        txt, kb = _handle_approve_pr()
        return txt, kb or MENU_KEYBOARD, None

    return (
        "أمر غير معروف. أرسل /menu لعرض أزرار التحكم المتاحة.",
        MENU_KEYBOARD,
        None,
    )


def _write_github_output(key: str, value: str) -> None:
    out_file = os.environ.get("GITHUB_OUTPUT", "").strip()
    if not out_file:
        return
    try:
        with open(out_file, "a", encoding="utf-8") as fh:
            fh.write(f"{key}={value}\n")
    except OSError:
        pass


DISPATCH_ACTION_ALIAS = {
    "test_keys": "/test_keys",
    "today": "/today",
    "summary": "/smart_summary",
    "ask": "/ask",
    "rollback": "/rollback",
    "factory": "/run_factory",
    "core8": "/run_core8",
    "anchor83": "/run_anchor83",
    "status": "/status",
    "quota": "/quota",
    "pause": "/pause",
    "resume": "/resume",
    "continuous": "/continuous",
    "stop_continuous": "/stop_continuous",
}


def main() -> int:
    """
    Webhook-safe entrypoint (zero getUpdates calls to eliminate HTTP 409 conflicts).
    Reads TELEGRAM_COMMAND and optional TELEGRAM_TEXT from os.environ.
    """
    ok, token, chat_id, reason = validate_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    raw_cmd = os.environ.get("TELEGRAM_COMMAND", "").strip().lower()
    raw_text = os.environ.get("TELEGRAM_TEXT", "").strip()
    remote_state = load_remote_control()

    if not raw_cmd:
        _write_github_output("pending_command", "")
        _write_github_output("paused", "true" if remote_state["paused"] else "false")
        print("COMMANDER_WEBHOOK_MODE: no TELEGRAM_COMMAND supplied (polling disabled to prevent HTTP 409)")
        return 0

    mapped = DISPATCH_ACTION_ALIAS.get(raw_cmd, f"/{raw_cmd}" if not raw_cmd.startswith("/") else raw_cmd)
    full_cmd = f"{mapped} {raw_text}".strip() if (mapped == "/ask" and raw_text) else mapped

    try:
        reply_text, kb, action = handle_command(full_cmd)
    except Exception as exc:
        err_msg = mask_token(f"{type(exc).__name__}: {str(exc)[:140]}", token)
        reply_text = f"⚠️ تعذر تنفيذ الأمر ({raw_cmd}): {err_msg}"
        kb = MENU_KEYBOARD
        action = None

    remove_kb = os.environ.get("REMOVE_REPLY_KEYBOARD", "").strip() == "1"
    if ok:
        if remove_kb:
            # Always clear legacy bottom Reply Keyboard so only Cloudflare Worker's Inline Keyboard remains
            send_message(token, chat_id, reply_text, reply_markup={"remove_keyboard": True})
        elif kb:
            send_message_with_keyboard(token, chat_id, reply_text, kb)
        else:
            send_message(token, chat_id, reply_text)
    else:
        print(f"COMMANDER_CONFIG_WARN: {reason}")
        print(mask_token(reply_text, token))

    remote_state = load_remote_control()
    _write_github_output("pending_command", action or "")
    _write_github_output("paused", "true" if remote_state["paused"] else "false")
    print(f"COMMANDER_ACTION_DONE: command={raw_cmd} paused={remote_state['paused']} action={action or 'none'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
