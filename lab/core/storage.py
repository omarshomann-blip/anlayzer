"""Atomic storage, schema guards, SHA-256 analyzer lock, strict git push, and Telegram helpers.

ChessLab v6.0 (rev 600) — Zero `|| true`, zero fake values, zero secret leakage.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
from zoneinfo import ZoneInfo

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = REPO_ROOT / "lab" / "config.json"
STATE_DIR = REPO_ROOT / "lab" / "state"
CONTROL_PATH = STATE_DIR / "control.json"
STATE_PATH = STATE_DIR / "state.json"
DEFECTS_PATH = STATE_DIR / "defects.json"
SEEN_HASHES_PATH = STATE_DIR / "seen_hashes.json"
PROMPTS_DIR = REPO_ROOT / "lab" / "prompts"
CONSTITUTION_PATH = PROMPTS_DIR / "constitution.md"
LATEST_PROMPT_PATH = PROMPTS_DIR / "latest_prompt.md"

_SECRET_PATTERNS: Tuple[re.Pattern[str], ...] = (
    re.compile(r"gh[pousr]_[A-Za-z0-9_]{12,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"AIza[0-9A-Za-z\-_]{20,}"),
    re.compile(r"AQ\.[0-9A-Za-z\-_]{16,}"),
    re.compile(r"gsk_[A-Za-z0-9]{16,}"),
    re.compile(r"sk-or-v1-[A-Za-z0-9]{16,}"),
    re.compile(r"sk-[A-Za-z0-9\-_]{20,}"),
    re.compile(r"\b\d{8,12}:[A-Za-z0-9_\-]{30,}\b"),
)


def get_numbered_prompt_path(prompt_seq: int) -> Path:
    """Return sequential numeric prompt path (`lab/prompts/1.md`, `2.md`, ...)."""
    return PROMPTS_DIR / f"{max(1, int(prompt_seq))}.md"

REQUIRED_STATE_KEYS = (
    "schemaVersion",
    "scriptRev",
    "status",
    "gamesSinceLastPrompt",
    "totalGamesAllTime",
    "openDefectsCount",
    "apiHealth",
)
VALID_STATUSES = ("RUNNING", "PAUSED_MANUAL", "WAITING_FOR_UPDATE", "ERROR_STOPPED")
VALID_COMMANDS = ("run", "pause", "generate_prompt", "none")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def cairo_now_str(tz_name: str = "Africa/Cairo") -> str:
    try:
        tz = ZoneInfo(tz_name)
        return datetime.now(tz).strftime("%Y-%m-%d %H:%M:%S %Z")
    except Exception:
        return utc_now_iso()


def redact_secrets(text: str, extra_secrets: Optional[Iterable[str]] = None) -> str:
    """Mask tokens/keys from any outbound log, Telegram alert, or state string."""
    out = str(text or "")
    for secret in extra_secrets or ():
        s = (secret or "").strip()
        if len(s) >= 6:
            out = out.replace(s, "[REDACTED]")
    for env_key in (
        "TELEGRAM_BOT_TOKEN",
        "GEMINI_API_KEY",
        "GEMINI_API_KEYS",
        *(f"GEMINI_API_KEY_{i}" for i in range(1, 10)),
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY",
        "OPENROUTER_API_KEYS",
        "GH_PAT",
        "GITHUB_TOKEN",
        "CLOUDFLARE_API_TOKEN",
    ):
        val = os.environ.get(env_key, "")
        if not val:
            continue
        for token in re.split(r"[\s,;\"'\[\]]+", val):
            if len(token) >= 8:
                out = out.replace(token, "[REDACTED]")
    for pat in _SECRET_PATTERNS:
        out = pat.sub("[REDACTED]", out)
    return out


def _assert_no_nan_inf(obj: Any, path: str = "$") -> None:
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            raise ValueError(f"Invalid float ({obj}) at {path}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _assert_no_nan_inf(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for idx, v in enumerate(obj):
            _assert_no_nan_inf(v, f"{path}[{idx}]")


def atomic_write_json(path: Path, data: Any, indent: int = 2) -> None:
    """Write JSON strictly via tmp -> fsync -> os.replace with NaN/Infinity guard."""
    _assert_no_nan_inf(data)
    payload = json.dumps(data, ensure_ascii=False, indent=indent, allow_nan=False) + "\n"
    atomic_write_text(path, payload)


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + f".tmp.{os.getpid()}.{time.monotonic_ns()}")
    try:
        with tmp_path.open("w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def read_json(path: Path, default: Optional[Any] = None) -> Any:
    if not path.is_file():
        if default is not None:
            return default
        raise FileNotFoundError(f"Required JSON file missing: {path}")
    raw = path.read_text(encoding="utf-8")
    return json.loads(raw)


def load_config(config_path: Optional[Path] = None) -> Dict[str, Any]:
    return read_json(config_path or CONFIG_PATH)


def validate_control(control: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(control, dict):
        raise ValueError("control.json must be an object")
    cmd = str(control.get("command") or "none").strip()
    if cmd not in VALID_COMMANDS:
        raise ValueError(f"Invalid control command: {cmd}")
    return {
        "schemaVersion": "6.0",
        "command": cmd,
        "commandId": control.get("commandId"),
        "requestedAtUtc": control.get("requestedAtUtc"),
        "requestedBy": control.get("requestedBy"),
        "forcePromptRequested": bool(control.get("forcePromptRequested", False)),
    }


def validate_state(state: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(state, dict):
        raise ValueError("state.json must be an object")
    for k in REQUIRED_STATE_KEYS:
        if k not in state:
            raise ValueError(f"state.json missing required key: {k}")
    if state["status"] not in VALID_STATUSES:
        raise ValueError(f"Invalid state status: {state['status']}")
    _assert_no_nan_inf(state)
    return state


def load_state(path: Optional[Path] = None) -> Dict[str, Any]:
    data = read_json(path or STATE_PATH)
    return validate_state(data)


def save_state(state: Dict[str, Any], path: Optional[Path] = None, tz_name: str = "Africa/Cairo") -> Dict[str, Any]:
    state["schemaVersion"] = "6.0"
    state["scriptRev"] = 600
    state["lastUpdatedUtc"] = utc_now_iso()
    state["lastUpdatedCairo"] = cairo_now_str(tz_name)
    validated = validate_state(state)
    atomic_write_json(path or STATE_PATH, validated)
    return validated


def load_control(path: Optional[Path] = None) -> Dict[str, Any]:
    return validate_control(read_json(path or CONTROL_PATH, default={
        "schemaVersion": "6.0",
        "command": "none",
        "commandId": None,
        "requestedAtUtc": None,
        "requestedBy": None,
        "forcePromptRequested": False,
    }))


def reset_control(path: Optional[Path] = None) -> Dict[str, Any]:
    cleared = {
        "schemaVersion": "6.0",
        "command": "none",
        "commandId": None,
        "requestedAtUtc": None,
        "requestedBy": None,
        "forcePromptRequested": False,
    }
    atomic_write_json(path or CONTROL_PATH, cleared)
    return cleared


def load_defects(path: Optional[Path] = None) -> Dict[str, Any]:
    data = read_json(path or DEFECTS_PATH, default={
        "schemaVersion": "6.0",
        "scriptRev": 600,
        "openDefects": [],
        "promptHistory": [],
    })
    if not isinstance(data.get("openDefects"), list):
        data["openDefects"] = []
    if not isinstance(data.get("promptHistory"), list):
        data["promptHistory"] = []
    return data


def save_defects(defects: Dict[str, Any], path: Optional[Path] = None) -> Dict[str, Any]:
    defects["schemaVersion"] = "6.0"
    defects["scriptRev"] = 600
    atomic_write_json(path or DEFECTS_PATH, defects)
    return defects


def count_open_defects(defects: Dict[str, Any]) -> Dict[str, int]:
    counts = {"blocker": 0, "significant": 0, "minor": 0}
    for d in defects.get("openDefects", []):
        if d.get("status") in ("verified_fixed",):
            continue
        sev = str(d.get("severity") or "minor")
        if sev in counts:
            counts[sev] += 1
    return counts


def load_seen_hashes(path: Optional[Path] = None, limit: int = 5000) -> Dict[str, Any]:
    data = read_json(path or SEEN_HASHES_PATH, default={
        "schemaVersion": "6.0",
        "limit": limit,
        "hashes": [],
        "gameIds": [],
    })
    if not isinstance(data.get("hashes"), list):
        data["hashes"] = []
    if not isinstance(data.get("gameIds"), list):
        data["gameIds"] = []
    data["limit"] = int(data.get("limit") or limit)
    return data


def record_seen_game(
    seen: Dict[str, Any],
    pgn_hash: str,
    game_id: str,
    limit: int = 5000,
) -> Dict[str, Any]:
    cap = max(100, int(seen.get("limit") or limit))
    hashes: List[str] = list(seen.get("hashes") or [])
    ids: List[str] = list(seen.get("gameIds") or [])
    if pgn_hash and pgn_hash not in hashes:
        hashes.append(pgn_hash)
    if game_id and game_id not in ids:
        ids.append(game_id)
    if len(hashes) > cap:
        hashes = hashes[-cap:]
    if len(ids) > cap:
        ids = ids[-cap:]
    seen["schemaVersion"] = "6.0"
    seen["limit"] = cap
    seen["hashes"] = hashes
    seen["gameIds"] = ids
    return seen


def save_seen_hashes(seen: Dict[str, Any], path: Optional[Path] = None) -> None:
    atomic_write_json(path or SEEN_HASHES_PATH, seen)


def compute_pgn_hash(pgn_text: str) -> str:
    norm = re.sub(r"\s+", " ", (pgn_text or "").strip())
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()[:24]


def compute_analyzer_hash(watch_paths: Sequence[str], repo_root: Optional[Path] = None) -> str:
    """Compute deterministic SHA-256 across all real analyzer files.

    State files (`lab/state/*`) are NEVER included, so state-only commits cannot fake an update.
    """
    root = repo_root or REPO_ROOT
    h = hashlib.sha256()
    for rel in sorted(str(p).strip() for p in watch_paths if str(p).strip()):
        if rel.startswith("lab/state/"):
            continue
        fp = root / rel
        h.update(f"PATH:{rel}\n".encode("utf-8"))
        if fp.is_file():
            h.update(fp.read_bytes())
        else:
            h.update(b"<MISSING>")
        h.update(b"\n---\n")
    return h.hexdigest()


def get_current_commit_sha(repo_root: Optional[Path] = None) -> Optional[str]:
    env_sha = os.environ.get("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    root = repo_root or REPO_ROOT
    try:
        res = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if res.returncode == 0:
            sha = res.stdout.strip()
            return sha or None
    except Exception:
        pass
    return None


def verify_new_update(
    state: Dict[str, Any],
    watch_paths: Sequence[str],
    repo_root: Optional[Path] = None,
) -> Tuple[bool, str, str, Optional[str]]:
    """Verify whether a genuine analyzer code update landed after locking.

    Returns: (accepted, reason_ar, current_analyzer_hash, current_commit_sha)
    """
    cur_hash = compute_analyzer_hash(watch_paths, repo_root=repo_root)
    cur_sha = get_current_commit_sha(repo_root=repo_root)
    locked_hash = state.get("lockedAnalyzerHash")
    locked_sha = state.get("lockedCommitSha")

    if not locked_hash:
        return True, "لا يوجد قفل تحديث سابق — تم قبول التشغيل.", cur_hash, cur_sha

    if cur_hash == locked_hash:
        if cur_sha and locked_sha and cur_sha != locked_sha:
            return (
                False,
                "تم رصد commit جديد لكنه لم يغيّر ملفات المحلل (analyzerHash مطابق تماماً للقفل). تغيير lab/state/ وحده لا يُعد تحديثاً.",
                cur_hash,
                cur_sha,
            )
        return (
            False,
            "لم يصل تحديث جديد بعد لملفات المحلل منذ آخر برومبت. الحالة ما زالت WAITING_FOR_UPDATE.",
            cur_hash,
            cur_sha,
        )

    return True, "تم التحقق من تحديث حقيقي جديد في ملفات المحلل (تغيّر analyzerHash).", cur_hash, cur_sha


def _telegram_request(method: str, body: bytes, content_type: str, timeout_sec: int = 20) -> Tuple[bool, str]:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        return False, "Telegram credentials not configured"
    url = f"https://api.telegram.org/bot{token}/{method}"
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": content_type, "User-Agent": "ChessLab/6.0"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            if 200 <= resp.status < 300:
                return True, redact_secrets(raw[:200])
            return False, redact_secrets(f"HTTP {resp.status}: {raw[:200]}")
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        return False, redact_secrets(f"HTTP {exc.code}: {err_body[:200]}")
    except Exception as exc:
        return False, redact_secrets(str(exc))


def send_telegram_text(text: str, timeout_sec: int = 20) -> Tuple[bool, str]:
    """Send short silent-policy Telegram alert (only allowed on 3 strict events)."""
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not chat_id:
        return False, "TELEGRAM_CHAT_ID missing"
    safe_text = redact_secrets(text)[:3900]
    payload = json.dumps({
        "chat_id": chat_id,
        "text": safe_text,
        "disable_web_page_preview": True,
    }).encode("utf-8")
    return _telegram_request("sendMessage", payload, "application/json", timeout_sec=timeout_sec)


def format_repair_prompt_alert(
    source_file: str,
    error_text: str,
    action_needed: str,
    run_id: Optional[str] = None,
) -> str:
    """Format a concise Arabic Telegram error alert with a ready-to-copy repair prompt."""
    rid = (run_id or os.environ.get("GITHUB_RUN_ID", "")).strip()
    clean_err = redact_secrets(str(error_text or "").strip())[:900]
    clean_file = str(source_file or "lab/core/storage.py").strip()
    clean_action = str(action_needed or "أصلح السبب الجذري دون المساس بحماية lab/state الأربعة وأعد الاختبارات.").strip()
    ver = "7.0"
    cfg_path = Path(__file__).resolve().parents[1] / "config.json"
    if cfg_path.is_file():
        try:
            ver = str(json.loads(cfg_path.read_text(encoding="utf-8")).get("schemaVersion") or "7.0").strip()
        except Exception:
            ver = "7.0"
    ver_label = ver if ver.startswith("v") else f"v{ver}"
    header = f"خطأ تقني في ChessLab {ver_label}" + (f" (run {rid})" if rid else "")
    prompt_block = (
        f"أصلح هذا الخطأ داخل {clean_file}:\n"
        f"- الخطأ: {clean_err[:500]}\n"
        f"- المطلوب: {clean_action}"
    )
    return redact_secrets(
        f"{header}\n"
        f"الملف: {clean_file}\n"
        f"الخطأ: {clean_err}\n\n"
        f"برومبت إصلاح جاهز للنسخ:\n{prompt_block}"
    )[:3800]


def send_telegram_document(file_path: Path, caption: str, timeout_sec: int = 30) -> Tuple[bool, str]:
    """Send markdown prompt as a Telegram document attachment (never hits 4096-char cap)."""
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not chat_id:
        return False, "TELEGRAM_CHAT_ID missing"
    if not file_path.is_file():
        return False, f"Document not found: {file_path}"

    boundary = f"----ChessLabBoundary{time.monotonic_ns()}"
    file_bytes = file_path.read_bytes()
    safe_caption = redact_secrets(caption)[:1000]
    parts: List[bytes] = []

    def _add_field(name: str, value: str) -> None:
        parts.append(f"--{boundary}\r\n".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        parts.append(value.encode("utf-8"))
        parts.append(b"\r\n")

    _add_field("chat_id", chat_id)
    _add_field("caption", safe_caption)
    parts.append(f"--{boundary}\r\n".encode("utf-8"))
    parts.append(
        f'Content-Disposition: form-data; name="document"; filename="{file_path.name}"\r\n'.encode("utf-8")
    )
    parts.append(b"Content-Type: text/markdown; charset=utf-8\r\n\r\n")
    parts.append(file_bytes)
    parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))

    body = b"".join(parts)
    return _telegram_request(
        "sendDocument",
        body,
        f"multipart/form-data; boundary={boundary}",
        timeout_sec=timeout_sec,
    )


def _run_git(args: Sequence[str], cwd: Path, timeout: int = 45) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _extract_control_ts(ctrl: Dict[str, Any]) -> str:
    return str(
        ctrl.get("lastCommandAt")
        or ctrl.get("updatedAt")
        or ctrl.get("requestedAtUtc")
        or ""
    ).strip()


def _merge_state_file_with_remote(
    rel_path: str,
    local_bytes: bytes,
    remote_bytes: Optional[bytes],
) -> bytes:
    """Programmatically merge unified `lab/state/*.json` files so no Telegram command or progress is lost."""
    if not remote_bytes:
        return local_bytes
    try:
        local_obj = json.loads(local_bytes.decode("utf-8"))
        remote_obj = json.loads(remote_bytes.decode("utf-8"))
    except Exception:
        return local_bytes
    if not isinstance(local_obj, dict) or not isinstance(remote_obj, dict):
        return local_bytes

    merged: Dict[str, Any]
    if rel_path == "lab/state/control.json":
        local_cmd = str(local_obj.get("command") or "none")
        remote_cmd = str(remote_obj.get("command") or "none")
        local_ts = _extract_control_ts(local_obj)
        remote_ts = _extract_control_ts(remote_obj)
        # Preserve the latest real control command (e.g. run / pause / generate_prompt from Telegram).
        if remote_cmd != "none" and local_cmd == "none":
            merged = dict(remote_obj)
        elif local_cmd != "none" and remote_cmd == "none":
            merged = dict(local_obj)
        elif remote_cmd != "none" and local_cmd != "none":
            merged = dict(remote_obj if remote_ts >= local_ts else local_obj)
        else:
            merged = dict(remote_obj if remote_ts > local_ts else local_obj)
    elif rel_path == "lab/state/seen_hashes.json":
        cap = max(100, int(local_obj.get("limit") or remote_obj.get("limit") or 5000))
        hashes = list(dict.fromkeys([*(remote_obj.get("hashes") or []), *(local_obj.get("hashes") or [])]))[-cap:]
        game_ids = list(dict.fromkeys([*(remote_obj.get("gameIds") or []), *(local_obj.get("gameIds") or [])]))[-cap:]
        merged = {
            "schemaVersion": "6.0",
            "limit": cap,
            "hashes": hashes,
            "gameIds": game_ids,
        }
    elif rel_path == "lab/state/defects.json":
        merged = dict(remote_obj)
        merged.update(local_obj)
        by_key: Dict[str, Dict[str, Any]] = {}
        order: List[str] = []
        for src in (remote_obj.get("openDefects") or [], local_obj.get("openDefects") or []):
            for item in src:
                if not isinstance(item, dict):
                    continue
                key = str(item.get("error_hash") or item.get("fingerprint") or item.get("id") or "")
                if not key:
                    continue
                if key not in by_key:
                    by_key[key] = dict(item)
                    order.append(key)
                else:
                    cur = by_key[key]
                    cur["occurrenceCount"] = max(int(cur.get("occurrenceCount") or 1), int(item.get("occurrenceCount") or 1))
                    gids = list(dict.fromkeys([*(cur.get("distinctGameIds") or []), *(item.get("distinctGameIds") or [])]))
                    if gids:
                        cur["distinctGameIds"] = gids
                    for tf, pick_min in (("firstSeenUtc", True), ("lastSeenUtc", False)):
                        a, b = str(cur.get(tf) or ""), str(item.get(tf) or "")
                        if a and b:
                            cur[tf] = min(a, b) if pick_min else max(a, b)
                        elif b:
                            cur[tf] = b
        merged["openDefects"] = [by_key[k] for k in order]
        ph_map: Dict[str, Any] = {}
        for src in (remote_obj.get("promptHistory") or [], local_obj.get("promptHistory") or []):
            for item in src:
                if isinstance(item, dict):
                    pk = str(item.get("id") or json.dumps(item, sort_keys=True, ensure_ascii=False))
                    ph_map[pk] = item
        if ph_map:
            merged["promptHistory"] = list(ph_map.values())
        # Merge watchdog metadata without dropping circuit-breaker state or cooldowns
        r_wd = remote_obj.get("watchdog") if isinstance(remote_obj.get("watchdog"), dict) else {}
        l_wd = local_obj.get("watchdog") if isinstance(local_obj.get("watchdog"), dict) else {}
        if r_wd or l_wd:
            errs = dict(r_wd.get("errors") or {})
            errs.update(l_wd.get("errors") or {})
            cds = dict(r_wd.get("cooldowns") or {})
            for ck, cv in (l_wd.get("cooldowns") or {}).items():
                cds[ck] = max(float(cds.get(ck) or 0.0), float(cv or 0.0))
            merged["watchdog"] = {"errors": errs, "cooldowns": cds}
    elif rel_path == "lab/state/state.json":
        merged = dict(remote_obj)
        merged.update(local_obj)
        merged["totalGamesAllTime"] = max(
            int(remote_obj.get("totalGamesAllTime") or 0),
            int(local_obj.get("totalGamesAllTime") or 0),
        )
        merged["promptSeq"] = max(
            int(remote_obj.get("promptSeq") or 0),
            int(local_obj.get("promptSeq") or 0),
        )
        r_gsp = remote_obj.get("gamesSinceLastPrompt") if isinstance(remote_obj.get("gamesSinceLastPrompt"), dict) else {}
        l_gsp = local_obj.get("gamesSinceLastPrompt") if isinstance(local_obj.get("gamesSinceLastPrompt"), dict) else {}
        gsp_keys = ("total", "chesscom", "lichess", "stockfish", "edgeCase")
        merged["gamesSinceLastPrompt"] = {
            k: max(int(r_gsp.get(k) or 0), int(l_gsp.get(k) or 0)) for k in gsp_keys
        }
        r_ts = str(remote_obj.get("lastUpdatedUtc") or "")
        l_ts = str(local_obj.get("lastUpdatedUtc") or "")
        if r_ts > l_ts and remote_obj.get("status"):
            merged["status"] = remote_obj["status"]
            merged["statusReason"] = remote_obj.get("statusReason")
        if remote_obj.get("watchdog") and not local_obj.get("watchdog"):
            merged["watchdog"] = remote_obj["watchdog"]
    else:
        return local_bytes

    _assert_no_nan_inf(merged)
    return (json.dumps(merged, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def _remote_file_bytes(rel_path: str, branch: str, root: Path) -> Optional[bytes]:
    res = subprocess.run(
        ["git", "show", f"origin/{branch}:{rel_path}"],
        cwd=str(root),
        capture_output=True,
        timeout=20,
        check=False,
    )
    return res.stdout if res.returncode == 0 else None


def commit_and_push(
    paths: Sequence[str],
    message: str,
    branch: str = "main",
    max_retries: int = 5,
    repo_root: Optional[Path] = None,
    notify_on_failure: bool = True,
    git_timeout: int = 45,
) -> Tuple[bool, str]:
    """Commit and push ONLY existing explicit paths with zero `|| true` masking.

    Before every push attempt, runs `git fetch origin <branch>` and `git pull --rebase --autostash origin <branch>`.
    On conflict inside `lab/state/`, aborts rebase, programmatically merges local changes with latest
    `origin/<branch>` (preserving the newest Telegram command in `control.json`), and retries up to
    `max_retries` (default 5) with progressive backoff.
    """
    eff_timeout = max(10, min(60, int(git_timeout or 45)))
    backoff_cap = 5 if eff_timeout <= 30 else 15
    root = repo_root or REPO_ROOT
    if not (root / ".git").exists():
        return False, "Not a git repository"

    existing: List[str] = []
    for rel in paths:
        clean = str(rel).strip().lstrip("/")
        if not clean:
            continue
        target = root / clean
        if target.exists():
            existing.append(clean)
    if not existing:
        return True, "No existing files to stage"

    if "[skip ci]" not in message:
        message = f"{message} [skip ci]"

    _run_git(["config", "user.name", "chesslab-v6-bot"], root)
    _run_git(["config", "user.email", "actions@users.noreply.github.com"], root)

    # Keep local snapshots so conflict recovery on lab/state/*.json never loses updates.
    local_snapshots: Dict[str, bytes] = {
        rel: (root / rel).read_bytes() for rel in existing if (root / rel).is_file()
    }

    add_res = _run_git(["add", "--", *existing], root)
    if add_res.returncode != 0:
        err = redact_secrets(f"git add failed: {add_res.stderr.strip() or add_res.stdout.strip()}")
        if notify_on_failure:
            send_telegram_text(
                format_repair_prompt_alert(
                    "lab/core/storage.py",
                    err,
                    "تحقق من مسارات lab/state وصلاحيات Git وأعد المحاولة.",
                )
            )
        return False, err

    diff_res = _run_git(["diff", "--cached", "--quiet"], root)
    if diff_res.returncode == 0:
        return True, "No staged changes"
    if diff_res.returncode not in (0, 1):
        err = redact_secrets(f"git diff --cached failed: {diff_res.stderr.strip()}")
        if notify_on_failure:
            send_telegram_text(
                format_repair_prompt_alert(
                    "lab/core/storage.py",
                    err,
                    "افحص حالة git index وتأكد من خلوها من التعارضات.",
                )
            )
        return False, err

    commit_res = _run_git(["commit", "-m", message], root)
    if commit_res.returncode != 0:
        err = redact_secrets(f"git commit failed: {commit_res.stderr.strip() or commit_res.stdout.strip()}")
        if notify_on_failure:
            send_telegram_text(
                format_repair_prompt_alert(
                    "lab/core/storage.py",
                    err,
                    "تحقق من إعدادات git commit وعدم وجود تعارض مسبق.",
                )
            )
        return False, err

    attempts = max(1, int(max_retries))
    last_err = ""
    for attempt in range(1, attempts + 1):
        # Always fetch + pull --rebase --autostash before pushing
        fetch_res = _run_git(["fetch", "origin", branch], root, timeout=eff_timeout)
        if fetch_res.returncode != 0:
            last_err = redact_secrets(f"git fetch failed: {fetch_res.stderr.strip() or fetch_res.stdout.strip()}")
            if attempt < attempts:
                time.sleep(min(backoff_cap, 2 ** attempt))
                continue
            break

        pull_res = _run_git(["pull", "--rebase", "--autostash", "origin", branch], root, timeout=eff_timeout)
        if pull_res.returncode != 0:
            pull_err = redact_secrets(pull_res.stderr.strip() or pull_res.stdout.strip())
            _run_git(["rebase", "--abort"], root)

            # Programmatically merge conflicted lab/state/* files onto latest origin/<branch>
            reset_res = _run_git(["reset", "--mixed", f"origin/{branch}"], root, timeout=min(30, eff_timeout))
            if reset_res.returncode == 0:
                merged_paths: List[str] = []
                for rel, snap in local_snapshots.items():
                    target = root / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if rel.startswith("lab/state/") and rel.endswith(".json"):
                        remote_bytes = _remote_file_bytes(rel, branch, root)
                        merged_bytes = _merge_state_file_with_remote(rel, snap, remote_bytes)
                        target.write_bytes(merged_bytes)
                    else:
                        target.write_bytes(snap)
                    merged_paths.append(rel)
                if merged_paths:
                    _run_git(["add", "--", *merged_paths], root)
                    d_res = _run_git(["diff", "--cached", "--quiet"], root)
                    if d_res.returncode == 1:
                        c_res = _run_git(["commit", "-m", message], root)
                        if c_res.returncode != 0:
                            last_err = redact_secrets(f"merge commit failed: {c_res.stderr.strip() or pull_err}")
                            if attempt < attempts:
                                time.sleep(min(backoff_cap, 2 ** attempt))
                                continue
                            break
                    elif d_res.returncode == 0:
                        return True, f"Already synced with origin/{branch} on attempt {attempt}"
            else:
                last_err = redact_secrets(f"pull --rebase failed: {pull_err}")
                if attempt < attempts:
                    time.sleep(min(backoff_cap, 2 ** attempt))
                    continue
                break

        push_res = _run_git(["push", "origin", f"HEAD:{branch}"], root, timeout=eff_timeout)
        if push_res.returncode == 0:
            return True, f"Pushed on attempt {attempt}"
        last_err = redact_secrets(push_res.stderr.strip() or push_res.stdout.strip())
        if attempt < attempts:
            time.sleep(min(backoff_cap, 2 ** attempt))

    msg = f"git push failed after {attempts} attempts: {last_err[:500]}"
    if notify_on_failure:
        send_telegram_text(
            format_repair_prompt_alert(
                "lab/core/storage.py",
                msg,
                "راجع تعارضات الدفع المتزامن على main وتأكد من تنسيق concurrency في workflows ثم أعد المحاولة دون فقدان أوامر control.json.",
            )
        )
    return False, msg


def trigger_workflow_handoff(
    workflow_file: str = "chesslab-loop.yml",
    branch: str = "main",
) -> Tuple[bool, str]:
    """Dispatch the next runner segment when approaching the safe time budget."""
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if not repo or not token:
        return False, "GITHUB_REPOSITORY or token missing for handoff"
    url = f"https://api.github.com/repos/{repo}/actions/workflows/{urllib.parse.quote(workflow_file)}/dispatches"
    body = json.dumps({"ref": branch, "inputs": {"reason": "auto_handoff"}}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "ChessLab/6.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            if resp.status in (200, 201, 204):
                return True, f"Handoff dispatched ({resp.status})"
            return False, f"Handoff HTTP {resp.status}"
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        return False, redact_secrets(f"Handoff HTTP {exc.code}: {err_body[:180]}")
    except Exception as exc:
        return False, redact_secrets(str(exc))
