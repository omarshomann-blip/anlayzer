#!/usr/bin/env python3
"""
Unified Telegram notification & document sender for ChessLab v5.0 (scriptRev = 520).
- Reads strictly TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from os.environ.
- Strips whitespace, wrapping single/double/curly quotes, BOM, and invisible chars.
- Validates TELEGRAM_CHAT_ID is a numeric integer (supports negative group/channel IDs).
- Masks bot tokens and API keys via regex before printing any log or error description.
- Prints HTTP status + Telegram API description + explicit Arabic diagnostics for
  401, 400 chat not found, 403, 413, and 429.
- Supports inline keyboard buttons (reply_markup) and concise instant lifecycle alerts:
  round_started, round_finished, pr_opened, pr_merged, error, quota_alert, studio_update_required.
- Falls back automatically to compact Arabic summary + digest.json on oversized/failed uploads.
- Supports NOTIFY_MODE=test_telegram for fast standalone verification.
"""
from __future__ import annotations

import json
import mimetypes
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

SCRIPT_REV = 531
SCHEMA_VERSION = "5.0"
MAX_DOCUMENT_BYTES = 49 * 1024 * 1024
MAX_TEXT_LEN = 3900
_INVISIBLE = "\ufeff\u200b\u200c\u200d\u2060\u00a0\u200e\u200f"


def clean_credential(raw: str) -> str:
    val = (raw or "").replace("\r", "").replace("\n", "").replace("\t", "")
    for ch in _INVISIBLE:
        val = val.replace(ch, "")
    val = val.strip()
    while len(val) >= 2 and (
        (val[0] == '"' and val[-1] == '"')
        or (val[0] == "'" and val[-1] == "'")
        or (val[0] == "\u201c" and val[-1] == "\u201d")
        or (val[0] == "\u2018" and val[-1] == "\u2019")
    ):
        val = val[1:-1].strip()
    return val


def mask_token(text: str, token: str = "") -> str:
    out = str(text or "")
    if token:
        out = out.replace(token, "[REDACTED]")
    for env_key in ("TELEGRAM_BOT_TOKEN", "GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "GH_PAT", "GITHUB_TOKEN"):
        secret = clean_credential(os.environ.get(env_key, ""))
        if secret and len(secret) >= 8:
            out = out.replace(secret, "[REDACTED]")
    for raw_k in (os.environ.get("GEMINI_API_KEYS", "") or "").split(","):
        ck = clean_credential(raw_k)
        if ck and len(ck) >= 8:
            out = out.replace(ck, "[REDACTED]")
    out = re.sub(r"bot[0-9]+:[A-Za-z0-9_-]{8,}", "bot[REDACTED]", out)
    out = re.sub(r"[0-9]{6,}:[A-Za-z0-9_-]{18,}", "[REDACTED]", out)
    out = re.sub(r"AIza[0-9A-Za-z_-]{20,}", "[REDACTED]", out)
    out = re.sub(r"gsk_[0-9A-Za-z_-]{20,}", "[REDACTED]", out)
    out = re.sub(r"sk-or-v1-[0-9A-Za-z_-]{20,}", "[REDACTED]", out)
    out = re.sub(r"gh[pousr]_[0-9A-Za-z_]{20,}", "[REDACTED]", out)
    return out


def validate_credentials(raw_token: str, raw_chat_id: str) -> Tuple[bool, str, str, str]:
    token = clean_credential(raw_token)
    chat_id = clean_credential(raw_chat_id)
    if not token and not chat_id:
        return False, "", "", "TELEGRAM_BOT_TOKEN و TELEGRAM_CHAT_ID غير مضبوطَين في Repository secrets."
    if not token:
        return False, "", chat_id, "TELEGRAM_BOT_TOKEN مفقود أو فارغ."
    if not chat_id:
        return False, token, "", "TELEGRAM_CHAT_ID مفقود أو فارغ."
    if not re.fullmatch(r"-?\d+", chat_id):
        return False, token, chat_id, "TELEGRAM_CHAT_ID يجب أن يكون عدداً صحيحاً فقط دون مسافات أو حروف."
    return True, token, chat_id, "ok"


def diagnose_http_error(status: int, description: str) -> str:
    low = (description or "").lower()
    if status == 401:
        return "401: التوكن خاطئ أو مُلغى (تحقق من TELEGRAM_BOT_TOKEN في BotFather)."
    if status == 400 and "chat not found" in low:
        return "400 chat not found: المعرّف خاطئ أو لم ترسل /start للبوت بعد."
    if status == 403:
        return "403: البوت محظور من المستخدم أو بلا صلاحية إرسال."
    if status == 413:
        return "413: حجم الملف تجاوز حد تليجرام المسموح (سيُرسل الملخص + digest.json بدلاً منه)."
    if status == 429:
        return "429: تم تجاوز معدل إرسال تليجرام المؤقت."
    return f"HTTP {status}: {description or 'بدون وصف'}"


def _load_json(path_str: str) -> Optional[Dict[str, Any]]:
    if not path_str:
        return None
    p = Path(path_str)
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _parse_api_body(raw: bytes) -> Tuple[bool, str]:
    try:
        obj = json.loads(raw.decode("utf-8", errors="replace"))
        if isinstance(obj, dict):
            return bool(obj.get("ok")), str(obj.get("description") or "")
    except Exception:
        pass
    return False, raw.decode("utf-8", errors="replace")[:200]


def _post_telegram(
    url: str,
    data: bytes,
    headers: Dict[str, str],
    token: str,
    label: str,
    timeout: int = 20,
) -> Tuple[bool, int, str]:
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            code = int(getattr(resp, "status", 200))
            ok, desc = _parse_api_body(resp.read())
            print(f"TELEGRAM {label}: HTTP={code} ok={ok} description={mask_token(desc or 'OK', token)}")
            if not ok:
                print(f"TELEGRAM_DIAG: {mask_token(diagnose_http_error(code, desc), token)}")
            return ok, code, desc
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0))
        body = exc.read() if hasattr(exc, "read") else b""
        _, desc = _parse_api_body(body)
        print(f"TELEGRAM {label}: HTTP={code} ok=False description={mask_token(desc, token)}")
        print(f"TELEGRAM_DIAG: {mask_token(diagnose_http_error(code, desc), token)}")
        return False, code, desc
    except (urllib.error.URLError, OSError) as exc:
        err = mask_token(type(exc).__name__, token)
        print(f"TELEGRAM {label}: HTTP=0 ok=False description=network_error:{err}")
        return False, 0, f"network_error:{err}"


def _encode_multipart(fields: Dict[str, str], field_name: str, file_path: Path) -> Tuple[bytes, str]:
    boundary = f"----ChessLabV5{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for k, v in fields.items():
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode("utf-8"))
        chunks.append(f"{v}\r\n".encode("utf-8"))
    mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
    chunks.append(f"--{boundary}\r\n".encode("utf-8"))
    chunks.append(
        f'Content-Disposition: form-data; name="{field_name}"; filename="{file_path.name}"\r\n'
        f"Content-Type: {mime}\r\n\r\n".encode("utf-8")
    )
    chunks.append(file_path.read_bytes())
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def send_message(
    token: str,
    chat_id: str,
    text: str,
    reply_markup: Optional[Dict[str, Any]] = None,
    disable_web_page_preview: bool = True,
) -> Tuple[bool, int, str]:
    safe_text = mask_token(text, token)[:MAX_TEXT_LEN]
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload: Dict[str, Any] = {
        "chat_id": chat_id,
        "text": safe_text,
        "disable_web_page_preview": "true" if disable_web_page_preview else "false",
    }
    if reply_markup is not None:
        payload["reply_markup"] = json.dumps(reply_markup, ensure_ascii=False)
    data = urllib.parse.urlencode(payload).encode("utf-8")
    return _post_telegram(url, data, {"Content-Type": "application/x-www-form-urlencoded"}, token, "sendMessage")


def send_message_with_keyboard(
    token: str,
    chat_id: str,
    text: str,
    inline_keyboard: list[list[Dict[str, str]]],
) -> Tuple[bool, int, str]:
    return send_message(token, chat_id, text, reply_markup={"inline_keyboard": inline_keyboard})


def answer_callback_query(token: str, callback_query_id: str, text: str = "") -> Tuple[bool, int, str]:
    url = f"https://api.telegram.org/bot{token}/answerCallbackQuery"
    payload: Dict[str, str] = {"callback_query_id": callback_query_id}
    if text:
        payload["text"] = mask_token(text, token)[:180]
    data = urllib.parse.urlencode(payload).encode("utf-8")
    return _post_telegram(url, data, {"Content-Type": "application/x-www-form-urlencoded"}, token, "answerCallbackQuery", timeout=10)


def send_document(token: str, chat_id: str, file_path: Path, caption: str = "") -> Tuple[bool, int, str]:
    if not file_path.is_file():
        return False, 0, "file_not_found"
    size = file_path.stat().st_size
    if size > MAX_DOCUMENT_BYTES:
        print(f"TELEGRAM sendDocument({file_path.name}): skipped size={size} > {MAX_DOCUMENT_BYTES}")
        return False, 413, "file_too_large"
    url = f"https://api.telegram.org/bot{token}/sendDocument"
    fields = {"chat_id": chat_id}
    if caption.strip():
        fields["caption"] = mask_token(caption.strip(), token)[:950]
    body, content_type = _encode_multipart(fields, "document", file_path)
    return _post_telegram(url, body, {"Content-Type": content_type}, token, f"sendDocument({file_path.name})", timeout=30)


def should_attach_digest(
    event: str,
    digest: Optional[Dict[str, Any]] = None,
    job_status: str = "",
    explicit_flag: bool = False,
) -> bool:
    """Attach digest.json ONLY on failure, suspicion, or explicit manual request."""
    if explicit_flag:
        return True
    ev = (event or "").strip().lower()
    if ev in ("error", "hourly_audit_alert", "watchdog_alert", "digest_manual"):
        return True
    st = (job_status or "").strip().lower()
    if st and st != "success":
        return True
    if isinstance(digest, dict) and str(digest.get("overallStatus") or "OK").upper() != "OK":
        return True
    return False


def send_event_alert(
    event: str,
    message: str,
    error_line: str = "",
    inline_keyboard: Optional[list[list[Dict[str, str]]]] = None,
    remove_reply_keyboard: bool = False,
) -> Tuple[bool, int, str]:
    ok, token, chat_id, reason = validate_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    if not ok:
        print(f"TELEGRAM_EVENT_SKIP({event}): {reason}")
        return False, 0, reason
    text = build_message_text(event, None, message, error_line=error_line)
    if inline_keyboard:
        return send_message_with_keyboard(token, chat_id, text, inline_keyboard)
    markup = {"remove_keyboard": True} if remove_reply_keyboard else None
    return send_message(token, chat_id, text, reply_markup=markup)


def _event_label_ar(event: str) -> str:
    mapping = {
        "round_started": "🚀 بدء جولة",
        "round_finished": "🏁 انتهاء جولة",
        "session_report": "📋 تقرير الجلسة الموحد",
        "hourly_audit_alert": "🚨 تنبيه المراجع الساعي",
        "pr_opened": "🔀 فتح طلب دمج (PR)",
        "pr_merged": "✅ دمج طلب دمج (PR)",
        "error": "⚠️ خطأ تشغيل",
        "quota_alert": "🔑 تنبيه رصيد المفاتيح",
        "studio_update_required": "🛠️ مطلوب تحديث من Google AI Studio",
        "hourly_report": "🕐 التقرير الساعي",
        "batch_report": "📦 تقرير دفعة 10 مباريات",
        "watchdog_alert": "🚨 تنبيه حارس التشغيل",
        "keys_test": "🔑 نتيجة اختبار المفاتيح",
        "test_telegram": "اختبار تليجرام — المختبر المرجعي v5.0 ✅",
    }
    return mapping.get(event, f"الحدث: {event}")


def build_message_text(
    event: str,
    digest: Optional[Dict[str, Any]],
    extra: str,
    error_line: str = "",
) -> str:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    if event == "test_telegram":
        repo = os.environ.get("GITHUB_REPOSITORY", "local")
        branch = os.environ.get("GITHUB_REF_NAME", "local")
        run_id = os.environ.get("GITHUB_RUN_ID", "-")
        lines = [
            "اختبار تليجرام — المختبر المرجعي v5.0 ✅",
            f"المستودع: {repo}",
            f"الفرع: {branch}",
            f"scriptRev: {SCRIPT_REV}",
            f"رقم التشغيل: {run_id}",
            f"الوقت: {ts}",
        ]
        if extra.strip():
            lines.append(mask_token(extra.strip())[:260])
        return "\n".join(lines)[:MAX_TEXT_LEN]

    label = _event_label_ar(event)
    if not digest:
        lines = [f"[المختبر v{SCHEMA_VERSION} rev{SCRIPT_REV}] {label} | {ts}"]
        if extra.strip():
            lines.append(mask_token(extra.strip())[:1400])
        if error_line.strip():
            lines.append(f"السبب: {mask_token(error_line.strip())[:400]}")
        return "\n".join(lines)[:MAX_TEXT_LEN]

    status = str(digest.get("overallStatus") or "UNKNOWN")
    mode = str(digest.get("suiteMode") or "-")
    comp = digest.get("completedGames", 0)
    exp = digest.get("expectedGames", 0)
    aud = digest.get("auditChecks") or {}
    passed = aud.get("passedCount", 0)
    total = aud.get("totalCount", 24)
    metrics = digest.get("summaryMetrics") or {}
    caps = metrics.get("meanCaps", "-")
    acpl = metrics.get("meanAcpl", "-")
    crit = metrics.get("criticalAccuracy", "-")
    hp = metrics.get("horizonProtectedRatio", "-")
    anchor_ok = digest.get("anchorOk")
    canary = digest.get("canarySummary") or {}
    lines = [
        f"[المختبر v{SCHEMA_VERSION} rev{SCRIPT_REV}] {label} | {status}",
        f"الوضع: {mode} | المباريات: {comp}/{exp} | الفحوصات: {passed}/{total} | Anchor: {anchor_ok}",
        f"CAPS: {caps} | ACPL: {acpl} | crit: {crit} | HP: {hp} | Canary: {canary.get('passed', '-')}/{canary.get('total', '-')}",
        f"الوقت: {ts}",
    ]
    if extra.strip():
        lines.append(mask_token(extra.strip())[:450])
    if error_line.strip():
        lines.append(f"السبب: {mask_token(error_line.strip())[:400]}")
    return "\n".join(lines)[:MAX_TEXT_LEN]


def main() -> int:
    mode = os.environ.get("NOTIFY_MODE", "").strip().lower()
    event = os.environ.get("NOTIFY_EVENT", "test_telegram" if mode == "test_telegram" else "completed").strip()
    is_test = mode == "test_telegram" or event == "test_telegram"
    fail_hard = is_test or os.environ.get("TELEGRAM_FAIL_HARD", "").strip() == "1"

    ok, token, chat_id, reason = validate_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    if not ok:
        print(f"TELEGRAM_CONFIG_ERROR: {reason}")
        return 1 if fail_hard else 0

    digest_path = os.environ.get("NOTIFY_DIGEST_PATH", "").strip()
    file_path = os.environ.get("NOTIFY_FILE_PATH", "").strip()
    extra = os.environ.get("NOTIFY_MESSAGE", "").strip()
    error_line = os.environ.get("NOTIFY_ERROR_LINE", "").strip()
    job_status = os.environ.get("JOB_STATUS", "").strip()
    explicit_attach = os.environ.get("NOTIFY_ATTACH_DIGEST", "").strip() == "1"
    remove_kb = os.environ.get("REMOVE_REPLY_KEYBOARD", "").strip() == "1"
    digest = _load_json(digest_path)
    text = build_message_text(event, digest, extra, error_line=error_line)

    markup = {"remove_keyboard": True} if remove_kb else None
    sent_ok, _, _ = send_message(token, chat_id, text, reply_markup=markup)
    if not sent_ok:
        return 1 if fail_hard else 0

    if not is_test:
        attach_allowed = should_attach_digest(event, digest=digest, job_status=job_status, explicit_flag=explicit_attach)
        if file_path and attach_allowed:
            fp = Path(file_path)
            if fp.is_file():
                doc_ok, _, _ = send_document(token, chat_id, fp, caption=text[:220])
                if not doc_ok and digest_path:
                    dp = Path(digest_path)
                    if dp.is_file() and dp.resolve() != fp.resolve():
                        print("TELEGRAM_FALLBACK: إرسال digest.json بدلاً من الملف الضخم/المتعثر.")
                        send_document(token, chat_id, dp, caption="ملخص المختبر البديل — digest.json")
        elif digest_path and attach_allowed:
            dp = Path(digest_path)
            if dp.is_file():
                send_document(token, chat_id, dp, caption="ملخص المختبر — digest.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
