#!/usr/bin/env python3
"""
Phase 4 Surgical Patch Writer for ChessLab v5.0 (scriptRev = 530).
- Strictly BLOCKED from reading lab/data/holdout/ (raises SecurityError).
- Strict anti-cheat blocklist protecting workflows, audit_checks.py, judges.py,
  hourly_auditor.py, evolution_loop.py, state_guard.py, anchor83, and holdout.
- Role routing: deep code patching uses GEMINI_API_KEYS EXCLUSIVELY (DEEP_PROVIDER_ORDER).
- Enforces per-cycle caps: tuned_params.json within hard min/max bounds OR <= 2 files & <= 120 changed lines,
  and <= 3 auto-merges per 24h (auto_merge_ledger.json).
- Compresses context: sends only the targeted snippet + error line (never full file dumps).
- Structural / multi-file / UI defects (or defects failing 2x consecutively) freeze for 24h and emit a
  detailed Google AI Studio prompt including file, function, failure reason, and tuned_params.json values.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from api_quota_tracker import DEEP_PROVIDER_ORDER, call_with_fallback, format_attempts_detail_ar
from judges import find_protected_violations
from smart_observer import SecurityError, assert_not_holdout
from state_guard import can_auto_merge, record_defect_attempt, safe_read_json, safe_write_json

SCRIPT_REV = 532
SCHEMA_VERSION = "5.0"
MAX_PATCH_FILES = 2
MAX_PATCH_LINES = 120

CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"
HYPOTHESIS_FILE = REPO_ROOT / "lab" / "state" / "hypothesis.json"
LAST_PATCH_FILE = REPO_ROOT / "lab" / "state" / "last_patch.json"
TUNED_PARAMS_FILE = REPO_ROOT / "lab" / "state" / "tuned_params.json"

ANTI_CHEAT_FORBIDDEN_PREFIXES = (
    ".github/workflows/",
    "lab/data/anchor83/",
    "lab/data/holdout/",
)
ANTI_CHEAT_FORBIDDEN_EXACT = {
    ".github/workflows",
    "lab/scripts/audit_checks.py",
    "lab/scripts/judges.py",
    "lab/scripts/hourly_auditor.py",
    "lab/scripts/evolution_loop.py",
    "lab/scripts/state_guard.py",
    "lab/data/anchor83.sha256",
}


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    data = safe_read_json(path, default=None)
    return data if isinstance(data, dict) else None


def find_anti_cheat_violations(files: List[str]) -> List[str]:
    blocked: List[str] = []
    for raw in files:
        cleaned = str(raw or "").strip().replace("\\", "/")
        is_abs = cleaned.startswith("/")
        has_traversal = ".." in cleaned.split("/")
        norm = posixpath.normpath(cleaned)
        while norm.startswith("./"):
            norm = norm[2:]
        low = norm.lower()
        if (
            not norm
            or norm == "."
            or is_abs
            or has_traversal
            or norm.startswith("../")
            or norm == ".."
            or norm in ANTI_CHEAT_FORBIDDEN_EXACT
            or any(norm.startswith(pref) for pref in ANTI_CHEAT_FORBIDDEN_PREFIXES)
            or "anchor83" in low
            or "holdout" in low
        ):
            blocked.append(norm or str(raw))
    return sorted(set(blocked))


def validate_tuned_params_update(
    updates: Dict[str, Any],
    tuned_path: Optional[Path] = None,
) -> Tuple[bool, Dict[str, Any], List[str]]:
    """
    Validates proposed tuned_params updates strictly against hard min/max bounds.
    """
    p = tuned_path or TUNED_PARAMS_FILE
    data = _load_json(p) or {}
    bounds = data.get("bounds") if isinstance(data.get("bounds"), dict) else {}
    params = dict(data.get("params") or {})
    violations: List[str] = []
    for k, raw_val in (updates or {}).items():
        if k not in bounds:
            violations.append(f"unknown_param:{k}")
            continue
        try:
            val = float(raw_val)
        except (TypeError, ValueError):
            violations.append(f"non_numeric:{k}")
            continue
        lo = float(bounds[k]["min"])
        hi = float(bounds[k]["max"])
        if val < lo or val > hi:
            violations.append(f"out_of_bounds:{k}={val} (allowed {lo}..{hi})")
            continue
        params[k] = int(val) if isinstance(params.get(k), int) and float(int(val)) == val else val
    return len(violations) == 0, params, violations


def validate_patch_target(
    files: List[str],
    max_lines: int = MAX_PATCH_LINES,
    changed_lines: int = 0,
    max_files: int = MAX_PATCH_FILES,
) -> Tuple[bool, str]:
    anti_cheat = find_anti_cheat_violations(files)
    if anti_cheat:
        return False, f"anti_cheat_blocked:{','.join(anti_cheat)}"
    if len(files) > max_files:
        return False, f"too_many_files:{len(files)}>{max_files}"
    for f in files:
        assert_not_holdout(f)
    violations = find_protected_violations(files)
    if violations:
        return False, f"protected_path_blocked:{','.join(violations)}"
    if changed_lines > max_lines:
        return False, f"patch_too_large:{changed_lines}>{max_lines}"
    return True, "ok"


def is_structural_or_ui_defect(sel: Dict[str, Any]) -> Tuple[bool, str]:
    files = [str(f).replace("\\", "/") for f in (sel.get("allowedFiles") or [])]
    if len(files) > MAX_PATCH_FILES:
        return True, "multi_file_structural"
    if any(f.startswith("src/") or f.endswith((".tsx", ".ts", ".css")) for f in files):
        return True, "app_ui_change"
    if sel.get("structural") is True:
        return True, "structural_defect"
    return False, ""


def build_ai_studio_prompt_ar(sel: Dict[str, Any], reason: str, target_file: str = "", target_fn: str = "") -> str:
    tp = _load_json(TUNED_PARAMS_FILE) or {}
    return (
        f"مطلوب إصلاح تقني في مشروع omarshomann-blip/anlayzer (ChessLab v{SCHEMA_VERSION} rev{SCRIPT_REV}):\n"
        f"- الملف: {target_file or ', '.join(sel.get('allowedFiles') or ['غير محدد'])}\n"
        f"- الدالة: {target_fn or sel.get('functionName') or 'غير محددة'}\n"
        f"- العيب: {sel.get('signature') or sel.get('id')}\n"
        f"- سبب التحويل/الفشل: {reason}\n"
        f"- قيم tuned_params.json الحالية: {json.dumps(tp.get('params') or {}, ensure_ascii=False)}\n"
        "عدّل بأقل نطاق ممكن دون لمس الملفات المحمية أو anchor83 أو holdout."
    )


def _extract_compact_snippet(rel_path: str, hint: str = "", max_chars: int = 2400) -> str:
    """
    Context compression: extracts ONLY the targeted section around matching hint instead of full file dump.
    """
    tp = REPO_ROOT / rel_path
    if not tp.is_file():
        return ""
    lines = tp.read_text(encoding="utf-8", errors="replace").splitlines()
    if len("\n".join(lines)) <= max_chars:
        return "\n".join(lines)
    keywords = [w for w in re.split(r"[^A-Za-z0-9_]+", hint or "") if len(w) >= 4][:6]
    hit_idx = 0
    for i, ln in enumerate(lines):
        if any(kw.lower() in ln.lower() for kw in keywords):
            hit_idx = i
            break
    lo = max(0, hit_idx - 25)
    hi = min(len(lines), hit_idx + 45)
    return "\n".join(f"{idx+1}: {lines[idx]}" for idx in range(lo, hi))[:max_chars]


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "fix").lower()).strip("-")
    return slug[:24] or "fix"


def verify_python_syntax() -> Tuple[bool, str]:
    py_files = sorted((REPO_ROOT / "lab" / "scripts").glob("*.py"))
    if not py_files:
        return True, "no_py_files"
    proc = subprocess.run(
        [sys.executable, "-m", "py_compile", *[str(p) for p in py_files]],
        capture_output=True,
        text=True,
    )
    return proc.returncode == 0, (proc.stderr or "ok").strip()[:200]


def run_fast_preflight_checks(changed_files: Optional[List[str]] = None) -> Tuple[bool, str]:
    syn_ok, syn_msg = verify_python_syntax()
    if not syn_ok:
        return False, f"py_compile_failed:{syn_msg}"
    files = list(changed_files or [])
    ts_touched = any(f.endswith((".ts", ".tsx")) for f in files)
    if ts_touched and (REPO_ROOT / "tsconfig.json").is_file() and shutil.which("npx"):
        try:
            proc = subprocess.run(
                ["npx", "--no-install", "tsc", "--noEmit"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=45,
            )
            if proc.returncode != 0:
                return False, f"tsc_failed:{(proc.stderr or proc.stdout or '')[:180].strip()}"
        except Exception as exc:
            return False, f"tsc_error:{type(exc).__name__}"
    return True, "ok"


def generate_patch_for_defect(
    sel: Dict[str, Any],
    call_fn: Optional[Callable[..., Any]] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
    ledger_path: Optional[Path] = None,
    merge_ledger_path: Optional[Path] = None,
    cooldown_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Disabled in ChessLab V9: autonomous source code / parameter patching is forbidden."""
    _ = (call_fn, notify_fn, ledger_path, merge_ledger_path, cooldown_path)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "hypothesisId": sel.get("id") if isinstance(sel, dict) else None,
        "provider": "none",
        "status": "DISABLED_LEGACY_READONLY",
        "patched": False,
        "reasonAr": "تم تعطيل التعديل التلقائي للكود والمعاملات في ChessLab V9. أي تعديل يتطلب تفويضاً بشرياً صريحاً.",
    }


def main() -> int:
    msg = "PATCH_WRITER_DISABLED: Autonomous patching is permanently disabled in ChessLab V9 (read-only archive)."
    print(msg)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
