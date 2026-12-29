#!/usr/bin/env python3
"""Flexible repository hygiene checker for ChessLab (zero rigid allowlist).

Exits 1 ONLY on real structural hygiene violations:
1. Duplicate-suffix files (`_v2`, `_new`, `_old`, `_backup`, `_copy`, `.bak`) outside `lab/archive/`.
2. Duplicate filenames appearing both at repo root and inside `lab/state/` (e.g., `tuned_params.json`).
3. Legacy version strings (`v4.4`, `v5.0`, `v6.0`, `v7.0`) in workflow `name:` fields or commit
   messages, or hardcoded `"ChessLab v6.0"` / `"ChessLab v7.0"` alert templates in
   `cloudflare/worker.js`, `lab/core/prompt_builder.py`, `lab/main.py`, `lab/core/storage.py`.
4. Inside `tests/regressions/`: invalid filenames (allowing `_example_schema.json`),
   invalid JSON regression schemas / missing required fields / unsupported `kind` / duplicate `id`,
   AST-detected skips (`@unittest.skip`, `unittest.skip`, `self.skipTest`, `pytest.mark.skip`, `xfail`),
   or `|| true` in shell commands inside workflows or test files.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from pathlib import Path
from typing import Any, List, Sequence, Set, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]

DUPLICATE_SUFFIX_RE = re.compile(r"(_v2|_new|_old|_backup|_copy)(\.[A-Za-z0-9]+)?$|\.bak$", re.IGNORECASE)
LEGACY_VER_RE = re.compile(r"\b(v4\.4|v5\.0|v6\.0|v7\.0)\b", re.IGNORECASE)
HARDCODED_ALERT_VER_RE = re.compile(r"ChessLab\s+(?:v6\.0|v7\.0)\b")
REG_PY_NAME_RE = re.compile(r"^reg_\d{8}_[a-z0-9_]+\.py$")
REG_JSON_NAME_RE = re.compile(r"^reg_\d{8}_[a-z0-9_]+\.json$")
ALLOWED_JSON_KINDS: Set[str] = {"classify_move", "oracle_compare", "eval_diff_bounds"}
REQUIRED_JSON_FIELDS: Tuple[str, ...] = ("id", "kind", "input", "expected")
RUNTIME_ALERT_FILES: Tuple[str, ...] = (
    "cloudflare/worker.js",
    "lab/core/prompt_builder.py",
    "lab/main.py",
    "lab/core/storage.py",
)
SKIP_DIRS: Set[str] = {".git", "node_modules", "dist", "__pycache__", ".venv", "venv"}
SKIP_EXT_FILES: Set[str] = {
    "src/review/backendBundle.ts",
    "src/components/lab/labBundle.ts",
    "src/components/lab/workflowTemplates.ts",
}


def _check_duplicate_suffixes(root: Path) -> List[str]:
    errs: List[str] = []
    for fp in sorted(root.rglob("*")):
        if not fp.is_file():
            continue
        if any(seg in SKIP_DIRS for seg in fp.parts):
            continue
        rel = fp.relative_to(root).as_posix()
        if rel.startswith("lab/archive/") or rel in SKIP_EXT_FILES:
            continue
        if DUPLICATE_SUFFIX_RE.search(fp.name):
            errs.append(f"DUPLICATE_SUFFIX_FILE: {rel}")
    return errs


def _check_root_vs_state_duplicates(root: Path) -> List[str]:
    errs: List[str] = []
    state_dir = root / "lab" / "state"
    if not state_dir.is_dir():
        return errs
    root_files = {p.name for p in root.iterdir() if p.is_file()}
    for fp in sorted(state_dir.iterdir()):
        if fp.is_file() and fp.name in root_files:
            errs.append(f"DUPLICATE_ROOT_AND_STATE_FILE: {fp.name} exists in both repo root and lab/state/{fp.name}")
    return errs


def _check_workflows(root: Path) -> List[str]:
    errs: List[str] = []
    wf_dir = root / ".github" / "workflows"
    if not wf_dir.is_dir():
        return errs
    for wf in sorted(wf_dir.glob("*.yml")):
        rel = wf.relative_to(root).as_posix()
        text = wf.read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if re.match(r"^name\s*:", line):
                if LEGACY_VER_RE.search(line) or re.search(r"\brev\s+\d+\b", line, re.IGNORECASE):
                    errs.append(f"WORKFLOW_VERSION_IN_NAME: {rel}:{lineno}: {stripped}")
            if "git commit" in line and (LEGACY_VER_RE.search(line) or re.search(r"\brev\s+\d+\b", line, re.IGNORECASE)):
                errs.append(f"WORKFLOW_VERSION_IN_COMMIT_MSG: {rel}:{lineno}: {stripped}")
            if "|| true" in line:
                errs.append(f"MASKED_FAILURE_OR_TRUE: {rel}:{lineno}: {stripped}")
    return errs


def _check_runtime_alert_templates(root: Path) -> List[str]:
    errs: List[str] = []
    for rel in RUNTIME_ALERT_FILES:
        fp = root / rel
        if not fp.is_file():
            continue
        text = fp.read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if stripped.startswith("#") or stripped.startswith("//") or stripped.startswith("*"):
                continue
            if HARDCODED_ALERT_VER_RE.search(line):
                errs.append(f"HARDCODED_LEGACY_VERSION_TEMPLATE: {rel}:{lineno}: {stripped[:120]}")
    return errs


def _is_skip_call_node(node: ast.AST) -> str | None:
    if isinstance(node, ast.Call):
        fn = node.func
        if isinstance(fn, ast.Attribute):
            attr = fn.attr
            if attr in ("skip", "skipIf", "skipUnless", "skipTest", "xfail"):
                full = _dotted_name(fn)
                if any(tok in full for tok in ("unittest.skip", "self.skipTest", "pytest.mark.skip", "pytest.mark.xfail", "mark.xfail", "mark.skip")):
                    return full
                if attr == "skipTest":
                    return full
        elif isinstance(fn, ast.Name) and fn.id in ("skip", "skipIf", "skipUnless", "xfail"):
            return fn.id
    elif isinstance(node, ast.Attribute):
        full = _dotted_name(node)
        if full in ("pytest.mark.skip", "pytest.mark.xfail", "unittest.skip"):
            return full
    return None


def _dotted_name(node: ast.AST) -> str:
    parts: List[str] = []
    cur: ast.AST | None = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
    return ".".join(reversed(parts))


def _check_python_ast_no_skip(fp: Path, rel: str) -> List[str]:
    errs: List[str] = []
    src = fp.read_text(encoding="utf-8", errors="replace")
    try:
        tree = ast.parse(src, filename=rel)
    except SyntaxError as exc:
        return [f"REGRESSION_PY_SYNTAX_ERROR: {rel}:{exc.lineno}: {exc.msg}"]

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for dec in node.decorator_list:
                hit = _is_skip_call_node(dec)
                if hit:
                    errs.append(f"REGRESSION_SKIP_DECORATOR: {rel}:{dec.lineno}: {hit}")
        elif isinstance(node, ast.Call):
            hit = _is_skip_call_node(node)
            if hit:
                errs.append(f"REGRESSION_SKIP_CALL: {rel}:{node.lineno}: {hit}")
            # Flag literal "|| true" passed in subprocess/system string args only
            if isinstance(node.func, (ast.Attribute, ast.Name)):
                fn_name = _dotted_name(node.func)
                if any(k in fn_name for k in ("system", "popen", "run", "Popen", "check_output", "check_call")):
                    for arg in node.args:
                        if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and "|| true" in arg.value:
                            errs.append(f"REGRESSION_OR_TRUE_IN_CMD: {rel}:{node.lineno}")
    return errs


def _check_regressions_dir(root: Path) -> List[str]:
    errs: List[str] = []
    reg_dir = root / "tests" / "regressions"
    if not reg_dir.is_dir():
        return errs

    seen_ids: Set[str] = set()
    for fp in sorted(reg_dir.iterdir()):
        if fp.is_dir():
            if fp.name in SKIP_DIRS:
                continue
            errs.append(f"REGRESSION_UNEXPECTED_SUBDIR: {fp.relative_to(root).as_posix()}")
            continue
        rel = fp.relative_to(root).as_posix()
        name = fp.name
        if name == "_example_schema.json":
            try:
                json.loads(fp.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                errs.append(f"REGRESSION_JSON_INVALID: {rel}: {exc}")
            continue
        if name.endswith(".py"):
            if not REG_PY_NAME_RE.match(name):
                errs.append(f"REGRESSION_BAD_FILENAME: {rel} (expected reg_YYYYMMDD_slug.py)")
            errs.extend(_check_python_ast_no_skip(fp, rel))
        elif name.endswith(".json"):
            if not REG_JSON_NAME_RE.match(name):
                errs.append(f"REGRESSION_BAD_FILENAME: {rel} (expected reg_YYYYMMDD_slug.json)")
            try:
                payload = json.loads(fp.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                errs.append(f"REGRESSION_JSON_INVALID: {rel}: {exc}")
                continue
            cases: List[Any] = payload if isinstance(payload, list) else payload.get("cases", [payload]) if isinstance(payload, dict) else []
            if not cases:
                errs.append(f"REGRESSION_JSON_EMPTY: {rel}")
                continue
            for idx, case in enumerate(cases):
                if not isinstance(case, dict):
                    errs.append(f"REGRESSION_JSON_CASE_NOT_OBJECT: {rel}[{idx}]")
                    continue
                missing = [k for k in REQUIRED_JSON_FIELDS if k not in case]
                if missing:
                    errs.append(f"REGRESSION_JSON_MISSING_FIELDS: {rel}[{idx}] missing={missing}")
                cid = str(case.get("id") or "").strip()
                if not cid:
                    errs.append(f"REGRESSION_JSON_EMPTY_ID: {rel}[{idx}]")
                elif cid in seen_ids:
                    errs.append(f"REGRESSION_JSON_DUPLICATE_ID: {rel}[{idx}] id={cid}")
                else:
                    seen_ids.add(cid)
                kind = str(case.get("kind") or "").strip()
                if kind not in ALLOWED_JSON_KINDS:
                    errs.append(f"REGRESSION_JSON_UNSUPPORTED_KIND: {rel}[{idx}] kind={kind}")
        else:
            errs.append(f"REGRESSION_BAD_FILENAME: {rel}")
    return errs


def run_hygiene_checks(root: Path = REPO_ROOT) -> List[str]:
    errors: List[str] = []
    errors.extend(_check_duplicate_suffixes(root))
    errors.extend(_check_root_vs_state_duplicates(root))
    errors.extend(_check_workflows(root))
    errors.extend(_check_runtime_alert_templates(root))
    errors.extend(_check_regressions_dir(root))
    return errors


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Flexible ChessLab repo hygiene checker (zero rigid allowlist).")
    parser.add_argument("--root", default=str(REPO_ROOT), help="Repository root to inspect.")
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    errors = run_hygiene_checks(root)
    if errors:
        for e in errors:
            print(f"HYGIENE_FAIL {e}", file=sys.stderr)
        print(f"REPO_HYGIENE_FAILED count={len(errors)}", file=sys.stderr)
        return 1
    print("REPO_HYGIENE_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
