"""Zero-edit triple AI reviewer (Gemini 6-key rotation + Groq <-> OpenRouter cross-check).

ChessLab v6.0 (rev 600):
- ZERO self-modification authority: AI NEVER edits files, tunes params, opens PRs, or merges.
- Reads ALL 6 Gemini keys from `GEMINI_API_KEYS` (comma/newline/JSON array) + `GEMINI_API_KEY`
  + `GEMINI_API_KEY_1..6`, rotates cleanly with 429 cooldown, discovers live working text models.
- Reads `GROQ_API_KEY` (Cloudflare-safe User-Agent) & `OPENROUTER_API_KEY` (free fallback rotation).
- Groq & OpenRouter perform operational review + mutual cross-check.
- Gemini reviews the full match vs deterministic `oracle_verifier` and arbitrates any disagreement.
- Strict evidence-first validator rejects any defect claim without ply/fen/field+actual evidence.
- Zero secret leakage anywhere.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from .storage import CONSTITUTION_PATH, redact_secrets, utc_now_iso

_EXCLUDED_GEMINI_MODEL_PARTS = ("image", "tts", "embedding", "whisper", "imagen", "veo", "aqa")
_VALID_SEVERITIES = ("blocker", "significant", "minor")


def load_gemini_keys() -> List[str]:
    """Load all unique Gemini API keys from GEMINI_API_KEYS, GEMINI_API_KEY, and GEMINI_API_KEY_1..6."""
    raw_items: List[str] = []
    multi = os.environ.get("GEMINI_API_KEYS", "").strip()
    if multi:
        if multi.startswith("["):
            try:
                parsed = json.loads(multi)
                if isinstance(parsed, list):
                    raw_items.extend(str(x) for x in parsed)
            except Exception:
                raw_items.extend(re.split(r"[\s,;]+", multi))
        else:
            raw_items.extend(re.split(r"[\s,;]+", multi))

    single = os.environ.get("GEMINI_API_KEY", "").strip()
    if single:
        raw_items.append(single)

    for idx in range(1, 10):
        k = os.environ.get(f"GEMINI_API_KEY_{idx}", "").strip()
        if k:
            raw_items.append(k)

    seen = set()
    keys: List[str] = []
    for item in raw_items:
        clean = item.strip().strip('"').strip("'")
        if len(clean) >= 12 and clean not in seen:
            seen.add(clean)
            keys.append(clean)
    return keys


def _http_json(
    url: str,
    headers: Dict[str, str],
    payload: Optional[Dict[str, Any]] = None,
    timeout_sec: int = 25,
) -> Tuple[Optional[int], Optional[Dict[str, Any]], str, Dict[str, str]]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers=headers,
        method="POST" if data is not None else "GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            parsed = json.loads(raw) if raw.strip() else {}
            return resp.status, parsed, "", resp_headers
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        resp_headers = {k.lower(): v for k, v in (exc.headers.items() if exc.headers else [])}
        return exc.code, None, redact_secrets(body[:160]), resp_headers
    except Exception as exc:
        return None, None, redact_secrets(str(exc)[:160]), {}


def _extract_json_block(text: str) -> Optional[Dict[str, Any]]:
    raw = (text or "").strip()
    if not raw:
        return None
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.IGNORECASE)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except Exception:
        pass
    m = re.search(r"\{[\s\S]*\}", raw)
    if not m:
        return None
    try:
        obj = json.loads(m.group(0))
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def validate_ai_defects(
    raw_defects: Any,
    game_id: str,
    valid_plies: set[int],
) -> Tuple[List[Dict[str, Any]], int]:
    """Strict schema & evidence-first validator. Rejects hallucinated or ungrounded claims."""
    if not isinstance(raw_defects, list):
        return [], 0
    accepted: List[Dict[str, Any]] = []
    rejected = 0
    for item in raw_defects:
        if not isinstance(item, dict):
            rejected += 1
            continue
        sev = str(item.get("severity") or "").strip().lower()
        fp = str(item.get("fingerprint") or "").strip()
        cat = str(item.get("category") or "ai_review").strip()
        ev = item.get("evidence")
        hyp = str(item.get("rootCauseHypothesis") or "").strip()
        if sev not in _VALID_SEVERITIES or not fp or not hyp or not isinstance(ev, dict):
            rejected += 1
            continue
        has_field_actual = bool(ev.get("field")) and ("actual" in ev)
        has_fen = bool(str(ev.get("fen") or "").strip())
        ply_val = ev.get("ply")
        has_valid_ply = False
        if isinstance(ply_val, int):
            has_valid_ply = (not valid_plies) or (ply_val in valid_plies)
        elif isinstance(ply_val, str) and ply_val.isdigit():
            has_valid_ply = (not valid_plies) or (int(ply_val) in valid_plies)
            if has_valid_ply:
                ev["ply"] = int(ply_val)

        if not (has_valid_ply or has_fen or has_field_actual):
            rejected += 1
            continue
        if ply_val is not None and not has_valid_ply:
            rejected += 1
            continue

        ev["gameId"] = game_id
        affected = item.get("affectedFiles")
        if not isinstance(affected, list) or not affected:
            affected = ["scripts/analyze_pgn.py"]
        accepted.append({
            "fingerprint": fp[:120],
            "severity": sev,
            "category": cat[:64],
            "affectedFiles": [str(p)[:120] for p in affected[:6]],
            "evidence": ev,
            "rootCauseHypothesis": redact_secrets(hyp)[:400],
        })
    return accepted, rejected


def _discover_gemini_models(api_key: str, fallback: List[str], timeout_sec: int) -> List[str]:
    url = f"https://generativelanguage.googleapis.com/v1beta/models?key={api_key}"
    status, data, _, _ = _http_json(url, {"User-Agent": "ChessLab/6.0"}, timeout_sec=min(12, timeout_sec))
    if status != 200 or not isinstance(data, dict):
        return list(fallback)
    usable: List[str] = []
    for row in data.get("models") or []:
        if not isinstance(row, dict):
            continue
        methods = row.get("supportedGenerationMethods") or []
        if "generateContent" not in methods:
            continue
        name = str(row.get("name") or "").replace("models/", "")
        low = name.lower()
        if not low.startswith("gemini-"):
            continue
        if any(bad in low for bad in _EXCLUDED_GEMINI_MODEL_PARTS):
            continue
        usable.append(name)
    # Rank preferred models first
    ranked: List[str] = []
    for pref in fallback:
        if pref in usable and pref not in ranked:
            ranked.append(pref)
    for m in usable:
        if m not in ranked:
            ranked.append(m)
    return ranked[:6] if ranked else list(fallback)


def _call_gemini(
    prompt: str,
    config: Dict[str, Any],
    cooldowns: Dict[str, float],
) -> Tuple[Optional[str], Dict[str, Any]]:
    ai_cfg = config.get("ai") or {}
    timeout = int(ai_cfg.get("httpTimeoutSec") or 25)
    fallback = list(ai_cfg.get("geminiModelsFallback") or ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"])
    cooldown_sec = int(ai_cfg.get("keyCooldownSec") or 900)
    keys = load_gemini_keys()

    health: Dict[str, Any] = {
        "configuredCount": len(keys),
        "okCount": 0,
        "keys": [],
        "quotaSource": "تتبع محلي — لا يعرض API رصيداً مباشراً",
        "lastCheckedUtc": utc_now_iso(),
    }
    if not keys:
        return None, health

    now = time.time()
    discovered_models: Optional[List[str]] = None
    best_text: Optional[str] = None

    for idx, key in enumerate(keys, start=1):
        kid = f"k{idx}"
        if cooldowns.get(kid, 0.0) > now:
            health["keys"].append({"id": kid, "httpStatus": 429, "status": "cooldown"})
            continue
        if discovered_models is None:
            discovered_models = _discover_gemini_models(key, fallback, timeout)

        key_ok = False
        last_status: Optional[int] = None
        last_err = ""
        used_model = None
        for model in discovered_models:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={key}"
            body = {
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1200},
            }
            status, data, err, _ = _http_json(
                url,
                {"Content-Type": "application/json", "User-Agent": "ChessLab/6.0"},
                payload=body,
                timeout_sec=timeout,
            )
            last_status = status
            last_err = err
            if status == 200 and isinstance(data, dict):
                candidates = data.get("candidates") or []
                parts = (((candidates[0] if candidates else {}).get("content") or {}).get("parts")) or []
                text = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
                if text:
                    key_ok = True
                    used_model = model
                    if best_text is None:
                        best_text = text
                    break
            if status == 429:
                cooldowns[kid] = now + cooldown_sec
                break
            if status == 404:
                continue
            break

        if key_ok:
            health["okCount"] += 1
            health["keys"].append({"id": kid, "httpStatus": 200, "model": used_model, "status": "ok"})
            break
        health["keys"].append({
            "id": kid,
            "httpStatus": last_status,
            "status": "error",
            "reason": last_err[:100],
        })

    if best_text is None:
        health["unavailableReason"] = classify_unavailable_reason(health, is_gemini=True)
    return best_text, health


def classify_unavailable_reason(health: Dict[str, Any], is_gemini: bool = False) -> str:
    """Return a short, secret-free failure code explaining why a provider returned UNAVAILABLE."""
    if is_gemini:
        cfg_cnt = int(health.get("configuredCount") or 0)
        if cfg_cnt == 0:
            return "no_key"
        keys = health.get("keys") or []
        if not keys:
            return "skipped"
        if all(str(k.get("status") or "") == "cooldown" for k in keys):
            return "cooldown_429"
        statuses = [k.get("httpStatus") for k in keys if k.get("httpStatus") is not None]
        reasons_low = " ".join(str(k.get("reason") or "").lower() for k in keys)
        if 429 in statuses:
            return "429"
        if 401 in statuses:
            return "401"
        if 403 in statuses:
            return "403"
        if 404 in statuses:
            return "404"
        if "timeout" in reasons_low or "timed out" in reasons_low:
            return "timeout"
        if statuses:
            return f"http_{statuses[-1]}"
        return "net_err"

    if not bool(health.get("configured")):
        return "no_key"
    st = health.get("httpStatus")
    err_low = str(health.get("errorSnippet") or "").lower()
    if st in (401, 403, 404, 413, 429):
        return str(st)
    if "timeout" in err_low or "timed out" in err_low:
        return "timeout"
    if isinstance(st, int) and st > 0:
        return f"http_{st}"
    return "net_err"


def _is_request_too_large(status: Optional[int], err_text: str) -> bool:
    if status == 413:
        return True
    if status not in (400, 429):
        return False
    low = (err_text or "").lower()
    markers = (
        "request too large",
        "too large",
        "tokens per minute",
        "token limit",
        "context_length",
        "maximum context",
        "reduce your message",
        "rate_limit_exceeded",
    )
    return any(m in low for m in markers)


def _shrink_prompt(prompt: str, max_chars: int) -> str:
    if len(prompt) <= max_chars:
        return prompt
    marker = "\nDATA:\n"
    if marker in prompt:
        head, tail = prompt.split(marker, 1)
        budget = max(240, max_chars - len(head) - len(marker) - 32)
        return f"{head}{marker}{tail[:budget]}...(truncated)"
    return prompt[: max(240, max_chars - 16)] + "...(truncated)"


def _call_groq(prompt: str, config: Dict[str, Any]) -> Tuple[Optional[str], Dict[str, Any]]:
    api_key = os.environ.get("GROQ_API_KEY", "").strip()
    if not api_key:
        return None, {
            "configured": False,
            "httpStatus": None,
            "model": None,
            "remainingRequests": None,
            "remainingTokens": None,
            "quotaSource": "لم يُضبط المفتاح",
            "lastCheckedUtc": utc_now_iso(),
        }
    ai_cfg = config.get("ai") or {}
    timeout = int(ai_cfg.get("httpTimeoutSec") or 25)
    ua = str(ai_cfg.get("groqUserAgent") or "Mozilla/5.0 ChessLab/6.0")
    models = list(ai_cfg.get("groqModelsFallback") or ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"])
    max_prompt_chars = int(ai_cfg.get("groqMaxPromptChars") or 2400)
    compact_retry_chars = int(ai_cfg.get("groqCompactRetryChars") or 1200)

    base_prompt = _shrink_prompt(prompt, max_prompt_chars)
    last_status = None
    last_err_text = ""
    last_headers: Dict[str, str] = {}
    last_model = models[0]
    for model in models:
        last_model = model
        attempts = [(base_prompt, 700)]
        if len(base_prompt) > compact_retry_chars:
            attempts.append((_shrink_prompt(base_prompt, compact_retry_chars), 450))
        for attempt_idx, (candidate_prompt, max_tok) in enumerate(attempts):
            status, data, err_text, hdrs = _http_json(
                "https://api.groq.com/openai/v1/chat/completions",
                {
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                    "User-Agent": ua,
                },
                payload={
                    "model": model,
                    "messages": [{"role": "user", "content": candidate_prompt}],
                    "temperature": 0.1,
                    "max_tokens": max_tok,
                },
                timeout_sec=timeout,
            )
            last_status = status
            last_err_text = err_text
            last_headers = hdrs
            if status == 200 and isinstance(data, dict):
                choices = data.get("choices") or []
                msg = ((choices[0] if choices else {}).get("message") or {}).get("content")
                if msg:
                    rem_req = hdrs.get("x-ratelimit-remaining-requests")
                    rem_tok = hdrs.get("x-ratelimit-remaining-tokens")
                    return str(msg).strip(), {
                        "configured": True,
                        "httpStatus": 200,
                        "model": model,
                        "remainingRequests": rem_req,
                        "remainingTokens": rem_tok,
                        "quotaSource": "ترويسات API المباشرة" if (rem_req or rem_tok) else "تتبع محلي — لم تُرجع الترويسات رصيداً",
                        "lastCheckedUtc": utc_now_iso(),
                    }
            if _is_request_too_large(status, err_text) and attempt_idx + 1 < len(attempts):
                continue
            if status in (404, 413, 429):
                break
            err_health = {
                "configured": True,
                "httpStatus": last_status,
                "model": last_model,
                "remainingRequests": last_headers.get("x-ratelimit-remaining-requests"),
                "remainingTokens": last_headers.get("x-ratelimit-remaining-tokens"),
                "quotaSource": "ترويسات API المباشرة" if last_headers.get("x-ratelimit-remaining-requests") else "تتبع محلي",
                "errorSnippet": redact_secrets(last_err_text)[:100],
                "lastCheckedUtc": utc_now_iso(),
            }
            err_health["unavailableReason"] = classify_unavailable_reason(err_health, is_gemini=False)
            return None, err_health

    fail_health = {
        "configured": True,
        "httpStatus": last_status,
        "model": last_model,
        "remainingRequests": last_headers.get("x-ratelimit-remaining-requests"),
        "remainingTokens": last_headers.get("x-ratelimit-remaining-tokens"),
        "quotaSource": "ترويسات API المباشرة" if last_headers.get("x-ratelimit-remaining-requests") else "تتبع محلي",
        "errorSnippet": redact_secrets(last_err_text)[:100],
        "lastCheckedUtc": utc_now_iso(),
    }
    fail_health["unavailableReason"] = classify_unavailable_reason(fail_health, is_gemini=False)
    return None, fail_health


def _call_openrouter(prompt: str, config: Dict[str, Any]) -> Tuple[Optional[str], Dict[str, Any]]:
    api_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not api_key:
        return None, {
            "configured": False,
            "httpStatus": None,
            "model": None,
            "creditsRemaining": None,
            "quotaSource": "لم يُضبط المفتاح",
            "lastCheckedUtc": utc_now_iso(),
        }
    ai_cfg = config.get("ai") or {}
    timeout = int(ai_cfg.get("httpTimeoutSec") or 25)
    models = list(
        ai_cfg.get("openrouterModelsFallback")
        or ["meta-llama/llama-3.3-70b-instruct:free", "qwen/qwen3-8b:free", "google/gemma-3-27b-it:free"]
    )
    last_status = None
    last_err_text = ""
    last_model = models[0]
    for model in models:
        last_model = model
        status, data, err_text, _ = _http_json(
            "https://openrouter.ai/api/v1/chat/completions",
            {
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "User-Agent": "ChessLab/6.0",
            },
            payload={
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.1,
                "max_tokens": 900,
            },
            timeout_sec=timeout,
        )
        last_status = status
        last_err_text = err_text
        if status == 200 and isinstance(data, dict):
            choices = data.get("choices") or []
            msg = ((choices[0] if choices else {}).get("message") or {}).get("content")
            if msg:
                return str(msg).strip(), {
                    "configured": True,
                    "httpStatus": 200,
                    "model": model,
                    "creditsRemaining": None,
                    "quotaSource": "تتبع محلي (يُقاس الرصيد في فحص المفاتيح)",
                    "lastCheckedUtc": utc_now_iso(),
                }
        if status in (404, 429):
            continue
        break

    fail_health = {
        "configured": True,
        "httpStatus": last_status,
        "model": last_model,
        "creditsRemaining": None,
        "quotaSource": "تتبع محلي",
        "errorSnippet": redact_secrets(last_err_text)[:100],
        "lastCheckedUtc": utc_now_iso(),
    }
    fail_health["unavailableReason"] = classify_unavailable_reason(fail_health, is_gemini=False)
    return None, fail_health


def _build_compact_evidence_packet(
    game_meta: Dict[str, Any],
    analyzer_result: Optional[Dict[str, Any]],
    oracle_result: Dict[str, Any],
    deterministic_defects: List[Dict[str, Any]],
    games_since_prompt: Dict[str, Any],
    max_moves: int = 20,
    max_defects: int = 12,
    include_reason: bool = True,
) -> str:
    sample_moves = []
    for m in (analyzer_result or {}).get("moves", [])[:max_moves]:
        row: Dict[str, Any] = {
            "ply": m.get("ply"),
            "san": m.get("san"),
            "cls": m.get("classification"),
            "winLoss": m.get("winLoss"),
            "cpLoss": m.get("evalDiffCp"),
            "mateEvent": m.get("mateEvent"),
        }
        if include_reason:
            row["reasonAr"] = str(m.get("classificationReasonAr") or "")[:120]
        sample_moves.append(row)
    packet = {
        "game": {
            "id": game_meta.get("id"),
            "source": game_meta.get("source"),
            "rating": game_meta.get("rating"),
            "timeControl": game_meta.get("timeControl"),
            "category": game_meta.get("category"),
        },
        "analyzerSummary": {
            "plies": (analyzer_result or {}).get("plies"),
            "whiteCaps": (analyzer_result or {}).get("whiteCaps"),
            "blackCaps": (analyzer_result or {}).get("blackCaps"),
            "whiteAcpl": (analyzer_result or {}).get("whiteAcpl"),
            "blackAcpl": (analyzer_result or {}).get("blackAcpl"),
            "sampleMoves": sample_moves,
        },
        "oracle": {
            "oracleRan": oracle_result.get("oracleRan"),
            "metrics": oracle_result.get("metrics"),
            "sampleMoves": (oracle_result.get("moves") or [])[:max_moves],
        },
        "deterministicDefects": deterministic_defects[:max_defects],
        "gamesSinceLastPrompt": games_since_prompt,
    }
    return json.dumps(packet, ensure_ascii=False)


def run_triple_review(
    game_meta: Dict[str, Any],
    analyzer_result: Optional[Dict[str, Any]],
    oracle_result: Dict[str, Any],
    deterministic_defects: List[Dict[str, Any]],
    games_since_prompt: Dict[str, Any],
    config: Dict[str, Any],
    cooldowns: Optional[Dict[str, float]] = None,
) -> Dict[str, Any]:
    """Run zero-edit triple review: Groq & OpenRouter cross-check + Gemini arbiter."""
    cd = cooldowns if cooldowns is not None else {}
    constitution = ""
    if CONSTITUTION_PATH.is_file():
        constitution = CONSTITUTION_PATH.read_text(encoding="utf-8")[:3500]

    packet_str = _build_compact_evidence_packet(
        game_meta, analyzer_result, oracle_result, deterministic_defects, games_since_prompt
    )
    ops_packet_str = _build_compact_evidence_packet(
        game_meta,
        analyzer_result,
        oracle_result,
        deterministic_defects,
        games_since_prompt,
        max_moves=6,
        max_defects=5,
        include_reason=False,
    )
    if len(ops_packet_str) > 2000:
        ops_packet_str = _build_compact_evidence_packet(
            game_meta,
            analyzer_result,
            oracle_result,
            deterministic_defects,
            games_since_prompt,
            max_moves=3,
            max_defects=3,
            include_reason=False,
        )
    valid_plies = {
        int(m["ply"]) for m in (analyzer_result or {}).get("moves", []) if isinstance(m.get("ply"), int)
    } | {
        int(m["ply"]) for m in (oracle_result.get("moves") or []) if isinstance(m.get("ply"), int)
    }

    # 1. Groq & OpenRouter operational review (capped payload to avoid Groq 413/429 TPM overflow)
    ops_prompt = (
        "أنت مراجع تشغيلي لمختبر شطرنج ChessLab v6.0 (بلا أي صلاحية تعديل). "
        "راجع البيانات الخام فقط وأعد JSON فقط بالصيغة: "
        '{"verdict":"OK|WARN","summary":"جملة عربية واحدة","defects":[]}.\n'
        "يُمنع اختراع أي رقم أو ادعاء بلا evidence تحتوي field وactual.\n"
        f"DATA:\n{ops_packet_str}"
    )
    groq_raw, groq_health = _call_groq(ops_prompt, config)
    openrouter_raw, or_health = _call_openrouter(ops_prompt, config)

    # 2. Mutual cross-check when both responded
    cross_conflict = False
    if groq_raw and openrouter_raw:
        xc_groq_prompt = (
            "راجع تقرير OpenRouter التالي مقابل البيانات الخام وأعد JSON فقط: "
            '{"agrees":true|false,"conflictNote":"مختصر"}.\n'
            f"REPORT:\n{openrouter_raw[:600]}\nDATA:\n{ops_packet_str[:1600]}"
        )
        xc_or_prompt = (
            "راجع تقرير Groq التالي مقابل البيانات الخام وأعد JSON فقط: "
            '{"agrees":true|false,"conflictNote":"مختصر"}.\n'
            f"REPORT:\n{groq_raw[:600]}\nDATA:\n{ops_packet_str[:1600]}"
        )
        xc_g_raw, _ = _call_groq(xc_groq_prompt, config)
        xc_o_raw, _ = _call_openrouter(xc_or_prompt, config)
        xc_g = _extract_json_block(xc_g_raw or "") or {}
        xc_o = _extract_json_block(xc_o_raw or "") or {}
        if xc_g.get("agrees") is False or xc_o.get("agrees") is False:
            cross_conflict = True

    groq_obj = _extract_json_block(groq_raw or "") or {}
    or_obj = _extract_json_block(openrouter_raw or "") or {}

    # 3. Gemini full review & arbitration
    gemini_prompt = (
        f"{constitution}\n\n"
        "أعد JSON فقط بدون أي نص خارج JSON بالصيغة:\n"
        '{"verdict":"PASS|ESCALATE","summary":"ملخص عربي موجز","resolveConflict":"",'
        '"defects":[{"fingerprint":"","severity":"blocker|significant|minor","category":"",'
        '"affectedFiles":["scripts/analyze_pgn.py"],"evidence":{"ply":1,"fen":"","field":"","actual":"","expected":""},'
        '"rootCauseHypothesis":""}]}\n'
        f"GROQ_REVIEW: {json.dumps(groq_obj, ensure_ascii=False)[:600]}\n"
        f"OPENROUTER_REVIEW: {json.dumps(or_obj, ensure_ascii=False)[:600]}\n"
        f"CROSS_CONFLICT: {cross_conflict}\n"
        f"DATA:\n{packet_str}"
    )
    gemini_raw, gemini_health = _call_gemini(gemini_prompt, config, cd)
    gemini_obj = _extract_json_block(gemini_raw or "") or {}

    ai_defects: List[Dict[str, Any]] = []
    rejected_count = 0
    for src_obj in (gemini_obj, groq_obj, or_obj):
        acc, rej = validate_ai_defects(src_obj.get("defects"), str(game_meta.get("id")), valid_plies)
        ai_defects.extend(acc)
        rejected_count += rej

    def _verdict_label(parsed_obj: Dict[str, Any], raw_text: Optional[str], health_obj: Dict[str, Any], ok_fallback: str, is_gem: bool = False) -> str:
        if parsed_obj.get("verdict"):
            return str(parsed_obj.get("verdict"))
        if raw_text:
            return ok_fallback if parsed_obj else "UNAVAILABLE(parse_err)"
        reason = str(health_obj.get("unavailableReason") or classify_unavailable_reason(health_obj, is_gemini=is_gem))
        return f"UNAVAILABLE({reason})"

    return {
        "geminiVerdict": _verdict_label(gemini_obj, gemini_raw, gemini_health, "PASS", is_gem=True),
        "groqVerdict": _verdict_label(groq_obj, groq_raw, groq_health, "OK", is_gem=False),
        "openrouterVerdict": _verdict_label(or_obj, openrouter_raw, or_health, "OK", is_gem=False),
        "crossConflict": cross_conflict,
        "geminiSummary": redact_secrets(str(gemini_obj.get("summary") or ""))[:300],
        "aiDefects": ai_defects,
        "rejectedUnverifiedClaims": rejected_count,
        "apiHealthPatch": {
            "gemini": gemini_health,
            "groq": groq_health,
            "openrouter": or_health,
        },
    }
