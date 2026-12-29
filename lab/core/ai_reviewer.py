"""Zero-edit triple AI reviewer & advisory router.

ChessLab v6.0 (rev 600):
- ZERO self-modification authority: AI NEVER edits files, tunes params, opens PRs, or merges.
- Unified priority across ALL tasks:
  1. Gemini FIRST (all unique keys from GEMINI_API_KEYS + GEMINI_API_KEY + GEMINI_API_KEY_1..9,
     comma/newline/JSON array supported, trimmed, per-key cooldown on 429/transient errors,
     x-goog-api-key header + v1beta/v1 endpoint fallback, per-key live model discovery cached).
  2. Groq FALLBACK ONLY when all Gemini keys fail or are exhausted (live /openai/v1/models
     discovery cached, automatic fallback across ranked models on 404, redacted error snippets).
  3. OpenRouter FINAL FALLBACK (multi-key support via OPENROUTER_API_KEYS + OPENROUTER_API_KEY,
     auto-restricts to :free / zero-cost models when measured balance <= 0, cached model discovery).
- Exports `call_advisory_ai` for prompt_builder advisory roles (`oracle_trial`, `root_cause_plan`).
- Performs Arabic semantic consistency checks (`arabic_semantic_audit`) without inventing numbers.
- Strict evidence-first validator rejects any defect claim without ply/fen/field+actual evidence.
- Zero secret leakage anywhere (including AIza... and AQ.... keys).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .oracle_verifier import is_canonical_expected
from .storage import CONSTITUTION_PATH, redact_secrets, utc_now_iso

_EXCLUDED_GEMINI_MODEL_PARTS = (
    "image", "tts", "embedding", "whisper", "imagen", "veo", "aqa",
    "robotics", "computer-use", "deep-research", "learnlm", "gemma",
    "thinking", "audio", "live", "native-audio", "exp",
)
_EXCLUDED_GROQ_MODEL_PARTS = (
    "whisper", "tts", "guard", "playai", "prompt-guard", "distil-whisper",
    "orpheus", "embed", "rerank", "moderation", "safeguard", "compound",
)
_EXCLUDED_OPENROUTER_MODEL_PARTS = (
    "embed", "whisper", "tts", "image", "dall-e", "sora", "veo",
    "moderation", "guard", "audio", "speech", "flux",
)
_ALLOWED_AI_SEVERITIES = ("minor",)
_FORBIDDEN_AI_CATEGORIES = frozenset({
    "classification_mismatch",
    "tactical_mate_error",
    "logic_error",
    "pgn_invalid",
})
_ALLOWED_AI_TEXT_FIELDS = frozenset({
    "reasonAr",
    "explanationAr",
    "classificationReasonAr",
    "analyzerReasonAr",
})
_ALLOWED_AI_NUMERIC_KEYS = frozenset({
    "numericValue",
    "winLoss",
    "analyzerWinLoss",
    "oracleWinLoss",
    "cpLoss",
    "analyzerCpLoss",
    "evalDiffCp",
    "cpLossCapped",
    "oracleCpLossCapped",
    "evalBefore",
    "evalAfter",
    "analyzerEvalBefore",
    "analyzerEvalAfter",
    "oracleEvalBefore",
    "oracleEvalAfter",
    "bestMate",
    "mateIn",
    "analyzerMateIn",
    "oracleMateIn",
})
_LOCAL_QUOTA_LABEL = "(تتبع محلي — لا يعرض API رصيداً مباشراً)"

_MODEL_CACHE: Dict[str, Tuple[float, Any]] = {}
_MODEL_COOLDOWNS: Dict[str, float] = {}


def reset_model_cache() -> None:
    """Clear in-memory model, cooldown & credits cache (used at start of fresh check runs/tests)."""
    _MODEL_CACHE.clear()
    _MODEL_COOLDOWNS.clear()


def _cache_get(key: str, now: float) -> Optional[Any]:
    entry = _MODEL_CACHE.get(key)
    if entry and entry[0] > now:
        return entry[1]
    return None


def _cache_set(key: str, value: Any, ttl_sec: int, now: float) -> None:
    _MODEL_CACHE[key] = (now + max(60, int(ttl_sec)), value)


def _key_fingerprint(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]


def _parse_multi_keys(env_names: Tuple[str, ...], numbered_prefix: Optional[str] = None, max_num: int = 12) -> List[str]:
    raw_items: List[str] = []
    for name in env_names:
        val = os.environ.get(name, "").strip()
        if not val:
            continue
        if val.startswith("["):
            try:
                parsed = json.loads(val)
                if isinstance(parsed, list):
                    raw_items.extend(str(x) for x in parsed)
                    continue
            except Exception:
                pass
        raw_items.extend(re.split(r"[\r\n,;]+", val))

    if numbered_prefix:
        for idx in range(1, max_num + 1):
            k = os.environ.get(f"{numbered_prefix}{idx}", "").strip()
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


def load_gemini_keys() -> List[str]:
    """Load all unique Gemini API keys (supports 7+ keys via GEMINI_API_KEYS, GEMINI_API_KEY, GEMINI_API_KEY_1..12)."""
    return _parse_multi_keys(("GEMINI_API_KEYS", "GEMINI_API_KEY"), numbered_prefix="GEMINI_API_KEY_", max_num=12)


def diagnose_gemini_key_slots() -> Dict[str, Any]:
    """Secret-free explanation of Gemini key parsing (explains e.g. 6 vs 7 counts without printing keys)."""
    raw_items: List[str] = []
    present_slots: List[str] = []
    for name in ("GEMINI_API_KEYS", "GEMINI_API_KEY"):
        val = os.environ.get(name, "").strip()
        if not val:
            continue
        present_slots.append(name)
        if val.startswith("["):
            try:
                parsed = json.loads(val)
                if isinstance(parsed, list):
                    raw_items.extend(str(x) for x in parsed)
                    continue
            except Exception:
                pass
        raw_items.extend(re.split(r"[\r\n,;]+", val))
    for idx in range(1, 13):
        slot = f"GEMINI_API_KEY_{idx}"
        k = os.environ.get(slot, "").strip()
        if k:
            present_slots.append(slot)
            raw_items.append(k)
    seen = set()
    dups = 0
    too_short = 0
    for item in raw_items:
        clean = item.strip().strip('"').strip("'")
        if not clean:
            continue
        if len(clean) < 12:
            too_short += 1
            continue
        if clean in seen:
            dups += 1
        else:
            seen.add(clean)
    return {
        "presentSlots": present_slots,
        "rawCount": len([x for x in raw_items if x.strip()]),
        "uniqueCount": len(seen),
        "skippedDuplicates": dups,
        "skippedShort": too_short,
    }


def load_openrouter_keys() -> List[str]:
    """Load all unique OpenRouter API keys (OPENROUTER_API_KEYS + OPENROUTER_API_KEY)."""
    return _parse_multi_keys(("OPENROUTER_API_KEYS", "OPENROUTER_API_KEY"), max_num=0)


def _extract_api_error_snippet(raw_body: str) -> str:
    text = (raw_body or "").strip()
    if not text:
        return ""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                msg = str(err.get("message") or err.get("status") or err.get("code") or "")
                if msg:
                    return redact_secrets(msg)[:180]
            elif isinstance(err, str):
                return redact_secrets(err)[:180]
            if parsed.get("message"):
                return redact_secrets(str(parsed["message"]))[:180]
    except Exception:
        pass
    return redact_secrets(re.sub(r"\s+", " ", text))[:180]


def format_status_label_ar(status: Optional[int], reason: str = "", in_cooldown: bool = False) -> str:
    """Clear Arabic label distinguishing key error classes."""
    if in_cooldown:
        return "تخطٍ بسبب التهدئة"
    low = (reason or "").lower()
    if "timeout" in low or "timed out" in low:
        return "مهلة منتهية"
    if status == 401:
        return "401 مفتاح غير صالح"
    if status == 403:
        return "403 صلاحية مرفوضة"
    if status == 404:
        return "404 نموذج أو مسار غير متاح"
    if status == 429:
        return "429 تجاوز الحصة"
    if status == 503:
        return "503 ضغط مؤقت على النموذج"
    if status is None:
        return "خطأ شبكة"
    return f"HTTP {status}"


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
        return exc.code, None, _extract_api_error_snippet(body), resp_headers
    except Exception as exc:
        return None, None, redact_secrets(str(exc)[:180]), {}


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


def _lab_version_label(config: Optional[Dict[str, Any]] = None) -> str:
    """Return dynamic ChessLab version label (e.g. 'v7.0') read from config / lab/config.json."""
    ver = ""
    if isinstance(config, dict):
        ver = str(config.get("schemaVersion") or "").strip()
    if not ver:
        cfg_path = Path(__file__).resolve().parents[1] / "config.json"
        if cfg_path.is_file():
            try:
                loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
                ver = str(loaded.get("schemaVersion") or "").strip()
            except Exception:
                ver = ""
    if not ver:
        ver = "7.0"
    return ver if ver.startswith("v") else f"v{ver}"


_ARABIC_PCT_VAL_RE = re.compile(r"(\d+(?:\.\d+)?)\s*%")
_ARABIC_CP_VAL_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:cp|سنتي\s*بون|سنتيبون)", re.IGNORECASE)


def _arabic_numbers_match_evidence(ev: Dict[str, Any]) -> bool:
    """Return True when every `%` and `cp` number in `ev['actual']` literally matches JSON numeric evidence.

    Blocks repeat false-positive minor `arabic_note` / `arabic_semantic_note` defects
    (e.g. D-A595D156, D-44C76F10, D-A1C245A3, D-CD2DD5AD).
    """
    actual_text = str(ev.get("actual") or "").strip()
    if not actual_text:
        return False

    pct_vals = [float(x) for x in _ARABIC_PCT_VAL_RE.findall(actual_text)]
    cp_vals = [float(x) for x in _ARABIC_CP_VAL_RE.findall(actual_text)]
    if not pct_vals and not cp_vals:
        return False

    num_field = str(ev.get("numericField") or "").strip().lower()
    nv_raw = ev.get("numericValue")
    nv: Optional[float] = (
        float(nv_raw)
        if isinstance(nv_raw, (int, float)) and not isinstance(nv_raw, bool) and math.isfinite(float(nv_raw))
        else None
    )

    pct_pool: List[float] = []
    for k in ("winLoss", "analyzerWinLoss", "oracleWinLoss"):
        val = ev.get(k)
        if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val)):
            fv = abs(float(val))
            pct_pool.append(fv)
            if k == "oracleWinLoss" and fv <= 1.0:
                pct_pool.append(fv * 100.0)
    if nv is not None:
        anv = abs(nv)
        if "win" in num_field or "pct" in num_field or "acc" in num_field or (pct_vals and not cp_vals):
            pct_pool.append(anv)
            if 0.0 < anv <= 1.0:
                pct_pool.append(anv * 100.0)

    cp_pool: List[float] = []
    for k in ("cpLoss", "analyzerCpLoss", "oracleCpLossCapped", "evalDiffCp"):
        val = ev.get(k)
        if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val)):
            cp_pool.append(abs(float(val)))
    if nv is not None:
        anv = abs(nv)
        if "cp" in num_field or "eval" in num_field or "diff" in num_field or (cp_vals and not pct_vals):
            cp_pool.append(anv)

    if pct_vals:
        if not pct_pool:
            return False
        if not all(any(abs(pv - ref) <= 0.15 for ref in pct_pool) for pv in pct_vals):
            return False
    if cp_vals:
        if not cp_pool:
            return False
        if not all(any(abs(cv - ref) <= 1.0 for ref in cp_pool) for cv in cp_vals):
            return False
    return True


def validate_ai_defects(
    raw_defects: Any,
    game_id: str,
    valid_plies: set[int],
) -> Tuple[List[Dict[str, Any]], int]:
    """Strict read-only semantic validator.

    AI NEVER creates `blocker`, `significant`, `classification_mismatch`, `tactical_mate_error`,
    or `logic_error` defects. Only `minor` textual contradictions in `reasonAr` tied to a real
    numeric JSON field (with canonical `expected` if provided) are accepted.
    """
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
        cat = str(item.get("category") or "arabic_semantic_note").strip()
        ev = item.get("evidence")
        hyp = str(item.get("rootCauseHypothesis") or "").strip()

        # Hard constitution gate: AI may ONLY emit minor semantic text notes
        if (
            sev not in _ALLOWED_AI_SEVERITIES
            or cat.lower() in _FORBIDDEN_AI_CATEGORIES
            or fp.lower().startswith("oracle_")
            or fp.upper().startswith("ERR_")
            or not fp
            or not hyp
            or not isinstance(ev, dict)
        ):
            rejected += 1
            continue

        field_name = str(ev.get("field") or "").strip()
        if field_name not in _ALLOWED_AI_TEXT_FIELDS:
            rejected += 1
            continue
        if "actual" not in ev or ev.get("actual") in (None, ""):
            rejected += 1
            continue

        # Must be tied to a real numeric JSON field present in evidence
        has_numeric_ref = any(
            (ev.get(nk) is not None and isinstance(ev.get(nk), (int, float)) and not isinstance(ev.get(nk), bool))
            for nk in _ALLOWED_AI_NUMERIC_KEYS
        ) or (
            bool(str(ev.get("numericField") or "").strip())
            and isinstance(ev.get("numericValue"), (int, float))
            and not isinstance(ev.get("numericValue"), bool)
        )
        if not has_numeric_ref:
            rejected += 1
            continue

        # Programmatically reject minor arabic_note defects whose `%`/`cp` numbers literally match JSON
        if (
            "arabic" in cat.lower()
            or fp.lower().startswith("arabic_note")
            or field_name in _ALLOWED_AI_TEXT_FIELDS
        ) and _arabic_numbers_match_evidence(ev):
            rejected += 1
            continue

        # Canonical expected lock (no free-text invented values)
        if "expected" in ev and ev.get("expected") not in (None, ""):
            if not is_canonical_expected(ev.get("expected"), field=str(ev.get("numericField") or field_name)):
                rejected += 1
                continue

        ply_val = ev.get("ply")
        has_valid_ply = False
        if isinstance(ply_val, int):
            has_valid_ply = (not valid_plies) or (ply_val in valid_plies)
        elif isinstance(ply_val, str) and ply_val.isdigit():
            has_valid_ply = (not valid_plies) or (int(ply_val) in valid_plies)
            if has_valid_ply:
                ev["ply"] = int(ply_val)
        if ply_val is not None and not has_valid_ply:
            rejected += 1
            continue
        if not (has_valid_ply or bool(str(ev.get("fen") or "").strip())):
            rejected += 1
            continue

        ev_clean = dict(ev)
        ev_clean["gameId"] = game_id
        affected = item.get("affectedFiles")
        if not isinstance(affected, list) or not affected:
            affected = ["scripts/analyze_pgn.py"]
        accepted.append({
            "fingerprint": fp[:120],
            "severity": "minor",
            "category": cat[:64],
            "source": "ai_semantic_audit",
            "affectedFiles": [str(p)[:120] for p in affected[:6]],
            "evidence": ev_clean,
            "rootCauseHypothesis": redact_secrets(hyp)[:400],
        })
    return accepted, rejected


def _discover_gemini_models(
    api_key: str,
    fallback: List[str],
    timeout_sec: int,
    api_version: str = "v1beta",
    ttl_sec: int = 1800,
) -> Tuple[List[str], Optional[int], str]:
    """Fetch Gemini generateContent models ONCE per run (shared across all keys in memory)."""
    now = time.time()
    cache_key = f"gemini_models:{api_version}"
    cached = _cache_get(cache_key, now)
    if cached is not None:
        return list(cached), 200, ""

    url = f"https://generativelanguage.googleapis.com/{api_version}/models"
    status, data, err, _ = _http_json(
        url,
        {"x-goog-api-key": api_key, "User-Agent": "ChessLab/6.0"},
        timeout_sec=min(8, max(4, timeout_sec)),
    )
    if status != 200 or not isinstance(data, dict):
        # Cache fallback briefly on non-auth failures so we do not hammer /models per key
        if status not in (401, 403):
            _cache_set(cache_key, list(fallback), min(300, ttl_sec), now)
        return list(fallback), status, err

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

    ranked: List[str] = []
    # Prefer stable non-latest Flash models first so congested aliases like gemini-flash-latest are last resort
    stable_flash_pref = [
        m for m in fallback
        if m in usable and "flash" in m.lower() and "latest" not in m.lower() and "exp" not in m.lower()
    ]
    for pref in stable_flash_pref:
        if pref not in ranked:
            ranked.append(pref)
    flash_stable = sorted(
        m for m in usable
        if "flash" in m.lower() and "latest" not in m.lower() and "exp" not in m.lower() and m not in ranked
    )
    ranked.extend(flash_stable)
    for pref in fallback:
        if pref in usable and pref not in ranked:
            ranked.append(pref)
    other_rest = sorted(m for m in usable if m not in ranked)
    ranked.extend(other_rest)
    result = ranked[:6] if ranked else list(fallback[:6])
    _cache_set(cache_key, result, ttl_sec, now)
    return result, 200, ""


def _is_timeout_error(status: Optional[int], err_text: str) -> bool:
    if status is not None:
        return False
    low = (err_text or "").lower()
    return "timeout" in low or "timed out" in low


def is_truncated_advisory_text(text: str) -> Tuple[bool, str]:
    """Detect truncated/incomplete advisory markdown before emitting it into a prompt."""
    clean = (text or "").strip()
    if not clean:
        return True, "empty_response"
    if len(clean) < 25:
        return True, "too_short"
    if clean.endswith(("<", "|<", "```", "``", "`", "**", "—", ":")):
        return True, "trailing_incomplete_token"
    if clean.count("```") % 2 != 0:
        return True, "unclosed_code_fence"
    # Detect half-cut markdown table row or stray HTML tag at end
    last_line = clean.splitlines()[-1].strip()
    if last_line.startswith("|") and not last_line.endswith("|"):
        return True, "unclosed_markdown_table_row"
    if "<br" in last_line.lower() and last_line.lower().endswith("<br"):
        return True, "truncated_html_tag"
    if re.search(r"<[a-zA-Z/]*$", clean):
        return True, "truncated_angle_bracket"
    if last_line.count("**") % 2 != 0:
        return True, "unclosed_bold_marker"
    return False, ""


def _collect_evidence_facts(
    defects: Optional[List[Dict[str, Any]]],
    raw_packet: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Extract literal raw facts (depths, winLoss, cpLoss, evals, SANs, PV, mate) for fact-checking."""
    depths: set[int] = set()
    win_losses: List[float] = []
    cp_losses: List[float] = []
    evals: List[float] = []
    sans: set[str] = set()
    has_mate = False
    has_pv = False
    has_caps_defect = False
    has_best_move_penalized_by_analyzer = False

    def _add_num(target: List[float], val: Any, as_pct: bool = False) -> None:
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            f = float(val)
            target.append(f * 100.0 if (as_pct and 0.0 <= abs(f) <= 1.0) else f)

    def _ingest_dict(ev: Dict[str, Any], is_oracle_obj: bool = False) -> None:
        nonlocal has_mate, has_pv
        for dk in ("depth", "analyzerDepth", "analyzerDepthAfter", "oracleDepth", "depthBefore", "depthAfter"):
            dv = ev.get(dk)
            if isinstance(dv, int) and not isinstance(dv, bool):
                depths.add(dv)
            elif isinstance(dv, float) and dv.is_integer():
                depths.add(int(dv))
        _add_num(win_losses, ev.get("analyzerWinLoss"), as_pct=False)
        _add_num(win_losses, ev.get("winLoss"), as_pct=is_oracle_obj)
        _add_num(win_losses, ev.get("oracleWinLoss"), as_pct=True)
        for ck in ("cpLoss", "analyzerCpLoss", "evalDiffCp", "cpLossCapped", "oracleCpLossCapped"):
            _add_num(cp_losses, ev.get(ck), as_pct=False)
        for ek in ("evalBefore", "evalAfter", "analyzerEvalBefore", "analyzerEvalAfter", "oracleEvalBefore", "oracleEvalAfter", "cpBeforeCapped", "cpAfterCapped"):
            _add_num(evals, ev.get(ek), as_pct=False)
        for sk in ("san", "oracleBestSan", "analyzerBestSan", "bestMoveSan", "bestSan"):
            sv = ev.get(sk)
            if isinstance(sv, str) and sv.strip():
                sans.add(sv.strip())
        for pvk in ("oraclePv", "pvSan"):
            pv = ev.get(pvk)
            if isinstance(pv, list) and pv:
                has_pv = True
                for m in pv:
                    if isinstance(m, str) and m.strip():
                        sans.add(m.strip())
        for mk in ("mateEvent", "oracleMateEvent", "analyzerMateEvent", "mateIn", "oracleMateIn", "analyzerMateIn", "bestMate", "mateMoves"):
            mv = ev.get(mk)
            if mv not in (None, "", 0, "null", "None"):
                has_mate = True

    for d in defects or []:
        if not isinstance(d, dict):
            continue
        fp = str(d.get("fingerprint") or "").lower()
        cat = str(d.get("category") or "").lower()
        if any(tok in fp or tok in cat for tok in ("caps", "accuracy", "acpl")):
            has_caps_defect = True
        ev = d.get("evidence") or {}
        if isinstance(ev, dict):
            _ingest_dict(ev, is_oracle_obj=False)
            san = str(ev.get("san") or "").strip()
            best_san = str(ev.get("oracleBestSan") or "").strip()
            owl = ev.get("oracleWinLoss")
            if (
                san
                and best_san
                and san == best_san
                and (owl == 0.0 or owl == 0)
                and str(ev.get("expected") or "").lower() == "best"
                and str(ev.get("actual") or "").lower() in ("inaccuracy", "mistake", "blunder", "miss")
            ):
                has_best_move_penalized_by_analyzer = True

    if isinstance(raw_packet, dict):
        for mv in ((raw_packet.get("analyzerSummary") or {}).get("sampleMoves") or []):
            if isinstance(mv, dict):
                _ingest_dict(mv, is_oracle_obj=False)
        for om in ((raw_packet.get("oracle") or {}).get("sampleMoves") or []):
            if isinstance(om, dict):
                _ingest_dict(om, is_oracle_obj=True)

    return {
        "depths": depths,
        "winLosses": win_losses,
        "cpLosses": cp_losses,
        "evals": evals,
        "sans": sans,
        "hasMate": has_mate,
        "hasPv": has_pv,
        "hasCapsDefect": has_caps_defect,
        "hasBestMovePenalizedByAnalyzer": has_best_move_penalized_by_analyzer,
    }


def _has_inverted_depth_claim(sentence: str) -> bool:
    """Detect inverted depth logic (e.g., claiming depth 17 is insufficient/shallower vs depth 14)."""
    low = sentence.lower()
    neg_words = ("غير كاف", "أقل", "أضعف", "أقصر", "insufficient", "shallower", "weaker", "too shallow", "lower depth")
    if not any(w in low for w in neg_words):
        return False
    # Check patterns like "عمق 17 غير كاف مقارنة بـ 14" or "depth 17 insufficient vs 14"
    nums = [int(x) for x in re.findall(r"(?:depth|عمق|العمق)\s*[=:]?\s*(\d{1,2})", low)]
    if len(nums) >= 2:
        first_d = nums[0]
        other_d = nums[1]
        if first_d > other_d:
            return True
    m_pair = re.search(
        r"(?:depth|عمق|العمق)\s*[=:]?\s*(\d{1,2})[^.\n]{0,60}(?:غير كاف|أقل|أضعف|insufficient|shallower|weaker)[^.\n]{0,40}(?:من|مقابل|مقارنة|vs|than|to)\D{0,15}(\d{1,2})",
        low,
    )
    if m_pair and int(m_pair.group(1)) > int(m_pair.group(2)):
        return True
    return False


def fact_check_advisory_sentences(
    text: str,
    defects: Optional[List[Dict[str, Any]]] = None,
    raw_packet: Optional[Dict[str, Any]] = None,
) -> Tuple[str, List[str]]:
    """Split advisory prose into sentences and strip any claim contradicted by or missing from raw JSON."""
    facts = _collect_evidence_facts(defects, raw_packet)
    dropped: List[str] = []
    kept_lines: List[str] = []
    raw_lines = (text or "").strip().splitlines()

    def _matches_any(val: float, pool: List[float], tol: float) -> bool:
        return any(abs(val - p) <= tol for p in pool)

    for line in raw_lines:
        stripped = line.strip()
        if not stripped:
            kept_lines.append("")
            continue
        # Preserve pure markdown headings only until final cleanup
        if stripped.startswith("#"):
            kept_lines.append(line)
            continue

        # Split line into sentences on Arabic/English full stops while keeping bullet prefix
        bullet_prefix = ""
        body = stripped
        m_bul = re.match(r"^([-*•]|\d+[.)])\s+", stripped)
        if m_bul:
            bullet_prefix = m_bul.group(0)
            body = stripped[len(bullet_prefix):].strip()

        parts = [s.strip() for s in re.split(r"(?<=[.؟!])\s+", body) if s.strip()]
        kept_parts: List[str] = []
        for sent in parts:
            low = sent.lower()
            reason: Optional[str] = None

            # 1. Forced mate claim when no mate exists in JSON
            if not facts["hasMate"]:
                mate_claimed = bool(
                    re.search(
                        r"(مات\s+قسري|كش\s+مات\s+قسري|مات\s+في\s*\d+|forced\s+mate|\bM[1-9]\d*\b|allowed_mate|missed_mate|lost_mate_to_position)",
                        sent,
                        flags=re.IGNORECASE,
                    )
                )
                if mate_claimed and not any(neg in low for neg in ("لا يوجد", "بدون", "null", "غير متوفر", "no mate", "none")):
                    reason = "unsupported_forced_mate_claim"

            # 2. PV match claim when oraclePv/pvSan is empty or missing
            if not reason and not facts["hasPv"]:
                pv_claimed = bool(
                    re.search(r"(مطابق[ة]?\s+ل(?:لـ?\s*)?pv|وفق\s+pv|تتطابق\s+مع\s+تفريع|matches?\s+(?:the\s+)?pv|oraclepv\s*=\s*\[[^\]]+\])", sent, flags=re.IGNORECASE)
                )
                if pv_claimed and not any(neg in low for neg in ("غير متوفر", "فارغ", "null", "بدون", "missing", "empty")):
                    reason = "unsupported_pv_match_claim"

            # 3. Inverted depth comparison (e.g., depth 17 insufficient vs depth 14)
            if not reason and _has_inverted_depth_claim(sent):
                reason = "inverted_depth_comparison"

            # 3b. Strip any sentence denying depth exists when oracleDepth/analyzerDepth is present in JSON
            if not reason and facts["depths"]:
                denies_depth = bool(
                    re.search(
                        r"(بدون\s+عمق|لا\s+يوجد\s+عمق|غياب\s+العمق|العمق\s+غير\s+متوفر|العمق\s+مفقود|لا\s+يتوفر\s+عمق|depth\s+is\s+missing|no\s+depth|missing\s+depth|without\s+depth)",
                        sent,
                        flags=re.IGNORECASE,
                    )
                )
                if denies_depth:
                    reason = "false_missing_depth_claim"

            # 4. CAPS blamed on oracle_verifier.py or accused without explicit numeric evidence
            if not reason and "caps" in low:
                caps_accusation = bool(
                    re.search(
                        r"(يُصلح|خطأ|مشكلة|خلل|سبب|السبب|تعديل|معادلة|معادلات|غير\s+دقيق|bug|issue|fault|blame|broken|wrong|inaccurate)",
                        sent,
                        flags=re.IGNORECASE,
                    )
                )
                has_explicit_num = bool(re.search(r"\d+(?:\.\d+)?\s*%|\b\d{1,3}(?:\.\d+)?\b", sent))
                if "oracle_verifier" in low and ("معادلات" in sent or "حساب" in sent or "review" in low or "مراجعة" in sent):
                    reason = "caps_blamed_on_oracle_verifier"
                elif caps_accusation and (not facts["hasCapsDefect"] or not has_explicit_num):
                    reason = "unsupported_caps_blame"

            # 5. Blaming oracle_verifier for best move penalized by analyzer or oracle_missed_allowed_mate
            if not reason and facts["hasBestMovePenalizedByAnalyzer"]:
                if (
                    "ليس إلى `scripts/analyze_pgn.py`" in sent
                    or "ليس إلى scripts/analyze_pgn.py" in sent
                    or ("oracle_verifier.py" in low and "وليس" in sent and "analyze_pgn.py" in low)
                ):
                    reason = "blames_oracle_for_best_move_penalty"
            if not reason and "oracle_missed_allowed_mate" in low and "oracle_verifier" in low:
                if any(w in sent for w in ("خطأ في", "عيب في", "مسؤولية", "السبب", "bug in")):
                    reason = "blames_oracle_for_missed_allowed_mate"

            # 6. Numeric claim verification: depth=N
            if not reason and facts["depths"]:
                for m_d in re.finditer(r"(?:depth|عمق)\s*[=:]\s*(\d{1,2})\b", low):
                    d_val = int(m_d.group(1))
                    if d_val not in facts["depths"]:
                        reason = f"depth_mismatch({d_val})"
                        break

            # 7. Numeric claim verification: winLoss=X%
            if not reason and facts["winLosses"]:
                for m_wl in re.finditer(r"winloss\s*[=:]\s*(\d+(?:\.\d+)?)\s*(%?)", low):
                    w_val = float(m_wl.group(1))
                    has_pct = m_wl.group(2) == "%"
                    chk_val = w_val if (has_pct or w_val > 1.0) else w_val * 100.0
                    if not _matches_any(chk_val, facts["winLosses"], tol=0.25):
                        reason = f"winloss_mismatch({m_wl.group(1)}{m_wl.group(2)})"
                        break

            # 8. Numeric claim verification: cpLoss=N
            if not reason and facts["cpLosses"]:
                for m_cp in re.finditer(r"cploss(?:capped)?\s*[=:]\s*(\d+(?:\.\d+)?)", low):
                    cp_val = float(m_cp.group(1))
                    if not _matches_any(cp_val, facts["cpLosses"], tol=1.5):
                        reason = f"cploss_mismatch({m_cp.group(1)})"
                        break

            # 9. Explicit SAN check: `النقلة X`
            if not reason and facts["sans"]:
                for m_san in re.finditer(r"النقلة\s+`?([KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|O-O-O|O-O)`?", sent):
                    cand_san = m_san.group(1)
                    if cand_san not in facts["sans"]:
                        reason = f"san_mismatch({cand_san})"
                        break

            if reason:
                dropped.append(f"{reason}: {sent[:80]}")
            else:
                kept_parts.append(sent)

        if kept_parts:
            kept_lines.append(f"{bullet_prefix}{' '.join(kept_parts)}")

    # Strip orphaned headings and excess blank lines
    cleaned: List[str] = []
    for i, ln in enumerate(kept_lines):
        if ln.strip().startswith("#"):
            has_body_after = any(x.strip() and not x.strip().startswith("#") for x in kept_lines[i + 1:])
            if has_body_after:
                # Check until next heading
                next_has_body = False
                for nxt in kept_lines[i + 1:]:
                    if nxt.strip().startswith("#"):
                        break
                    if nxt.strip():
                        next_has_body = True
                        break
                if next_has_body:
                    cleaned.append(ln)
            continue
        cleaned.append(ln)
    final_text = re.sub(r"\n{3,}", "\n\n", "\n".join(cleaned)).strip()
    return final_text, dropped


def validate_advisory_text(
    text: str,
    defects: Optional[List[Dict[str, Any]]] = None,
    raw_packet: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, str]:
    """Validate advisory prose against truncation and known factual contradictions."""
    truncated, trunc_reason = is_truncated_advisory_text(text)
    if truncated:
        return False, f"truncated:{trunc_reason}"
    low = (text or "").lower()
    # Reject confusing CAPS equations responsibility (CAPS lives in scripts/analyze_pgn.py, never oracle_verifier.py)
    if re.search(r"caps[^.\n]{0,80}oracle_verifier\.py", low) or re.search(
        r"oracle_verifier\.py[^.\n]{0,80}caps", low
    ):
        if "معادلات" in text or "حساب" in text or "review" in low or "مراجعة" in text:
            return False, "contradiction:caps_blamed_on_oracle_verifier"

    if defects or raw_packet:
        filtered, dropped = fact_check_advisory_sentences(text, defects=defects, raw_packet=raw_packet)
        if not filtered:
            return False, f"fact_check_stripped_all({len(dropped)})"
        if any(r.startswith("blames_oracle_for_best_move_penalty") for r in dropped):
            return False, "contradiction:blames_oracle_for_best_move_penalty"
    return True, ""


def _parse_int_header(headers: Dict[str, str], name: str) -> Optional[int]:
    raw = headers.get(name.lower())
    if raw is None or raw == "":
        return None
    try:
        return int(float(str(raw).strip()))
    except (TypeError, ValueError):
        return None


def _call_gemini(
    prompt: str,
    config: Dict[str, Any],
    cooldowns: Dict[str, float],
    max_output_tokens: int = 1200,
    timeout_override_sec: Optional[int] = None,
    deadline_monotonic: Optional[float] = None,
) -> Tuple[Optional[str], Dict[str, Any]]:
    ai_cfg = config.get("ai") or {}
    timeout = int(timeout_override_sec or min(18, int(ai_cfg.get("httpTimeoutSec") or 18)))
    fallback = list(
        ai_cfg.get("geminiModelsFallback")
        or ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-1.5-flash", "gemini-flash-latest"]
    )
    cooldown_sec = int(ai_cfg.get("keyCooldownSec") or 900)
    ttl_sec = int(ai_cfg.get("modelCacheTtlSec") or 1800)
    keys = load_gemini_keys()

    health: Dict[str, Any] = {
        "configuredCount": len(keys),
        "okCount": 0,
        "keys": [],
        "quotaSource": _LOCAL_QUOTA_LABEL,
        "lastCheckedUtc": utc_now_iso(),
    }
    if not keys:
        health["unavailableReason"] = "no_key"
        return None, health

    now = time.time()
    best_text: Optional[str] = None
    max_models_per_key = max(4, int(ai_cfg.get("geminiMaxModelsPerKey") or 6))

    for idx, key in enumerate(keys, start=1):
        if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
            health["unavailableReason"] = "deadline_exceeded"
            break
        kid = f"gemini:k{idx}"
        label_id = f"k{idx}"
        if cooldowns.get(kid, 0.0) > now:
            health["keys"].append({
                "id": label_id,
                "httpStatus": 429,
                "status": "cooldown",
                "labelAr": format_status_label_ar(429, in_cooldown=True),
            })
            continue

        key_format = "AQ" if key.startswith("AQ.") else ("AIza" if key.startswith("AIza") else "other")
        key_ok = False
        key_auth_invalid = False
        last_status: Optional[int] = None
        last_err = ""
        used_model = None
        used_ver = None
        finish_reason = None
        tried_models: List[str] = []
        rate_limited_models = 0

        # Try v1beta first, then v1 ONLY if all discovered models returned 404
        for api_ver in ("v1beta", "v1"):
            models, disc_status, disc_err = _discover_gemini_models(
                key, fallback, timeout, api_version=api_ver, ttl_sec=ttl_sec
            )
            if disc_status in (401, 403):
                last_status = disc_status
                last_err = disc_err
                key_auth_invalid = True
                break
            if disc_status == 429:
                last_status = 429
                last_err = disc_err
                cooldowns[kid] = now + cooldown_sec
                break
            if _is_timeout_error(disc_status, disc_err):
                last_status = None
                last_err = f"{api_ver}/models: {disc_err}"
                break

            saw_404 = False
            tried_any_in_ver = False
            for model in models[:max_models_per_key]:
                if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
                    last_err = "deadline_exceeded"
                    break
                mcd_key = f"model:gemini:{api_ver}:{model}"
                if cooldowns.get(mcd_key, 0.0) > now or _MODEL_COOLDOWNS.get(mcd_key, 0.0) > now:
                    continue
                tried_any_in_ver = True
                tried_models.append(model)
                url = f"https://generativelanguage.googleapis.com/{api_ver}/models/{model}:generateContent"
                body = {
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"temperature": 0.1, "maxOutputTokens": max_output_tokens},
                }
                req_timeout = timeout
                if deadline_monotonic is not None:
                    rem = deadline_monotonic - time.monotonic()
                    if rem <= 1.0:
                        last_err = "deadline_exceeded"
                        break
                    req_timeout = max(2, min(timeout, int(rem)))
                status, data, err, _ = _http_json(
                    url,
                    {
                        "Content-Type": "application/json",
                        "x-goog-api-key": key,
                        "User-Agent": "ChessLab/6.0",
                    },
                    payload=body,
                    timeout_sec=req_timeout,
                )
                last_status = status
                last_err = err or disc_err
                used_model = model
                used_ver = api_ver
                if status == 200 and isinstance(data, dict):
                    candidates = data.get("candidates") or []
                    cand0 = candidates[0] if candidates else {}
                    finish_reason = str(cand0.get("finishReason") or "")
                    if finish_reason.upper() in ("MAX_TOKENS", "LENGTH", "INCOMPLETE"):
                        last_err = f"{model}: finishReason={finish_reason} (truncated)"
                        cooldowns[mcd_key] = now + 60
                        continue
                    parts = ((cand0.get("content") or {}).get("parts")) or []
                    text = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
                    if text:
                        key_ok = True
                        if best_text is None:
                            best_text = text
                        break
                    continue
                if status in (401, 403):
                    key_auth_invalid = True
                    break
                if status == 404:
                    saw_404 = True
                    cooldowns[mcd_key] = now + min(300, cooldown_sec)
                    _MODEL_COOLDOWNS[mcd_key] = now + min(300, cooldown_sec)
                    continue
                if status == 429:
                    rate_limited_models += 1
                    # 429 is typically per-key (do NOT block healthy keys from using this model globally)
                    continue
                if _is_timeout_error(status, err) or status in (500, 502, 503, 504):
                    if _is_timeout_error(status, err):
                        last_err = f"{model} ({api_ver}): {err}"
                    cd_dur = min(180, cooldown_sec)
                    cooldowns[mcd_key] = now + cd_dur
                    _MODEL_COOLDOWNS[mcd_key] = now + cd_dur
                    continue
                # Other 4xx request errors stop retrying this model list
                break

            if key_ok or key_auth_invalid:
                break
            if not tried_any_in_ver:
                # All models in this API version are already in run-level cooldown; try v1 fallback if v1beta
                continue
            if not saw_404:
                break

        if key_ok:
            health["okCount"] += 1
            health["keys"].append({
                "id": label_id,
                "keyFormat": key_format,
                "httpStatus": 200,
                "model": used_model,
                "apiVersion": used_ver,
                "finishReason": finish_reason,
                "triedModels": tried_models,
                "status": "ok",
            })
            break

        if (not key_auth_invalid) and tried_models and rate_limited_models >= len(tried_models):
            cooldowns[kid] = now + cooldown_sec

        health["keys"].append({
            "id": label_id,
            "keyFormat": key_format,
            "httpStatus": last_status,
            "model": used_model,
            "apiVersion": used_ver,
            "triedModels": tried_models,
            "status": "error",
            "labelAr": format_status_label_ar(last_status, last_err),
            "reason": redact_secrets(last_err)[:160],
        })
        # If every discovered model in both versions is already in run-level cooldown, do not waste remaining keys
        if not key_auth_invalid and not tried_models and last_status is None and not last_err:
            health["keys"][-1]["labelAr"] = "تخطٍ — جميع النماذج في تهدئة مؤقتة"
            break

    if best_text is None:
        health["unavailableReason"] = classify_unavailable_reason(health, is_gemini=True)
        first_err = next((str(k.get("reason") or "") for k in health["keys"] if k.get("reason")), "")
        if first_err:
            health["errorSnippet"] = redact_secrets(first_err)[:160]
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
    if health.get("status") == "cooldown":
        return "cooldown_429"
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


def _discover_groq_models(
    api_key: str,
    fallback: List[str],
    ua: str,
    timeout_sec: int,
    ttl_sec: int = 1800,
) -> List[str]:
    """Fetch Groq active chat models ONCE per run and cache in memory."""
    now = time.time()
    cache_key = "groq_models"
    cached = _cache_get(cache_key, now)
    if cached is not None:
        return list(cached)

    status, data, _, _ = _http_json(
        "https://api.groq.com/openai/v1/models",
        {"Authorization": f"Bearer {api_key}", "User-Agent": ua},
        timeout_sec=min(8, max(4, timeout_sec)),
    )
    if status != 200 or not isinstance(data, dict):
        if status not in (401, 403):
            _cache_set(cache_key, list(fallback), min(300, ttl_sec), now)
        return list(fallback)

    usable: List[str] = []
    for row in data.get("data") or []:
        if not isinstance(row, dict):
            continue
        if row.get("active") is False:
            continue
        mid = str(row.get("id") or "").strip()
        if not mid:
            continue
        low = mid.lower()
        if any(bad in low for bad in _EXCLUDED_GROQ_MODEL_PARTS):
            continue
        usable.append(mid)

    ranked: List[str] = []
    for pref in fallback:
        if pref in usable and pref not in ranked:
            ranked.append(pref)
    for m in usable:
        if m not in ranked:
            ranked.append(m)
    result = ranked[:6] if ranked else list(fallback)
    _cache_set(cache_key, result, ttl_sec, now)
    return result


def _call_groq(
    prompt: str,
    config: Dict[str, Any],
    cooldowns: Optional[Dict[str, float]] = None,
    max_tokens: int = 700,
    timeout_override_sec: Optional[int] = None,
    deadline_monotonic: Optional[float] = None,
) -> Tuple[Optional[str], Dict[str, Any]]:
    api_key = os.environ.get("GROQ_API_KEY", "").strip()
    if not api_key:
        return None, {
            "configured": False,
            "httpStatus": None,
            "model": None,
            "remainingRequests": None,
            "remainingTokens": None,
            "quotaSource": "لم يُضبط المفتاح",
            "unavailableReason": "no_key",
            "lastCheckedUtc": utc_now_iso(),
        }

    cd = cooldowns if cooldowns is not None else {}
    now = time.time()
    ai_cfg = config.get("ai") or {}
    timeout = int(timeout_override_sec or ai_cfg.get("httpTimeoutSec") or 25)
    cooldown_sec = int(ai_cfg.get("keyCooldownSec") or 900)
    ttl_sec = int(ai_cfg.get("modelCacheTtlSec") or 1800)
    ua = str(ai_cfg.get("groqUserAgent") or "Mozilla/5.0 ChessLab/6.0")
    fallback = list(ai_cfg.get("groqModelsFallback") or ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"])

    if cd.get("groq:k1", 0.0) > now or cd.get("groq:low_tokens", 0.0) > now:
        low_tok_active = cd.get("groq:low_tokens", 0.0) > now
        return None, {
            "configured": True,
            "httpStatus": 429,
            "status": "cooldown_low_tokens" if low_tok_active else "cooldown",
            "model": None,
            "unavailableReason": "low_remaining_tokens" if low_tok_active else "cooldown_429",
            "labelAr": "تخطٍ مؤقت (نفاد توكن Groq قبل الإرسال)" if low_tok_active else format_status_label_ar(429, in_cooldown=True),
            "quotaSource": "ترويسات API المباشرة",
            "lastCheckedUtc": utc_now_iso(),
        }

    models = _discover_groq_models(api_key, fallback, ua, timeout, ttl_sec=ttl_sec)
    max_prompt_chars = int(ai_cfg.get("groqMaxPromptChars") or 2400)
    compact_retry_chars = int(ai_cfg.get("groqCompactRetryChars") or 1200)

    base_prompt = _shrink_prompt(prompt, max_prompt_chars)
    last_status = None
    last_err_text = ""
    last_headers: Dict[str, str] = {}
    last_model = models[0]
    for model in models:
        if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
            last_err_text = "deadline_exceeded"
            break
        last_model = model
        attempts = [(base_prompt, max_tokens)]
        if len(base_prompt) > compact_retry_chars:
            attempts.append((_shrink_prompt(base_prompt, compact_retry_chars), min(450, max_tokens)))
        for attempt_idx, (candidate_prompt, mtok) in enumerate(attempts):
            req_timeout = timeout
            if deadline_monotonic is not None:
                rem = deadline_monotonic - time.monotonic()
                if rem <= 1.0:
                    last_err_text = "deadline_exceeded"
                    break
                req_timeout = max(2, min(timeout, int(rem)))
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
                    "max_tokens": mtok,
                },
                timeout_sec=req_timeout,
            )
            last_status = status
            last_err_text = err_text
            last_headers = hdrs
            if status == 200 and isinstance(data, dict):
                choices = data.get("choices") or []
                ch0 = choices[0] if choices else {}
                finish_reason = str(ch0.get("finish_reason") or "").lower()
                msg = (ch0.get("message") or {}).get("content")
                rem_req = hdrs.get("x-ratelimit-remaining-requests")
                rem_tok = hdrs.get("x-ratelimit-remaining-tokens")
                rem_tok_int = _parse_int_header(hdrs, "x-ratelimit-remaining-tokens")
                if rem_tok_int is not None and rem_tok_int < 800:
                    cd["groq:low_tokens"] = now + 45
                if finish_reason in ("length", "max_tokens"):
                    last_err_text = f"truncated response (finish_reason={finish_reason})"
                    # Do not accept half-cut prose; try fallback model/provider
                    continue
                if msg:
                    return str(msg).strip(), {
                        "configured": True,
                        "httpStatus": 200,
                        "model": model,
                        "finishReason": finish_reason or "stop",
                        "remainingRequests": rem_req,
                        "remainingTokens": rem_tok,
                        "quotaSource": "ترويسات API المباشرة" if (rem_req or rem_tok) else "تتبع محلي — لم تُرجع الترويسات رصيداً",
                        "lastCheckedUtc": utc_now_iso(),
                    }
            if _is_request_too_large(status, err_text) and attempt_idx + 1 < len(attempts):
                continue
            if status == 404:
                break
            if status == 429:
                cd["groq:k1"] = now + cooldown_sec
                break
            err_health = {
                "configured": True,
                "httpStatus": last_status,
                "model": last_model,
                "remainingRequests": last_headers.get("x-ratelimit-remaining-requests"),
                "remainingTokens": last_headers.get("x-ratelimit-remaining-tokens"),
                "quotaSource": "ترويسات API المباشرة" if last_headers.get("x-ratelimit-remaining-requests") else "تتبع محلي",
                "errorSnippet": redact_secrets(last_err_text)[:140],
                "labelAr": format_status_label_ar(last_status, last_err_text),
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
        "errorSnippet": redact_secrets(last_err_text)[:140],
        "labelAr": format_status_label_ar(last_status, last_err_text),
        "lastCheckedUtc": utc_now_iso(),
    }
    fail_health["unavailableReason"] = classify_unavailable_reason(fail_health, is_gemini=False)
    return None, fail_health


def _is_openrouter_free_model(model_row: Dict[str, Any]) -> bool:
    mid = str(model_row.get("id") or "")
    if mid.endswith(":free"):
        return True
    pricing = model_row.get("pricing") or {}
    if isinstance(pricing, dict):
        try:
            p_in = float(pricing.get("prompt") or -1)
            p_out = float(pricing.get("completion") or -1)
            if p_in == 0.0 and p_out == 0.0:
                return True
        except Exception:
            pass
    return False


def _is_openrouter_text_model(model_row: Dict[str, Any]) -> bool:
    mid = str(model_row.get("id") or "").lower()
    if any(bad in mid for bad in _EXCLUDED_OPENROUTER_MODEL_PARTS):
        return False
    arch = model_row.get("architecture")
    if isinstance(arch, dict):
        out_mods = arch.get("output_modalities")
        if isinstance(out_mods, list) and out_mods and "text" not in [str(x).lower() for x in out_mods]:
            return False
    return True


def _discover_openrouter_models(
    api_key: str,
    fallback: List[str],
    free_only: bool,
    timeout_sec: int,
    ttl_sec: int = 1800,
) -> List[str]:
    """Fetch OpenRouter /api/v1/models ONCE per run and derive free/all subsets from the cached catalog."""
    now = time.time()
    catalog_key = "or_models_catalog"
    catalog = _cache_get(catalog_key, now)
    if catalog is None:
        status, data, _, _ = _http_json(
            "https://openrouter.ai/api/v1/models",
            {"Authorization": f"Bearer {api_key}", "User-Agent": "ChessLab/6.0"},
            timeout_sec=min(8, max(4, timeout_sec)),
        )
        if status == 200 and isinstance(data, dict):
            catalog = [r for r in (data.get("data") or []) if isinstance(r, dict) and r.get("id")]
            _cache_set(catalog_key, catalog, ttl_sec, now)
        else:
            catalog = []
            if status not in (401, 403):
                _cache_set(catalog_key, catalog, min(300, ttl_sec), now)

    safe_fallback = [m for m in fallback if m.endswith(":free") or m == "openrouter/free"] if free_only else list(fallback)
    if free_only and "openrouter/free" not in safe_fallback:
        safe_fallback.append("openrouter/free")

    if not catalog:
        return safe_fallback

    usable: List[str] = []
    for row in catalog:
        if not _is_openrouter_text_model(row):
            continue
        if free_only and not _is_openrouter_free_model(row):
            continue
        mid = str(row.get("id") or "").strip()
        if mid:
            usable.append(mid)

    ranked: List[str] = []
    for pref in safe_fallback:
        if (pref in usable or pref == "openrouter/free") and pref not in ranked:
            ranked.append(pref)
    for m in usable:
        if m not in ranked:
            ranked.append(m)
    return ranked[:8] if ranked else safe_fallback


def _measure_openrouter_credits(api_key: str, timeout_sec: int) -> Optional[float]:
    now = time.time()
    cache_key = f"or_credits:{_key_fingerprint(api_key)}"
    cached = _cache_get(cache_key, now)
    if cached is not None:
        return float(cached)
    status, data, _, _ = _http_json(
        "https://openrouter.ai/api/v1/credits",
        {"Authorization": f"Bearer {api_key}", "User-Agent": "ChessLab/6.0"},
        timeout_sec=min(10, timeout_sec),
    )
    if status != 200 or not isinstance(data, dict):
        return None
    d = data.get("data") or {}
    total = d.get("total_credits")
    used = d.get("total_usage")
    if isinstance(total, (int, float)) and isinstance(used, (int, float)):
        rem = round(float(total) - float(used), 4)
        _cache_set(cache_key, rem, 900, now)
        return rem
    return None


def _call_openrouter(
    prompt: str,
    config: Dict[str, Any],
    cooldowns: Optional[Dict[str, float]] = None,
    max_tokens: int = 900,
    timeout_override_sec: Optional[int] = None,
    deadline_monotonic: Optional[float] = None,
) -> Tuple[Optional[str], Dict[str, Any]]:
    keys = load_openrouter_keys()
    if not keys:
        return None, {
            "configured": False,
            "configuredCount": 0,
            "httpStatus": None,
            "model": None,
            "creditsRemaining": None,
            "freeOnlyEnforced": False,
            "quotaSource": "لم يُضبط المفتاح",
            "unavailableReason": "no_key",
            "lastCheckedUtc": utc_now_iso(),
        }

    cd = cooldowns if cooldowns is not None else {}
    now = time.time()
    ai_cfg = config.get("ai") or {}
    timeout = int(timeout_override_sec or ai_cfg.get("httpTimeoutSec") or 25)
    cooldown_sec = int(ai_cfg.get("keyCooldownSec") or 900)
    ttl_sec = int(ai_cfg.get("modelCacheTtlSec") or 1800)
    fallback = list(
        ai_cfg.get("openrouterModelsFallback")
        or ["meta-llama/llama-3.3-70b-instruct:free", "qwen/qwen3-8b:free", "google/gemma-3-27b-it:free"]
    )

    last_status: Optional[int] = None
    last_err_text = ""
    last_model: Optional[str] = None
    last_credits: Optional[float] = None
    last_free_only = False
    key_reports: List[Dict[str, Any]] = []

    for idx, api_key in enumerate(keys, start=1):
        kid = f"or:k{idx}"
        label_id = f"k{idx}"
        if cd.get(kid, 0.0) > now:
            key_reports.append({
                "id": label_id,
                "httpStatus": 429,
                "status": "cooldown",
                "labelAr": format_status_label_ar(429, in_cooldown=True),
            })
            continue

        rem_credits = _measure_openrouter_credits(api_key, timeout)
        free_only = bool(rem_credits is not None and rem_credits <= 0.0)
        last_credits = rem_credits
        last_free_only = free_only
        models = _discover_openrouter_models(api_key, fallback, free_only=free_only, timeout_sec=timeout, ttl_sec=ttl_sec)
        if not models:
            last_status = 404
            last_err_text = "لا توجد نماذج مجانية متاحة لهذا المفتاح"
            key_reports.append({"id": label_id, "httpStatus": 404, "status": "error", "reason": last_err_text})
            continue

        for model in models:
            if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
                last_err_text = "deadline_exceeded"
                break
            req_timeout = timeout
            if deadline_monotonic is not None:
                rem = deadline_monotonic - time.monotonic()
                if rem <= 1.0:
                    last_err_text = "deadline_exceeded"
                    break
                req_timeout = max(2, min(timeout, int(rem)))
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
                    "max_tokens": max_tokens,
                },
                timeout_sec=req_timeout,
            )
            last_status = status
            last_err_text = err_text
            if status == 200 and isinstance(data, dict):
                choices = data.get("choices") or []
                ch0 = choices[0] if choices else {}
                finish_reason = str(ch0.get("finish_reason") or "").lower()
                msg = (ch0.get("message") or {}).get("content")
                if finish_reason in ("length", "max_tokens"):
                    last_err_text = f"truncated response (finish_reason={finish_reason})"
                    continue
                if msg:
                    return str(msg).strip(), {
                        "configured": True,
                        "configuredCount": len(keys),
                        "httpStatus": 200,
                        "model": model,
                        "finishReason": finish_reason or "stop",
                        "keyUsed": label_id,
                        "creditsRemaining": rem_credits,
                        "freeOnlyEnforced": free_only,
                        "quotaSource": "الرصيد المقيس من API" if rem_credits is not None else "تتبع محلي (يُقاس الرصيد في فحص المفاتيح)",
                        "lastCheckedUtc": utc_now_iso(),
                    }
            if status == 404:
                continue
            if status == 429:
                cd[kid] = now + cooldown_sec
                break
            if status in (401, 402, 403):
                break
        key_reports.append({
            "id": label_id,
            "httpStatus": last_status,
            "status": "error",
            "creditsRemaining": rem_credits,
            "freeOnlyEnforced": free_only,
            "labelAr": format_status_label_ar(last_status, last_err_text),
            "reason": redact_secrets(last_err_text)[:140],
        })

    fail_health = {
        "configured": True,
        "configuredCount": len(keys),
        "keys": key_reports,
        "httpStatus": last_status,
        "model": last_model,
        "creditsRemaining": last_credits,
        "freeOnlyEnforced": last_free_only,
        "quotaSource": "الرصيد المقيس من API" if last_credits is not None else "تتبع محلي",
        "errorSnippet": redact_secrets(last_err_text)[:140],
        "labelAr": format_status_label_ar(last_status, last_err_text),
        "lastCheckedUtc": utc_now_iso(),
    }
    fail_health["unavailableReason"] = classify_unavailable_reason(fail_health, is_gemini=False)
    return None, fail_health


def call_advisory_ai(
    prompt: str,
    config: Dict[str, Any],
    cooldowns: Optional[Dict[str, float]] = None,
    max_output_tokens: int = 900,
    validator: Optional[Any] = None,
    deadline_sec: int = 45,
    timeout_override_sec: Optional[int] = 10,
) -> Tuple[Optional[str], str, Dict[str, Any]]:
    """Unified advisory router following strict priority: Gemini (all keys) -> Groq -> OpenRouter.

    Enforces a hard global wall-time budget (`deadline_sec`) so advisory calls never delay run exit.
    When `validator` is provided (callable(text) -> (ok, reason)), truncated or contradictory
    responses are rejected and the router automatically falls back to the next provider.
    """
    cd = cooldowns if cooldowns is not None else {}
    rejected_reasons: Dict[str, str] = {}
    deadline_monotonic = time.monotonic() + max(5, int(deadline_sec))

    def _accept(text: Optional[str], prov: str) -> bool:
        if not text:
            return False
        if validator is None:
            return True
        ok, why = validator(text)
        if not ok:
            rejected_reasons[prov] = str(why or "rejected")
            return False
        return True

    g_text, g_health = _call_gemini(
        prompt,
        config,
        cd,
        max_output_tokens=max_output_tokens,
        timeout_override_sec=timeout_override_sec,
        deadline_monotonic=deadline_monotonic,
    )
    if _accept(g_text, "gemini"):
        return g_text, "gemini", g_health

    gr_health: Dict[str, Any] = {"unavailableReason": "deadline_exceeded"}
    if time.monotonic() < deadline_monotonic:
        gr_prompt = _shrink_prompt(prompt, 1200) if cd.get("groq:low_tokens", 0.0) > time.time() else prompt
        gr_text, gr_health = _call_groq(
            gr_prompt,
            config,
            cooldowns=cd,
            max_tokens=min(900, max_output_tokens),
            timeout_override_sec=timeout_override_sec,
            deadline_monotonic=deadline_monotonic,
        )
        if _accept(gr_text, "groq"):
            return gr_text, "groq", gr_health

    or_health: Dict[str, Any] = {"unavailableReason": "deadline_exceeded"}
    if time.monotonic() < deadline_monotonic:
        or_text, or_health = _call_openrouter(
            prompt,
            config,
            cooldowns=cd,
            max_tokens=max_output_tokens,
            timeout_override_sec=timeout_override_sec,
            deadline_monotonic=deadline_monotonic,
        )
        if _accept(or_text, "openrouter"):
            return or_text, "openrouter", or_health

    return None, "none", {
        "gemini": rejected_reasons.get("gemini") or g_health.get("unavailableReason"),
        "groq": rejected_reasons.get("groq") or gr_health.get("unavailableReason"),
        "openrouter": rejected_reasons.get("openrouter") or or_health.get("unavailableReason"),
        "rejectedReasons": rejected_reasons,
    }


def check_all_ai_keys(config: Dict[str, Any], timeout_sec: int = 12) -> Dict[str, Any]:
    """Shared live key diagnostic reusing the exact same client & single-fetch-per-run model cache.

    Tests EVERY Gemini key (k1..kN), Groq key, and EVERY OpenRouter key (k1..kN)
    with redacted error snippets and honest quota labels.
    """
    reset_model_cache()
    ai_cfg = config.get("ai") or {}
    ttl_sec = int(ai_cfg.get("modelCacheTtlSec") or 1800)
    ua = str(ai_cfg.get("groqUserAgent") or "Mozilla/5.0 ChessLab/6.0")
    g_fallback = list(
        ai_cfg.get("geminiModelsFallback")
        or ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest", "gemini-1.5-flash"]
    )
    gr_fallback = list(ai_cfg.get("groqModelsFallback") or ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"])
    or_fallback = list(
        ai_cfg.get("openrouterModelsFallback")
        or ["meta-llama/llama-3.3-70b-instruct:free", "qwen/qwen3-8b:free", "google/gemma-3-27b-it:free"]
    )

    # 1. Gemini (discover model list ONCE per API version, try alternate models on 503/404/timeout before failing a key)
    g_keys = load_gemini_keys()
    g_results: List[Dict[str, Any]] = []
    model_cd_check: Dict[str, float] = {}
    check_now = time.time()
    for idx, key in enumerate(g_keys, start=1):
        key_format = "AQ" if key.startswith("AQ.") else ("AIza" if key.startswith("AIza") else "other")
        ok = False
        auth_invalid = False
        last_status: Optional[int] = None
        last_err = ""
        last_model = ""
        last_ver = ""
        tried_models: List[str] = []
        for api_ver in ("v1beta", "v1"):
            models, disc_status, disc_err = _discover_gemini_models(key, g_fallback, timeout_sec, api_version=api_ver, ttl_sec=ttl_sec)
            last_ver = api_ver
            if disc_status in (401, 403):
                last_status = disc_status
                last_err = disc_err
                auth_invalid = True
                break
            if disc_status == 429:
                last_status = disc_status
                last_err = disc_err
                break
            if _is_timeout_error(disc_status, disc_err):
                last_status = None
                last_err = f"{api_ver}/models: {disc_err}"
                break
            saw_404 = False
            tried_any = False
            for model in models[:6]:
                mcd = f"model:gemini:{api_ver}:{model}"
                if model_cd_check.get(mcd, 0.0) > check_now:
                    continue
                tried_any = True
                tried_models.append(model)
                last_model = model
                status, data, err, _ = _http_json(
                    f"https://generativelanguage.googleapis.com/{api_ver}/models/{model}:generateContent",
                    {
                        "Content-Type": "application/json",
                        "x-goog-api-key": key,
                        "User-Agent": "ChessLab/6.0",
                    },
                    payload={
                        "contents": [{"parts": [{"text": "ok"}]}],
                        "generationConfig": {"maxOutputTokens": 4, "temperature": 0},
                    },
                    timeout_sec=timeout_sec,
                )
                last_status = status
                last_err = err or disc_err
                if status == 200 and isinstance(data, dict):
                    ok = True
                    break
                if status in (401, 403):
                    auth_invalid = True
                    break
                if status == 404:
                    saw_404 = True
                    model_cd_check[mcd] = check_now + 300
                    continue
                if status in (500, 502, 503, 504) or _is_timeout_error(status, err):
                    if _is_timeout_error(status, err):
                        last_err = f"{model} ({api_ver}): {err}"
                    model_cd_check[mcd] = check_now + 180
                    continue
                if status == 429:
                    # 429 is typically per-key; do not skip this model for subsequent keys
                    continue
                break
            if ok or auth_invalid:
                break
            if not tried_any:
                continue
            if not saw_404:
                break
        g_results.append({
            "id": f"k{idx}",
            "keyFormat": key_format,
            "ok": ok,
            "httpStatus": 200 if ok else last_status,
            "model": last_model,
            "apiVersion": last_ver,
            "triedModels": tried_models,
            "labelAr": "200" if ok else format_status_label_ar(last_status, last_err),
            "errorSnippet": "" if ok else redact_secrets(last_err)[:160],
        })

    # 2. Groq (discover once per run, reuse _call_groq)
    gr_text, gr_health = _call_groq("ok", config, cooldowns={}, max_tokens=4)
    gr_res: Dict[str, Any] = {
        "configured": bool(gr_health.get("configured")),
        "ok": gr_text is not None or gr_health.get("httpStatus") == 200,
        "httpStatus": gr_health.get("httpStatus"),
        "model": gr_health.get("model"),
        "remainingRequests": gr_health.get("remainingRequests"),
        "remainingTokens": gr_health.get("remainingTokens"),
        "quotaSource": gr_health.get("quotaSource") or _LOCAL_QUOTA_LABEL,
        "labelAr": "200" if (gr_text is not None or gr_health.get("httpStatus") == 200) else format_status_label_ar(gr_health.get("httpStatus"), str(gr_health.get("errorSnippet") or "")),
        "errorSnippet": "" if (gr_text is not None or gr_health.get("httpStatus") == 200) else redact_secrets(str(gr_health.get("errorSnippet") or ""))[:160],
    }

    # 3. OpenRouter (test EVERY key k1..kN using single cached /api/v1/models catalog)
    or_keys = load_openrouter_keys()
    or_results: List[Dict[str, Any]] = []
    for idx, api_key in enumerate(or_keys, start=1):
        rem_credits = _measure_openrouter_credits(api_key, timeout_sec)
        free_only = bool(rem_credits is not None and rem_credits <= 0.0)
        models = _discover_openrouter_models(api_key, or_fallback, free_only=free_only, timeout_sec=timeout_sec, ttl_sec=ttl_sec)
        ok = False
        last_status: Optional[int] = None
        last_err = ""
        last_model = models[0] if models else ""
        for model in models[:4]:
            last_model = model
            status, _, err, _ = _http_json(
                "https://openrouter.ai/api/v1/chat/completions",
                {
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                    "User-Agent": "ChessLab/6.0",
                },
                payload={
                    "model": model,
                    "messages": [{"role": "user", "content": "ok"}],
                    "temperature": 0.0,
                    "max_tokens": 4,
                },
                timeout_sec=timeout_sec,
            )
            last_status = status
            last_err = err
            if status == 200:
                ok = True
                break
            if status == 404:
                continue
            break
        or_results.append({
            "id": f"k{idx}",
            "ok": ok,
            "httpStatus": 200 if ok else last_status,
            "model": last_model,
            "creditsRemaining": rem_credits,
            "freeOnlyEnforced": free_only,
            "labelAr": "200" if ok else format_status_label_ar(last_status, last_err),
            "errorSnippet": "" if ok else redact_secrets(last_err)[:160],
        })

    # Also ensure unused fallback args remain deterministic
    _ = (ua, gr_fallback)

    return {
        "checkedAtUtc": utc_now_iso(),
        "gemini": {"configuredCount": len(g_keys), "keys": g_results, "quotaSource": _LOCAL_QUOTA_LABEL},
        "groq": gr_res,
        "openrouter": {"configuredCount": len(or_keys), "keys": or_results},
    }


def format_key_check_report_ar(result: Dict[str, Any], github_quota: Optional[Dict[str, Any]] = None) -> str:
    """Format a secret-free Arabic diagnostic report for Telegram from check_all_ai_keys()."""
    lines = [
        f"فحص المفاتيح الفعلي — GitHub Actions (ChessLab {_lab_version_label()})",
        f"التوقيت (UTC): {result.get('checkedAtUtc') or utc_now_iso()}",
        "",
    ]

    gem = result.get("gemini") or {}
    g_keys = gem.get("keys") or []
    if not g_keys:
        lines.append("• Gemini: مفتاح مفقود (GEMINI_API_KEYS / GEMINI_API_KEY)")
    else:
        ok_cnt = sum(1 for k in g_keys if k.get("ok"))
        lines.append(f"• Gemini ({ok_cnt}/{len(g_keys)} يعمل) {_LOCAL_QUOTA_LABEL}:")
        for k in g_keys:
            tag = f"{k.get('id')} ({k.get('keyFormat') or 'key'})"
            if k.get("ok"):
                lines.append(f"  - {tag}: ✅ 200 ({k.get('model')}, {k.get('apiVersion')})")
            else:
                model_info = f" ({k.get('model')}, {k.get('apiVersion')})" if k.get("model") else ""
                err_info = f" — {k.get('errorSnippet')}" if k.get("errorSnippet") else ""
                lines.append(f"  - {tag}: ❌ {k.get('labelAr')}{model_info}{err_info}")

    gr = result.get("groq") or {}
    if not gr.get("configured"):
        lines.append("• Groq: مفتاح مفقود (GROQ_API_KEY)")
    else:
        rem_req = gr.get("remainingRequests")
        rem_tok = gr.get("remainingTokens")
        quota_note = (
            f"المتبقي (ترويسات API): طلبات={rem_req} | توكن={rem_tok}"
            if (rem_req or rem_tok)
            else _LOCAL_QUOTA_LABEL
        )
        if gr.get("ok"):
            lines.append(f"• Groq: ✅ 200 ({gr.get('model')}) — {quota_note}")
        else:
            err_info = f" — {gr.get('errorSnippet')}" if gr.get("errorSnippet") else ""
            lines.append(f"• Groq: ❌ {gr.get('labelAr')} ({gr.get('model')}){err_info} | {quota_note}")

    orr = result.get("openrouter") or {}
    or_keys = orr.get("keys") or []
    if not or_keys:
        lines.append("• OpenRouter: مفتاح مفقود (OPENROUTER_API_KEYS / OPENROUTER_API_KEY)")
    else:
        lines.append(f"• OpenRouter ({len(or_keys)} مفتاح):")
        for k in or_keys:
            bal = k.get("creditsRemaining")
            bal_note = f"الرصيد المقيس (API): {bal}" if bal is not None else _LOCAL_QUOTA_LABEL
            free_warn = " ⚠️ رصيد ≤ 0: مقيّد بنماذج :free المجانية فقط" if k.get("freeOnlyEnforced") else ""
            if k.get("ok"):
                lines.append(f"  - {k.get('id')}: ✅ 200 ({k.get('model')}) — {bal_note}{free_warn}")
            else:
                err_info = f" — {k.get('errorSnippet')}" if k.get("errorSnippet") else ""
                lines.append(f"  - {k.get('id')}: ❌ {k.get('labelAr')} ({k.get('model')}){err_info} — {bal_note}{free_warn}")

    if isinstance(github_quota, dict) and github_quota.get("configured"):
        if github_quota.get("httpStatus") == 200:
            lines.append(
                f"• GitHub API: ✅ 200 — المتبقي: {github_quota.get('remaining')} / {github_quota.get('limit')}"
            )
        else:
            err_info = f" — {github_quota.get('errorSnippet')}" if github_quota.get("errorSnippet") else ""
            lines.append(f"• GitHub API: ❌ HTTP {github_quota.get('httpStatus')}{err_info}")
    else:
        lines.append("• GitHub API: مفتاح مفقود (GITHUB_TOKEN)")

    return redact_secrets("\n".join(lines))[:3800]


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
            "whiteRating": game_meta.get("whiteRating"),
            "blackRating": game_meta.get("blackRating"),
            "timeControl": game_meta.get("timeControl"),
            "category": game_meta.get("category"),
            "halfmoveClock": game_meta.get("halfmoveClock"),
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
    """Run zero-edit review with unified priority: Gemini (all keys) -> Groq -> OpenRouter."""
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
        include_reason=True,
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

    # 1. Gemini FIRST (all keys rotated with independent cooldowns) — exclusive read-only semantic audit
    review_deadline = time.monotonic() + max(25, int((config.get("ai") or {}).get("reviewDeadlineSec") or 75))
    ver_label = _lab_version_label(config)
    gemini_prompt = (
        f"{constitution}\n\n"
        f"أنت مدقق دلالي عربي قراءة فقط لمختبر شطرنج ChessLab {ver_label} (بلا أي صلاحية تعديل كود أو تصعيد أو إنشاء عيوب blocker/significant/classification_mismatch/tactical_mate_error/logic_error).\n"
        "دورك الحصري: كشف أي تناقض نصي واضح في `reasonAr` مرتبط بحقل رقمي حقيقي داخل JSON المرفق، مع إرجاع ملاحظات `minor` فقط وبقيمة `expected` معيارية (أو قائمة فارغة `[]`).\n"
        "أعد JSON فقط بدون أي نص خارج JSON بالصيغة:\n"
        '{"verdict":"PASS|WARN","summary":"ملخص عربي موجز","arabicAuditNotes":"ملاحظات التدقيق الدلالي العربي",'
        '"defects":[{"fingerprint":"arabic_note:...","severity":"minor","category":"arabic_semantic_note",'
        '"affectedFiles":["scripts/analyze_pgn.py"],"evidence":{"ply":1,"fen":"","field":"classificationReasonAr","actual":"","numericField":"winLoss","numericValue":0.0,"expected":"best"},'
        '"rootCauseHypothesis":""}]}\n'
        f"DATA:\n{packet_str}"
    )
    gemini_raw, gemini_health = _call_gemini(
        gemini_prompt,
        config,
        cd,
        timeout_override_sec=12,
        deadline_monotonic=review_deadline,
    )
    gemini_obj = _extract_json_block(gemini_raw or "") or {}

    # 2. Groq FALLBACK (only called when Gemini fails/exhausted)
    groq_raw: Optional[str] = None
    groq_health: Dict[str, Any] = {"configured": bool(os.environ.get("GROQ_API_KEY", "").strip()), "skipped": True, "quotaSource": "احتياطي (لم يُحتج إليه بعد نجاح Gemini)"}
    groq_obj: Dict[str, Any] = {}

    openrouter_raw: Optional[str] = None
    or_health: Dict[str, Any] = {"configured": bool(load_openrouter_keys()), "skipped": True, "quotaSource": "احتياطي أخير (لم يُحتج إليه)"}
    or_obj: Dict[str, Any] = {}

    ops_prompt = (
        f"أنت مدقق دلالي عربي قراءة فقط لمختبر شطرنج ChessLab {ver_label} (بلا أي صلاحية تعديل أو تصعيد).\n"
        "دورك الحصري: التحقق من أي تناقض نصي في `reasonAr` مرتبط بحقل رقمي حقيقي داخل JSON. يُمنع إنشاء blocker/significant/classification_mismatch/tactical_mate_error/logic_error أو نص حر في `expected`.\n"
        "أعد JSON فقط بالصيغة: "
        '{"verdict":"OK|WARN","summary":"جملة عربية واحدة","defects":[]}.\n'
        f"DATA:\n{ops_packet_str}"
    )

    if not gemini_raw and time.monotonic() < review_deadline:
        groq_raw, groq_health = _call_groq(
            ops_prompt,
            config,
            cooldowns=cd,
            timeout_override_sec=12,
            deadline_monotonic=review_deadline,
        )
        groq_obj = _extract_json_block(groq_raw or "") or {}

        # 3. OpenRouter FINAL FALLBACK (only when BOTH Gemini & Groq fail/exhausted)
        if not groq_raw and time.monotonic() < review_deadline:
            openrouter_raw, or_health = _call_openrouter(
                ops_prompt,
                config,
                cooldowns=cd,
                timeout_override_sec=12,
                deadline_monotonic=review_deadline,
            )
            or_obj = _extract_json_block(openrouter_raw or "") or {}

    ai_defects: List[Dict[str, Any]] = []
    rejected_count = 0
    for src_obj in (gemini_obj, groq_obj, or_obj):
        acc, rej = validate_ai_defects(src_obj.get("defects"), str(game_meta.get("id")), valid_plies)
        ai_defects.extend(acc)
        rejected_count += rej

    def _verdict_label(parsed_obj: Dict[str, Any], raw_text: Optional[str], health_obj: Dict[str, Any], ok_fallback: str, is_gem: bool = False) -> str:
        if health_obj.get("skipped"):
            return "SKIPPED(priority)"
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
        "crossConflict": False,
        "geminiSummary": redact_secrets(str(gemini_obj.get("summary") or groq_obj.get("summary") or or_obj.get("summary") or ""))[:300],
        "arabicAuditNotes": redact_secrets(str(gemini_obj.get("arabicAuditNotes") or ""))[:400],
        "aiDefects": ai_defects,
        "rejectedUnverifiedClaims": rejected_count,
        "apiHealthPatch": {
            "gemini": gemini_health,
            "groq": groq_health,
            "openrouter": or_health,
        },
    }
