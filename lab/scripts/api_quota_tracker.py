#!/usr/bin/env python3
"""
API Quota Tracker & Automatic Provider Fallback for ChessLab v5.0 (scriptRev = 510).
- Records daily usage per provider (gemini, groq, openrouter) in BOTH UTC and Cairo (UTC+2)
  inside lab/state/api_quota_ledger.json.
- Tracks requests, successes, returned tokens, remaining rate-limit headers, and error codes:
  401 (invalid key), 402 (exhausted credits), 429 (rate limited), 5xx (server error).
- Performs instant fallback to the next provider on 429/402/401/5xx/network failure.
- Sends immediate Telegram alerts via telegram_notify on key exhaustion or when all 3 keys fail.
- Checks OpenRouter official usage endpoint when available; falls back safely to the daily ledger.
- NEVER prints, logs, or stores any API key or token.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from telegram_notify import mask_token, send_event_alert

SCRIPT_REV = 510
SCHEMA_VERSION = "5.0"
LEDGER_FILE = REPO_ROOT / "lab" / "state" / "api_quota_ledger.json"
CAIRO_TZ = timezone(timedelta(hours=2))
PROVIDERS = ("gemini", "groq", "openrouter")
ENV_KEY_MAP = {
    "gemini": "GEMINI_API_KEY",
    "groq": "GROQ_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
}
STATUS_LABEL_AR = {
    "available": "متاح ✅",
    "rate_limited_429": "مقيد مؤقتاً (429) ⏳",
    "exhausted_402": "منتهي الرصيد (402) 💸",
    "invalid_401": "معطل/غير صالح (401) ❌",
    "server_error_5xx": "خطأ خادم (5xx) ⚠️",
    "missing_key": "غير مضبوط",
    "unknown": "متاح (لم يُستخدم اليوم)",
}


def now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def today_keys(now: Optional[datetime] = None) -> Tuple[str, str]:
    dt = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%d"), dt.astimezone(CAIRO_TZ).strftime("%Y-%m-%d")


def _empty_provider_day() -> Dict[str, Any]:
    return {
        "requests": 0,
        "successes": 0,
        "tokens": {"prompt": 0, "completion": 0, "total": 0},
        "rateLimitHeaders": {},
        "errors": {"401": 0, "402": 0, "429": 0, "5xx": 0, "network": 0, "other": 0},
        "lastStatusCode": None,
        "lastStatus": "unknown",
        "lastErrorDetail": "",
        "lastUsedUtc": "",
    }


def _empty_ledger() -> Dict[str, Any]:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "providers": list(PROVIDERS),
        "daysUtc": {},
        "daysCairo": {},
        "providerSummary": {
            p: {
                "status": "unknown",
                "lastErrorCode": None,
                "lastErrorDetail": "",
                "cooldownUntilUtc": "",
                "lastUsedUtc": "",
                "lastSuccessUtc": "",
            }
            for p in PROVIDERS
        },
        "updatedUtc": "",
    }


def load_ledger(path: Optional[Path] = None) -> Dict[str, Any]:
    target = path or LEDGER_FILE
    if not target.is_file():
        return _empty_ledger()
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return _empty_ledger()
        base = _empty_ledger()
        base.update(data)
        base["schemaVersion"] = SCHEMA_VERSION
        base["scriptRev"] = SCRIPT_REV
        if not isinstance(base.get("daysUtc"), dict):
            base["daysUtc"] = {}
        if not isinstance(base.get("daysCairo"), dict):
            base["daysCairo"] = {}
        ps = base.get("providerSummary")
        if not isinstance(ps, dict):
            ps = {}
        for p in PROVIDERS:
            if not isinstance(ps.get(p), dict):
                ps[p] = _empty_ledger()["providerSummary"][p]
        base["providerSummary"] = ps
        return base
    except Exception:
        return _empty_ledger()


def save_ledger(ledger: Dict[str, Any], path: Optional[Path] = None) -> None:
    target = path or LEDGER_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    # Keep at most the latest 30 daily entries per timezone to keep state compact.
    for bucket_name in ("daysUtc", "daysCairo"):
        bucket = ledger.get(bucket_name)
        if isinstance(bucket, dict) and len(bucket) > 30:
            for old_key in sorted(bucket.keys())[:-30]:
                bucket.pop(old_key, None)
    ledger["schemaVersion"] = SCHEMA_VERSION
    ledger["scriptRev"] = SCRIPT_REV
    ledger["updatedUtc"] = now_utc_iso()
    target.write_text(json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _extract_rate_headers(headers: Any) -> Dict[str, str]:
    if not headers:
        return {}
    out: Dict[str, str] = {}
    wanted = (
        "x-ratelimit-remaining-requests",
        "x-ratelimit-limit-requests",
        "x-ratelimit-remaining-tokens",
        "x-ratelimit-limit-tokens",
        "x-ratelimit-reset-requests",
        "x-ratelimit-reset-tokens",
        "retry-after",
    )
    try:
        items = headers.items() if hasattr(headers, "items") else []
        for k, v in items:
            lk = str(k).lower()
            if lk in wanted:
                out[lk] = str(v)[:64]
    except Exception:
        pass
    return out


def _status_bucket(code: int) -> str:
    if code == 401:
        return "401"
    if code == 402:
        return "402"
    if code == 429:
        return "429"
    if 500 <= code <= 599:
        return "5xx"
    if code == 0:
        return "network"
    return "other"


def _status_label_from_code(code: int, ok: bool) -> str:
    if ok:
        return "available"
    if code == 401:
        return "invalid_401"
    if code == 402:
        return "exhausted_402"
    if code == 429:
        return "rate_limited_429"
    if 500 <= code <= 599:
        return "server_error_5xx"
    return "available"


def record_api_call(
    provider: str,
    ok: bool,
    status_code: int,
    tokens: Optional[Dict[str, int]] = None,
    headers: Any = None,
    error_detail: str = "",
    path: Optional[Path] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    ledger = load_ledger(path)
    utc_day, cairo_day = today_keys(now)
    ts = (now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    safe_err = mask_token(error_detail)[:200]
    rl = _extract_rate_headers(headers)
    status_str = _status_label_from_code(status_code, ok)

    for bucket_name, day_key in (("daysUtc", utc_day), ("daysCairo", cairo_day)):
        days_map = ledger.setdefault(bucket_name, {})
        day_obj = days_map.setdefault(day_key, {})
        entry = day_obj.setdefault(provider, _empty_provider_day())
        entry["requests"] = int(entry.get("requests") or 0) + 1
        if ok:
            entry["successes"] = int(entry.get("successes") or 0) + 1
        if tokens:
            tok_box = entry.setdefault("tokens", {"prompt": 0, "completion": 0, "total": 0})
            for tk in ("prompt", "completion", "total"):
                tok_box[tk] = int(tok_box.get(tk) or 0) + max(0, int(tokens.get(tk) or 0))
        if rl:
            entry["rateLimitHeaders"] = rl
        if not ok:
            errs = entry.setdefault("errors", {"401": 0, "402": 0, "429": 0, "5xx": 0, "network": 0, "other": 0})
            bk = _status_bucket(status_code)
            errs[bk] = int(errs.get(bk) or 0) + 1
            entry["lastErrorDetail"] = safe_err
        elif status_code in (200, 201):
            entry["lastErrorDetail"] = ""
        entry["lastStatusCode"] = status_code
        entry["lastStatus"] = status_str
        entry["lastUsedUtc"] = ts

    ps = ledger["providerSummary"].setdefault(provider, {})
    ps["status"] = status_str
    ps["lastErrorCode"] = None if ok else status_code
    ps["lastErrorDetail"] = "" if ok else safe_err
    ps["lastUsedUtc"] = ts
    if ok:
        ps["lastSuccessUtc"] = ts
        ps["cooldownUntilUtc"] = ""
    elif status_code == 429:
        retry_s = 900
        try:
            ra = rl.get("retry-after", "")
            if ra.isdigit():
                retry_s = max(60, min(86400, int(ra)))
        except Exception:
            pass
        base_dt = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
        ps["cooldownUntilUtc"] = (base_dt + timedelta(seconds=retry_s)).strftime("%Y-%m-%dT%H:%M:%SZ")

    save_ledger(ledger, path)
    return ledger


def _is_in_cooldown(summary: Dict[str, Any], now: Optional[datetime] = None) -> bool:
    cd = str(summary.get("cooldownUntilUtc") or "").strip()
    if not cd:
        return False
    try:
        dt = datetime.strptime(cd, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        cur = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
        return cur < dt
    except Exception:
        return False


def fetch_openrouter_credits(api_key: str, timeout: int = 10) -> Dict[str, Any]:
    key = (api_key or "").strip()
    if not key:
        return {"ok": False, "source": "ledger", "reason": "missing_key"}
    for url in ("https://openrouter.ai/api/v1/credits", "https://openrouter.ai/api/v1/auth/key"):
        try:
            req = urllib.request.Request(
                url,
                headers={"Authorization": f"Bearer {key}", "Accept": "application/json"},
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                obj = json.loads(resp.read().decode("utf-8", errors="replace"))
                data = obj.get("data") if isinstance(obj, dict) else None
                if isinstance(data, dict):
                    if "total_credits" in data or "total_usage" in data:
                        total = float(data.get("total_credits") or 0.0)
                        used = float(data.get("total_usage") or 0.0)
                        return {
                            "ok": True,
                            "source": "openrouter_credits_api",
                            "totalCredits": round(total, 4),
                            "totalUsage": round(used, 4),
                            "remainingCredits": round(max(0.0, total - used), 4),
                        }
                    if "limit_remaining" in data or "usage" in data:
                        return {
                            "ok": True,
                            "source": "openrouter_key_api",
                            "limitRemaining": data.get("limit_remaining"),
                            "usage": data.get("usage"),
                        }
        except urllib.error.HTTPError as exc:
            code = int(getattr(exc, "code", 0))
            if code in (401, 402):
                return {"ok": False, "source": "openrouter_api", "statusCode": code, "reason": f"HTTP {code}"}
        except (urllib.error.URLError, ValueError, OSError):
            continue
    return {"ok": False, "source": "ledger", "reason": "endpoint_unavailable"}


def _extract_tokens(provider: str, obj: Dict[str, Any]) -> Optional[Dict[str, int]]:
    if provider == "gemini":
        um = obj.get("usageMetadata")
        if isinstance(um, dict):
            return {
                "prompt": int(um.get("promptTokenCount") or 0),
                "completion": int(um.get("candidatesTokenCount") or 0),
                "total": int(um.get("totalTokenCount") or 0),
            }
    usage = obj.get("usage")
    if isinstance(usage, dict):
        return {
            "prompt": int(usage.get("prompt_tokens") or 0),
            "completion": int(usage.get("completion_tokens") or 0),
            "total": int(usage.get("total_tokens") or 0),
        }
    return None


def _default_http_call(provider: str, api_key: str, prompt: str, timeout: int = 25) -> Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str]:
    try:
        if provider == "gemini":
            url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={api_key}"
            body = json.dumps({"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"temperature": 0.1}}).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                obj = json.loads(raw.decode("utf-8", errors="replace"))
                text = str(obj["candidates"][0]["content"]["parts"][0]["text"])
                return True, int(getattr(resp, "status", 200)), text, _extract_tokens(provider, obj), _extract_rate_headers(resp.headers), ""
        if provider == "groq":
            url = "https://api.groq.com/openai/v1/chat/completions"
            body = json.dumps({"model": "llama-3.3-70b-versatile", "messages": [{"role": "user", "content": prompt}], "temperature": 0.1}).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                obj = json.loads(raw.decode("utf-8", errors="replace"))
                text = str(obj["choices"][0]["message"]["content"])
                return True, int(getattr(resp, "status", 200)), text, _extract_tokens(provider, obj), _extract_rate_headers(resp.headers), ""
        if provider == "openrouter":
            url = "https://openrouter.ai/api/v1/chat/completions"
            body = json.dumps({"model": "google/gemini-2.0-flash-001", "messages": [{"role": "user", "content": prompt}], "temperature": 0.1}).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                obj = json.loads(raw.decode("utf-8", errors="replace"))
                text = str(obj["choices"][0]["message"]["content"])
                return True, int(getattr(resp, "status", 200)), text, _extract_tokens(provider, obj), _extract_rate_headers(resp.headers), ""
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0))
        hdrs = _extract_rate_headers(getattr(exc, "headers", None))
        err_txt = ""
        try:
            err_txt = exc.read().decode("utf-8", errors="replace")[:200]
        except Exception:
            pass
        return False, code, None, None, hdrs, mask_token(err_txt, api_key)
    except (urllib.error.URLError, KeyError, IndexError, ValueError, OSError) as exc:
        return False, 0, None, None, {}, mask_token(type(exc).__name__, api_key)
    return False, 0, None, None, {}, "unsupported_provider"


def call_with_fallback(
    prompt: str,
    ledger_path: Optional[Path] = None,
    call_fn: Optional[Callable[[str, str, str], Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str]]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
    order: Tuple[str, ...] = PROVIDERS,
    now: Optional[datetime] = None,
) -> Tuple[Optional[str], Optional[str], List[Dict[str, Any]]]:
    """
    Tries providers sequentially with automatic fallback on 401/402/429/5xx/network error.
    Returns (provider_used, reply_text, attempts).
    """
    caller = call_fn or _default_http_call
    notifier = notify_fn or (lambda ev, msg: send_event_alert(ev, msg))
    ledger = load_ledger(ledger_path)
    attempts: List[Dict[str, Any]] = []
    _, cairo_day = today_keys(now)

    for provider in order:
        env_name = ENV_KEY_MAP.get(provider, "")
        api_key = os.environ.get(env_name, "").strip()
        if not api_key:
            attempts.append({"provider": provider, "skipped": True, "reason": "missing_key"})
            continue

        ps = (ledger.get("providerSummary") or {}).get(provider) or {}
        if ps.get("status") == "invalid_401":
            attempts.append({"provider": provider, "skipped": True, "reason": "invalid_401"})
            continue
        if ps.get("status") == "exhausted_402":
            day_entry = ((ledger.get("daysCairo") or {}).get(cairo_day) or {}).get(provider) or {}
            if int((day_entry.get("errors") or {}).get("402") or 0) > 0:
                attempts.append({"provider": provider, "skipped": True, "reason": "exhausted_402"})
                continue
        if ps.get("status") == "rate_limited_429" and _is_in_cooldown(ps, now):
            attempts.append({"provider": provider, "skipped": True, "reason": "cooldown_429"})
            continue

        ok, code, text, tokens, hdrs, err_detail = caller(provider, api_key, prompt)
        ledger = record_api_call(
            provider=provider,
            ok=ok,
            status_code=code,
            tokens=tokens,
            headers=hdrs,
            error_detail=err_detail,
            path=ledger_path,
            now=now,
        )
        attempts.append({
            "provider": provider,
            "ok": ok,
            "statusCode": code,
            "error": mask_token(err_detail, api_key)[:120] if not ok else "",
        })
        if ok and text is not None:
            return provider, text, attempts

        if code in (401, 402, 429):
            try:
                notifier(
                    "quota_alert",
                    f"تنبيه مفتاح {env_name}: {STATUS_LABEL_AR.get(_status_label_from_code(code, False), f'HTTP {code}')} — جاري التحويل التلقائي للمزود التالي.",
                )
            except Exception:
                pass

    # All configured providers failed or are exhausted.
    try:
        notifier(
            "quota_alert",
            "نفدت أو تعطلت جميع مفاتيح الذكاء الاصطناعي الثلاثة (GEMINI / GROQ / OPENROUTER). يرجى مراجعة الرصيد أو إضافة مفتاح جديد.",
        )
    except Exception:
        pass
    return None, None, attempts


def get_quota_snapshot(
    ledger_path: Optional[Path] = None,
    check_openrouter_api: bool = False,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    ledger = load_ledger(ledger_path)
    utc_day, cairo_day = today_keys(now)
    cairo_bucket = (ledger.get("daysCairo") or {}).get(cairo_day) or {}
    utc_bucket = (ledger.get("daysUtc") or {}).get(utc_day) or {}
    providers_out: Dict[str, Dict[str, Any]] = {}
    available_count = 0

    for p in PROVIDERS:
        env_name = ENV_KEY_MAP[p]
        has_key = bool(os.environ.get(env_name, "").strip())
        ps = (ledger.get("providerSummary") or {}).get(p) or {}
        day_c = cairo_bucket.get(p) or _empty_provider_day()
        day_u = utc_bucket.get(p) or _empty_provider_day()

        if not has_key:
            status = "missing_key"
        elif ps.get("status") == "invalid_401":
            status = "invalid_401"
        elif ps.get("status") == "exhausted_402" and int((day_c.get("errors") or {}).get("402") or 0) > 0:
            status = "exhausted_402"
        elif ps.get("status") == "rate_limited_429" and _is_in_cooldown(ps, now):
            status = "rate_limited_429"
        elif ps.get("status") == "server_error_5xx":
            status = "server_error_5xx"
        else:
            status = "available"

        if status == "available":
            available_count += 1

        info: Dict[str, Any] = {
            "envName": env_name,
            "configured": has_key,
            "status": status,
            "statusAr": STATUS_LABEL_AR.get(status, status),
            "requestsCairo": int(day_c.get("requests") or 0),
            "successesCairo": int(day_c.get("successes") or 0),
            "requestsUtc": int(day_u.get("requests") or 0),
            "tokensCairo": int((day_c.get("tokens") or {}).get("total") or 0),
            "errorsCairo": day_c.get("errors") or {},
            "rateLimitHeaders": day_c.get("rateLimitHeaders") or {},
            "lastErrorCode": ps.get("lastErrorCode"),
            "cooldownUntilUtc": ps.get("cooldownUntilUtc") or "",
            "lastUsedUtc": ps.get("lastUsedUtc") or "",
        }
        if p == "openrouter" and has_key and check_openrouter_api:
            info["remoteCredits"] = fetch_openrouter_credits(os.environ.get(env_name, "").strip())
        providers_out[p] = info

    return {
        "utcDay": utc_day,
        "cairoDay": cairo_day,
        "availableCount": available_count,
        "allExhausted": available_count == 0,
        "providers": providers_out,
    }


def format_quota_report_ar(snapshot: Dict[str, Any]) -> str:
    lines = [
        f"🔑 حالة مفاتيح AI (توقيت القاهرة: {snapshot['cairoDay']} | UTC: {snapshot['utcDay']})",
    ]
    for p in PROVIDERS:
        info = snapshot["providers"][p]
        rem_hdr = info.get("rateLimitHeaders") or {}
        rem_req = rem_hdr.get("x-ratelimit-remaining-requests")
        line = (
            f"• {info['envName']}: {info['statusAr']} | "
            f"طلبات اليوم: {info['requestsCairo']} (نجاح {info['successesCairo']})"
        )
        if info.get("tokensCairo"):
            line += f" | توكنات: {info['tokensCairo']}"
        if rem_req is not None:
            line += f" | متبقي بالحد: {rem_req}"
        rc = info.get("remoteCredits")
        if isinstance(rc, dict) and rc.get("ok"):
            if "remainingCredits" in rc:
                line += f" | رصيد OpenRouter: ${rc['remainingCredits']}"
            elif rc.get("limitRemaining") is not None:
                line += f" | متبقي المفتاح: {rc['limitRemaining']}"
        lines.append(line)
    if snapshot["allExhausted"]:
        lines.append("⚠️ تحذير: لا يوجد أي مفتاح متاح حالياً!")
    return "\n".join(lines)


def main() -> int:
    snap = get_quota_snapshot(check_openrouter_api=True)
    print(format_quota_report_ar(snap))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
