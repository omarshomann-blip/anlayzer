#!/usr/bin/env python3
"""
Stdlib-only Telegram alert & document sender for ChessLab GitHub Actions.

Reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID strictly from os.environ.
- Strips whitespace, surrounding quotes, BOM, and zero-width characters.
- Validates TELEGRAM_CHAT_ID is a valid numeric ID (supports negative group/channel IDs).
- Logs HTTP status and Telegram API `description` on every call WITHOUT ever printing the token.
- Explicit diagnostics for HTTP 401 (bad/revoked token), 400 chat not found (bad ID or /start missing),
  and 403 (bot blocked).
- Automatically falls back to compact text summary + digest.json when an attachment exceeds limits
  or fails upload.
- Supports NOTIFY_MODE=test_telegram (or NOTIFY_EVENT=test_telegram) for immediate end-to-end verification.

Env vars (os.environ only):
  TELEGRAM_BOT_TOKEN   Telegram bot token secret
  TELEGRAM_CHAT_ID     Target numeric Telegram chat ID secret
  NOTIFY_MODE          Optional: alert (default) | test_telegram
  NOTIFY_EVENT         e.g. completed | canary_failed | engine_crash | timing_mismatch | anchor_mismatch | test_telegram
  NOTIFY_DIGEST_PATH   Optional path to digest.json for structured metrics & fallback upload
  NOTIFY_FILE_PATH     Optional path to attachment (e.g. benchmark_reports.zip)
  NOTIFY_MESSAGE       Optional short extra context line
  TELEGRAM_FAIL_HARD   "1" to exit non-zero on delivery/config failure (auto-enabled in test_telegram mode)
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

TELEGRAM_MAX_DOCUMENT_BYTES = 49 * 1024 * 1024  # Safe margin below Telegram 50 MB bot limit
TELEGRAM_MAX_TEXT_LEN = 3900
_INVISIBLE_CHARS = "\ufeff\u200b\u200c\u200d\u2060\u00a0"


def _clean_secret(raw: str) -> str:
    """Trim whitespace, hidden Unicode markers, and accidental wrapping quotes."""
    val = (raw or "").replace("\r", "").replace("\n", "").replace("\t", "")
    for ch in _INVISIBLE_CHARS:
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


def sanitize_telegram_log(text: str, token: str = "") -> str:
    out = str(text or "")
    if token:
        out = out.replace(token, "[REDACTED]")
    out = re.sub(r"bot[0-9]+:[A-Za-z0-9_-]{10,}", "bot[REDACTED]", out)
    out = re.sub(r"[0-9]{6,}:[A-Za-z0-9_-]{20,}", "[REDACTED]", out)
    return out


def validate_telegram_credentials(raw_token: str, raw_chat_id: str) -> Tuple[bool, str, str, str]:
    """Returns (ok, cleaned_token, cleaned_chat_id, reason_ar)."""
    token = _clean_secret(raw_token)
    chat_id = _clean_secret(raw_chat_id)
    if not token and not chat_id:
        return False, "", "", "missing_both: TELEGRAM_BOT_TOKEN و TELEGRAM_CHAT_ID غير مضبوطَين."
    if not token:
        return False, "", chat_id, "missing_token: TELEGRAM_BOT_TOKEN مفقود أو فارغ."
    if not chat_id:
        return False, token, "", "missing_chat_id: TELEGRAM_CHAT_ID مفقود أو فارغ."
    if not re.fullmatch(r"-?\d+", chat_id):
        return False, token, chat_id, "invalid_chat_id: TELEGRAM_CHAT_ID يجب أن يكون رقماً صحيحاً فقط (أو مسبوقاً بـ - للمجموعات)."
    return True, token, chat_id, "ok"


def diagnose_telegram_error(http_status: int, description: str) -> str:
    desc_low = (description or "").lower()
    if http_status == 401:
        return "401 Unauthorized — توكن البوت TELEGRAM_BOT_TOKEN خاطئ أو مُلغى (راجع BotFather)."
    if http_status == 400 and "chat not found" in desc_low:
        return "400 chat not found — معرّف TELEGRAM_CHAT_ID خاطئ أو لم تُرسِل /start للبوت بعد."
    if http_status == 403:
        return "403 Forbidden — البوت محظور من المستخدم أو غير مضاف/مصرّح له داخل المجموعة."
    if http_status == 413:
        return "413 Payload Too Large — حجم الملف تجاوز حد تليجرام المسموح (سيُرسل الملخص + digest.json بدلاً منه)."
    if http_status == 429:
        return "429 Too Many Requests — تم تجاوز معدل إرسال تليجرام المؤقت."
    return f"HTTP {http_status} — {description or 'بدون وصف من Telegram API'}"


def _load_digest(path_str: str) -> Optional[Dict[str, Any]]:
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


def _format_duration_sec(ms: Any) -> str:
    if not isinstance(ms, (int, float)):
        return "-"
    sec = max(0, int(round(ms / 1000.0)))
    m, s = divmod(sec, 60)
    return f"{m}m{s:02d}s" if m else f"{s}s"


def build_alert_text(
    event: str,
    digest: Optional[Dict[str, Any]] = None,
    extra_message: str = "",
) -> str:
    evt = (event or "completed").strip()
    if evt == "test_telegram":
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        msg = f"[ChessLab] اختبار إشعارات تليجرام ناجح ✅ | {ts}"
        if extra_message.strip():
            msg += f"\n{extra_message.strip()[:280]}"
        return msg[:TELEGRAM_MAX_TEXT_LEN]

    if not digest:
        msg = f"[ChessLab] event={evt}"
        if extra_message.strip():
            msg += f" | {extra_message.strip()[:400]}"
        return msg[:TELEGRAM_MAX_TEXT_LEN]

    status = str(digest.get("overallStatus") or "UNKNOWN")
    comp = digest.get("completedGames", 0)
    exp = digest.get("expectedGames", 0)
    p24 = digest.get("pass24Count", 0)
    timing_ok = digest.get("timingReconcileOk")
    anchor_ok = digest.get("anchorOk")
    dur = _format_duration_sec(digest.get("totalDurationMs"))
    errs = digest.get("errorsBySignature") or {}
    anom_total = sum(int(v.get("count") or 0) for v in errs.values() if isinstance(v, dict))
    rev = digest.get("scriptRev", "-")
    mode = digest.get("suiteMode", "-")
    lines = [
        f"[ChessLab rev{rev}] {evt} | {status} | mode={mode}",
        f"games={comp}/{exp} | 24/24={p24} | anomalies={anom_total} | timingOK={timing_ok} | anchorOK={anchor_ok} | dur={dur}",
    ]
    if errs:
        top = sorted(
            ((k, int(v.get("count") or 0)) for k, v in errs.items() if isinstance(v, dict)),
            key=lambda kv: -kv[1],
        )[:3]
        lines.append("top: " + ", ".join(f"{k}={cnt}" for k, cnt in top))
    if extra_message.strip():
        lines.append(extra_message.strip()[:300])
    return "\n".join(lines)[:TELEGRAM_MAX_TEXT_LEN]


def _parse_api_response(raw_bytes: bytes) -> Tuple[bool, str]:
    try:
        parsed = json.loads(raw_bytes.decode("utf-8", errors="replace"))
        if isinstance(parsed, dict):
            return bool(parsed.get("ok")), str(parsed.get("description") or "")
    except Exception:
        pass
    return False, raw_bytes.decode("utf-8", errors="replace")[:180]


def _telegram_request(
    url: str,
    data: bytes,
    headers: Dict[str, str],
    token: str,
    action_label: str,
    timeout: int = 18,
) -> Tuple[bool, int, str]:
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            body = resp.read()
            ok, desc = _parse_api_response(body)
            print(f"TELEGRAM {action_label}: HTTP={status} ok={ok} description={sanitize_telegram_log(desc or 'OK', token)}")
            if not ok:
                print("TELEGRAM_DIAG:", sanitize_telegram_log(diagnose_telegram_error(status, desc), token))
            return ok, status, desc
    except urllib.error.HTTPError as exc:
        status = int(getattr(exc, "code", 0))
        body = exc.read() if hasattr(exc, "read") else b""
        _, desc = _parse_api_response(body)
        print(f"TELEGRAM {action_label}: HTTP={status} ok=False description={sanitize_telegram_log(desc, token)}")
        print("TELEGRAM_DIAG:", sanitize_telegram_log(diagnose_telegram_error(status, desc), token))
        return False, status, desc
    except (urllib.error.URLError, OSError) as exc:
        reason = sanitize_telegram_log(type(exc).__name__, token)
        print(f"TELEGRAM {action_label}: HTTP=0 ok=False description=network_error:{reason}")
        return False, 0, f"network_error:{reason}"


def _encode_multipart(fields: Dict[str, str], file_field: str, file_path: Path) -> Tuple[bytes, str]:
    boundary = f"----ChessLabBoundary{uuid.uuid4().hex}"
    parts: list[bytes] = []
    for k, v in fields.items():
        parts.append(f"--{boundary}\r\n".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode("utf-8"))
        parts.append(f"{v}\r\n".encode("utf-8"))
    mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
    file_bytes = file_path.read_bytes()
    parts.append(f"--{boundary}\r\n".encode("utf-8"))
    parts.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{file_path.name}"\r\n'
        f"Content-Type: {mime}\r\n\r\n".encode("utf-8")
    )
    parts.append(file_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def send_telegram_message(token: str, chat_id: str, text: str) -> Tuple[bool, int, str]:
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = urllib.parse.urlencode({"chat_id": chat_id, "text": text[:TELEGRAM_MAX_TEXT_LEN]}).encode("utf-8")
    return _telegram_request(
        url=url,
        data=payload,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        token=token,
        action_label="sendMessage",
    )


def send_telegram_document(token: str, chat_id: str, file_path: Path, caption: str = "") -> Tuple[bool, int, str]:
    if not file_path.is_file():
        return False, 0, "file_not_found"
    size = file_path.stat().st_size
    if size > TELEGRAM_MAX_DOCUMENT_BYTES:
        print(f"TELEGRAM sendDocument: skipped file={file_path.name} size={size} exceeds limit={TELEGRAM_MAX_DOCUMENT_BYTES}")
        return False, 413, f"file_too_large:{size}"
    url = f"https://api.telegram.org/bot{token}/sendDocument"
    fields = {"chat_id": chat_id}
    if caption.strip():
        fields["caption"] = caption.strip()[:950]
    body, content_type = _encode_multipart(fields, "document", file_path)
    return _telegram_request(
        url=url,
        data=body,
        headers={"Content-Type": content_type},
        token=token,
        action_label=f"sendDocument({file_path.name})",
        timeout=30,
    )


def send_telegram_alert() -> int:
    mode = os.environ.get("NOTIFY_MODE", "").strip().lower()
    event = os.environ.get("NOTIFY_EVENT", "test_telegram" if mode == "test_telegram" else "completed").strip()
    is_test = mode == "test_telegram" or event == "test_telegram"
    fail_hard = is_test or os.environ.get("TELEGRAM_FAIL_HARD", "").strip() == "1"

    ok_creds, token, chat_id, reason = validate_telegram_credentials(
        os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        os.environ.get("TELEGRAM_CHAT_ID", ""),
    )
    if not ok_creds:
        print(f"TELEGRAM_CONFIG: {reason}")
        return 1 if fail_hard else 0

    digest_path_str = os.environ.get("NOTIFY_DIGEST_PATH", "").strip()
    file_path_str = os.environ.get("NOTIFY_FILE_PATH", "").strip()
    extra_msg = os.environ.get("NOTIFY_MESSAGE", "").strip()
    digest = _load_digest(digest_path_str)
    text = build_alert_text(event=event, digest=digest, extra_message=extra_msg)

    ok_msg, _, _ = send_telegram_message(token, chat_id, text)
    if not ok_msg:
        return 1 if fail_hard else 0

    if file_path_str and not is_test:
        primary = Path(file_path_str)
        if primary.is_file():
            ok_doc, _, _ = send_telegram_document(token, chat_id, primary, caption=text[:240])
            if not ok_doc and digest_path_str:
                dp = Path(digest_path_str)
                if dp.is_file() and dp.resolve() != primary.resolve():
                    print("TELEGRAM_FALLBACK: sending digest.json instead of oversized/failed attachment.")
                    send_telegram_document(token, chat_id, dp, caption="[ChessLab fallback] digest.json")
    elif digest_path_str and not is_test:
        dp = Path(digest_path_str)
        if dp.is_file() and dp.stat().st_size <= TELEGRAM_MAX_DOCUMENT_BYTES:
            send_telegram_document(token, chat_id, dp, caption="[ChessLab] digest.json")

    return 0


def main() -> int:
    return send_telegram_alert()


if __name__ == "__main__":
    raise SystemExit(main())
