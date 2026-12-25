#!/usr/bin/env python3
"""
API Quota Tracker, Live Model Discovery & Smart Provider Fallback for ChessLab v5.0 (scriptRev = 530).
- Dynamically fetches live available models from each provider API (Gemini, Groq, OpenRouter),
  with smart fallback lists and 24-hour caching in lab/state/api_quota_ledger.json.
- Never masks real errors behind a vague "all 3 keys exhausted" message: records & prints
  exact HTTP status + first 120 chars of redacted error body (never leaking keys or auth headers).
- Strictly separates HTTP 404 (bad model -> retry next model), 400 (bad payload), and network errors
  from real key failures (401 invalid key, 402 exhausted credits, 429 temporary cooldown).
  Keys are ONLY disabled/cooled down on 401, 402, or temporary 429.
- Provides ping_all_keys() for /test_keys instant diagnostics.
- NEVER prints, logs, or stores any API key, token, or secret header.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from state_guard import safe_read_json, safe_write_json
from telegram_notify import mask_token, send_event_alert

import hashlib
SCRIPT_REV = 531
SCHEMA_VERSION = "5.0"
LEDGER_FILE = REPO_ROOT / "lab" / "state" / "api_quota_ledger.json"
CAIRO_TZ = timezone(timedelta(hours=2))
PROVIDERS = ("gemini", "groq", "openrouter")
FAST_PROVIDER_ORDER: Tuple[str, ...] = ("groq", "openrouter", "gemini")
DEEP_PROVIDER_ORDER: Tuple[str, ...] = ("gemini",)
ENV_KEY_MAP = {
    "gemini": "GEMINI_API_KEY",
    "groq": "GROQ_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
}
MODEL_CACHE_HOURS = 24
DEFAULT_USER_AGENT = "Mozilla/5.0 ChessLab/1.0"


def get_gemini_api_keys() -> List[str]:
    """
    Reads GEMINI_API_KEYS (comma-separated pool) first; falls back to single GEMINI_API_KEY.
    Never logs or prints raw key values.
    """
    raw_multi = (os.environ.get("GEMINI_API_KEYS") or "").strip()
    keys: List[str] = []
    if raw_multi:
        for part in raw_multi.split(","):
            val = part.strip().strip('"').strip("'").strip()
            if val and val not in keys:
                keys.append(val)
    single = (os.environ.get("GEMINI_API_KEY") or "").strip().strip('"').strip("'").strip()
    if not keys and single:
        keys.append(single)
    return keys


def _key_slot_id(api_key: str) -> str:
    return "k_" + hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:10]


def _pick_rotated_gemini_keys(ledger: Dict[str, Any], now: Optional[datetime] = None) -> List[Tuple[str, str]]:
    """
    Returns available Gemini (slot_id, api_key) pairs ordered round-robin, skipping only
    keys currently in HTTP 429 cooldown (or marked invalid_401).
    """
    keys = get_gemini_api_keys()
    if not keys:
        return []
    cur = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    gk_map = ledger.get("geminiKeys") if isinstance(ledger.get("geminiKeys"), dict) else {}
    start_idx = int(ledger.get("geminiRotationIndex") or 0) % len(keys)
    ordered: List[Tuple[str, str]] = []
    for offset in range(len(keys)):
        idx = (start_idx + offset) % len(keys)
        k = keys[idx]
        sid = _key_slot_id(k)
        meta = gk_map.get(sid) if isinstance(gk_map.get(sid), dict) else {}
        if meta.get("status") == "invalid_401":
            continue
        cd = _parse_iso(str(meta.get("cooldownUntil") or ""))
        if cd and cur < cd:
            continue
        ordered.append((sid, k))
    return ordered
FALLBACK_MODELS: Dict[str, List[str]] = {
    "gemini": ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"],
    "groq": ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
    "openrouter": [
        "meta-llama/llama-3.3-70b-instruct:free",
        "qwen/qwen3-8b:free",
        "google/gemma-3-27b-it:free",
        "google/gemini-2.0-flash-exp:free",
        "deepseek/deepseek-chat-v3-0324:free",
    ],
}
STATUS_LABEL_AR = {
    "available": "متاح ✅",
    "rate_limited_429": "مقيد مؤقتاً (429) ⏳",
    "exhausted_402": "منتهي الرصيد (402) 💸",
    "invalid_401": "مفتاح غير صالح (401) ❌",
    "model_error_404": "خطأ اسم موديل (404) — جارٍ التبديل",
    "bad_request_400": "خطأ صيغة طلب (400)",
    "server_error_5xx": "خطأ خادم مؤقت (5xx) ⚠️",
    "network_error": "خطأ شبكة مؤقت ⚠️",
    "missing_key": "غير مضبوط",
    "unknown": "متاح (لم يُستخدم اليوم)",
}


def now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def today_keys(now: Optional[datetime] = None) -> Tuple[str, str]:
    dt = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%d"), dt.astimezone(CAIRO_TZ).strftime("%Y-%m-%d")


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


def _empty_provider_day() -> Dict[str, Any]:
    return {
        "requests": 0,
        "successes": 0,
        "tokens": {"prompt": 0, "completion": 0, "total": 0},
        "rateLimitHeaders": {},
        "errors": {"400": 0, "401": 0, "402": 0, "404": 0, "429": 0, "5xx": 0, "network": 0, "other": 0},
        "lastStatusCode": None,
        "lastStatus": "unknown",
        "lastErrorDetail": "",
        "lastModel": "",
        "lastUsedUtc": "",
    }


def _empty_ledger() -> Dict[str, Any]:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "providers": list(PROVIDERS),
        "days": {},
        "daysUtc": {},
        "daysCairo": {},
        "workingModels": {},
        "geminiKeys": {},
        "geminiRotationIndex": 0,
        "providerSummary": {
            p: {
                "status": "unknown",
                "lastErrorCode": None,
                "lastErrorDetail": "",
                "cooldownUntilUtc": "",
                "workingModel": "",
                "lastUsedUtc": "",
                "lastSuccessUtc": "",
            }
            for p in PROVIDERS
        },
        "updatedUtc": "",
    }


def load_ledger(path: Optional[Path] = None) -> Dict[str, Any]:
    target = path or LEDGER_FILE
    data = safe_read_json(target, default=None)
    if not isinstance(data, dict):
        return _empty_ledger()
    base = _empty_ledger()
    base.update(data)
    base["schemaVersion"] = SCHEMA_VERSION
    base["scriptRev"] = SCRIPT_REV
    if not isinstance(base.get("days"), dict):
        base["days"] = {}
    if not isinstance(base.get("daysUtc"), dict):
        base["daysUtc"] = {}
    if not isinstance(base.get("daysCairo"), dict):
        base["daysCairo"] = {}
    if not isinstance(base.get("workingModels"), dict):
        base["workingModels"] = {}
    if not isinstance(base.get("geminiKeys"), dict):
        base["geminiKeys"] = {}
    ps = base.get("providerSummary")
    if not isinstance(ps, dict):
        ps = {}
    for p in PROVIDERS:
        if not isinstance(ps.get(p), dict):
            ps[p] = _empty_ledger()["providerSummary"][p]
    base["providerSummary"] = ps
    return base


def save_ledger(ledger: Dict[str, Any], path: Optional[Path] = None) -> None:
    target = path or LEDGER_FILE
    for bucket_name in ("days", "daysUtc", "daysCairo"):
        bucket = ledger.get(bucket_name)
        if isinstance(bucket, dict) and len(bucket) > 30:
            for old_key in sorted(bucket.keys())[:-30]:
                bucket.pop(old_key, None)
    ledger["schemaVersion"] = SCHEMA_VERSION
    ledger["scriptRev"] = SCRIPT_REV
    ledger["updatedUtc"] = now_utc_iso()
    safe_write_json(target, ledger)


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
    if code in (400, 401, 402, 404, 429):
        return str(code)
    if 500 <= code <= 599:
        return "5xx"
    if code == 0:
        return "network"
    return "other"


def _status_label_from_code(code: int, ok: bool) -> str:
    """
    Crucial fix (rev 520): ONLY 401, 402, and temporary 429 mark a key unavailable.
    404 (model name), 400 (request format), 5xx, and 0 (network) NEVER disable the key.
    """
    if ok:
        return "available"
    if code == 401:
        return "invalid_401"
    if code == 402:
        return "exhausted_402"
    if code == 429:
        return "rate_limited_429"
    if code == 404:
        return "model_error_404"
    if code == 400:
        return "bad_request_400"
    if 500 <= code <= 599:
        return "server_error_5xx"
    if code == 0:
        return "network_error"
    return "available"


def sanitize_error_snippet(text: str, api_key: str = "", limit: int = 120) -> str:
    cleaned = mask_token(str(text or ""), api_key)
    cleaned = cleaned.replace("\r", " ").replace("\n", " ").strip()
    while "  " in cleaned:
        cleaned = cleaned.replace("  ", " ")
    # Remove any accidental Authorization / key query fragments
    for frag in ("authorization", "bearer ", "x-api-key", "?key="):
        if frag in cleaned.lower():
            idx = cleaned.lower().find(frag)
            cleaned = cleaned[:idx] + "[HDR_REDACTED]"
    return cleaned[:limit]


def get_cached_working_model(
    provider: str,
    ledger: Optional[Dict[str, Any]] = None,
    ledger_path: Optional[Path] = None,
    now: Optional[datetime] = None,
) -> Optional[str]:
    led = ledger if ledger is not None else load_ledger(ledger_path)
    entry = (led.get("workingModels") or {}).get(provider)
    if not isinstance(entry, dict):
        return None
    model = str(entry.get("model") or "").strip()
    exp = _parse_iso(str(entry.get("expiresUtc") or ""))
    cur = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    if model and exp and cur < exp:
        if _is_allowed_model(provider, model):
            return model
        return None
    return None


def cache_working_model(
    provider: str,
    model: str,
    ledger_path: Optional[Path] = None,
    ttl_hours: int = MODEL_CACHE_HOURS,
    now: Optional[datetime] = None,
) -> None:
    clean_m = str(model or "").strip()
    if not clean_m or not _is_allowed_model(provider, clean_m):
        return
    cur = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    led = load_ledger(ledger_path)
    led.setdefault("workingModels", {})[provider] = {
        "model": clean_m,
        "discoveredUtc": cur.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "expiresUtc": (cur + timedelta(hours=ttl_hours)).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    ps = led.setdefault("providerSummary", {}).setdefault(provider, {})
    ps["workingModel"] = clean_m
    save_ledger(led, ledger_path)


def invalidate_cached_model(provider: str, ledger_path: Optional[Path] = None) -> None:
    led = load_ledger(ledger_path)
    if isinstance(led.get("workingModels"), dict):
        led["workingModels"].pop(provider, None)
    save_ledger(led, ledger_path)


def _is_allowed_model(provider: str, model: str) -> bool:
    name = str(model or "").strip()
    if not name:
        return False
    if provider == "gemini":
        return _rank_gemini_model(name) < 900
    if provider == "groq":
        return _rank_groq_model(name) < 900
    if provider == "openrouter":
        return _rank_openrouter_model(name) < 900
    return True


def _rank_gemini_model(name: str) -> int:
    low = name.lower().strip()
    if any(
        bad in low
        for bad in (
            "image",
            "imagen",
            "veo",
            "tts",
            "audio",
            "embedding",
            "embed",
            "vision",
            "aqa",
            "bison",
            "gecko",
            "live",
            "robotics",
            "computer-use",
            "learnlm",
        )
    ):
        return 999
    if low == "gemini-2.5-flash":
        return 1
    if low == "gemini-2.0-flash":
        return 2
    if low == "gemini-1.5-flash":
        return 3
    if low.startswith("gemini-2.5-flash") and "lite" not in low:
        return 4
    if low.startswith("gemini-2.0-flash") and "lite" not in low:
        return 5
    if low.startswith("gemini-1.5-flash"):
        return 6
    if "gemini-2.5-flash-lite" in low:
        return 7
    if "gemini-2.0-flash-lite" in low:
        return 8
    if "flash" in low:
        return 9
    if "gemini" in low and "pro" in low:
        return 12
    return 50


def _rank_groq_model(name: str) -> int:
    low = name.lower().strip()
    if any(bad in low for bad in ("whisper", "tts", "playai", "guard", "embed", "image", "distil-whisper")):
        return 999
    if low == "llama-3.3-70b-versatile":
        return 1
    if low == "llama-3.1-8b-instant":
        return 2
    if "llama-3.3-70b" in low:
        return 3
    if "llama-3.1-8b" in low:
        return 4
    if "qwen" in low:
        return 5
    if "llama-3" in low or "llama3" in low:
        return 6
    if "mixtral" in low or "gemma" in low:
        return 8
    return 40


def _rank_openrouter_model(name: str) -> int:
    low = name.lower().strip()
    if any(bad in low for bad in ("embed", "whisper", "tts", "image", "dall-e", "flux", "moderation")):
        return 999
    if low == "meta-llama/llama-3.3-70b-instruct:free":
        return 1
    if low == "qwen/qwen3-8b:free":
        return 2
    if low == "google/gemma-3-27b-it:free":
        return 3
    is_free = low.endswith(":free")
    if is_free and "llama-3.3-70b" in low:
        return 4
    if is_free and ("qwen" in low or "gemma-3" in low):
        return 5
    if is_free and ("gemini-2" in low or "gemini" in low):
        return 6
    if is_free and "deepseek" in low:
        return 7
    if is_free:
        return 8
    if "google/gemini-2.0-flash" in low:
        return 12
    if "google/gemini" in low:
        return 14
    if "llama-3.3" in low or "deepseek-chat" in low:
        return 16
    return 50


def _http_get_json(url: str, headers: Dict[str, str], timeout: int = 12) -> Tuple[bool, int, Any, str]:
    req_headers = dict(headers or {})
    req_headers.setdefault("User-Agent", DEFAULT_USER_AGENT)
    req = urllib.request.Request(url, headers=req_headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return True, int(getattr(resp, "status", 200)), json.loads(raw), ""
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0))
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return False, code, None, body
    except (urllib.error.URLError, ValueError, OSError) as exc:
        return False, 0, None, type(exc).__name__


def discover_available_models(
    provider: str,
    api_key: str,
    timeout: int = 12,
    get_json_fn: Optional[Callable[[str, Dict[str, str], int], Tuple[bool, int, Any, str]]] = None,
) -> Tuple[List[str], int, str]:
    """
    Fetches live model IDs from provider API and returns (ranked_models, status_code, error_detail).
    Falls back cleanly to FALLBACK_MODELS if the list endpoint fails transiently.
    """
    getter = get_json_fn or _http_get_json
    models: List[str] = []
    status_code = 0
    err = ""

    if provider == "gemini":
        ok, status_code, obj, err = getter(
            f"https://generativelanguage.googleapis.com/v1beta/models?key={api_key}",
            {"Accept": "application/json", "User-Agent": DEFAULT_USER_AGENT},
            timeout,
        )
        if ok and isinstance(obj, dict):
            raw_list = obj.get("models") or []
            for item in raw_list:
                if not isinstance(item, dict):
                    continue
                methods = item.get("supportedGenerationMethods") or []
                if methods and "generateContent" not in methods:
                    continue
                name = str(item.get("name") or "").strip()
                if name.startswith("models/"):
                    name = name[len("models/"):]
                if name and _rank_gemini_model(name) < 900:
                    models.append(name)
            models.sort(key=lambda m: (_rank_gemini_model(m), m))
    elif provider == "groq":
        ok, status_code, obj, err = getter(
            "https://api.groq.com/openai/v1/models",
            {"Accept": "application/json", "Authorization": f"Bearer {api_key}", "User-Agent": DEFAULT_USER_AGENT},
            timeout,
        )
        if ok and isinstance(obj, dict):
            for item in (obj.get("data") or []):
                if not isinstance(item, dict):
                    continue
                mid = str(item.get("id") or "").strip()
                if mid and _rank_groq_model(mid) < 900:
                    models.append(mid)
            models.sort(key=lambda m: (_rank_groq_model(m), m))
    elif provider == "openrouter":
        ok, status_code, obj, err = getter(
            "https://openrouter.ai/api/v1/models",
            {"Accept": "application/json", "Authorization": f"Bearer {api_key}", "User-Agent": DEFAULT_USER_AGENT},
            timeout,
        )
        if ok and isinstance(obj, dict):
            for item in (obj.get("data") or []):
                if not isinstance(item, dict):
                    continue
                mid = str(item.get("id") or "").strip()
                if mid and _rank_openrouter_model(mid) < 900:
                    models.append(mid)
            models.sort(key=lambda m: (_rank_openrouter_model(m), m))

    # Merge smart fallbacks at the end without duplicates
    seen = set(models)
    for fb in FALLBACK_MODELS.get(provider, []):
        if fb not in seen:
            models.append(fb)
            seen.add(fb)
    return models[:8], status_code, sanitize_error_snippet(err, api_key)


def record_api_call(
    provider: str,
    ok: bool,
    status_code: int,
    tokens: Optional[Dict[str, int]] = None,
    headers: Any = None,
    error_detail: str = "",
    model: str = "",
    path: Optional[Path] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    ledger = load_ledger(path)
    utc_day, cairo_day = today_keys(now)
    ts = (now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    safe_err = sanitize_error_snippet(error_detail, limit=120)
    rl = _extract_rate_headers(headers)
    status_str = _status_label_from_code(status_code, ok)

    for bucket_name, day_key in (("daysUtc", utc_day), ("daysCairo", cairo_day)):
        days_map = ledger.setdefault(bucket_name, {})
        day_obj = days_map.setdefault(day_key, {})
        entry = day_obj.setdefault(provider, _empty_provider_day())
        entry["requests"] = int(entry.get("requests") or 0) + 1
        if ok:
            entry["successes"] = int(entry.get("successes") or 0) + 1
        if model:
            entry["lastModel"] = str(model)[:80]
        if tokens:
            tok_box = entry.setdefault("tokens", {"prompt": 0, "completion": 0, "total": 0})
            for tk in ("prompt", "completion", "total"):
                tok_box[tk] = int(tok_box.get(tk) or 0) + max(0, int(tokens.get(tk) or 0))
        if rl:
            entry["rateLimitHeaders"] = rl
        if not ok:
            errs = entry.setdefault("errors", {"400": 0, "401": 0, "402": 0, "404": 0, "429": 0, "5xx": 0, "network": 0, "other": 0})
            bk = _status_bucket(status_code)
            errs[bk] = int(errs.get(bk) or 0) + 1
            entry["lastErrorDetail"] = safe_err
        else:
            entry["lastErrorDetail"] = ""
        entry["lastStatusCode"] = status_code
        entry["lastStatus"] = status_str
        entry["lastUsedUtc"] = ts

    ps = ledger["providerSummary"].setdefault(provider, {})
    ps["lastErrorCode"] = None if ok else status_code
    ps["lastErrorDetail"] = "" if ok else safe_err
    ps["lastUsedUtc"] = ts
    if model and ok:
        ps["workingModel"] = str(model)[:80]
    if ok:
        ps["status"] = "available"
        ps["lastSuccessUtc"] = ts
        ps["cooldownUntilUtc"] = ""
    elif status_code in (401, 402):
        # ONLY 401/402 disable the key
        ps["status"] = status_str
    elif status_code == 429:
        ps["status"] = "rate_limited_429"
        retry_s = 600
        try:
            ra = rl.get("retry-after", "")
            if ra.isdigit():
                retry_s = max(60, min(3600, int(ra)))
        except Exception:
            pass
        base_dt = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
        ps["cooldownUntilUtc"] = (base_dt + timedelta(seconds=retry_s)).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        # 404 (model), 400 (format), 5xx, 0 (network) NEVER disable the key!
        if ps.get("status") not in ("invalid_401", "exhausted_402"):
            ps["status"] = "available"

    # Canonical single-source-of-truth schema: days.<YYYY-MM-DD>.providers.<provider>
    days_map = ledger.setdefault("days", {})
    cday = days_map.setdefault(utc_day, {})
    cprovs = cday.setdefault("providers", {})
    centry = cprovs.setdefault(provider, {
        "requests": 0,
        "ok": 0,
        "lastStatus": "unknown",
        "activeModel": "",
        "cooldownUntil": "",
    })
    centry["requests"] = int(centry.get("requests") or 0) + 1
    if ok:
        centry["ok"] = int(centry.get("ok") or 0) + 1
    centry["lastStatus"] = status_str
    if model:
        centry["activeModel"] = str(model)[:80]
    if ok:
        centry["cooldownUntil"] = ""
    elif status_code == 429:
        centry["cooldownUntil"] = ps.get("cooldownUntilUtc") or ""

    save_ledger(ledger, path)
    if ok and model:
        cache_working_model(provider, model, ledger_path=path, now=now)
    return ledger


def _is_in_cooldown(summary: Dict[str, Any], now: Optional[datetime] = None) -> bool:
    dt = _parse_iso(str(summary.get("cooldownUntilUtc") or ""))
    if not dt:
        return False
    cur = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    return cur < dt


def fetch_openrouter_credits(api_key: str, timeout: int = 10) -> Dict[str, Any]:
    key = (api_key or "").strip()
    if not key:
        return {"ok": False, "source": "ledger", "reason": "missing_key"}
    for url in ("https://openrouter.ai/api/v1/credits", "https://openrouter.ai/api/v1/auth/key"):
        ok, code, obj, _ = _http_get_json(
            url,
            {"Authorization": f"Bearer {key}", "Accept": "application/json", "User-Agent": DEFAULT_USER_AGENT},
            timeout,
        )
        if not ok:
            if code in (401, 402):
                return {"ok": False, "source": "openrouter_api", "statusCode": code, "reason": f"HTTP {code}"}
            continue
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


def _call_single_model(
    provider: str,
    api_key: str,
    model: str,
    prompt: str,
    timeout: int = 25,
) -> Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str]:
    try:
        if provider == "gemini":
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
            body = json.dumps({
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"temperature": 0.1},
            }).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=body,
                headers={"Content-Type": "application/json", "User-Agent": DEFAULT_USER_AGENT},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                obj = json.loads(resp.read().decode("utf-8", errors="replace"))
                text = str(obj["candidates"][0]["content"]["parts"][0]["text"])
                return True, int(getattr(resp, "status", 200)), text, _extract_tokens(provider, obj), _extract_rate_headers(resp.headers), ""
        if provider == "groq":
            url = "https://api.groq.com/openai/v1/chat/completions"
            body = json.dumps({
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.1,
            }).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=body,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {api_key}",
                    "User-Agent": DEFAULT_USER_AGENT,
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                obj = json.loads(resp.read().decode("utf-8", errors="replace"))
                text = str(obj["choices"][0]["message"]["content"])
                return True, int(getattr(resp, "status", 200)), text, _extract_tokens(provider, obj), _extract_rate_headers(resp.headers), ""
        if provider == "openrouter":
            url = "https://openrouter.ai/api/v1/chat/completions"
            body = json.dumps({
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.1,
            }).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=body,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {api_key}",
                    "User-Agent": DEFAULT_USER_AGENT,
                    "HTTP-Referer": "https://github.com/omarshomann-blip/anlayzer",
                    "X-Title": "ChessLab v5.0",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                obj = json.loads(resp.read().decode("utf-8", errors="replace"))
                text = str(obj["choices"][0]["message"]["content"])
                return True, int(getattr(resp, "status", 200)), text, _extract_tokens(provider, obj), _extract_rate_headers(resp.headers), ""
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0))
        hdrs = _extract_rate_headers(getattr(exc, "headers", None))
        err_txt = ""
        try:
            err_txt = exc.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return False, code, None, None, hdrs, sanitize_error_snippet(err_txt, api_key, limit=120)
    except (urllib.error.URLError, KeyError, IndexError, ValueError, OSError) as exc:
        return False, 0, None, None, {}, sanitize_error_snippet(f"{type(exc).__name__}: {exc}", api_key, limit=120)
    return False, 0, None, None, {}, "unsupported_provider"


def _default_http_call(
    provider: str,
    api_key: str,
    prompt: str,
    timeout: int = 25,
    ledger_path: Optional[Path] = None,
    get_json_fn: Optional[Callable[..., Any]] = None,
    model_call_fn: Optional[Callable[..., Any]] = None,
) -> Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str]:
    """
    Discovers live models (or uses 24h cached working model), retries once with next model on 404/400.
    Returns standard 6-tuple (ok, code, text, tokens, headers, error_detail).
    """
    single_fn = model_call_fn or _call_single_model
    cached = get_cached_working_model(provider, ledger_path=ledger_path)
    candidates: List[str] = []
    if cached:
        candidates.append(cached)

    discovered, disc_code, disc_err = discover_available_models(provider, api_key, timeout=min(12, timeout), get_json_fn=get_json_fn)
    if disc_code == 401 and not cached:
        return False, 401, None, None, {}, disc_err or "unauthorized_during_model_list"
    for m in discovered:
        if m not in candidates:
            candidates.append(m)

    last_res: Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str] = (
        False, 0, None, None, {}, disc_err or "no_models_available"
    )
    allowed_candidates = [m for m in candidates if _is_allowed_model(provider, m)]
    max_tries = 5 if provider == "openrouter" else 4
    tried = 0
    for model in allowed_candidates[:max_tries]:
        tried += 1
        ok, code, text, tokens, hdrs, err_detail = single_fn(provider, api_key, model, prompt, timeout)
        if ok and text is not None:
            cache_working_model(provider, model, ledger_path=ledger_path)
            return True, code, text, tokens, hdrs, f"model={model}"
        last_res = (False, code, None, tokens, hdrs, f"model={model} | {sanitize_error_snippet(err_detail, api_key, 100)}")
        # On 401/402 stop immediately; on OpenRouter 429 is often per-free-model, so rotate to the next free model!
        if code in (401, 402):
            break
        if code == 429 and provider != "openrouter":
            break
        # On 404 (bad model) invalidate cached model and immediately try the next candidate
        if code == 404 and model == cached:
            invalidate_cached_model(provider, ledger_path=ledger_path)
    return last_res


def format_attempts_detail_ar(attempts: List[Dict[str, Any]]) -> str:
    if not attempts:
        return "لم تُنفّذ أي محاولات."
    lines: List[str] = []
    for a in attempts:
        env = ENV_KEY_MAP.get(str(a.get("provider") or ""), str(a.get("provider") or "?"))
        if a.get("skipped"):
            lines.append(f"• {env}: متخطى ({a.get('reason')})")
        elif a.get("ok"):
            m_note = f" [{a.get('model')}]" if a.get("model") else ""
            lines.append(f"• {env}: نجاح ✅ HTTP {a.get('statusCode', 200)}{m_note}")
        else:
            code = a.get("statusCode", 0)
            err = sanitize_error_snippet(str(a.get("error") or "بدون تفاصيل"), limit=120)
            lines.append(f"• {env}: فشل HTTP {code} — {err}")
    return "\n".join(lines)


def _record_gemini_key_outcome(
    ledger_path: Optional[Path],
    slot_id: str,
    ok: bool,
    status_code: int,
    headers: Any = None,
    now: Optional[datetime] = None,
) -> None:
    if not slot_id:
        return
    ledger = load_ledger(ledger_path)
    gk_map = ledger.setdefault("geminiKeys", {})
    meta = gk_map.setdefault(slot_id, {"requests": 0, "ok": 0, "status": "available", "cooldownUntil": ""})
    meta["requests"] = int(meta.get("requests") or 0) + 1
    base_dt = now.astimezone(timezone.utc) if now else datetime.now(timezone.utc)
    if ok:
        meta["ok"] = int(meta.get("ok") or 0) + 1
        meta["status"] = "available"
        meta["cooldownUntil"] = ""
    elif status_code == 429:
        rl = _extract_rate_headers(headers)
        retry_s = 600
        try:
            ra = rl.get("retry-after", "")
            if ra.isdigit():
                retry_s = max(60, min(3600, int(ra)))
        except Exception:
            pass
        meta["status"] = "rate_limited_429"
        meta["cooldownUntil"] = (base_dt + timedelta(seconds=retry_s)).strftime("%Y-%m-%dT%H:%M:%SZ")
    elif status_code == 401:
        meta["status"] = "invalid_401"
    else:
        # 404/400/5xx/0 never disable the key
        if meta.get("status") != "invalid_401":
            meta["status"] = "available"
    ledger["geminiRotationIndex"] = int(ledger.get("geminiRotationIndex") or 0) + 1
    save_ledger(ledger, ledger_path)


def call_with_fallback(
    prompt: str,
    ledger_path: Optional[Path] = None,
    call_fn: Optional[Callable[[str, str, str], Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str]]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
    order: Tuple[str, ...] = PROVIDERS,
    now: Optional[datetime] = None,
) -> Tuple[Optional[str], Optional[str], List[Dict[str, Any]]]:
    """
    Tries providers sequentially with live model discovery, round-robin GEMINI_API_KEYS rotation
    (cooling down ONLY keys that return HTTP 429), and exact redacted HTTP diagnostics.
    """
    caller = call_fn or (lambda prov, key, pr: _default_http_call(prov, key, pr, ledger_path=ledger_path))
    notifier = notify_fn or (lambda ev, msg: send_event_alert(ev, msg))
    ledger = load_ledger(ledger_path)
    attempts: List[Dict[str, Any]] = []
    _, cairo_day = today_keys(now)

    for provider in order:
        if provider == "gemini":
            rotated = _pick_rotated_gemini_keys(ledger, now=now)
            if not rotated:
                all_g = get_gemini_api_keys()
                reason = "missing_key" if not all_g else "all_gemini_keys_cooling_down"
                attempts.append({"provider": "gemini", "skipped": True, "reason": reason})
                continue
            gemini_succeeded = False
            for slot_id, g_key in rotated:
                ok, code, text, tokens, hdrs, err_or_model = caller("gemini", g_key, prompt)
                model_used = err_or_model[6:].strip() if (ok and err_or_model.startswith("model=")) else ""
                err_detail = "" if ok else err_or_model
                _record_gemini_key_outcome(ledger_path, slot_id, ok, code, headers=hdrs, now=now)
                all_cooling = (not ok and code == 429 and slot_id == rotated[-1][0])
                rec_code = code if (ok or code != 429 or all_cooling) else 400
                ledger = record_api_call(
                    provider="gemini",
                    ok=ok,
                    status_code=code if (ok or all_cooling or code in (401, 402, 404, 400, 0) or 500 <= code <= 599) else rec_code,
                    tokens=tokens,
                    headers=hdrs,
                    error_detail=err_detail,
                    model=model_used,
                    path=ledger_path,
                    now=now,
                )
                safe_err = sanitize_error_snippet(err_detail, g_key, 120) if not ok else ""
                attempts.append({
                    "provider": "gemini",
                    "keySlot": slot_id,
                    "ok": ok,
                    "statusCode": code,
                    "model": model_used,
                    "error": safe_err,
                })
                if not ok:
                    print(f"API_PROVIDER_FAIL: provider=gemini slot={slot_id} HTTP={code} detail={safe_err}")
                if ok and text is not None:
                    gemini_succeeded = True
                    return "gemini", text, attempts
                if code == 429:
                    # Rotate immediately to next Gemini key in pool
                    continue
                if code not in (401, 402):
                    # Transient 404/400/5xx/0 on one key: try next key only if available
                    continue
            if not gemini_succeeded:
                continue

        env_name = ENV_KEY_MAP.get(provider, "")
        api_key = os.environ.get(env_name, "").strip()
        if not api_key:
            attempts.append({"provider": provider, "skipped": True, "reason": "missing_key"})
            continue

        ps = (ledger.get("providerSummary") or {}).get(provider) or {}
        if ps.get("status") == "invalid_401":
            attempts.append({"provider": provider, "skipped": True, "reason": "invalid_401 (أعد التفعيل بـ /test_keys)"})
            continue
        if ps.get("status") == "exhausted_402":
            day_entry = ((ledger.get("daysCairo") or {}).get(cairo_day) or {}).get(provider) or {}
            if int((day_entry.get("errors") or {}).get("402") or 0) > 0:
                attempts.append({"provider": provider, "skipped": True, "reason": "exhausted_402"})
                continue
        if ps.get("status") == "rate_limited_429" and _is_in_cooldown(ps, now):
            attempts.append({"provider": provider, "skipped": True, "reason": f"cooldown_429 حتى {ps.get('cooldownUntilUtc')}"})
            continue

        ok, code, text, tokens, hdrs, err_or_model = caller(provider, api_key, prompt)
        model_used = err_or_model[6:].strip() if (ok and err_or_model.startswith("model=")) else ""
        err_detail = "" if ok else err_or_model

        ledger = record_api_call(
            provider=provider,
            ok=ok,
            status_code=code,
            tokens=tokens,
            headers=hdrs,
            error_detail=err_detail,
            model=model_used,
            path=ledger_path,
            now=now,
        )
        safe_err = sanitize_error_snippet(err_detail, api_key, 120) if not ok else ""
        attempts.append({
            "provider": provider,
            "ok": ok,
            "statusCode": code,
            "model": model_used,
            "error": safe_err,
        })
        if not ok:
            print(f"API_PROVIDER_FAIL: provider={provider} HTTP={code} detail={safe_err}")
        if ok and text is not None:
            return provider, text, attempts

        if code in (401, 402, 429):
            try:
                notifier(
                    "quota_alert",
                    f"تنبيه مفتاح {env_name}: HTTP {code} ({STATUS_LABEL_AR.get(_status_label_from_code(code, False), code)}) — {safe_err}\nجاري التحويل التلقائي للمزود التالي.",
                )
            except Exception:
                pass

    diag = format_attempts_detail_ar(attempts)
    try:
        notifier(
            "quota_alert",
            f"⚠️ تعذر الحصول على رد من مزودي الذكاء الاصطناعي:\n{diag}",
        )
    except Exception:
        pass
    return None, None, attempts


def ping_all_keys(
    ledger_path: Optional[Path] = None,
    call_fn: Optional[Callable[[str, str, str], Tuple[bool, int, Optional[str], Optional[Dict[str, int]], Dict[str, str], str]]] = None,
) -> Dict[str, Any]:
    """
    Sends an independent lightweight ping to each configured AI provider key and returns
    immediate diagnostic details (statusCode, working model, latency, redacted error snippet).
    """
    caller = call_fn or (lambda prov, key, pr: _default_http_call(prov, key, pr, timeout=15, ledger_path=ledger_path))
    results: List[Dict[str, Any]] = []
    ok_count = 0
    for p in PROVIDERS:
        env_name = ENV_KEY_MAP[p]
        if p == "gemini":
            gkeys = get_gemini_api_keys()
            if len(gkeys) > 1:
                env_name = f"GEMINI_API_KEYS ({len(gkeys)})"
            if not gkeys:
                results.append({
                    "provider": p,
                    "envName": env_name,
                    "configured": False,
                    "ok": False,
                    "statusCode": 0,
                    "model": "",
                    "latencyMs": 0,
                    "error": "المفتاح غير مضبوط",
                    "keyResults": [],
                    "keysSummary": "",
                })
                continue
            key_results: List[Dict[str, Any]] = []
            any_ok = False
            first_ok_entry: Optional[Dict[str, Any]] = None
            first_err_entry: Optional[Dict[str, Any]] = None
            total_ms = 0
            for idx, g_key in enumerate(gkeys, start=1):
                label = f"k{idx}"
                slot_id = _key_slot_id(g_key)
                t0 = time.perf_counter()
                ok_k, code_k, _text_k, tokens_k, hdrs_k, err_or_model_k = caller("gemini", g_key, "Reply with the single word: OK")
                ms_k = int(round((time.perf_counter() - t0) * 1000.0))
                total_ms += ms_k
                model_k = err_or_model_k[6:].strip() if (ok_k and err_or_model_k.startswith("model=")) else ""
                safe_err_k = sanitize_error_snippet(err_or_model_k, g_key, 120) if not ok_k else ""
                _record_gemini_key_outcome(ledger_path, slot_id, ok_k, code_k, headers=hdrs_k)
                kr = {
                    "label": label,
                    "keySlot": slot_id,
                    "ok": ok_k,
                    "statusCode": code_k,
                    "model": model_k,
                    "latencyMs": ms_k,
                    "error": safe_err_k,
                }
                key_results.append(kr)
                if ok_k:
                    any_ok = True
                    if first_ok_entry is None:
                        first_ok_entry = kr
                elif first_err_entry is None:
                    first_err_entry = kr
            summary_entry = first_ok_entry if first_ok_entry is not None else (first_err_entry or key_results[0])
            keys_summary = ", ".join(f"{kr['label']}:{kr['statusCode']}" for kr in key_results)
            record_api_call(
                provider="gemini",
                ok=any_ok,
                status_code=int(summary_entry["statusCode"]),
                tokens=None,
                headers={},
                error_detail="" if any_ok else str(summary_entry["error"] or ""),
                model=str(summary_entry["model"] or ""),
                path=ledger_path,
            )
            if any_ok:
                ok_count += 1
            results.append({
                "provider": "gemini",
                "envName": env_name,
                "configured": True,
                "ok": any_ok,
                "statusCode": int(summary_entry["statusCode"]),
                "model": str(summary_entry["model"] or ""),
                "latencyMs": int(round(total_ms / max(1, len(key_results)))),
                "error": "" if any_ok else str(summary_entry["error"] or ""),
                "keyResults": key_results,
                "keysSummary": keys_summary,
            })
            continue

        api_key = os.environ.get(env_name, "").strip()
        if not api_key:
            results.append({"provider": p, "envName": env_name, "configured": False, "ok": False, "statusCode": 0, "model": "", "latencyMs": 0, "error": "المفتاح غير مضبوط"})
            continue
        t0 = time.perf_counter()
        ok, code, text, tokens, hdrs, err_or_model = caller(p, api_key, "Reply with the single word: OK")
        ms = int(round((time.perf_counter() - t0) * 1000.0))
        model_used = err_or_model[6:].strip() if (ok and err_or_model.startswith("model=")) else ""
        safe_err = sanitize_error_snippet(err_or_model, api_key, 120) if not ok else ""
        record_api_call(
            provider=p,
            ok=ok,
            status_code=code,
            tokens=tokens,
            headers=hdrs,
            error_detail=safe_err,
            model=model_used,
            path=ledger_path,
        )
        if ok:
            ok_count += 1
        results.append({
            "provider": p,
            "envName": env_name,
            "configured": True,
            "ok": ok,
            "statusCode": code,
            "model": model_used,
            "latencyMs": ms,
            "error": safe_err,
        })
    return {"okCount": ok_count, "total": len(PROVIDERS), "results": results}


def format_ping_report_ar(ping_res: Dict[str, Any]) -> str:
    lines = [f"🧪 نتيجة اختبار المفاتيح الحية ({ping_res['okCount']}/{ping_res['total']} شغالة):"]
    for r in ping_res.get("results") or []:
        if not r["configured"]:
            lines.append(f"• {r['envName']}: غير مضبوط في Secrets")
            continue
        keys_sum = str(r.get("keysSummary") or "").strip()
        key_results = r.get("keyResults") or []
        if r["ok"]:
            m = r.get("model") or "auto"
            if keys_sum:
                ok_k = sum(1 for kr in key_results if kr.get("ok"))
                lines.append(f"• {r['envName']}: يعمل ✅ ({ok_k}/{len(key_results)}) | {keys_sum} | موديل: {m} | {r['latencyMs']}ms")
            else:
                lines.append(f"• {r['envName']}: يعمل ✅ | HTTP {r['statusCode']} | موديل: {m} | {r['latencyMs']}ms")
        else:
            code = r.get("statusCode", 0)
            if keys_sum:
                lines.append(f"• {r['envName']}: فشل ❌ | {keys_sum} ({STATUS_LABEL_AR.get(_status_label_from_code(code, False), code)}) | {r.get('error') or 'بدون تفاصيل'}")
            else:
                lines.append(f"• {r['envName']}: فشل ❌ | HTTP {code} ({STATUS_LABEL_AR.get(_status_label_from_code(code, False), code)}) | {r.get('error') or 'بدون تفاصيل'}")
    return "\n".join(lines)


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
        has_key = bool(get_gemini_api_keys()) if p == "gemini" else bool(os.environ.get(env_name, "").strip())
        ps = (ledger.get("providerSummary") or {}).get(p) or {}
        day_c = cairo_bucket.get(p) or _empty_provider_day()
        day_u = utc_bucket.get(p) or _empty_provider_day()
        cached_model = get_cached_working_model(p, ledger=ledger, now=now) or str(ps.get("workingModel") or "")

        if not has_key:
            status = "missing_key"
        elif ps.get("status") == "invalid_401":
            status = "invalid_401"
        elif ps.get("status") == "exhausted_402" and int((day_c.get("errors") or {}).get("402") or 0) > 0:
            status = "exhausted_402"
        elif ps.get("status") == "rate_limited_429" and _is_in_cooldown(ps, now):
            status = "rate_limited_429"
        else:
            status = "available"

        if status == "available":
            available_count += 1

        info: Dict[str, Any] = {
            "envName": env_name,
            "configured": has_key,
            "status": status,
            "statusAr": STATUS_LABEL_AR.get(status, status),
            "workingModel": cached_model,
            "requestsCairo": int(day_c.get("requests") or 0),
            "successesCairo": int(day_c.get("successes") or 0),
            "requestsUtc": int(day_u.get("requests") or 0),
            "tokensCairo": int((day_c.get("tokens") or {}).get("total") or 0),
            "errorsCairo": day_c.get("errors") or {},
            "rateLimitHeaders": day_c.get("rateLimitHeaders") or {},
            "lastErrorCode": ps.get("lastErrorCode"),
            "lastErrorDetail": sanitize_error_snippet(str(ps.get("lastErrorDetail") or ""), limit=120),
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
        f"🔑 حالة مفاتيح AI (القاهرة: {snapshot['cairoDay']} | UTC: {snapshot['utcDay']})",
    ]
    for p in PROVIDERS:
        info = snapshot["providers"][p]
        rem_hdr = info.get("rateLimitHeaders") or {}
        rem_req = rem_hdr.get("x-ratelimit-remaining-requests")
        line = (
            f"• {info['envName']}: {info['statusAr']} | "
            f"طلبات: {info['requestsCairo']} (نجاح {info['successesCairo']})"
        )
        if info.get("workingModel"):
            line += f" | موديل: {info['workingModel']}"
        if info.get("tokensCairo"):
            line += f" | توكنات: {info['tokensCairo']}"
        if rem_req is not None:
            line += f" | متبقي بالحد: {rem_req}"
        if info.get("lastErrorCode") and info.get("lastErrorDetail"):
            line += f" | آخر خطأ HTTP {info['lastErrorCode']}: {info['lastErrorDetail']}"
        rc = info.get("remoteCredits")
        if isinstance(rc, dict) and rc.get("ok"):
            if "remainingCredits" in rc:
                line += f" | رصيد OpenRouter: ${rc['remainingCredits']}"
            elif rc.get("limitRemaining") is not None:
                line += f" | متبقي المفتاح: {rc['limitRemaining']}"
        lines.append(line)
    if snapshot["allExhausted"]:
        lines.append("⚠️ تحذير: لا يوجد أي مفتاح متاح حالياً (استخدم /test_keys لفحص السبب الحقيقي لكل مفتاح).")
    return "\n".join(lines)


def main() -> int:
    if os.environ.get("API_QUOTA_ACTION", "").strip().lower() == "ping":
        print(format_ping_report_ar(ping_all_keys()))
        return 0
    snap = get_quota_snapshot(check_openrouter_api=True)
    print(format_quota_report_ar(snap))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
