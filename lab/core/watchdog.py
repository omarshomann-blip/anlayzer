"""Graduated 20-minute self-healing watchdog for ChessLab.

Three-stage architecture (strictly respects the 4-file `lab/state/` contract):
- Stage 1 (Free deterministic checks, zero AI, zero Telegram when healthy):
  1. JSON integrity of `lab/state/{control,state,defects,seen_hashes}.json`.
  2. Storage & bloat check (1 MiB safe limit), duplicate `seen_hashes` cleanup,
     `error_hash` deduplication inside `defects.json`, safe compaction of OLD
     resolved (`verified_fixed`) records only — never deletes real results,
     `tuned_params.json`, or `lab/data/anchor83.sha256`.
  3. GitHub Actions health via REST API (stuck `in_progress` runs & repeated failures).
  4. Telegram Webhook health via `getWebhookInfo` (checks URL == `tele` worker &
     empty `last_error_message`; never prints bot token or secret).
  5. Static `cloudflare/worker.js` check (forbids `cache:` field inside `fetch(...)`)
     and `node --check cloudflare/worker.js`.
  6. `python3 -m py_compile` on `lab/main.py` & `lab/core/*.py` + `anchor83.sha256`.
- Stage 2 (Safe deterministic auto-repair):
  1. Restore corrupted JSON state file from last clean git commit (`git show`),
     or rebuild minimal v6.0 template if unrecoverable.
  2. Cancel stuck GitHub Actions runs exceeding timeout & clear stale run locks.
  3. Re-bind Telegram Webhook via `setWebhook` (`allowed_updates=["message","callback_query"]`,
     `drop_pending_updates=false`) when URL mismatches or webhook error repeats.
- Stage 3 (Constrained AI repair with circuit breaker):
  - Runs ONLY when a blocking code error remains after Stage 2.
  - Circuit breaker: max 2 attempts per `error_hash` per 6 hours (stored in `defects.json`).
  - Provider rotation: `GEMINI_API_KEYS` -> `GEMINI_API_KEY` -> `OPENROUTER_API_KEY` -> `GROQ_API_KEY`
    with automatic 429/401 cooldowns and strict Groq payload shrinking.
  - Strictly allowlisted targets ONLY: `lab/core/*.py`, `lab/main.py`, `cloudflare/worker.js`.
  - Mandatory verification gates before ANY commit/push; instant `git checkout` rollback on failure.
  - Commits starting with `[watchdog-fix]`, pushes with `git pull --rebase`, and automatically
    dispatches `deploy-worker.yml` if `cloudflare/worker.js` was patched.
  - Silent on healthy runs. Concise Arabic Telegram alert ONLY on:
    (1) completed auto-repair, (2) circuit-breaker exhaustion, or (3) critical storage bloat.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .ai_reviewer import (
    _discover_gemini_models,
    _extract_json_block,
    _http_json,
    _is_request_too_large,
    _shrink_prompt,
)
from .storage import (
    CONTROL_PATH,
    DEFECTS_PATH,
    REPO_ROOT,
    SEEN_HASHES_PATH,
    STATE_PATH,
    atomic_write_json,
    atomic_write_text,
    commit_and_push,
    format_repair_prompt_alert,
    get_lab_version,
    redact_secrets,
    send_telegram_text,
    utc_now_iso,
)

DEFAULT_WORKER_URL = "https://tele.o-m-a-r-s-ho-m-a-n-n.workers.dev"
MAX_STATE_BYTES = 1_048_576  # 1 MiB
STUCK_RUN_MINUTES = 60
MAX_AI_ATTEMPTS_PER_HASH = 2
CIRCUIT_BREAKER_WINDOW_SEC = 6 * 3600
COOLDOWN_429_SEC = 15 * 60
COOLDOWN_401_SEC = 60 * 60
MAX_PATCH_CHARS = 4000
MAX_LOG_CONTEXT_CHARS = 1600
DEPLOY_WORKFLOW_FILE = "deploy-worker.yml"

STATE_FILES: Tuple[Tuple[str, Path], ...] = (
    ("lab/state/control.json", CONTROL_PATH),
    ("lab/state/state.json", STATE_PATH),
    ("lab/state/defects.json", DEFECTS_PATH),
    ("lab/state/seen_hashes.json", SEEN_HASHES_PATH),
)

_MINIMAL_TEMPLATES: Dict[str, Dict[str, Any]] = {
    "lab/state/control.json": {
        "schemaVersion": "8.0",
        "command": "none",
        "commandId": None,
        "requestedAtUtc": None,
        "requestedBy": None,
        "forcePromptRequested": False,
    },
    "lab/state/state.json": {
        "schemaVersion": "8.0",
        "scriptRev": 800,
        "status": "PAUSED_MANUAL",
        "statusReason": "أُعيد إنشاء state.json بالقالب الأدنى الآمن بواسطة watchdog.",
        "commitSha": None,
        "analyzerHash": None,
        "lockedCommitSha": None,
        "lockedAnalyzerHash": None,
        "lockedAtUtc": None,
        "updateCycle": 0,
        "gamesSinceLastPrompt": {"total": 0, "chesscom": 0, "lichess": 0, "stockfish": 0, "edgeCase": 0},
        "totalGamesAllTime": 0,
        "currentGame": None,
        "lastGame": None,
        "openDefectsCount": {"blocker": 0, "significant": 0, "minor": 0},
        "lastPromptSent": None,
        "apiHealth": {
            "gemini": {"configuredCount": None, "okCount": None, "keys": [], "quotaSource": "لم يُقَس بعد", "lastCheckedUtc": None},
            "groq": {"configured": None, "httpStatus": None, "model": None, "remainingRequests": None, "remainingTokens": None, "quotaSource": "لم يُقَس بعد", "lastCheckedUtc": None},
            "openrouter": {"configured": None, "httpStatus": None, "model": None, "creditsRemaining": None, "quotaSource": "لم يُقَس بعد", "lastCheckedUtc": None},
            "github": {"configured": None, "httpStatus": None, "remaining": None, "limit": None, "resetUtc": None, "quotaSource": "لم يُقَس بعد", "lastCheckedUtc": None},
        },
        "lastError": None,
        "lastUpdatedUtc": None,
        "lastUpdatedCairo": None,
    },
    "lab/state/defects.json": {
        "schemaVersion": "8.0",
        "scriptRev": 800,
        "openDefects": [],
        "promptHistory": [],
    },
    "lab/state/seen_hashes.json": {
        "schemaVersion": "8.0",
        "limit": 5000,
        "hashes": [],
        "gameIds": [],
    },
}

_REQUIRED_KEYS: Dict[str, Tuple[str, ...]] = {
    "lab/state/control.json": ("schemaVersion", "command"),
    "lab/state/state.json": ("schemaVersion", "scriptRev", "status", "gamesSinceLastPrompt", "totalGamesAllTime", "openDefectsCount", "apiHealth"),
    "lab/state/defects.json": ("schemaVersion", "openDefects"),
    "lab/state/seen_hashes.json": ("schemaVersion", "hashes", "gameIds"),
}

_ALLOWLIST_RE = re.compile(r"^(?:cloudflare/worker\.js|lab/main\.py|lab/core/[A-Za-z0-9_]+\.py)$")


def compute_error_hash(kind: str, detail: str) -> str:
    norm = re.sub(r"\s+", " ", f"{kind}:{detail}".strip().lower())
    # Strip volatile timestamps/run IDs so repeats hash identically
    norm = re.sub(r"\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}z\b", "<ts>", norm)
    norm = re.sub(r"\brun[ =_-]*\d+\b", "run=<id>", norm)
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()[:16]


def is_allowed_patch_target(rel_path: str, repo_root: Path = REPO_ROOT) -> bool:
    """Strictly allow ONLY `lab/core/*.py`, `lab/main.py`, and `cloudflare/worker.js`."""
    clean = str(rel_path or "").strip().replace("\\", "/")
    if not clean or clean.startswith("/") or ".." in clean.split("/"):
        return False
    if not _ALLOWLIST_RE.match(clean):
        return False
    target = repo_root / clean
    if target.is_symlink():
        return False
    try:
        resolved = target.resolve()
        root_resolved = repo_root.resolve()
        resolved.relative_to(root_resolved)
    except Exception:
        return False
    return target.is_file()


def _strip_js_comments(source: str) -> str:
    out = re.sub(r"/\*[\s\S]*?\*/", "", source)
    out = re.sub(r"//[^\n]*", "", out)
    return out


def detect_worker_fetch_cache_option(worker_source: str) -> Optional[str]:
    """Return offending snippet if `cloudflare/worker.js` passes `cache:` inside `fetch`/`fetchImpl`."""
    stripped = _strip_js_comments(worker_source)
    for m in re.finditer(r"\b(?:fetch|fetchImpl)\s*\(", stripped):
        start = m.end()
        # Scan up to the matching closing paren for this fetch call
        depth = 1
        idx = start
        while idx < len(stripped) and depth > 0:
            ch = stripped[idx]
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            idx += 1
        call_body = stripped[start:idx]
        hit = re.search(r"(?:^|[{,\s])cache\s*:\s*[^,}\n]+", call_body)
        if hit:
            return hit.group(0).strip()[:120]
    return None


def _run_cmd(args: Sequence[str], cwd: Path = REPO_ROOT, timeout: int = 45) -> Tuple[int, str]:
    try:
        res = subprocess.run(
            list(args),
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        return res.returncode, redact_secrets(combined)[:2000]
    except FileNotFoundError:
        return 127, f"command not found: {args[0]}"
    except subprocess.TimeoutExpired:
        return 124, f"command timed out: {args[0]}"
    except Exception as exc:
        return 1, redact_secrets(str(exc))[:400]


def _parse_iso_ts(val: Optional[str]) -> Optional[float]:
    if not val or not isinstance(val, str):
        return None
    try:
        dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def _get_github_env() -> Tuple[str, str, str]:
    token = (os.environ.get("GITHUB_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    branch = os.environ.get("GITHUB_REF_NAME", "").strip() or "main"
    return token, repo, branch


def _gh_api(
    method: str,
    path: str,
    token: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout_sec: int = 20,
) -> Tuple[Optional[int], Optional[Dict[str, Any]], str]:
    url = f"https://api.github.com{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "ChessLab-Watchdog/6.0",
        },
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            if not raw.strip():
                return resp.status, {}, ""
            return resp.status, json.loads(raw), ""
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        return exc.code, None, redact_secrets(body[:180])
    except Exception as exc:
        return None, None, redact_secrets(str(exc)[:180])


def _get_expected_worker_url() -> str:
    raw = os.environ.get("CLOUDFLARE_WORKER_URL", "").strip().rstrip("/")
    return raw or DEFAULT_WORKER_URL


def _tg_api(method: str, payload: Optional[Dict[str, Any]] = None, timeout_sec: int = 20) -> Tuple[bool, Dict[str, Any], str]:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        return False, {}, "TELEGRAM_BOT_TOKEN missing"
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = json.dumps(payload or {}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "User-Agent": "ChessLab-Watchdog/6.0"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            parsed = json.loads(resp.read().decode("utf-8", errors="replace"))
            return bool(parsed.get("ok")), parsed, ""
    except urllib.error.HTTPError as exc:
        # Never leak token in logs
        return False, {}, f"HTTP {exc.code}"
    except Exception as exc:
        return False, {}, type(exc).__name__


def _restore_json_from_git(rel_path: str, repo_root: Path = REPO_ROOT) -> Optional[Dict[str, Any]]:
    for ref in ("HEAD", "HEAD~1", "HEAD~2", "HEAD~3", "HEAD~4", "HEAD~5"):
        rc, out = _run_cmd(["git", "show", f"{ref}:{rel_path}"], cwd=repo_root, timeout=15)
        if rc != 0 or not out.strip():
            continue
        try:
            obj = json.loads(out)
            if isinstance(obj, dict) and all(k in obj for k in _REQUIRED_KEYS.get(rel_path, ())):
                return obj
        except Exception:
            continue
    return None


def _ensure_watchdog_meta(defects: Dict[str, Any]) -> Dict[str, Any]:
    wd = defects.get("watchdog")
    if not isinstance(wd, dict):
        wd = {}
    if not isinstance(wd.get("errors"), dict):
        wd["errors"] = {}
    if not isinstance(wd.get("cooldowns"), dict):
        wd["cooldowns"] = {}
    defects["watchdog"] = wd
    return wd


def _dedupe_and_compact_defects(defects: Dict[str, Any], max_bytes: int = MAX_STATE_BYTES) -> Tuple[bool, int]:
    """Merge duplicate `openDefects` by `error_hash` and trim ONLY old `verified_fixed` entries when oversized."""
    changed = False
    merged_count = 0
    rows = defects.get("openDefects")
    if isinstance(rows, list) and rows:
        by_hash: Dict[str, Dict[str, Any]] = {}
        order: List[str] = []
        now_iso = utc_now_iso()
        for item in rows:
            if not isinstance(item, dict):
                changed = True
                continue
            fp = str(item.get("fingerprint") or item.get("category") or "unknown")
            eh = str(item.get("error_hash") or compute_error_hash("defect", fp))
            if eh not in by_hash:
                entry = dict(item)
                entry["error_hash"] = eh
                entry["occurrenceCount"] = int(entry.get("occurrenceCount") or 1)
                entry.setdefault("firstSeenUtc", entry.get("createdAtUtc") or now_iso)
                entry.setdefault("lastSeenUtc", entry.get("updatedAtUtc") or now_iso)
                by_hash[eh] = entry
                order.append(eh)
            else:
                changed = True
                merged_count += 1
                existing = by_hash[eh]
                existing["occurrenceCount"] = int(existing.get("occurrenceCount") or 1) + int(item.get("occurrenceCount") or 1)
                g_ids = list(dict.fromkeys((existing.get("distinctGameIds") or []) + (item.get("distinctGameIds") or [])))
                if g_ids:
                    existing["distinctGameIds"] = g_ids
                first_cand = item.get("firstSeenUtc") or item.get("createdAtUtc")
                if first_cand and str(first_cand) < str(existing.get("firstSeenUtc") or "9999"):
                    existing["firstSeenUtc"] = first_cand
                last_cand = item.get("lastSeenUtc") or item.get("updatedAtUtc") or now_iso
                if str(last_cand) > str(existing.get("lastSeenUtc") or ""):
                    existing["lastSeenUtc"] = last_cand
        if changed:
            defects["openDefects"] = [by_hash[h] for h in order]

    # Compact ONLY old resolved (`verified_fixed`) records if file would exceed max_bytes
    encoded_len = len(json.dumps(defects, ensure_ascii=False).encode("utf-8"))
    if encoded_len > max_bytes and isinstance(defects.get("openDefects"), list):
        active = [d for d in defects["openDefects"] if d.get("status") != "verified_fixed"]
        resolved = [d for d in defects["openDefects"] if d.get("status") == "verified_fixed"]
        if resolved:
            resolved.sort(key=lambda r: str(r.get("lastSeenUtc") or ""))
            # Keep newest 20 resolved entries; drop oldest resolved only
            kept_resolved = resolved[-20:]
            if len(kept_resolved) < len(resolved):
                defects["openDefects"] = active + kept_resolved
                changed = True
        ph = defects.get("promptHistory")
        if isinstance(ph, list) and len(ph) > 30:
            defects["promptHistory"] = ph[-30:]
            changed = True
    return changed, merged_count


def _dedupe_seen_hashes(seen: Dict[str, Any]) -> Tuple[bool, int]:
    changed = False
    removed = 0
    cap = max(100, int(seen.get("limit") or 5000))
    for key in ("hashes", "gameIds"):
        raw = seen.get(key)
        if not isinstance(raw, list):
            seen[key] = []
            changed = True
            continue
        deduped = list(dict.fromkeys(str(x) for x in raw if x))
        removed += len(raw) - len(deduped)
        if len(deduped) > cap:
            removed += len(deduped) - cap
            deduped = deduped[-cap:]
        if deduped != raw:
            seen[key] = deduped
            changed = True
    return changed, removed


def check_and_repair_state_files(repo_root: Path = REPO_ROOT) -> Dict[str, Any]:
    """Stage 1 + Stage 2 for the 4 unified `lab/state/*.json` files."""
    repaired_files: List[str] = []
    compacted_files: List[str] = []
    critical_bloat: List[str] = []
    loaded: Dict[str, Dict[str, Any]] = {}
    notes: List[str] = []

    for rel, path in STATE_FILES:
        abs_path = repo_root / rel if repo_root != REPO_ROOT else path
        needs_restore = False
        obj: Optional[Dict[str, Any]] = None
        if not abs_path.is_file():
            needs_restore = True
        else:
            try:
                parsed = json.loads(abs_path.read_text(encoding="utf-8"))
                if not isinstance(parsed, dict) or not all(k in parsed for k in _REQUIRED_KEYS[rel]):
                    needs_restore = True
                else:
                    obj = parsed
            except Exception:
                needs_restore = True

        if needs_restore:
            restored = _restore_json_from_git(rel, repo_root=repo_root)
            if restored is not None:
                obj = restored
                notes.append(f"استعادة {rel} من آخر commit سليم")
            else:
                obj = json.loads(json.dumps(_MINIMAL_TEMPLATES[rel]))
                ver, rev = get_lab_version()
                obj["schemaVersion"] = ver
                if "scriptRev" in obj:
                    obj["scriptRev"] = rev
                notes.append(f"إعادة بناء {rel} بالقالب الأدنى الآمن")
            atomic_write_json(abs_path, obj)
            repaired_files.append(rel)

        assert obj is not None
        loaded[rel] = obj

    # Deduplicate / compact seen_hashes.json and defects.json safely
    seen_changed, seen_removed = _dedupe_seen_hashes(loaded["lab/state/seen_hashes.json"])
    if seen_changed:
        atomic_write_json(repo_root / "lab/state/seen_hashes.json", loaded["lab/state/seen_hashes.json"])
        compacted_files.append("lab/state/seen_hashes.json")
        notes.append(f"تنظيف {seen_removed} مدخلاً مكرراً/زائداً في seen_hashes.json")

    def_changed, def_merged = _dedupe_and_compact_defects(loaded["lab/state/defects.json"])
    if def_changed:
        atomic_write_json(repo_root / "lab/state/defects.json", loaded["lab/state/defects.json"])
        compacted_files.append("lab/state/defects.json")
        notes.append(f"دمج {def_merged} خطأ مكرر / ضغط السجلات المحلولة القديمة في defects.json")

    # Size guard (> 1 MiB)
    for rel, path in STATE_FILES:
        abs_path = repo_root / rel if repo_root != REPO_ROOT else path
        if abs_path.is_file() and abs_path.stat().st_size > MAX_STATE_BYTES:
            critical_bloat.append(f"{rel} ({abs_path.stat().st_size // 1024} KB)")

    return {
        "loaded": loaded,
        "repairedFiles": repaired_files,
        "compactedFiles": compacted_files,
        "criticalBloat": critical_bloat,
        "notes": notes,
    }


def check_and_repair_github_actions(
    state: Dict[str, Any],
    now_ts: Optional[float] = None,
) -> Dict[str, Any]:
    """Check stuck/failed runs via GitHub API, cancel stuck ones, and clear stale run locks."""
    token, repo, _branch = _get_github_env()
    now = now_ts if now_ts is not None else time.time()
    result: Dict[str, Any] = {
        "checked": False,
        "cancelledRuns": [],
        "staleLockCleared": False,
        "failedRuns": [],
        "actionsNotes": [],
    }
    if not token or not repo:
        return result

    self_run_id = os.environ.get("GITHUB_RUN_ID", "").strip()
    status, data, err = _gh_api("GET", f"/repos/{repo}/actions/runs?per_page=20", token)
    if status != 200 or not isinstance(data, dict):
        result["actionsNotes"].append(f"GitHub Actions API HTTP {status}: {err[:80]}")
        return result

    result["checked"] = True
    runs = data.get("workflow_runs") or []
    last_check_ts = _parse_iso_ts((state.get("watchdog") or {}).get("lastCheckUtc")) or 0.0
    active_non_watchdog = False

    for r in runs:
        if not isinstance(r, dict):
            continue
        rid = str(r.get("id") or "")
        wf_name = str(r.get("name") or r.get("path") or "workflow")
        r_status = str(r.get("status") or "")
        conclusion = str(r.get("conclusion") or "")
        created_ts = _parse_iso_ts(r.get("created_at")) or now
        updated_ts = _parse_iso_ts(r.get("updated_at")) or created_ts
        age_min = (now - created_ts) / 60.0

        if r_status in ("in_progress", "queued", "waiting"):
            if rid == self_run_id:
                continue
            if "watchdog" not in wf_name.lower() and "ai-watchdog" not in str(r.get("path") or "").lower():
                active_non_watchdog = True
            if age_min >= STUCK_RUN_MINUTES:
                c_status, _, _ = _gh_api("POST", f"/repos/{repo}/actions/runs/{rid}/cancel", token)
                if c_status in (200, 202, 204):
                    result["cancelledRuns"].append(f"{wf_name}#{rid}")
                    result["actionsNotes"].append(f"إلغاء تشغيل معلّق {wf_name}#{rid} ({age_min:.0f} د)")
        elif conclusion == "failure" and updated_ts > last_check_ts:
            if "ai-watchdog" in str(r.get("path") or "").lower():
                continue
            result["failedRuns"].append({
                "id": rid,
                "name": wf_name,
                "path": str(r.get("path") or ""),
                "updatedAt": str(r.get("updated_at") or ""),
            })

    # Clear stale currentGame lock if no real non-watchdog run is active
    if state.get("currentGame") and not active_non_watchdog:
        state["currentGame"] = None
        result["staleLockCleared"] = True
        result["actionsNotes"].append("إزالة قفل currentGame المتعطل لعدم وجود تشغيل نشط")

    return result


def check_and_repair_webhook() -> Dict[str, Any]:
    """Check Telegram getWebhookInfo and auto-rebind via setWebhook if URL or error is unhealthy."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    secret = os.environ.get("WEBHOOK_SECRET", "").strip()
    expected = _get_expected_worker_url()
    res: Dict[str, Any] = {
        "checked": False,
        "ok": True,
        "repaired": False,
        "note": "",
        "error": "",
    }
    if not token:
        return res

    ok, info, err = _tg_api("getWebhookInfo", {})
    if not ok:
        res["checked"] = True
        res["ok"] = False
        res["error"] = f"getWebhookInfo failed: {err}"
        return res

    result = info.get("result") or {}
    cur_url = str(result.get("url") or "").strip().rstrip("/")
    last_err = str(result.get("last_error_message") or "").strip()
    res["checked"] = True

    if cur_url == expected and not last_err:
        return res

    res["ok"] = False
    reason = f"url_mismatch ({cur_url or 'empty'} != {expected})" if cur_url != expected else f"last_error_message={last_err[:120]}"
    if not secret:
        res["error"] = f"Webhook يحتاج إعادة ربط ({reason}) لكن WEBHOOK_SECRET غير متوفر"
        return res

    bind_ok, _, bind_err = _tg_api("setWebhook", {
        "url": expected,
        "secret_token": secret,
        "allowed_updates": ["message", "callback_query"],
        "drop_pending_updates": False,
    })
    if bind_ok:
        res["ok"] = True
        res["repaired"] = True
        res["note"] = f"إعادة ربط Telegram Webhook تلقائياً ({reason})"
    else:
        res["error"] = f"فشل إعادة ربط Webhook ({reason}): {bind_err}"
    return res


def check_code_and_anchor(repo_root: Path = REPO_ROOT) -> List[Dict[str, str]]:
    """Run deterministic code integrity checks and return list of blocking code issues."""
    issues: List[Dict[str, str]] = []

    worker_path = repo_root / "cloudflare" / "worker.js"
    if worker_path.is_file():
        src = worker_path.read_text(encoding="utf-8", errors="replace")
        cache_hit = detect_worker_fetch_cache_option(src)
        if cache_hit:
            issues.append({
                "kind": "worker_fetch_cache_option",
                "targetFile": "cloudflare/worker.js",
                "detail": f"تم اكتشاف خيار غير مدعوم داخل fetch في Cloudflare Workers: {cache_hit}",
            })
        rc, out = _run_cmd(["node", "--check", str(worker_path)], cwd=repo_root, timeout=20)
        if rc not in (0, 127):
            issues.append({
                "kind": "worker_syntax_error",
                "targetFile": "cloudflare/worker.js",
                "detail": f"فشل node --check: {out[:400]}",
            })

    # Python syntax check on lab files
    py_targets: List[str] = []
    main_py = repo_root / "lab" / "main.py"
    if main_py.is_file():
        py_targets.append(str(main_py))
    core_dir = repo_root / "lab" / "core"
    if core_dir.is_dir():
        py_targets.extend(str(p) for p in sorted(core_dir.glob("*.py")))
    if py_targets:
        rc, out = _run_cmd([sys.executable, "-m", "py_compile", *py_targets], cwd=repo_root, timeout=30)
        if rc != 0:
            # Best-effort detect offending target file from py_compile output
            m = re.search(r"(lab/(?:main\.py|core/[A-Za-z0-9_]+\.py))", out)
            issues.append({
                "kind": "python_syntax_error",
                "targetFile": m.group(1) if m else "lab/main.py",
                "detail": f"فشل py_compile: {out[:450]}",
            })

    # Anchor 83 integrity check (read-only; NEVER auto-modified)
    anchor_file = repo_root / "lab" / "data" / "anchor83.sha256"
    if anchor_file.is_file():
        rc, out = _run_cmd(["sha256sum", "-c", str(anchor_file)], cwd=repo_root, timeout=20)
        if rc not in (0, 127):
            issues.append({
                "kind": "anchor83_checksum_mismatch",
                "targetFile": "",
                "detail": f"فشل التحقق من anchor83.sha256: {out[:300]}",
            })

    return issues


def _load_watchdog_gemini_keys() -> List[Tuple[str, str]]:
    """Return ordered unique Gemini keys labeled by env source: GEMINI_API_KEYS first, then GEMINI_API_KEY."""
    out: List[Tuple[str, str]] = []
    seen = set()

    multi = os.environ.get("GEMINI_API_KEYS", "").strip()
    if multi:
        items: List[str] = []
        if multi.startswith("["):
            try:
                parsed = json.loads(multi)
                if isinstance(parsed, list):
                    items = [str(x) for x in parsed]
            except Exception:
                items = re.split(r"[\s,;]+", multi)
        else:
            items = re.split(r"[\s,;]+", multi)
        for i, raw in enumerate(items, start=1):
            k = raw.strip().strip('"').strip("'")
            if len(k) >= 12 and k not in seen:
                seen.add(k)
                out.append((f"gemini_keys_{i}", k))

    single = os.environ.get("GEMINI_API_KEY", "").strip()
    if len(single) >= 12 and single not in seen:
        seen.add(single)
        out.append(("gemini_single", single))

    return out


def _call_ai_for_patch(
    prompt: str,
    cooldowns: Dict[str, float],
    now_ts: Optional[float] = None,
) -> Tuple[Optional[str], Optional[str]]:
    """Rotate strictly: GEMINI_API_KEYS -> GEMINI_API_KEY -> OPENROUTER_API_KEY -> GROQ_API_KEY."""
    now = now_ts if now_ts is not None else time.time()

    # 1 & 2: Gemini multi-key then single key
    for label, key in _load_watchdog_gemini_keys():
        if float(cooldowns.get(label, 0.0)) > now:
            continue
        models = _discover_gemini_models(key, ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"], 15)
        for model in models:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={key}"
            body = {
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"temperature": 0.0, "maxOutputTokens": 1200},
            }
            status, data, _, _ = _http_json(
                url,
                {"Content-Type": "application/json", "User-Agent": "ChessLab-Watchdog/6.0"},
                payload=body,
                timeout_sec=25,
            )
            if status == 200 and isinstance(data, dict):
                candidates = data.get("candidates") or []
                parts = (((candidates[0] if candidates else {}).get("content") or {}).get("parts")) or []
                text = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
                if text:
                    return text, label
            if status == 429:
                cooldowns[label] = now + COOLDOWN_429_SEC
                break
            if status == 401 or status == 403:
                cooldowns[label] = now + COOLDOWN_401_SEC
                break
            if status == 404:
                continue
            break

    # 3: OpenRouter
    or_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if or_key and float(cooldowns.get("openrouter", 0.0)) <= now:
        or_models = ["meta-llama/llama-3.3-70b-instruct:free", "qwen/qwen3-8b:free", "google/gemma-3-27b-it:free"]
        compact_prompt = _shrink_prompt(prompt, 3200)
        for model in or_models:
            status, data, _, _ = _http_json(
                "https://openrouter.ai/api/v1/chat/completions",
                {
                    "Authorization": f"Bearer {or_key}",
                    "Content-Type": "application/json",
                    "User-Agent": "ChessLab-Watchdog/6.0",
                },
                payload={
                    "model": model,
                    "messages": [{"role": "user", "content": compact_prompt}],
                    "temperature": 0.0,
                    "max_tokens": 900,
                },
                timeout_sec=25,
            )
            if status == 200 and isinstance(data, dict):
                choices = data.get("choices") or []
                msg = ((choices[0] if choices else {}).get("message") or {}).get("content")
                if msg:
                    return str(msg).strip(), f"openrouter:{model}"
            if status == 429:
                cooldowns["openrouter"] = now + COOLDOWN_429_SEC
                continue
            if status in (401, 403):
                cooldowns["openrouter"] = now + COOLDOWN_401_SEC
                break
            if status == 404:
                continue
            break

    # 4: Groq (strictly compacted payload to avoid HTTP 429 Request too large)
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    if groq_key and float(cooldowns.get("groq", 0.0)) <= now:
        groq_models = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"]
        base_prompt = _shrink_prompt(prompt, 2200)
        for model in groq_models:
            attempts = [(base_prompt, 650), (_shrink_prompt(base_prompt, 1200), 420)]
            for idx, (cand, max_tok) in enumerate(attempts):
                status, data, err_text, _ = _http_json(
                    "https://api.groq.com/openai/v1/chat/completions",
                    {
                        "Authorization": f"Bearer {groq_key}",
                        "Content-Type": "application/json",
                        "User-Agent": "Mozilla/5.0 ChessLab-Watchdog/6.0",
                    },
                    payload={
                        "model": model,
                        "messages": [{"role": "user", "content": cand}],
                        "temperature": 0.0,
                        "max_tokens": max_tok,
                    },
                    timeout_sec=25,
                )
                if status == 200 and isinstance(data, dict):
                    choices = data.get("choices") or []
                    msg = ((choices[0] if choices else {}).get("message") or {}).get("content")
                    if msg:
                        return str(msg).strip(), f"groq:{model}"
                if _is_request_too_large(status, err_text) and idx + 1 < len(attempts):
                    continue
                if status == 429:
                    cooldowns["groq"] = now + COOLDOWN_429_SEC
                    break
                if status in (401, 403):
                    cooldowns["groq"] = now + COOLDOWN_401_SEC
                    return None, None
                break

    return None, None


def verify_patched_target(rel_path: str, repo_root: Path = REPO_ROOT) -> Tuple[bool, str]:
    """Mandatory verification gates BEFORE any git commit or push."""
    target = repo_root / rel_path
    if rel_path == "cloudflare/worker.js":
        src = target.read_text(encoding="utf-8", errors="replace")
        cache_hit = detect_worker_fetch_cache_option(src)
        if cache_hit:
            return False, f"بوابة الفحص رفضت وجود cache داخل fetch: {cache_hit}"
        rc, out = _run_cmd(["node", "--check", str(target)], cwd=repo_root, timeout=20)
        if rc != 0:
            return False, f"فشل node --check: {out[:260]}"
        return True, "node --check + فحص خلو fetch من cache: ناجح"

    if rel_path.endswith(".py"):
        py_files = [str(repo_root / "lab" / "main.py")] if (repo_root / "lab" / "main.py").is_file() else []
        if (repo_root / "lab" / "core").is_dir():
            py_files.extend(str(p) for p in sorted((repo_root / "lab" / "core").glob("*.py")))
        rc, out = _run_cmd([sys.executable, "-m", "py_compile", *py_files], cwd=repo_root, timeout=30)
        if rc != 0:
            return False, f"فشل py_compile: {out[:260]}"
        anchor_file = repo_root / "lab" / "data" / "anchor83.sha256"
        if anchor_file.is_file():
            a_rc, a_out = _run_cmd(["sha256sum", "-c", str(anchor_file)], cwd=repo_root, timeout=20)
            if a_rc not in (0, 127):
                return False, f"فشل anchor83.sha256: {a_out[:200]}"
        return True, "py_compile + فحص anchor83.sha256: ناجح"

    return False, f"ملف غير مدعوم في بوابة التحقق: {rel_path}"


def apply_constrained_ai_patch(
    issue: Dict[str, str],
    defects: Dict[str, Any],
    repo_root: Path = REPO_ROOT,
    now_ts: Optional[float] = None,
) -> Dict[str, Any]:
    """Stage 3: Constrained AI search/replace repair guarded by circuit breaker & tests."""
    now = now_ts if now_ts is not None else time.time()
    wd = _ensure_watchdog_meta(defects)
    errors_map: Dict[str, Any] = wd["errors"]
    cooldowns: Dict[str, float] = wd["cooldowns"]

    err_hash = compute_error_hash(issue.get("kind", "error"), issue.get("detail", ""))
    target_rel = str(issue.get("targetFile") or "").strip()
    rec = errors_map.get(err_hash) if isinstance(errors_map.get(err_hash), dict) else {}

    last_attempt_ts = float(rec.get("lastAttemptTs") or 0.0)
    attempts = int(rec.get("attempts") or 0)
    if now - last_attempt_ts >= CIRCUIT_BREAKER_WINDOW_SEC:
        attempts = 0

    if attempts >= MAX_AI_ATTEMPTS_PER_HASH:
        return {
            "status": "circuit_breaker",
            "errorHash": err_hash,
            "diagnosis": str(rec.get("lastDiagnosis") or issue.get("detail") or "")[:300],
            "notified": bool(rec.get("breakerNotified", False)),
        }

    if not target_rel or not is_allowed_patch_target(target_rel, repo_root=repo_root):
        rec.update({
            "attempts": attempts + 1,
            "lastAttemptTs": now,
            "lastAttemptUtc": utc_now_iso(),
            "lastDiagnosis": redact_secrets(issue.get("detail", ""))[:300],
            "status": "manual_required",
        })
        errors_map[err_hash] = rec
        return {
            "status": "disallowed_target",
            "errorHash": err_hash,
            "diagnosis": rec["lastDiagnosis"],
        }

    target_path = repo_root / target_rel
    file_text = target_path.read_text(encoding="utf-8", errors="replace")
    snippet_context = file_text[:MAX_LOG_CONTEXT_CHARS]
    if issue.get("kind") == "worker_fetch_cache_option":
        m = re.search(r"cache\s*:\s*[^,}\n]+", file_text)
        if m:
            lo = max(0, m.start() - 350)
            hi = min(len(file_text), m.end() + 350)
            snippet_context = file_text[lo:hi]

    prompt = (
        "أنت مُصلح ذاتي مقيّد لمشروع ChessLab. أعد JSON فقط بدون أي نص خارجي:\n"
        '{"diagnosis":"تشخيص عربي موجز","targetFile":"' + target_rel + '","search":"نص حرفي فريد من الملف","replace":"النص البديل الدقيق"}\n'
        "يُمنع أي تغيير غير لازم أو تعديل أي ملف آخر.\n"
        f"ERROR:\n{redact_secrets(issue.get('detail', ''))[:500]}\n"
        f"DATA:\nFILE={target_rel}\n{snippet_context}"
    )

    raw_reply, provider = _call_ai_for_patch(prompt, cooldowns, now_ts=now)
    parsed = _extract_json_block(raw_reply or "") if raw_reply else None
    if not parsed:
        rec.update({
            "attempts": attempts + 1,
            "lastAttemptTs": now,
            "lastAttemptUtc": utc_now_iso(),
            "lastDiagnosis": redact_secrets(issue.get("detail", ""))[:300],
            "status": "ai_unavailable",
        })
        errors_map[err_hash] = rec
        return {"status": "ai_failed", "errorHash": err_hash, "diagnosis": rec["lastDiagnosis"]}

    ai_target = str(parsed.get("targetFile") or "").strip()
    search_txt = str(parsed.get("search") or "")
    replace_txt = str(parsed.get("replace") or "")
    diagnosis = redact_secrets(str(parsed.get("diagnosis") or issue.get("detail") or ""))[:300]

    if (
        not is_allowed_patch_target(ai_target, repo_root=repo_root)
        or ai_target != target_rel
        or not search_txt
        or search_txt == replace_txt
        or len(search_txt) > MAX_PATCH_CHARS
        or len(replace_txt) > MAX_PATCH_CHARS
        or file_text.count(search_txt) != 1
    ):
        rec.update({
            "attempts": attempts + 1,
            "lastAttemptTs": now,
            "lastAttemptUtc": utc_now_iso(),
            "lastDiagnosis": diagnosis,
            "status": "invalid_patch",
        })
        errors_map[err_hash] = rec
        return {"status": "invalid_patch", "errorHash": err_hash, "diagnosis": diagnosis}

    patched_text = file_text.replace(search_txt, replace_txt, 1)
    atomic_write_text(target_path, patched_text)

    ok, verify_msg = verify_patched_target(target_rel, repo_root=repo_root)
    if not ok:
        # Mandatory immediate rollback — NEVER leave broken code on disk or push it
        _run_cmd(["git", "checkout", "--", target_rel], cwd=repo_root, timeout=15)
        if target_path.read_text(encoding="utf-8", errors="replace") != file_text:
            atomic_write_text(target_path, file_text)
        rec.update({
            "attempts": attempts + 1,
            "lastAttemptTs": now,
            "lastAttemptUtc": utc_now_iso(),
            "lastDiagnosis": f"{diagnosis} | {verify_msg}",
            "status": "verify_failed",
        })
        errors_map[err_hash] = rec
        return {
            "status": "verify_failed",
            "errorHash": err_hash,
            "targetFile": target_rel,
            "diagnosis": rec["lastDiagnosis"],
            "verifyMsg": verify_msg,
        }

    rec.update({
        "attempts": attempts + 1,
        "lastAttemptTs": now,
        "lastAttemptUtc": utc_now_iso(),
        "lastDiagnosis": diagnosis,
        "status": "fixed",
        "breakerNotified": False,
        "provider": provider,
    })
    errors_map[err_hash] = rec
    return {
        "status": "fixed",
        "errorHash": err_hash,
        "targetFile": target_rel,
        "diagnosis": diagnosis,
        "verifyMsg": verify_msg,
        "provider": provider,
    }


def _dispatch_deploy_worker() -> Tuple[bool, str]:
    token, repo, branch = _get_github_env()
    if not token or not repo:
        return False, "Missing GITHUB_TOKEN/GITHUB_REPOSITORY"
    status, _, err = _gh_api(
        "POST",
        f"/repos/{repo}/actions/workflows/{DEPLOY_WORKFLOW_FILE}/dispatches",
        token,
        payload={"ref": branch},
    )
    if status in (200, 201, 204):
        return True, "تم تفعيل نشر deploy-worker.yml تلقائياً"
    return False, f"تعذر تفعيل deploy-worker.yml (HTTP {status}: {err[:80]})"


def run_watchdog(repo_root: Path = REPO_ROOT) -> int:
    """Execute one complete 3-stage watchdog pass."""
    now_iso = utc_now_iso()
    repaired_actions: List[str] = []
    alerts: List[str] = []
    code_files_patched: List[str] = []
    state_dirty = False
    defects_dirty = False

    # Stage 1 + 2A: State files integrity & safe deduplication/compaction
    sf = check_and_repair_state_files(repo_root=repo_root)
    state = sf["loaded"]["lab/state/state.json"]
    defects = sf["loaded"]["lab/state/defects.json"]
    if sf["repairedFiles"] or sf["compactedFiles"]:
        state_dirty = True
        defects_dirty = defects_dirty or ("lab/state/defects.json" in sf["repairedFiles"] + sf["compactedFiles"])
        repaired_actions.extend(sf["notes"])

    if sf["criticalBloat"]:
        alerts.append(
            "تضخم تخزين حرج في ملفات الحالة بعد الضغط الآمن:\n- " + "\n- ".join(sf["criticalBloat"])
        )

    # Stage 1 + 2B: GitHub Actions stuck runs & stale locks
    gh_res = check_and_repair_github_actions(state)
    if gh_res["cancelledRuns"] or gh_res["staleLockCleared"]:
        state_dirty = True
        repaired_actions.extend(gh_res["actionsNotes"])

    # Stage 1 + 2C: Telegram Webhook health & auto-rebind
    wh_res = check_and_repair_webhook()
    if wh_res["repaired"]:
        repaired_actions.append(wh_res["note"])
    elif wh_res["checked"] and not wh_res["ok"] and wh_res["error"]:
        alerts.append(f"خلل في ربط Webhook تليجرام:\n{wh_res['error']}")

    # Stage 1D: Deterministic code & anchor integrity checks
    code_issues = check_code_and_anchor(repo_root=repo_root)

    # Stage 3: Constrained AI repair ONLY if blocking code issues remain
    wd_meta = _ensure_watchdog_meta(defects)
    for issue in code_issues:
        patch_res = apply_constrained_ai_patch(issue, defects, repo_root=repo_root)
        defects_dirty = True
        p_status = patch_res["status"]
        if p_status == "fixed":
            t_file = patch_res["targetFile"]
            code_files_patched.append(t_file)
            repaired_actions.append(
                f"إصلاح آلي لملف {t_file} ({patch_res.get('provider')}): {patch_res['diagnosis']} — التحقق: {patch_res['verifyMsg']}"
            )
        elif p_status == "circuit_breaker":
            if not patch_res.get("notified"):
                eh = patch_res["errorHash"]
                if isinstance(wd_meta["errors"].get(eh), dict):
                    wd_meta["errors"][eh]["breakerNotified"] = True
                alerts.append(
                    f"وصل الخطأ `{eh}` لحد قاطع الدائرة (محاولتان خلال 6 ساعات) ويحتاج تدخلاً عبر Google AI Studio:\n{patch_res['diagnosis']}"
                )
        elif p_status in ("verify_failed", "invalid_patch", "disallowed_target", "ai_failed"):
            alerts.append(
                f"فشل الإصلاح الآلي ({p_status}) للخطأ `{patch_res['errorHash']}` وتم التراجع بأمان:\n{patch_res['diagnosis']}"
            )

    # Record healthy timestamp in memory ONLY when nothing changed and no issues occurred
    if not repaired_actions and not code_files_patched and not state_dirty and not defects_dirty and not alerts:
        print(f"[watchdog] ALL_HEALTHY at {now_iso} (no commit, no AI call, no Telegram alert)")
        return 0

    # Save watchdog summary inside existing state.json (respects 4-file contract)
    state["watchdog"] = {
        "lastCheckUtc": now_iso,
        "status": "REPAIRED" if (repaired_actions or code_files_patched) and not alerts else ("ALERT" if alerts else "OK"),
        "repairedCount": len(repaired_actions),
        "patchedFiles": code_files_patched,
        "failedRunsSeen": len(gh_res.get("failedRuns") or []),
    }
    atomic_write_json(repo_root / "lab/state/state.json", state)
    if defects_dirty:
        atomic_write_json(repo_root / "lab/state/defects.json", defects)

    # Commit & push strictly allowlisted patched files + updated state files
    stage_paths = list(dict.fromkeys(
        code_files_patched
        + sf["repairedFiles"]
        + sf["compactedFiles"]
        + ["lab/state/state.json"]
        + (["lab/state/defects.json"] if defects_dirty else [])
    ))
    commit_msg = (
        f"[watchdog-fix] auto-repair {', '.join(code_files_patched or stage_paths[:2])} [skip ci]"
        if (code_files_patched or repaired_actions)
        else "[watchdog-fix] update watchdog state [skip ci]"
    )
    _, _, branch = _get_github_env()
    push_ok, push_detail = commit_and_push(
        stage_paths,
        commit_msg,
        branch=branch,
        max_retries=5,
        repo_root=repo_root,
        notify_on_failure=False,
    )
    if not push_ok:
        alerts.append(
            format_repair_prompt_alert(
                "lab/core/watchdog.py",
                push_detail,
                "راجع تعارضات الدفع إلى main وتأكد من تنسيق concurrency (chesslab-main-git-push) وحماية lab/state الأربعة.",
            )
        )

    # If cloudflare/worker.js was patched and pushed, deploy `tele` immediately
    if push_ok and "cloudflare/worker.js" in code_files_patched:
        dep_ok, dep_msg = _dispatch_deploy_worker()
        repaired_actions.append(dep_msg)
        if not dep_ok:
            alerts.append(dep_msg)

    # Send concise Arabic Telegram alert ONLY on repair, circuit-breaker, or critical storage bloat
    msg_parts: List[str] = []
    if repaired_actions:
        msg_parts.append("ChessLab Watchdog — تم تنفيذ إصلاح تلقائي:\n- " + "\n- ".join(repaired_actions[:6]))
    if alerts:
        msg_parts.append("ChessLab Watchdog — تنبيه يحتاج متابعة:\n" + "\n\n".join(alerts[:4]))
    if msg_parts:
        send_telegram_text(redact_secrets("\n\n".join(msg_parts))[:3800])

    print(f"[watchdog] done: repaired={len(repaired_actions)} patched={code_files_patched} alerts={len(alerts)} push_ok={push_ok}")
    return 0


def main() -> int:
    return run_watchdog(repo_root=REPO_ROOT)


if __name__ == "__main__":
    raise SystemExit(main())
