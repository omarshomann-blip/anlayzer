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

SCRIPT_REV = 531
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
    cfg = _load_json(CONFIG_FILE) or {}
    evo = cfg.get("evolution") or {}
    max_lines = int(evo.get("maxPatchChangedLines", MAX_PATCH_LINES))
    max_files = int(evo.get("maxPatchFiles", MAX_PATCH_FILES))
    max_merges = int(evo.get("maxAutoMergesPer24h", 3))

    merge_ok, merge_cnt, merge_reason = can_auto_merge(merge_ledger_path, max_merges=max_merges)
    if not merge_ok:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "hypothesisId": sel.get("id"),
            "provider": "none",
            "status": f"DEFERRED:{merge_reason}",
            "reasonAr": f"تم بلوغ سقف الدمجات التلقائية اليومي ({merge_cnt}/{max_merges}).",
        }

    is_struct, struct_reason = is_structural_or_ui_defect(sel)
    if is_struct:
        prompt_ar = build_ai_studio_prompt_ar(sel, struct_reason)
        record_defect_attempt(
            str(sel.get("id") or sel.get("signature") or "structural"),
            improved=False,
            reason=struct_reason,
            cooldown_path=cooldown_path,
            notify_fn=notify_fn,
        )
        return {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "hypothesisId": sel.get("id"),
            "provider": "none",
            "status": f"ESCALATED_TO_AI_STUDIO:{struct_reason}",
            "aiStudioPrompt": prompt_ar,
            "reasonAr": f"خلل هيكلي/متعدد الملفات/واجهة ({struct_reason}) — أُحيل إلى Google AI Studio.",
        }

    allowed_files = list(sel.get("allowedFiles") or [])
    ok, reason = validate_patch_target(allowed_files, max_lines, 0, max_files=max_files)
    if not ok:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "hypothesisId": sel.get("id"),
            "provider": "none",
            "status": f"BLOCKED:{reason}",
            "reasonAr": f"حظر أمني: {reason}",
        }

    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M")
    branch_name = f"challenger/{ts}-{_slugify(str(sel.get('id') or 'fix'))}"

    # Context compression: send targeted code snippet + error line + tuned_params only
    primary_file = allowed_files[0] if allowed_files else ""
    snippet = _extract_compact_snippet(primary_file, f"{sel.get('signature', '')} {sel.get('functionName', '')}") if primary_file else ""
    tp_now = (_load_json(TUNED_PARAMS_FILE) or {}).get("params") or {}
    prompt = (
        "Return ONLY JSON: {\"summary\",\"tunedParams\":{...}} OR {\"summary\",\"file\",\"old\",\"new\"}. "
        "Prefer tunedParams within hard bounds when possible. "
        "NEVER modify workflows, judges, audit_checks, hourly_auditor, evolution_loop, state_guard, anchor83, or holdout.\n"
        f"Defect: {sel.get('signature')} | Error: {str(sel.get('proposedChange') or '')[:220]}\n"
        f"Current tuned_params: {json.dumps(tp_now, ensure_ascii=False)}\n"
        f"Target file: {primary_file}\nSnippet:\n{snippet}"
    )

    # Role routing: deep code patching uses GEMINI_API_KEYS EXCLUSIVELY
    provider_used, raw_reply, attempts = call_with_fallback(
        prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        notify_fn=notify_fn,
        order=DEEP_PROVIDER_ORDER,
    )
    out_meta: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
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
                if isinstance(patch_obj.get("tunedParams"), dict) and patch_obj["tunedParams"]:
                    tp_ok, new_params, tp_viols = validate_tuned_params_update(patch_obj["tunedParams"])
                    if not tp_ok:
                        out_meta["status"] = f"REJECTED:tuned_params_bounds:{','.join(tp_viols)}"
                        out_meta["reasonAr"] = f"معامل خارج الحدود الصلبة: {', '.join(tp_viols)}"
                    else:
                        tp_full = _load_json(TUNED_PARAMS_FILE) or {}
                        tp_full["params"] = new_params
                        tp_full["updatedAtUtc"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                        tp_full["updatedBy"] = "patch_writer"
                        safe_write_json(TUNED_PARAMS_FILE, tp_full)
                        out_meta["status"] = "TUNED_PARAMS_APPLIED"
                        out_meta["summary"] = str(patch_obj.get("summary") or "")[:180]
                        out_meta["reasonAr"] = "تم تحديث tuned_params.json ضمن الحدود الصلبة."
                else:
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
                        ok_p, p_reason = validate_patch_target([target], max_lines, delta_lines, max_files=max_files)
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
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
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
