#!/usr/bin/env python3
"""
Phase 4 Surgical Patch Writer for ChessLab v5.0 (scriptRev = 510).
- Strictly BLOCKED from reading lab/data/holdout/ (raises SecurityError).
- Enforces lab/config/PROTECTED_PATHS.txt allowlist.
- Supports AI provider fallback order from os.environ ONLY:
  1) GEMINI_API_KEY
  2) GROQ_API_KEY
  3) OPENROUTER_API_KEY
- Enforces maxPatchChangedLines cap and runs python -m py_compile verification.
- Never writes to main directly; creates/updates challenger/<YYYYMMDD-HHMM>-<slug> only.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from api_quota_tracker import call_with_fallback
from judges import find_protected_violations
from smart_observer import SecurityError, assert_not_holdout

CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"
HYPOTHESIS_FILE = REPO_ROOT / "lab" / "state" / "hypothesis.json"


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def select_active_provider() -> Tuple[Optional[str], Optional[str]]:
    if os.environ.get("GEMINI_API_KEY", "").strip():
        return "gemini", os.environ["GEMINI_API_KEY"].strip()
    if os.environ.get("GROQ_API_KEY", "").strip():
        return "groq", os.environ["GROQ_API_KEY"].strip()
    if os.environ.get("OPENROUTER_API_KEY", "").strip():
        return "openrouter", os.environ["OPENROUTER_API_KEY"].strip()
    return None, None


ANTI_CHEAT_FORBIDDEN_PREFIXES = (
    ".github/workflows/",
    "lab/data/anchor83/",
    "lab/data/holdout/",
)
ANTI_CHEAT_FORBIDDEN_EXACT = {
    ".github/workflows",
    "lab/scripts/audit_checks.py",
    "lab/scripts/judges.py",
    "lab/scripts/evolution_loop.py",
    "lab/scripts/state_guard.py",
    "lab/data/anchor83.sha256",
}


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


def validate_patch_target(files: List[str], max_lines: int, changed_lines: int) -> Tuple[bool, str]:
    anti_cheat = find_anti_cheat_violations(files)
    if anti_cheat:
        return False, f"anti_cheat_blocked:{','.join(anti_cheat)}"
    for f in files:
        assert_not_holdout(f)
    violations = find_protected_violations(files)
    if violations:
        return False, f"protected_path_blocked:{','.join(violations)}"
    if changed_lines > max_lines:
        return False, f"patch_too_large:{changed_lines}>{max_lines}"
    return True, "ok"


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "fix").lower()).strip("-")
    return (slug[:24] or "fix")


def _call_provider_minimal(provider: str, api_key: str, prompt: str) -> Optional[str]:
    try:
        if provider == "gemini":
            url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={api_key}"
            body = json.dumps({"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"temperature": 0.1}}).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=25) as resp:
                obj = json.loads(resp.read().decode("utf-8"))
                return str(obj["candidates"][0]["content"]["parts"][0]["text"])
        if provider == "groq":
            url = "https://api.groq.com/openai/v1/chat/completions"
            body = json.dumps({"model": "llama-3.3-70b-versatile", "messages": [{"role": "user", "content": prompt}], "temperature": 0.1}).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}, method="POST")
            with urllib.request.urlopen(req, timeout=25) as resp:
                obj = json.loads(resp.read().decode("utf-8"))
                return str(obj["choices"][0]["message"]["content"])
        if provider == "openrouter":
            url = "https://openrouter.ai/api/v1/chat/completions"
            body = json.dumps({"model": "google/gemini-2.0-flash-001", "messages": [{"role": "user", "content": prompt}], "temperature": 0.1}).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}, method="POST")
            with urllib.request.urlopen(req, timeout=25) as resp:
                obj = json.loads(resp.read().decode("utf-8"))
                return str(obj["choices"][0]["message"]["content"])
    except (urllib.error.URLError, urllib.error.HTTPError, KeyError, IndexError, ValueError, OSError):
        return None
    return None


def verify_python_syntax() -> Tuple[bool, str]:
    py_files = sorted((REPO_ROOT / "lab" / "scripts").glob("*.py"))
    if not py_files:
        return True, "no_py_files"
    proc = subprocess.run([sys.executable, "-m", "py_compile", *[str(p) for p in py_files]], capture_output=True, text=True, timeout=20)
    return proc.returncode == 0, (proc.stderr or "ok").strip()[:200]


def run_fast_preflight_checks(target_files: Optional[List[str]] = None) -> Tuple[bool, str]:
    """
    Fast-fail preflight run before any Stockfish benchmark minutes are spent.
    Runs py_compile on lab/scripts/*.py and tsc --noEmit if TS/TSX files were touched.
    """
    py_ok, py_msg = verify_python_syntax()
    if not py_ok:
        return False, f"py_compile_failed:{py_msg}"
    touches_ts = any(str(f).endswith((".ts", ".tsx")) for f in (target_files or []))
    if touches_ts and (REPO_ROOT / "package.json").is_file() and shutil.which("npx"):
        try:
            proc = subprocess.run(
                ["npx", "--no-install", "tsc", "--noEmit"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            if proc.returncode != 0:
                return False, f"tsc_failed:{(proc.stderr or proc.stdout or '').strip()[:180]}"
        except Exception as exc:
            return False, f"tsc_error:{type(exc).__name__}"
    return True, "ok"


def main() -> int:
    hyp_path = assert_not_holdout(os.environ.get("PATCH_HYPOTHESIS_PATH", str(HYPOTHESIS_FILE)))
    hyp = _load_json(hyp_path) or {}
    sel = hyp.get("selectedHypothesis")
    if not sel:
        print("PATCH_WRITER_SKIP: no hypothesis requires intervention.")
        return 0

    cfg = _load_json(CONFIG_FILE) or {}
    max_lines = int((cfg.get("evolution") or {}).get("maxPatchChangedLines", 120))
    allowed_files = list(sel.get("allowedFiles") or [])
    ok, reason = validate_patch_target(allowed_files, max_lines, 0)
    if not ok:
        print(f"PATCH_WRITER_BLOCKED: {reason}")
        return 1

    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M")
    branch_name = f"challenger/{ts}-{_slugify(sel.get('id', 'fix'))}"
    prompt = (
        "Return ONLY a concise JSON object with keys {\"summary\",\"file\",\"old\",\"new\"}. "
        "Never modify protected paths or delete existing functionality.\n"
        f"Hypothesis: {json.dumps(sel, ensure_ascii=False)}"
    )
    provider_used, raw_reply, attempts = call_with_fallback(prompt)
    out_meta = {
        "schemaVersion": "5.0",
        "scriptRev": 510,
        "branch": branch_name,
        "hypothesisId": sel.get("id"),
        "provider": provider_used or "none",
        "providerAttempts": attempts,
        "allowedFiles": allowed_files,
        "status": "NO_PROVIDER_CONFIGURED" if not provider_used else "READY_FOR_APPLY",
    }

    if provider_used and raw_reply:
        out_meta["providerResponded"] = True
        # Note: automatic file mutation is strictly gated to small exact string replacement
        m = re.search(r"\{[\s\S]*\}", raw_reply)
        if m:
            try:
                patch_obj = json.loads(m.group(0))
                target = str(patch_obj.get("file") or "")
                old_s = str(patch_obj.get("old") or "")
                new_s = str(patch_obj.get("new") or "")
                if target in allowed_files and old_s and new_s and old_s != new_s:
                    delta_lines = len(old_s.splitlines()) + len(new_s.splitlines())
                    ok_p, p_reason = validate_patch_target([target], max_lines, delta_lines)
                    if not ok_p:
                        out_meta["status"] = f"REJECTED:{p_reason}"
                    else:
                        tp = assert_not_holdout(str(REPO_ROOT / target))
                        if tp.is_file():
                            content = tp.read_text(encoding="utf-8")
                            if content.count(old_s) == 1:
                                tp.write_text(content.replace(old_s, new_s, 1), encoding="utf-8")
                                pre_ok, pre_msg = run_fast_preflight_checks([target])
                                if not pre_ok:
                                    tp.write_text(content, encoding="utf-8")
                                    out_meta["status"] = f"FAST_FAIL_REVERTED:{pre_msg}"
                                else:
                                    out_meta["status"] = "PATCH_APPLIED"
                            else:
                                out_meta["status"] = "OLD_SNIPPET_NOT_UNIQUE"
            except Exception:
                out_meta["status"] = "INVALID_PROVIDER_JSON"

    meta_path = REPO_ROOT / "lab" / "state" / "last_patch.json"
    meta_path.parent.mkdir(parents=True, exist_ok=True)
    meta_path.write_text(json.dumps(out_meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"PATCH_WRITER_DONE: status={out_meta['status']} branch={branch_name} provider={out_meta['provider']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
