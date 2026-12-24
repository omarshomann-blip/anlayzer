#!/usr/bin/env python3
"""
Secure Telegram Command Center for ChessLab v5.0 (scriptRev = 510).
- Reads updates via Telegram getUpdates using persisted offset in lab/state/telegram_offset.json.
- Executes commands EXCLUSIVELY when sender chat_id matches TELEGRAM_CHAT_ID from os.environ.
  Silently ignores every unauthorized sender and NEVER replies to them.
- NEVER hardcodes, prints, or leaks any token, secret, PAT, or API key.
- Supports both text commands and interactive Arabic Inline Keyboard buttons:
  /menu, /status, /quota, /today, /run_core8, /run_anchor83, /run_factory,
  /run_evolve, /pause, /resume, /studio_check, /approve_pr.
- Run commands record pending tasks in lab/state/remote_control.json and write GITHUB_OUTPUT
  so telegram-command-center.yml executes them immediately inside the SAME workflow run
  without requiring an extra PAT (or dispatches via workflow_dispatch when GH_PAT exists).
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
from api_quota_tracker import format_quota_report_ar, get_quota_snapshot
from hourly_reporter import collect_today_summary, detect_studio_update_needed, format_today_summary_ar
from state_guard import manual_rollback_to_lkg
from telegram_notify import (
    answer_callback_query,
    clean_credential,
    mask_token,
    send_message,
    send_message_with_keyboard,
    validate_credentials,
)

SCRIPT_REV = 510
SCHEMA_VERSION = "5.0"
STATE_DIR = REPO_ROOT / "lab" / "state"
OFFSET_FILE = STATE_DIR / "telegram_offset.json"
REMOTE_CONTROL_FILE = STATE_DIR / "remote_control.json"
PENDING_DISPATCH_FILE = STATE_DIR / "pending_dispatch.json"
MANIFEST_FILE = STATE_DIR / "status_manifest.json"
DIGEST_FILE = STATE_DIR / "latest_digest.json"
QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
ANCHOR_SHA_FILE = REPO_ROOT / "lab" / "data" / "anchor83.sha256"

RUN_COMMAND_MAP = {
    "/run_core8": ("core8", "benchmark-suite.yml", "تشغيل core8 (8 مباريات)"),
    "/run_anchor83": ("anchor83", "benchmark-suite.yml", "تشغيل anchor83 (83 مباراة)"),
    "/run_factory": ("factory_run", "match-factory.yml", "تشغيل مصنع المباريات"),
    "/run_evolve": ("auto_loop_once", "auto-evolution.yml", "تشغيل جولة تطور ذاتي"),
}

MENU_KEYBOARD: List[List[Dict[str, str]]] = [
    [
        {"text": "📊 الحالة", "callback_data": "/status"},
        {"text": "🔑 رصيد المفاتيح", "callback_data": "/quota"},
    ],
    [
        {"text": "📅 ملخص اليوم", "callback_data": "/today"},
        {"text": "🔍 فحص AI Studio", "callback_data": "/studio_check"},
    ],
    [
        {"text": "⚡ core8", "callback_data": "/run_core8"},
        {"text": "🏛 anchor83", "callback_data": "/run_anchor83"},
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
        {"text": "↩️ تراجع LKG", "callback_data": "/rollback"},
    ],
    [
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
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "paused": bool(obj.get("paused")),
        "pauseReason": str(obj.get("pauseReason") or ""),
        "updatedUtc": str(obj.get("updatedUtc") or ""),
        "updatedBy": str(obj.get("updatedBy") or "init"),
        "pendingCommands": list(obj.get("pendingCommands") or [])[-20:],
    }


def save_remote_control(state: Dict[str, Any], path: Optional[Path] = None) -> None:
    state["schemaVersion"] = SCHEMA_VERSION
    state["scriptRev"] = SCRIPT_REV
    state["updatedUtc"] = _now_iso()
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
    return "\n".join([
        f"📊 حالة النظام — المختبر v{SCHEMA_VERSION} rev{SCRIPT_REV}",
        f"• البوت: حي ✅ | الحالة: {paused_label}",
        f"• {last_run_line}",
        f"• scriptRev: {SCRIPT_REV} | Anchor 83: {'موثّق ✅ (' + anchor_sha[:10] + '…)' if anchor_sha else 'غير موجود ⚠️'}",
        f"• طابور المصنع: {int(queue.get('count') or 0)} مباراة",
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


def _fetch_updates(token: str, offset: int) -> Tuple[bool, List[Dict[str, Any]]]:
    params = urllib.parse.urlencode({
        "offset": offset,
        "limit": 25,
        "timeout": 0,
    })
    url = f"https://api.telegram.org/bot{token}/getUpdates?{params}"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            obj = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(obj, dict) and obj.get("ok") and isinstance(obj.get("result"), list):
                return True, obj["result"]
            return False, []
    except (urllib.error.URLError, urllib.error.HTTPError, ValueError, OSError) as exc:
        print(f"COMMANDER_GETUPDATES_ERROR: {mask_token(type(exc).__name__, token)}")
        return False, []


def _write_github_output(key: str, value: str) -> None:
    out_file = os.environ.get("GITHUB_OUTPUT", "").strip()
    if not out_file:
        return
    try:
        with open(out_file, "a", encoding="utf-8") as fh:
            fh.write(f"{key}={value}\n")
    except OSError:
        pass


def main() -> int:
    ok, token, chat_id, reason = validate_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    if not ok:
        print(f"COMMANDER_CONFIG_ERROR: {reason}")
        return 0

    last_offset = load_offset()
    next_offset = last_offset + 1 if last_offset > 0 else 0
    fetched_ok, updates = _fetch_updates(token, next_offset)
    if not fetched_ok:
        return 0

    max_update_id = last_offset
    processed_count = 0
    same_run_action: Optional[str] = None

    for upd in updates:
        uid = int(upd.get("update_id") or 0)
        if uid > max_update_id:
            max_update_id = uid
        authorized, cmd_text, cq_id = is_authorized_update(upd, chat_id)
        if not authorized:
            # Strictly ignore unauthorized senders with zero reply.
            continue
        if cq_id:
            answer_callback_query(token, cq_id, "جاري التنفيذ...")
        reply_text, kb, action = handle_command(cmd_text)
        if action:
            same_run_action = action
        if kb:
            send_message_with_keyboard(token, chat_id, reply_text, kb)
        else:
            send_message(token, chat_id, reply_text)
        processed_count += 1

    if max_update_id > last_offset:
        save_offset(max_update_id)

    remote_state = load_remote_control()
    _write_github_output("pending_command", same_run_action or "")
    _write_github_output("paused", "true" if remote_state["paused"] else "false")
    print(f"COMMANDER_DONE: fetched={len(updates)} processed={processed_count} paused={remote_state['paused']} action={same_run_action or 'none'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
