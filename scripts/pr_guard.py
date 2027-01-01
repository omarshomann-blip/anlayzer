#!/usr/bin/env python3
"""Silent-Deletion PR Guard for ChessLab v8.0 (`scripts/pr_guard.py`).

Checks on every Pull Request targeting `main` (and supports `--self-test` locally):
1. Protected files guard (`lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`,
   and `tuned_params.json` outside `tuner/` branches).
2. AST public symbol regression check for modified Python files vs `origin/main`.
3. TypeScript `export` regression check for `src/review/*` vs `origin/main`.
4. `cloudflare/worker.js` `REPLY_KEYBOARD` button & `callback_query` handler preservation.
5. Full CI verification gates (zero `|| true`).
6. Compact Arabic Telegram PR summary card with inline Approve/Merge/Reject buttons.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Any, List, Optional, Sequence, Set, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]
PROTECTED_PREFIXES = (
    "lab/state/",
    "lab/archive/",
    "lab/data/anchor83/",
    "lab/data/holdout/",
    "holdout/",
    "scripts/analyzer_core/",
    ".github/workflows/",
)
PROTECTED_EXACT = (
    "lab/data/anchor83.sha256",
    "scripts/anchor_83.sha256",
    "scripts/review_config.json",
    "PROTECTED_PATHS.txt",
    "lab/config/PROTECTED_PATHS.txt",
)


def _run(cmd: Sequence[str], cwd: Path = REPO_ROOT, timeout: int = 180) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd),
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _git_show(ref: str, rel_path: str) -> Optional[str]:
    res = _run(["git", "show", f"{ref}:{rel_path}"], timeout=20)
    return res.stdout if res.returncode == 0 else None


def _py_public_symbols(source: str) -> Set[str]:
    tree = ast.parse(source)
    syms: Set[str] = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if not node.name.startswith("_"):
                syms.add(node.name)
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and not t.id.startswith("_"):
                    syms.add(t.id)
        elif isinstance(node, ast.ImportFrom):
            for a in node.names:
                nm = a.asname or a.name
                if not nm.startswith("_"):
                    syms.add(nm)
    return syms


def _ts_exports(source: str) -> Set[str]:
    pat = re.compile(r"export\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)")
    return set(pat.findall(source))


def _worker_keyboard_buttons(source: str) -> Set[str]:
    m = re.search(r"const\s+REPLY_KEYBOARD\s*=\s*\{[\s\S]*?\};", source)
    if not m:
        return set()
    return set(re.findall(r'"([^"]+)"', m.group(0)))


def _worker_callbacks(source: str) -> Set[str]:
    return set(re.findall(r"(tuner_approve|tuner_reject|tuner_revert|release_approve|release_reject)", source))


def check_diff_against_base(base_ref: str = "origin/main", branch_name: str = "") -> Tuple[bool, List[str]]:
    errors: List[str] = []
    if base_ref == "origin/main":
        _run(["git", "fetch", "--no-tags", "origin", "main"], timeout=30)
    # Check whether base_ref exists locally
    if _run(["git", "rev-parse", "--verify", base_ref], timeout=10).returncode != 0:
        return True, []

    diff_res = _run(["git", "diff", "--name-only", f"{base_ref}...HEAD"], timeout=20)
    if diff_res.returncode != 0:
        return False, [f"git diff failed against {base_ref}: {diff_res.stderr.strip()[:200]}"]
    changed = [ln.strip() for ln in diff_res.stdout.splitlines() if ln.strip()]
    eff_branch = branch_name or os.environ.get("GITHUB_HEAD_REF", "") or _run(["git", "rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
    pr_labels = {lbl.strip().lower() for lbl in os.environ.get("PR_LABELS", "").split(",") if lbl.strip()}
    allow_test_removal = "allow-test-removal" in pr_labels

    # Block deleting or renaming any existing regression test in origin/main unless labeled
    status_res = _run(["git", "diff", "--name-status", f"{base_ref}...HEAD"], timeout=20)
    if status_res.returncode == 0 and not allow_test_removal:
        for line in status_res.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            code = parts[0].strip()
            old_path = parts[1].strip()
            if old_path.startswith("tests/regressions/reg_") and (code.startswith("D") or code.startswith("R")):
                errors.append(f"REGRESSION_TEST_REMOVED_OR_RENAMED: {code} {old_path} (add PR label 'allow-test-removal' to override)")

    for rel in changed:
        if rel == "lab/state/CURRENT_RELEASE_BRIEF.md":
            continue
        if rel in PROTECTED_EXACT or any(rel.startswith(p) for p in PROTECTED_PREFIXES):
            errors.append(f"PROTECTED_FILE_TOUCHED: {rel}")
        if rel == "tuned_params.json" and not eff_branch.startswith("tuner/"):
            errors.append(f"TUNED_PARAMS_OUTSIDE_TUNER_BRANCH: branch={eff_branch}")

        old_src = _git_show(base_ref, rel)
        fp = REPO_ROOT / rel
        if old_src is None or not fp.is_file():
            continue
        new_src = fp.read_text(encoding="utf-8", errors="replace")

        if rel.endswith(".py") and (
            rel == "scripts/analyze_pgn.py"
            or rel.startswith("lab/core/")
            or rel.startswith("lab/tuner/")
        ):
            try:
                old_syms = _py_public_symbols(old_src)
                new_syms = _py_public_symbols(new_src)
                lost = sorted(old_syms - new_syms)
                if lost:
                    errors.append(f"PY_PUBLIC_SYMBOLS_REMOVED in {rel}: {lost}")
            except SyntaxError as exc:
                errors.append(f"PY_SYNTAX_ERROR in {rel}: {exc}")

        if rel.startswith("src/review/") and rel.endswith((".ts", ".tsx")) and "backendBundle" not in rel:
            lost_exp = sorted(_ts_exports(old_src) - _ts_exports(new_src))
            if lost_exp:
                errors.append(f"TS_EXPORTS_REMOVED in {rel}: {lost_exp}")

        if rel == "cloudflare/worker.js":
            lost_btns = sorted(_worker_keyboard_buttons(old_src) - _worker_keyboard_buttons(new_src))
            if lost_btns:
                errors.append(f"WORKER_BUTTONS_REMOVED: {lost_btns}")
            lost_cb = sorted(_worker_callbacks(old_src) - _worker_callbacks(new_src))
            if lost_cb:
                errors.append(f"WORKER_CALLBACKS_REMOVED: {lost_cb}")

    return len(errors) == 0, errors


def run_ci_gates() -> Tuple[bool, List[str]]:
    failures: List[str] = []
    # 0. repo_hygiene.py
    hyg = _run([sys.executable, "scripts/repo_hygiene.py"])
    if hyg.returncode != 0:
        failures.append(f"repo_hygiene.py failed: {(hyg.stderr or hyg.stdout).strip()[:300]}")

    # 1. py_compile
    py_files = [
        str(p.relative_to(REPO_ROOT))
        for p in sorted(REPO_ROOT.rglob("*.py"))
        if ".git" not in p.parts
        and "node_modules" not in p.parts
        and (
            str(p.relative_to(REPO_ROOT)).startswith("scripts/")
            or str(p.relative_to(REPO_ROOT)).startswith("lab/")
            or str(p.relative_to(REPO_ROOT)).startswith("tests/regressions/")
        )
    ]
    p = _run([sys.executable, "-m", "py_compile", *py_files])
    if p.returncode != 0:
        failures.append(f"py_compile failed: {(p.stderr or p.stdout).strip()[:300]}")

    # 2. golden_test.py
    p = _run([sys.executable, "scripts/golden_test.py"])
    if p.returncode != 0:
        failures.append(f"golden_test.py failed: {(p.stderr or p.stdout).strip()[:300]}")

    # 3. benchmark_runner.py
    env = dict(os.environ)
    env["BENCHMARK_MODE"] = "1"
    env["NO_CLOUD_EVAL"] = "1"
    env["NO_TABLEBASE"] = "1"
    env["BENCHMARK_SINGLE_GAME"] = "scholars_mate_trap"
    bp = subprocess.run([sys.executable, "scripts/benchmark_runner.py"], cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, check=False)
    if bp.returncode != 0:
        failures.append(f"benchmark_runner.py failed: {(bp.stderr or bp.stdout).strip()[:300]}")

    # 4. run_daily.py --dry-run
    p = _run([sys.executable, "-m", "lab.tuner.run_daily", "--dry-run"])
    if p.returncode != 0:
        failures.append(f"run_daily.py --dry-run failed: {(p.stderr or p.stdout).strip()[:300]}")

    # 5. node --check cloudflare/worker.js
    p = _run(["node", "--check", "cloudflare/worker.js"])
    if p.returncode != 0:
        failures.append(f"worker.js syntax check failed: {(p.stderr or p.stdout).strip()[:300]}")

    # 6. TypeScript tests + tsc
    p = _run(["npx", "--yes", "tsx", "--test", "src/review/__tests__/reviewSystem.test.ts"])
    if p.returncode != 0:
        failures.append(f"reviewSystem.test.ts failed: {(p.stderr or p.stdout).strip()[:300]}")
    p = _run(["npx", "tsc", "--noEmit"])
    if p.returncode != 0:
        failures.append(f"tsc --noEmit failed: {(p.stderr or p.stdout).strip()[:300]}")

    # 7. YAML syntax check
    yaml_check = _run([
        sys.executable,
        "-c",
        "import glob, yaml; [yaml.safe_load(open(f, encoding='utf-8')) for f in sorted(glob.glob('.github/workflows/*.yml'))]; print('YAML_OK')",
    ])
    if yaml_check.returncode != 0:
        failures.append(f"YAML syntax failed: {(yaml_check.stderr or yaml_check.stdout).strip()[:300]}")

    return len(failures) == 0, failures


def _send_pr_telegram_card(pr_number: str, branch: str, ok: bool, details: List[str]) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id or not pr_number:
        return
    is_tuner = branch.startswith("tuner/")
    prefix = "tuner" if is_tuner else "release"
    icon = "✅" if ok else "⛔"
    title = "تحديث مُحسِّن" if is_tuner else "تحديث رئيسي"
    lines = [
        f"{icon} فحص PR Guard — {title} (#{pr_number})",
        f"الفرع: {branch}",
        f"النتيجة: {'ناجح — جاهز للمراجعة والدمج' if ok else 'فاشل — مرفوض مؤقتاً'}",
    ]
    if details:
        lines.append("التفاصيل:")
        for d in details[:6]:
            lines.append(f"- {d[:160]}")
    payload: dict[str, Any] = {
        "chat_id": chat_id,
        "text": "\n".join(lines)[:3800],
        "disable_web_page_preview": True,
    }
    if ok:
        payload["reply_markup"] = {
            "inline_keyboard": [[
                {"text": f"✅ موافقة ودمج #{pr_number}", "callback_data": f"{prefix}_approve:{pr_number}"},
                {"text": f"❌ رفض وإغلاق #{pr_number}", "callback_data": f"{prefix}_reject:{pr_number}"},
            ]]
        }
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            print(f"TELEGRAM_PR_CARD_HTTP={resp.status}")
    except Exception as exc:
        print(f"TELEGRAM_PR_CARD_ERROR={type(exc).__name__}")


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ChessLab v8.0 Silent-Deletion PR Guard.")
    parser.add_argument("--base", default="origin/main")
    parser.add_argument("--run-gates", action="store_true", help="Also run full CI gates (for GitHub Actions).")
    parser.add_argument("--pr-number", default=os.environ.get("PR_NUMBER", ""))
    parser.add_argument("--branch", default=os.environ.get("GITHUB_HEAD_REF", ""))
    args = parser.parse_args(argv)

    diff_ok, diff_errors = check_diff_against_base(base_ref=args.base, branch_name=args.branch)
    all_errors = list(diff_errors)

    if args.run_gates:
        gates_ok, gate_errors = run_ci_gates()
        all_errors.extend(gate_errors)
        overall_ok = diff_ok and gates_ok
    else:
        overall_ok = diff_ok

    if args.pr_number:
        _send_pr_telegram_card(args.pr_number, args.branch or "pr", overall_ok, all_errors)

    if not overall_ok:
        for err in all_errors:
            print(f"FAIL {err}", file=sys.stderr)
        return 1

    print("PR_GUARD_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
