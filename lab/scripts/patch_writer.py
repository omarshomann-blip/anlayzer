#!/usr/bin/env python3
"""
Phase 4 Surgical Patch Writer for ChessLab v5.0 (scriptRev = 520).
- Strictly BLOCKED from reading lab/data/holdout/ (raises SecurityError).
- Strict anti-cheat blocklist protecting workflows, audit_checks.py, judges.py,
  evolution_loop.py, state_guard.py, anchor83, and holdout.
- Uses api_quota_tracker.call_with_fallback (live model discovery + 24h cache + exact HTTP diagnostics).
- Runs fast preflight syntax/build checks (py_compile + tsc --noEmit if TS/TSX touched)
  and reverts immediately on failure before Stockfish runs.
- Supports generate_patch_for_defect() for continuous 10-game batch evolution.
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

from api_quota_tracker import call_with_fallback, format_attempts_detail_ar
from judges import find_protected_violations
from smart_observer import SecurityError, assert_not_holdout
from state_guard import safe_read_json, safe_write_json

CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"
HYPOTHESIS_FILE = REPO_ROOT / "lab" / "state" / "hypothesis.json"
LAST_PATCH_FILE = REPO_ROOT / "lab" / "state" / "last_patch.json"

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
) -> Dict[str, Any]:
    cfg = _load_json(CONFIG_FILE) or {}
    max_lines = int((cfg.get("evolution") or {}).get("maxPatchChangedLines", 120))
    allowed_files = list(sel.get("allowedFiles") or [])
    ok, reason = validate_patch_target(allowed_files, max_lines, 0)
    if not ok:
        return {
            "schemaVersion": "5.0",
            "scriptRev": 520,
            "hypothesisId": sel.get("id"),
            "provider": "none",
            "status": f"BLOCKED:{reason}",
            "reasonAr": f"حظر أمني: {reason}",
        }

    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M")
    branch_name = f"challenger/{ts}-{_slugify(str(sel.get('id') or 'fix'))}"
    prompt = (
        "Return ONLY a concise JSON object with keys {\"summary\",\"file\",\"old\",\"new\"}. "
        "Never modify protected paths, workflows, judges, audit_checks, evolution_loop, state_guard, anchor83, or holdout.\n"
        f"Hypothesis: {json.dumps(sel, ensure_ascii=False)}"
    )
    provider_used, raw_reply, attempts = call_with_fallback(
        prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        notify_fn=notify_fn,
    )
    out_meta: Dict[str, Any] = {
        "schemaVersion": "5.0",
        "scriptRev": 520,
        "branch": branch_name,
        "hypothesisId": sel.get("id"),
        "provider": provider_used or "none",
        "providerAttempts": attempts,
        "allowedFiles": allowed_files,
        "status": "NO_PROVIDER_AVAILABLE" if not provider_used else "READY_FOR_APPLY",
        "reasonAr": format_attempts_detail_ar(attempts) if not provider_used else "",
    }

    if provider_used and raw_reply:
        m = re.search(r"\{[\s\S]*\}", raw_reply)
        if not m:
            out_meta["status"] = "INVALID_PROVIDER_JSON"
            out_meta["reasonAr"] = f"رد المزود ({provider_used}) لم يحتوِ على JSON صالح."
        else:
            try:
                patch_obj = json.loads(m.group(0))
                target = str(patch_obj.get("file") or "")
                old_s = str(patch_obj.get("old") or "")
                new_s = str(patch_obj.get("new") or "")
                if target not in allowed_files:
                    out_meta["status"] = f"REJECTED:target_not_allowed:{target}"
                    out_meta["reasonAr"] = f"الملف المستهدف ({target}) خارج القائمة المسموحة."
                elif not old_s or not new_s or old_s == new_s:
                    out_meta["status"] = "REJECTED:empty_or_noop_patch"
                    out_meta["reasonAr"] = "المقترح فارغ أو لا يغيّر الكود."
                else:
                    delta_lines = len(old_s.splitlines()) + len(new_s.splitlines())
                    ok_p, p_reason = validate_patch_target([target], max_lines, delta_lines)
                    if not ok_p:
                        out_meta["status"] = f"REJECTED:{p_reason}"
                        out_meta["reasonAr"] = f"حظر أمني: {p_reason}"
                    else:
                        tp = assert_not_holdout(str(REPO_ROOT / target))
                        if tp.is_file():
                            content = tp.read_text(encoding="utf-8")
                            if content.count(old_s) == 1:
                                tp.write_text(content.replace(old_s, new_s, 1), encoding="utf-8")
                                syn_ok, syn_msg = run_fast_preflight_checks([target])
                                if not syn_ok:
                                    tp.write_text(content, encoding="utf-8")
                                    out_meta["status"] = f"PREFLIGHT_REVERTED:{syn_msg}"
                                    out_meta["reasonAr"] = f"فشل الفحص المسبق وتم التراجع فوراً: {syn_msg}"
                                else:
                                    out_meta["status"] = "PATCH_APPLIED"
                                    out_meta["summary"] = str(patch_obj.get("summary") or "")[:180]
                                    out_meta["reasonAr"] = f"تم تطبيق تعديل على {target} واجتاز الفحص المسبق."
                            else:
                                out_meta["status"] = "OLD_SNIPPET_NOT_UNIQUE"
                                out_meta["reasonAr"] = f"النص القديم غير فريد داخل {target}."
                        else:
                            out_meta["status"] = "TARGET_FILE_MISSING"
                            out_meta["reasonAr"] = f"الملف غير موجود: {target}."
            except Exception as exc:
                out_meta["status"] = f"INVALID_PROVIDER_JSON:{type(exc).__name__}"
                out_meta["reasonAr"] = f"فشل قراءة JSON من المزود: {type(exc).__name__}"

    safe_write_json(LAST_PATCH_FILE, out_meta)
    return out_meta


def main() -> int:
    hyp_path = assert_not_holdout(os.environ.get("PATCH_HYPOTHESIS_PATH", str(HYPOTHESIS_FILE)))
    hyp = _load_json(hyp_path) or {}
    sel = hyp.get("selectedHypothesis")
    if not sel:
        skip_reason = (
            "تجميد العيب بقاطع الدائرة" if hyp.get("circuitBreakerFrozenIds") else "لا توجد فرضية نشطة تتطلب تدخلاً"
        )
        safe_write_json(LAST_PATCH_FILE, {
            "schemaVersion": "5.0",
            "scriptRev": 520,
            "status": "SKIPPED",
            "reasonAr": skip_reason,
            "hypothesisId": None,
        })
        print(f"PATCH_WRITER_SKIP: {skip_reason}")
        return 0

    out_meta = generate_patch_for_defect(sel)
    print(f"PATCH_WRITER_DONE: status={out_meta['status']} provider={out_meta['provider']} reason={out_meta.get('reasonAr', '')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
