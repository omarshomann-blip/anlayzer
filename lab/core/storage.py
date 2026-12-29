"""Atomic storage, schema guards, SHA-256 analyzer lock, epoch auto-archiving,
root-cause 4-family clustering, strict git push, and Telegram helpers.

ChessLab v8.0 — Unified strict path/config normalization layer, dynamic version
from lab/config.json, zero `|| true`, zero fake values, zero secret leakage.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple, Type, Union
from zoneinfo import ZoneInfo

# ---------------------------------------------------------------------------
# Canonical Paths & Constants
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = REPO_ROOT / "lab" / "config.json"
STATE_DIR = REPO_ROOT / "lab" / "state"
ARCHIVE_DIR = REPO_ROOT / "lab" / "archive"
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
    re.compile(r"(?i)(Authorization\s*:\s*Bearer\s+)[^\s\"']+"),
)

ROOT_FAMILIES: Tuple[str, ...] = (
    "over_penalize",
    "under_penalize",
    "missed_forced_mate",
    "numeric_or_sign",
)

_FAMILY_SEVERITY_RANK: Dict[str, int] = {
    "blocker": 3,
    "significant": 2,
    "minor": 1,
}

REQUIRED_STATE_KEYS: Tuple[str, ...] = (
    "schemaVersion",
    "scriptRev",
    "status",
    "gamesSinceLastPrompt",
    "totalGamesAllTime",
    "openDefectsCount",
    "apiHealth",
)
VALID_STATUSES: Tuple[str, ...] = (
    "RUNNING",
    "PAUSED_MANUAL",
    "WAITING_FOR_UPDATE",
    "ERROR_STOPPED",
)
VALID_COMMANDS: Tuple[str, ...] = (
    "run",
    "pause",
    "generate_prompt",
    "release_now",
    "none",
)

DEFAULT_EPOCH_ID = "epoch-001"
DEFAULT_SCHEMA_VERSION = "8.0"
DEFAULT_SCRIPT_REV = 800
DEFAULT_CAMPAIGN_TARGET = 50
DEFAULT_TIMEZONE = "Africa/Cairo"
DEFAULT_SEEN_LIMIT = 5000

_STATE_FILE_NAMES: Tuple[str, ...] = (
    "state.json",
    "defects.json",
    "seen_hashes.json",
    "control.json",
)
_GSP_KEYS: Tuple[str, ...] = (
    "total",
    "chesscom",
    "lichess",
    "stockfish",
    "edgeCase",
)
_LABEL_RANK: Dict[str, int] = {
    "brilliant": 0,
    "great": 0,
    "best": 0,
    "excellent": 1,
    "good": 2,
    "book": 2,
    "inaccuracy": 3,
    "mistake": 4,
    "miss": 4,
    "blunder": 5,
}
_SECRET_ENV_KEYS: Tuple[str, ...] = (
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_WEBHOOK_SECRET",
    "GEMINI_API_KEY",
    "GEMINI_API_KEYS",
    *(f"GEMINI_API_KEY_{i}" for i in range(1, 10)),
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENROUTER_API_KEYS",
    "GH_PAT",
    "GITHUB_TOKEN",
    "CLOUDFLARE_API_TOKEN",
)


# ---------------------------------------------------------------------------
# Strict Internal Unification Layer
# ---------------------------------------------------------------------------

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


def _coerce_path(value: Any, fallback: Optional[Path] = None) -> Path:
    """Normalize None, Path, str, or os.PathLike to Path. Explicitly rejects dict."""
    if value is None:
        if fallback is not None:
            return Path(fallback)
        raise TypeError("Expected Path, str, or os.PathLike; got None")
    if isinstance(value, dict):
        raise TypeError(
            "Expected Path, str, or os.PathLike; got dict (use a config resolver helper instead)"
        )
    if isinstance(value, Path):
        return value
    if isinstance(value, str):
        return Path(value)
    if isinstance(value, os.PathLike):
        raw = os.fspath(value)
        if isinstance(raw, str):
            return Path(raw)
        raise TypeError(f"os.PathLike returned unsupported type {type(raw).__name__}")
    raise TypeError(
        f"Expected Path, str, or os.PathLike; got {type(value).__name__}"
    )


def _read_json_safe(
    path: Any,
    default: Optional[Any] = None,
    expected_type: Optional[Union[Type[Any], Tuple[Type[Any], ...]]] = None,
) -> Any:
    """Read UTF-8 JSON safely with explicit path coercion and optional runtime type check."""
    target = _coerce_path(path)
    if not target.is_file():
        if default is not None:
            if expected_type is not None and not isinstance(default, expected_type):
                raise TypeError(
                    f"Default value for {target} must be {expected_type}, got {type(default).__name__}"
                )
            return default
        raise FileNotFoundError(f"Required JSON file missing: {target}")
    raw = target.read_text(encoding="utf-8")
    parsed = json.loads(raw)
    if expected_type is not None and not isinstance(parsed, expected_type):
        raise TypeError(
            f"JSON root in {target} must be {expected_type}, got {type(parsed).__name__}"
        )
    return parsed


def _atomic_write_text(path: Any, text: str) -> Path:
    """Atomically write UTF-8 text via temp file + fsync + os.replace."""
    target = _coerce_path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_suffix(f"{target.suffix}.tmp.{os.getpid()}.{time.monotonic_ns()}")
    try:
        with tmp_path.open("w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise
    return target


def _atomic_write_json(path: Any, data: Any, indent: int = 2) -> Path:
    """Atomically write JSON with strict NaN/Infinity rejection."""
    _assert_no_nan_inf(data)
    payload = json.dumps(data, ensure_ascii=False, indent=indent, allow_nan=False) + "\n"
    return _atomic_write_text(path, payload)


def _read_config_file_if_present(cfg_path: Any) -> Dict[str, Any]:
    """Read a config JSON object from disk, returning {} if the file does not exist."""
    target = _coerce_path(cfg_path, CONFIG_PATH)
    if not target.is_file():
        return {}
    return _read_json_safe(target, expected_type=dict)


def _parse_int_strict(raw: Any, default: int, *, minimum: Optional[int] = None) -> int:
    if raw is None or isinstance(raw, bool):
        val = default
    else:
        try:
            val = int(raw)
        except (TypeError, ValueError):
            val = default
    if minimum is not None:
        return max(minimum, val)
    return val


def _resolve_config_source(
    config_or_path: Any = None,
    *,
    allow_missing: bool = True,
) -> Tuple[Dict[str, Any], str]:
    """Single source of truth for resolving config from dict, str, Path, PathLike, or None.

    Returns (config_dict, source_label). Never calls `.is_file()` on a dict.
    """
    if isinstance(config_or_path, dict):
        return config_or_path, "dict"

    cfg_path = _coerce_path(config_or_path, CONFIG_PATH)
    if not cfg_path.is_file():
        if allow_missing:
            return {}, str(cfg_path)
        raise FileNotFoundError(f"Required config JSON file missing: {cfg_path}")
    return _read_json_safe(cfg_path, expected_type=dict), str(cfg_path)


def _extract_version_tuple(cfg: Dict[str, Any], source_label: str) -> Tuple[str, int]:
    """Extract (schema_version, script_rev) from resolved config with CONFIG_PATH fallback."""
    raw_ver = cfg.get("version") or cfg.get("schemaVersion")
    raw_rev = cfg.get("scriptRev")

    fallback_cfg: Optional[Dict[str, Any]] = None
    if (not raw_ver or raw_rev is None) and source_label == "dict":
        fallback_cfg = _read_config_file_if_present(CONFIG_PATH)

    if not raw_ver and fallback_cfg:
        raw_ver = fallback_cfg.get("version") or fallback_cfg.get("schemaVersion")
    if raw_rev is None and fallback_cfg:
        raw_rev = fallback_cfg.get("scriptRev")

    ver = str(raw_ver).strip() if raw_ver else DEFAULT_SCHEMA_VERSION
    if not ver:
        ver = DEFAULT_SCHEMA_VERSION
    rev = _parse_int_strict(raw_rev, DEFAULT_SCRIPT_REV, minimum=1)
    return ver, rev


def _default_api_health() -> Dict[str, Any]:
    return {
        "gemini": {
            "configuredCount": None,
            "okCount": None,
            "keys": [],
            "quotaSource": "تتبع محلي",
            "lastCheckedUtc": None,
        },
        "groq": {
            "configured": None,
            "httpStatus": None,
            "model": None,
            "remainingRequests": None,
            "remainingTokens": None,
            "quotaSource": "لم يُقَس بعد",
            "lastCheckedUtc": None,
        },
        "openrouter": {
            "configured": None,
            "httpStatus": None,
            "model": None,
            "creditsRemaining": None,
            "quotaSource": "لم يُقَس بعد",
            "lastCheckedUtc": None,
        },
        "github": {
            "configured": None,
            "httpStatus": None,
            "remaining": None,
            "limit": None,
            "resetUtc": None,
            "quotaSource": "لم يُقَس بعد",
            "lastCheckedUtc": None,
        },
    }


def _default_control(ver: Optional[str] = None) -> Dict[str, Any]:
    if ver is None:
        ver, _ = get_lab_version()
    return {
        "schemaVersion": ver,
        "command": "none",
        "commandId": None,
        "requestedAtUtc": None,
        "requestedBy": None,
        "forcePromptRequested": False,
    }


def _default_state() -> Dict[str, Any]:
    ver, rev = get_lab_version()
    return {
        "schemaVersion": ver,
        "scriptRev": rev,
        "epochId": DEFAULT_EPOCH_ID,
        "status": "RUNNING",
        "statusReason": "تهيئة افتراضية آمنة لحالة المختبر.",
        "lastUpdatedUtc": utc_now_iso(),
        "lastUpdatedCairo": cairo_now_str(),
        "commitSha": None,
        "analyzerHash": None,
        "lockedCommitSha": None,
        "lockedAnalyzerHash": None,
        "lockedAtUtc": None,
        "promptSeq": 0,
        "campaignTargetGames": get_campaign_target(),
        "campaignGamesAnalyzed": 0,
        "totalGamesAllTime": 0,
        "gamesSinceLastPrompt": {k: 0 for k in _GSP_KEYS},
        "openDefectsCount": {"blocker": 0, "significant": 0, "minor": 0},
        "watchedBuckets": {},
        "confirmedBuckets": {},
        "currentGame": None,
        "lastGame": None,
        "lastPromptSent": None,
        "lastError": None,
        "apiHealth": {},
    }


# ---------------------------------------------------------------------------
# Public Version, Time, Redaction & Atomic I/O API
# ---------------------------------------------------------------------------

def get_lab_version(config_path: Any = None) -> Tuple[str, int]:
    """Read (version/schemaVersion, scriptRev) from dict, str/Path/PathLike, or CONFIG_PATH."""
    cfg, source_label = _resolve_config_source(config_path, allow_missing=True)
    return _extract_version_tuple(cfg, source_label)


def get_version_label(config_path: Any = None) -> str:
    """Return formatted version label such as `v8.0`."""
    ver, _ = get_lab_version(config_path)
    return ver if ver.startswith("v") else f"v{ver}"


def get_campaign_target(config: Any = None) -> int:
    """Read positive campaignTargetGames from dict, path, or CONFIG_PATH."""
    cfg, source_label = _resolve_config_source(config, allow_missing=True)
    raw = cfg.get("campaignTargetGames")
    if raw is None and source_label == "dict":
        raw = _read_config_file_if_present(CONFIG_PATH).get("campaignTargetGames")
    return _parse_int_strict(raw, DEFAULT_CAMPAIGN_TARGET, minimum=1)


def get_numbered_prompt_path(prompt_seq: int) -> Path:
    """Return sequential numeric prompt path (`lab/prompts/1.md`, `2.md`, ...)."""
    return PROMPTS_DIR / f"{max(1, int(prompt_seq))}.md"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def cairo_now_str(tz_name: str = DEFAULT_TIMEZONE) -> str:
    try:
        tz = ZoneInfo(tz_name)
        return datetime.now(tz).strftime("%Y-%m-%d %H:%M:%S %Z")
    except Exception:
        return utc_now_iso()


def redact_secrets(text: str, extra_secrets: Optional[Iterable[str]] = None) -> str:
    """Mask tokens/keys from any outbound log, Telegram alert, brief, or state string."""
    out = str(text or "")
    for secret in extra_secrets or ():
        s = (secret or "").strip()
        if len(s) >= 6:
            out = out.replace(s, "[REDACTED]")
    for env_key in _SECRET_ENV_KEYS:
        val = os.environ.get(env_key, "")
        if not val:
            continue
        for token in re.split(r"[\s,;\"'\[\]]+", val):
            if len(token) >= 8:
                out = out.replace(token, "[REDACTED]")
    for pat in _SECRET_PATTERNS:
        if pat.groups >= 1:
            out = pat.sub(r"\1[REDACTED]", out)
        else:
            out = pat.sub("[REDACTED]", out)
    return out


def atomic_write_json(path: Any, data: Any, indent: int = 2) -> None:
    """Write JSON strictly via tmp -> fsync -> os.replace with NaN/Infinity guard."""
    _atomic_write_json(path, data, indent=indent)


def atomic_write_text(path: Any, text: str) -> None:
    """Write UTF-8 text strictly via tmp -> fsync -> os.replace."""
    _atomic_write_text(path, text)


def read_json(
    path: Any,
    default: Optional[Any] = None,
    expected_type: Optional[Union[Type[Any], Tuple[Type[Any], ...]]] = None,
) -> Any:
    """Read UTF-8 JSON file using strict path coercion and optional type validation."""
    return _read_json_safe(path, default=default, expected_type=expected_type)


def load_config(config_path: Any = None) -> Dict[str, Any]:
    """Load config JSON object from dict, explicit path, or CONFIG_PATH."""
    cfg, _ = _resolve_config_source(config_path, allow_missing=False)
    return cfg


# ---------------------------------------------------------------------------
# State, Control, Defects & Seen-Hashes Storage
# ---------------------------------------------------------------------------

def validate_control(control: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(control, dict):
        raise ValueError(f"control.json must be an object, got {type(control).__name__}")
    cmd = str(control.get("command") or "none").strip()
    if cmd not in VALID_COMMANDS:
        raise ValueError(f"Invalid control command: {cmd}")
    ver, _ = get_lab_version()
    return {
        "schemaVersion": ver,
        "command": cmd,
        "commandId": control.get("commandId"),
        "requestedAtUtc": control.get("requestedAtUtc"),
        "requestedBy": control.get("requestedBy"),
        "forcePromptRequested": bool(control.get("forcePromptRequested", False)),
    }


def validate_state(state: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(state, dict):
        raise ValueError(f"state.json must be an object, got {type(state).__name__}")
    for key in REQUIRED_STATE_KEYS:
        if key not in state:
            raise ValueError(f"state.json missing required key: {key}")
    if state["status"] not in VALID_STATUSES:
        raise ValueError(f"Invalid state status: {state['status']}")
    state.setdefault("epochId", DEFAULT_EPOCH_ID)
    state.setdefault("promptSeq", 0)
    state.setdefault("campaignTargetGames", get_campaign_target())
    state.setdefault("campaignGamesAnalyzed", 0)
    if not isinstance(state.get("watchedBuckets"), dict):
        state["watchedBuckets"] = {}
    if not isinstance(state.get("confirmedBuckets"), dict):
        state["confirmedBuckets"] = {}
    _assert_no_nan_inf(state)
    return state


def load_state(path: Any = None) -> Dict[str, Any]:
    target = _coerce_path(path, STATE_PATH)
    data = _read_json_safe(target, default=_default_state(), expected_type=dict)
    defaults = _default_state()
    for key, val in defaults.items():
        data.setdefault(key, val)
    return validate_state(data)


def ensure_state_files(limit: int = DEFAULT_SEEN_LIMIT) -> List[str]:
    """Create any missing canonical lab/state/*.json files without overwriting existing ones."""
    created: List[str] = []
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if not CONTROL_PATH.is_file():
        _atomic_write_json(CONTROL_PATH, load_control(CONTROL_PATH))
        created.append("lab/state/control.json")
    if not STATE_PATH.is_file():
        _atomic_write_json(STATE_PATH, load_state(STATE_PATH))
        created.append("lab/state/state.json")
    if not DEFECTS_PATH.is_file():
        _atomic_write_json(DEFECTS_PATH, load_defects(DEFECTS_PATH))
        created.append("lab/state/defects.json")
    if not SEEN_HASHES_PATH.is_file():
        _atomic_write_json(SEEN_HASHES_PATH, load_seen_hashes(SEEN_HASHES_PATH, limit=limit))
        created.append("lab/state/seen_hashes.json")
    return created


def save_state(
    state: Dict[str, Any],
    path: Any = None,
    tz_name: str = DEFAULT_TIMEZONE,
) -> Dict[str, Any]:
    if not isinstance(state, dict):
        raise TypeError(f"state must be a dict, got {type(state).__name__}")
    ver, rev = get_lab_version()
    state["schemaVersion"] = ver
    state["scriptRev"] = rev
    state.setdefault("epochId", DEFAULT_EPOCH_ID)
    state["lastUpdatedUtc"] = utc_now_iso()
    state["lastUpdatedCairo"] = cairo_now_str(tz_name)
    validated = validate_state(state)
    _atomic_write_json(_coerce_path(path, STATE_PATH), validated)
    return validated


def load_control(path: Any = None) -> Dict[str, Any]:
    target = _coerce_path(path, CONTROL_PATH)
    data = _read_json_safe(target, default=_default_control(), expected_type=dict)
    return validate_control(data)


def reset_control(path: Any = None) -> Dict[str, Any]:
    cleared = _default_control()
    _atomic_write_json(_coerce_path(path, CONTROL_PATH), cleared)
    return cleared


def load_defects(path: Any = None) -> Dict[str, Any]:
    ver, rev = get_lab_version()
    target = _coerce_path(path, DEFECTS_PATH)
    data = _read_json_safe(
        target,
        default={
            "schemaVersion": ver,
            "scriptRev": rev,
            "epochId": DEFAULT_EPOCH_ID,
            "openDefects": [],
            "watchedBuckets": {},
            "confirmedBuckets": {},
            "promptHistory": [],
        },
        expected_type=dict,
    )
    data.setdefault("epochId", DEFAULT_EPOCH_ID)
    if not isinstance(data.get("openDefects"), list):
        data["openDefects"] = []
    if not isinstance(data.get("watchedBuckets"), dict):
        data["watchedBuckets"] = {}
    if not isinstance(data.get("confirmedBuckets"), dict):
        data["confirmedBuckets"] = {}
    if not isinstance(data.get("promptHistory"), list):
        data["promptHistory"] = []
    return data


def save_defects(defects: Dict[str, Any], path: Any = None) -> Dict[str, Any]:
    if not isinstance(defects, dict):
        raise TypeError(f"defects must be a dict, got {type(defects).__name__}")
    ver, rev = get_lab_version()
    defects["schemaVersion"] = ver
    defects["scriptRev"] = rev
    defects.setdefault("epochId", DEFAULT_EPOCH_ID)
    defects.setdefault("watchedBuckets", {})
    defects.setdefault("confirmedBuckets", {})
    _atomic_write_json(_coerce_path(path, DEFECTS_PATH), defects)
    return defects


def count_open_defects(defects: Dict[str, Any]) -> Dict[str, int]:
    counts = {"blocker": 0, "significant": 0, "minor": 0}
    if not isinstance(defects, dict):
        return counts
    for item in defects.get("openDefects", []):
        if not isinstance(item, dict):
            continue
        if item.get("status") in ("verified_fixed", "inconclusive_depth"):
            continue
        sev = str(item.get("severity") or "minor")
        if sev in counts:
            counts[sev] += 1
    return counts


def load_seen_hashes(path: Any = None, limit: int = DEFAULT_SEEN_LIMIT) -> Dict[str, Any]:
    ver, _ = get_lab_version()
    target = _coerce_path(path, SEEN_HASHES_PATH)
    data = _read_json_safe(
        target,
        default={
            "schemaVersion": ver,
            "epochId": DEFAULT_EPOCH_ID,
            "limit": limit,
            "hashes": [],
            "gameIds": [],
            "movesFingerprints": [],
        },
        expected_type=dict,
    )
    data.setdefault("epochId", DEFAULT_EPOCH_ID)
    if not isinstance(data.get("hashes"), list):
        data["hashes"] = []
    if not isinstance(data.get("gameIds"), list):
        data["gameIds"] = []
    if not isinstance(data.get("movesFingerprints"), list):
        data["movesFingerprints"] = []
    data["limit"] = _parse_int_strict(data.get("limit"), limit, minimum=100)
    return data


def record_seen_game(
    seen: Dict[str, Any],
    pgn_hash: str,
    game_id: str,
    limit: int = DEFAULT_SEEN_LIMIT,
    moves_fingerprint: Optional[str] = None,
) -> Dict[str, Any]:
    ver, _ = get_lab_version()
    cap = _parse_int_strict(seen.get("limit"), limit, minimum=100)
    hashes: List[str] = list(seen.get("hashes") or [])
    ids: List[str] = list(seen.get("gameIds") or [])
    mfps: List[str] = list(seen.get("movesFingerprints") or [])
    if pgn_hash and pgn_hash not in hashes:
        hashes.append(pgn_hash)
    if game_id and game_id not in ids:
        ids.append(game_id)
    if moves_fingerprint and moves_fingerprint not in mfps:
        mfps.append(moves_fingerprint)
    seen["schemaVersion"] = ver
    seen["limit"] = cap
    seen["hashes"] = hashes[-cap:]
    seen["gameIds"] = ids[-cap:]
    seen["movesFingerprints"] = mfps[-cap:]
    return seen


def save_seen_hashes(seen: Dict[str, Any], path: Any = None) -> None:
    if not isinstance(seen, dict):
        raise TypeError(f"seen must be a dict, got {type(seen).__name__}")
    _atomic_write_json(_coerce_path(path, SEEN_HASHES_PATH), seen)


# ---------------------------------------------------------------------------
# Move Fingerprinting
# ---------------------------------------------------------------------------

def compute_moves_fingerprint(pgn_text: str) -> str:
    """Compute a deterministic fingerprint strictly from legal moves (ignores PGN headers/comments).

    Uses `python-chess` when installed to extract canonical starting FEN + UCI moves;
    falls back deterministically to pure-stdlib movetext normalization when absent.
    """
    raw = str(pgn_text or "").strip()
    if not raw:
        return hashlib.sha256(b"").hexdigest()[:24]

    try:
        import chess.pgn  # type: ignore
    except ImportError:
        chess_pgn = None
    else:
        chess_pgn = chess.pgn

    if chess_pgn is not None:
        game = chess_pgn.read_game(io.StringIO(raw))
        if game is not None:
            board = game.board()
            init_fen = board.fen()
            uci_moves: List[str] = []
            for mv in game.mainline_moves():
                if mv not in board.legal_moves:
                    break
                uci_moves.append(mv.uci())
                board.push(mv)
            canon = f"FEN:{init_fen}|MOVES:{' '.join(uci_moves)}"
            return hashlib.sha256(canon.encode("utf-8")).hexdigest()[:24]

    fen_match = re.search(r'^\[FEN\s+"([^"]+)"\]', raw, flags=re.MULTILINE)
    fen_val = fen_match.group(1).strip() if fen_match else "STARTPOS"
    body = re.sub(r'^\[[^\]]*\]\s*$', "", raw, flags=re.MULTILINE)
    body = re.sub(r"\{[^}]*\}", " ", body)
    body = re.sub(r";[^\n]*", " ", body)
    prev = None
    while prev != body:
        prev = body
        body = re.sub(r"\([^()]*\)", " ", body)
    body = re.sub(r"\$\d+", " ", body)
    body = re.sub(r"\b\d+\.{1,3}", " ", body)
    body = re.sub(r"\b(1-0|0-1|1/2-1/2|\*)\b", " ", body)
    tokens = [t.strip() for t in body.split() if t.strip()]
    canon = f"FEN:{fen_val}|MOVES:{' '.join(tokens)}"
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()[:24]


def compute_pgn_hash(pgn_text: str) -> str:
    """Legal-moves fingerprint wrapper for backwards compatibility with all callers."""
    return compute_moves_fingerprint(pgn_text)


# ---------------------------------------------------------------------------
# Root-Cause Clustering (4 canonical families only)
# ---------------------------------------------------------------------------

def classify_root_family(
    category: str = "",
    direction: str = "",
    canonical_rule: str = "",
    analyzer_label: str = "",
    oracle_label: str = "",
) -> str:
    """Map any verified anomaly strictly into one of the 4 canonical root families."""
    cat = str(category or "").lower()
    direc = str(direction or "").lower()
    rule = str(canonical_rule or "").lower()

    if any(k in cat for k in ("sign", "numeric", "integrity", "schema", "crash", "boundary")) or any(
        k in rule for k in ("sign", "nan", "inf", "evaldiff_clamp", "pov", "9735")
    ):
        return "numeric_or_sign"

    if "mate" in cat or "mate" in rule or "mate" in direc:
        if "slower" in rule or "delayed" in rule or "miss" in cat or "forced" in rule or "mate" in direc:
            return "missed_forced_mate"

    a_r = _LABEL_RANK.get(str(analyzer_label or "").lower())
    o_r = _LABEL_RANK.get(str(oracle_label or "").lower())
    if a_r is not None and o_r is not None and a_r != o_r:
        return "over_penalize" if a_r > o_r else "under_penalize"

    if "over" in direc or "harsh" in direc or "false_blunder" in rule:
        return "over_penalize"
    if "under" in direc or "lenient" in direc or "missed_blunder" in rule:
        return "under_penalize"
    if "mate" in cat or "mate" in rule:
        return "missed_forced_mate"
    return "numeric_or_sign"


def make_cluster_key(
    epoch_id: str,
    category: str,
    direction: str,
    canonical_rule: str,
) -> str:
    """Canonical clustering key: `(epoch, category, direction, canonical_rule)`."""
    def _slug(val: str, fallback: str) -> str:
        return re.sub(r"[^a-z0-9_.-]+", "_", str(val or fallback).strip().lower()).strip("_") or fallback

    return "::".join((
        _slug(epoch_id, DEFAULT_EPOCH_ID),
        _slug(category, "unknown"),
        _slug(direction, "unspecified"),
        _slug(canonical_rule, "unspecified"),
    ))


def upsert_clustered_bucket(
    buckets: Dict[str, Any],
    *,
    epoch_id: str,
    category: str,
    direction: str,
    canonical_rule: str,
    severity: str,
    game_id: str,
    stratum: str,
    win_loss_impact: float = 0.0,
    affected_files: Optional[Sequence[str]] = None,
    affected_functions: Optional[Sequence[str]] = None,
    example: Optional[Dict[str, Any]] = None,
    max_examples: int = 5,
    total_games_in_epoch: int = 1,
) -> Tuple[str, Dict[str, Any]]:
    """Aggregate anomaly stats under canonical cluster key with at most 5 diverse examples."""
    family = direction if direction in ROOT_FAMILIES else classify_root_family(category, direction, canonical_rule)
    key = make_cluster_key(epoch_id, category, family, canonical_rule)
    now_iso = utc_now_iso()

    entry = buckets.get(key)
    if not isinstance(entry, dict):
        entry = {
            "clusterKey": key,
            "epochId": epoch_id,
            "category": str(category or "unknown"),
            "direction": family,
            "canonicalRule": str(canonical_rule or "unspecified"),
            "severity": severity if severity in _FAMILY_SEVERITY_RANK else "minor",
            "totalHits": 0,
            "distinctGames": [],
            "strataSeen": [],
            "reproductionRate": 0.0,
            "avgWinLossImpact": 0.0,
            "_winLossImpactSum": 0.0,
            "affectedFiles": [],
            "affectedFunctions": [],
            "examples": [],
            "firstSeenUtc": now_iso,
            "lastSeenUtc": now_iso,
        }
        buckets[key] = entry

    if _FAMILY_SEVERITY_RANK.get(severity, 0) > _FAMILY_SEVERITY_RANK.get(str(entry.get("severity") or "minor"), 0):
        entry["severity"] = severity

    entry["totalHits"] = int(entry.get("totalHits") or 0) + 1
    entry["lastSeenUtc"] = now_iso

    dgames: List[str] = list(entry.get("distinctGames") or [])
    if game_id and game_id not in dgames:
        dgames.append(game_id)
    entry["distinctGames"] = dgames

    strata: List[str] = list(entry.get("strataSeen") or [])
    st_clean = str(stratum or "unknown").strip()
    if st_clean and st_clean not in strata:
        strata.append(st_clean)
    entry["strataSeen"] = strata

    wl_num = float(win_loss_impact)
    wl_val = wl_num if math.isfinite(wl_num) else 0.0
    wl_sum = float(entry.get("_winLossImpactSum") or 0.0) + abs(wl_val)
    entry["_winLossImpactSum"] = round(wl_sum, 6)
    entry["avgWinLossImpact"] = round(wl_sum / max(1, int(entry["totalHits"])), 4)

    denom = max(1, int(total_games_in_epoch), len(dgames))
    entry["reproductionRate"] = round(len(dgames) / denom, 4)

    entry["affectedFiles"] = list(dict.fromkeys([*(entry.get("affectedFiles") or []), *(affected_files or [])]))[:12]
    entry["affectedFunctions"] = list(dict.fromkeys([*(entry.get("affectedFunctions") or []), *(affected_functions or [])]))[:12]

    if isinstance(example, dict):
        examples: List[Dict[str, Any]] = list(entry.get("examples") or [])
        ex_gid = example.get("gameId")
        ex_ply = example.get("ply")
        dup = any(e.get("gameId") == ex_gid and e.get("ply") == ex_ply for e in examples if isinstance(e, dict))
        cap = max(1, int(max_examples))
        if not dup and len(examples) < cap:
            examples.append(example)
        elif not dup and examples:
            seen_strata = {str(e.get("stratum") or "") for e in examples if isinstance(e, dict)}
            if st_clean not in seen_strata:
                examples[-1] = example
        entry["examples"] = examples[:cap]

    return key, entry


# ---------------------------------------------------------------------------
# Epoch Archiving & Analyzer Integrity Lock
# ---------------------------------------------------------------------------

def _next_epoch_id(old_epoch: str) -> str:
    m = re.match(r"epoch-(\d+)", str(old_epoch or "").strip().lower())
    num = int(m.group(1)) + 1 if m else 2
    return f"epoch-{num:03d}"


def auto_archive_epoch(
    old_epoch_id: str,
    new_analyzer_hash: str,
    new_commit_sha: Optional[str] = None,
    state_dir: Any = None,
    archive_dir: Any = None,
) -> Dict[str, Any]:
    """Archive previous epoch state files verbatim and initialize a clean next epoch at count 0.

    Preserves `promptSeq` monotonically and never touches `anchor83.sha256`, `tuned_params.json`, or `corpus.jsonl`.
    """
    sdir = _coerce_path(state_dir, STATE_DIR)
    adir = _coerce_path(archive_dir, ARCHIVE_DIR)
    safe_old = re.sub(r"[^a-zA-Z0-9_.-]+", "_", str(old_epoch_id or DEFAULT_EPOCH_ID)).strip("_") or DEFAULT_EPOCH_ID
    dest = adir / safe_old
    if dest.exists() and any(dest.iterdir()):
        dest = adir / f"{safe_old}_{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}"
    dest.mkdir(parents=True, exist_ok=True)

    preserved_prompt_seq = 0
    preserved_total_all_time = 0
    preserved_api_health: Dict[str, Any] = {}
    old_state_path = sdir / "state.json"
    if old_state_path.is_file():
        old_st = _read_json_safe(old_state_path, expected_type=dict)
        preserved_prompt_seq = _parse_int_strict(old_st.get("promptSeq"), 0, minimum=0)
        preserved_total_all_time = _parse_int_strict(old_st.get("totalGamesAllTime"), 0, minimum=0)
        if isinstance(old_st.get("apiHealth"), dict):
            preserved_api_health = old_st["apiHealth"]

    archived_files: List[str] = []
    for fname in _STATE_FILE_NAMES:
        src = sdir / fname
        if src.is_file():
            shutil.copy2(src, dest / fname)
            archived_files.append(fname)

    new_epoch = _next_epoch_id(safe_old)
    ver, rev = get_lab_version()
    target_games = get_campaign_target()
    new_state = {
        "schemaVersion": ver,
        "scriptRev": rev,
        "epochId": new_epoch,
        "promptSeq": preserved_prompt_seq,
        "status": "RUNNING",
        "statusReason": f"بدء دورة جديدة {new_epoch} تلقائياً بعد تغيّر analyzerHash وأرشفة {safe_old}.",
        "campaignTargetGames": target_games,
        "campaignGamesAnalyzed": 0,
        "watchedBuckets": {},
        "confirmedBuckets": {},
        "commitSha": new_commit_sha,
        "analyzerHash": new_analyzer_hash,
        "lockedCommitSha": new_commit_sha,
        "lockedAnalyzerHash": new_analyzer_hash,
        "lockedAtUtc": utc_now_iso(),
        "updateCycle": int(re.sub(r"\D+", "", new_epoch) or "1"),
        "gamesSinceLastPrompt": {k: 0 for k in _GSP_KEYS},
        "totalGamesAllTime": preserved_total_all_time,
        "currentGame": None,
        "lastGame": None,
        "openDefectsCount": {"blocker": 0, "significant": 0, "minor": 0},
        "lastPromptSent": None,
        "apiHealth": preserved_api_health or _default_api_health(),
        "lastError": None,
        "lastUpdatedUtc": utc_now_iso(),
        "lastUpdatedCairo": cairo_now_str(),
    }
    _atomic_write_json(sdir / "state.json", new_state)
    _atomic_write_json(sdir / "defects.json", {
        "schemaVersion": ver,
        "scriptRev": rev,
        "epochId": new_epoch,
        "openDefects": [],
        "watchedBuckets": {},
        "confirmedBuckets": {},
        "promptHistory": [],
    })
    _atomic_write_json(sdir / "seen_hashes.json", {
        "schemaVersion": ver,
        "epochId": new_epoch,
        "limit": DEFAULT_SEEN_LIMIT,
        "hashes": [],
        "gameIds": [],
        "movesFingerprints": [],
    })
    _atomic_write_json(sdir / "control.json", _default_control(ver))
    return {
        "archivedTo": str(dest),
        "archivedFiles": archived_files,
        "oldEpochId": safe_old,
        "newEpochId": new_epoch,
        "state": new_state,
    }


def compute_analyzer_hash(watch_paths: Sequence[str], repo_root: Any = None) -> str:
    """Compute deterministic SHA-256 across all real analyzer files.

    State files (`lab/state/*`) and archives (`lab/archive/*`) are NEVER included.
    """
    root = _coerce_path(repo_root, REPO_ROOT)
    h = hashlib.sha256()
    for rel in sorted(str(p).strip() for p in watch_paths if str(p).strip()):
        if rel.startswith("lab/state/") or rel.startswith("lab/archive/"):
            continue
        fp = root / rel
        h.update(f"PATH:{rel}\n".encode("utf-8"))
        if fp.is_file():
            h.update(fp.read_bytes())
        else:
            h.update(b"<MISSING>")
        h.update(b"\n---\n")
    return h.hexdigest()


def get_current_commit_sha(repo_root: Any = None) -> Optional[str]:
    env_sha = os.environ.get("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    root = _coerce_path(repo_root, REPO_ROOT)
    if not (root / ".git").exists():
        return None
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
    return None


def verify_new_update(
    state: Dict[str, Any],
    watch_paths: Sequence[str],
    repo_root: Any = None,
) -> Tuple[bool, str, str, Optional[str]]:
    """Verify whether a genuine analyzer code update landed after locking.

    Returns: (accepted, reason_ar, current_analyzer_hash, current_commit_sha)
    """
    if not isinstance(state, dict):
        raise TypeError(f"state must be a dict, got {type(state).__name__}")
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
                "تم رصد commit جديد لكنه لم يغيّر ملفات المحلل (analyzerHash مطابق تماماً للقفل). تغيير lab/state/ أو lab/archive/ وحده لا يُعد تحديثاً.",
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


# ---------------------------------------------------------------------------
# Telegram Delivery Helpers
# ---------------------------------------------------------------------------

def _telegram_request(method: str, body: bytes, content_type: str, timeout_sec: int = 20) -> Tuple[bool, str]:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        return False, "Telegram credentials not configured"
    ver, _ = get_lab_version()
    url = f"https://api.telegram.org/bot{token}/{method}"
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": content_type, "User-Agent": f"ChessLab/{ver}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            if 200 <= resp.status < 300:
                return True, redact_secrets(f"HTTP {resp.status}: {raw[:200]}")
            return False, redact_secrets(f"HTTP {resp.status}: {raw[:200]}")
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        return False, redact_secrets(f"HTTP {exc.code}: {err_body[:200]}")
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return False, redact_secrets(str(exc))


def send_telegram_text(
    text: str,
    timeout_sec: int = 20,
    reply_markup: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, str]:
    """Send short Telegram alert with optional inline keyboard."""
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not chat_id:
        return False, "TELEGRAM_CHAT_ID missing"
    body_obj: Dict[str, Any] = {
        "chat_id": chat_id,
        "text": redact_secrets(text)[:3900],
        "disable_web_page_preview": True,
    }
    if reply_markup is not None:
        body_obj["reply_markup"] = reply_markup
    payload = json.dumps(body_obj).encode("utf-8")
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
    clean_action = str(
        action_needed or "أصلح السبب الجذري دون المساس بملفات lab/state أو lab/archive وأعد الاختبارات."
    ).strip()
    ver_label = get_version_label()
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


def send_telegram_document(file_path: Any, caption: str, timeout_sec: int = 30) -> Tuple[bool, str]:
    """Send markdown prompt as a Telegram document attachment (never hits 4096-char cap)."""
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not chat_id:
        return False, "TELEGRAM_CHAT_ID missing"
    doc_p = _coerce_path(file_path)
    if not doc_p.is_file():
        return False, f"Document not found: {doc_p}"

    boundary = f"----ChessLabBoundary{time.monotonic_ns()}"
    file_bytes = doc_p.read_bytes()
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
        f'Content-Disposition: form-data; name="document"; filename="{doc_p.name}"\r\n'.encode("utf-8")
    )
    parts.append(b"Content-Type: text/markdown; charset=utf-8\r\n\r\n")
    parts.append(file_bytes)
    parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))

    return _telegram_request(
        "sendDocument",
        b"".join(parts),
        f"multipart/form-data; boundary={boundary}",
        timeout_sec=timeout_sec,
    )


# ---------------------------------------------------------------------------
# Strict Git Sync & State-File Merging
# ---------------------------------------------------------------------------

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


def _merge_buckets(remote_b: Any, local_b: Any) -> Dict[str, Any]:
    merged: Dict[str, Any] = {}
    if isinstance(remote_b, dict):
        merged.update({k: dict(v) for k, v in remote_b.items() if isinstance(v, dict)})
    if isinstance(local_b, dict):
        for k, v in local_b.items():
            if not isinstance(v, dict):
                continue
            if k not in merged:
                merged[k] = dict(v)
                continue
            cur = merged[k]
            cur["totalHits"] = max(int(cur.get("totalHits") or 0), int(v.get("totalHits") or 0))
            cur["distinctGames"] = list(dict.fromkeys([*(cur.get("distinctGames") or []), *(v.get("distinctGames") or [])]))
            cur["strataSeen"] = list(dict.fromkeys([*(cur.get("strataSeen") or []), *(v.get("strataSeen") or [])]))
            if int(v.get("totalHits") or 0) >= int(cur.get("totalHits") or 0):
                cur["avgWinLossImpact"] = v.get("avgWinLossImpact", cur.get("avgWinLossImpact"))
                cur["reproductionRate"] = v.get("reproductionRate", cur.get("reproductionRate"))
                cur["lastSeenUtc"] = max(str(cur.get("lastSeenUtc") or ""), str(v.get("lastSeenUtc") or ""))
            exs = list(cur.get("examples") or [])
            for ex in (v.get("examples") or []):
                if isinstance(ex, dict) and len(exs) < 5:
                    if not any(e.get("gameId") == ex.get("gameId") and e.get("ply") == ex.get("ply") for e in exs if isinstance(e, dict)):
                        exs.append(ex)
            cur["examples"] = exs[:5]
    return merged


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
    except (UnicodeDecodeError, json.JSONDecodeError):
        return local_bytes
    if not isinstance(local_obj, dict) or not isinstance(remote_obj, dict):
        return local_bytes

    ver, _ = get_lab_version()
    merged: Dict[str, Any]
    if rel_path == "lab/state/control.json":
        local_cmd = str(local_obj.get("command") or "none")
        remote_cmd = str(remote_obj.get("command") or "none")
        local_ts = _extract_control_ts(local_obj)
        remote_ts = _extract_control_ts(remote_obj)
        if remote_cmd != "none" and local_cmd == "none":
            merged = dict(remote_obj)
        elif local_cmd != "none" and remote_cmd == "none":
            merged = dict(local_obj)
        elif remote_cmd != "none" and local_cmd != "none":
            merged = dict(remote_obj if remote_ts >= local_ts else local_obj)
        else:
            merged = dict(remote_obj if remote_ts > local_ts else local_obj)
    elif rel_path == "lab/state/seen_hashes.json":
        cap = max(
            100,
            _parse_int_strict(local_obj.get("limit"), DEFAULT_SEEN_LIMIT, minimum=100),
            _parse_int_strict(remote_obj.get("limit"), DEFAULT_SEEN_LIMIT, minimum=100),
        )
        merged = {
            "schemaVersion": ver,
            "epochId": str(local_obj.get("epochId") or remote_obj.get("epochId") or DEFAULT_EPOCH_ID),
            "limit": cap,
            "hashes": list(dict.fromkeys([*(remote_obj.get("hashes") or []), *(local_obj.get("hashes") or [])]))[-cap:],
            "gameIds": list(dict.fromkeys([*(remote_obj.get("gameIds") or []), *(local_obj.get("gameIds") or [])]))[-cap:],
            "movesFingerprints": list(dict.fromkeys([*(remote_obj.get("movesFingerprints") or []), *(local_obj.get("movesFingerprints") or [])]))[-cap:],
        }
    elif rel_path == "lab/state/defects.json":
        merged = dict(remote_obj)
        merged.update(local_obj)
        merged["watchedBuckets"] = _merge_buckets(remote_obj.get("watchedBuckets"), local_obj.get("watchedBuckets"))
        merged["confirmedBuckets"] = _merge_buckets(remote_obj.get("confirmedBuckets"), local_obj.get("confirmedBuckets"))
        by_key: Dict[str, Dict[str, Any]] = {}
        order: List[str] = []
        for src in (remote_obj.get("openDefects") or [], local_obj.get("openDefects") or []):
            for item in src:
                if not isinstance(item, dict):
                    continue
                key = str(item.get("clusterKey") or item.get("error_hash") or item.get("fingerprint") or item.get("id") or "")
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
        merged["campaignGamesAnalyzed"] = max(
            int(remote_obj.get("campaignGamesAnalyzed") or 0),
            int(local_obj.get("campaignGamesAnalyzed") or 0),
        )
        merged["watchedBuckets"] = _merge_buckets(remote_obj.get("watchedBuckets"), local_obj.get("watchedBuckets"))
        merged["confirmedBuckets"] = _merge_buckets(remote_obj.get("confirmedBuckets"), local_obj.get("confirmedBuckets"))
        r_gsp = remote_obj.get("gamesSinceLastPrompt") if isinstance(remote_obj.get("gamesSinceLastPrompt"), dict) else {}
        l_gsp = local_obj.get("gamesSinceLastPrompt") if isinstance(local_obj.get("gamesSinceLastPrompt"), dict) else {}
        merged["gamesSinceLastPrompt"] = {
            k: max(int(r_gsp.get(k) or 0), int(l_gsp.get(k) or 0)) for k in _GSP_KEYS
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
    repo_root: Any = None,
    notify_on_failure: bool = True,
    git_timeout: int = 45,
) -> Tuple[bool, str]:
    """Commit and push ONLY existing explicit paths with zero `|| true` masking."""
    eff_timeout = max(10, min(60, int(git_timeout or 45)))
    backoff_cap = 5 if eff_timeout <= 30 else 15
    root = _coerce_path(repo_root, REPO_ROOT)
    if not (root / ".git").exists():
        return False, "Not a git repository"

    existing: List[str] = []
    for rel in paths:
        clean = str(rel).strip().lstrip("/")
        if clean and (root / clean).exists():
            existing.append(clean)
    if not existing:
        return True, "No existing files to stage"

    if "[skip ci]" not in message:
        message = f"{message} [skip ci]"

    ver, _ = get_lab_version()
    _run_git(["config", "user.name", f"chesslab-v{ver.split('.')[0]}-bot"], root)
    _run_git(["config", "user.email", "actions@users.noreply.github.com"], root)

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

            reset_res = _run_git(["reset", "--mixed", f"origin/{branch}"], root, timeout=min(30, eff_timeout))
            if reset_res.returncode == 0:
                merged_paths: List[str] = []
                for rel, snap in local_snapshots.items():
                    target = root / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if rel.startswith("lab/state/") and rel.endswith(".json"):
                        remote_bytes = _remote_file_bytes(rel, branch, root)
                        target.write_bytes(_merge_state_file_with_remote(rel, snap, remote_bytes))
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
    ver, _ = get_lab_version()
    url = f"https://api.github.com/repos/{repo}/actions/workflows/{urllib.parse.quote(workflow_file)}/dispatches"
    body = json.dumps({"ref": branch, "inputs": {"reason": "auto_handoff"}}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": f"ChessLab/{ver}",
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
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return False, redact_secrets(str(exc))
