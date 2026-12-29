#!/usr/bin/env python3
"""Deterministic auto bundle builder for ChessLab v8.0.

Generates byte-for-byte synchronized TypeScript bundles directly from disk:
1. `src/review/backendBundle.ts` (7 required backend files per AGENTS.md + `ANALYZER_CORE_FILES`)
2. `src/components/lab/workflowTemplates.ts`
3. `src/components/lab/labBundle.ts` (with `createIfMissingOnly: true` strictly on state/data/archive files: `lab/state/*`, `lab/archive/*`, `tuned_params.json`, `lab/data/holdout/*`)

Prints the new `SCRIPT_REV`, `LAB_BUNDLE_HASH`, and `ANALYZER_HASH`. Zero `|| true`, zero AI calls.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import List, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]

ANALYZER_CORE_PATHS: List[str] = [
    "scripts/analyzer_core/__init__.py",
    "scripts/analyzer_core/engine_io.py",
    "scripts/analyzer_core/scoring.py",
    "scripts/analyzer_core/mate_rules.py",
    "scripts/analyzer_core/tactics_meta.py",
    "scripts/analyzer_core/classifier.py",
    "scripts/analyzer_core/reporting.py",
]

ANALYZER_WATCH_PATHS = [
    "scripts/analyze_pgn.py",
    *ANALYZER_CORE_PATHS,
    "scripts/review_config.json",
    "src/review/reviewPipeline.ts",
    "src/review/classifier.ts",
    "src/review/math.ts",
    "src/review/tactics.ts",
    "src/review/normalizer.ts",
    "src/review/auditor.ts",
]

LAB_PATHS: List[Tuple[str, bool]] = [
    ("lab/__init__.py", False),
    ("lab/main.py", False),
    ("lab/config.json", False),
    ("lab/prompts/constitution.md", False),
    ("lab/core/__init__.py", False),
    ("lab/core/storage.py", False),
    ("lab/core/game_factory.py", False),
    ("lab/core/analyzer_runner.py", False),
    ("lab/core/oracle_verifier.py", False),
    ("lab/core/ai_reviewer.py", False),
    ("lab/core/prompt_builder.py", False),
    ("lab/core/check_keys.py", False),
    ("lab/core/watchdog.py", False),
    ("lab/core/position_cache.py", False),
    ("lab/core/syzygy_client.py", False),
    ("lab/core/math_checks.py", False),
    ("lab/data/openings_mini.json", False),
    ("lab/data/holdout/holdout_games.json", True),
    ("lab/state/control.json", True),
    ("lab/state/state.json", True),
    ("lab/state/defects.json", True),
    ("lab/state/seen_hashes.json", True),
    ("tuned_params.json", True),
    ("lab/tuner/__init__.py", False),
    ("lab/tuner/metrics.py", False),
    ("lab/tuner/build_corpus.py", False),
    ("lab/tuner/optimizer.py", False),
    ("lab/tuner/run_daily.py", False),
    ("scripts/analyze_pgn.py", False),
    *[(p, False) for p in ANALYZER_CORE_PATHS],
    ("scripts/review_config.json", False),
    ("scripts/golden_test.py", False),
    ("scripts/benchmark_runner.py", False),
    ("scripts/canary_suite.py", False),
    ("scripts/notify_telegram.py", False),
    ("scripts/build_bundles.py", False),
    ("scripts/update_live_context.py", False),
    ("scripts/pr_guard.py", False),
    ("scripts/git_safe_push.sh", False),
    ("scripts/reset_to_v8_clean.py", False),
    ("scripts/repo_hygiene.py", False),
    ("AGENTS.md", False),
    ("src/review/math.ts", False),
    ("src/review/classifier.ts", False),
    ("cloudflare/worker.js", False),
    ("cloudflare/wrangler.toml", False),
    (".github/workflows/chesslab-loop.yml", False),
    (".github/workflows/check-keys.yml", False),
    (".github/workflows/deploy-worker.yml", False),
    (".github/workflows/ai-watchdog.yml", False),
    (".github/workflows/auto-tuner.yml", False),
    (".github/workflows/build-bundles.yml", False),
    (".github/workflows/update-live-context.yml", False),
    (".github/workflows/pr-guard.yml", False),
    (".github/workflows/v8-clean-reset.yml", False),
]


def _js_str(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


def _read(rel: str) -> str:
    p = REPO_ROOT / rel
    if not p.is_file():
        raise FileNotFoundError(f"Required bundle source missing: {rel}")
    return p.read_text(encoding="utf-8")


def compute_analyzer_hash() -> str:
    h = hashlib.sha256()
    for rel in sorted(str(p).strip() for p in ANALYZER_WATCH_PATHS if str(p).strip()):
        if rel.startswith("lab/state/") or rel.startswith("lab/archive/"):
            continue
        p = REPO_ROOT / rel
        h.update(f"PATH:{rel}\n".encode("utf-8"))
        if p.is_file():
            h.update(p.read_bytes())
        else:
            h.update(b"<MISSING>")
        h.update(b"\n---\n")
    return h.hexdigest()


def build_backend_bundle() -> Tuple[int, str]:
    rev_cfg = json.loads(_read("scripts/review_config.json"))
    script_rev = int(rev_cfg["scriptRev"])
    schema_version = str(rev_cfg["schemaVersion"])
    files = {
        "REVIEW_CONFIG_JSON": _read("scripts/review_config.json"),
        "ANALYZE_PGN_PY": _read("scripts/analyze_pgn.py"),
        "GOLDEN_TEST_PY": _read("scripts/golden_test.py"),
        "BENCHMARK_RUNNER_PY": _read("scripts/benchmark_runner.py"),
        "ANALYZE_CHESS_YML": _read(".github/workflows/analyze-chess.yml"),
        "GOLDEN_TEST_YML": _read(".github/workflows/golden-test.yml"),
        "BENCHMARK_SUITE_YML": _read(".github/workflows/benchmark-suite.yml"),
    }
    out_lines = [
        f"export const BACKEND_BUNDLE_REV = {script_rev};",
        f"export const SCRIPT_REV = {script_rev};",
        f"export const TARGET_SCHEMA_VERSION = {json.dumps(schema_version)};",
        "",
        "export const REVIEW_CONFIG_TARGET_PATH = 'scripts/review_config.json';",
        "export const PYTHON_TARGET_PATH = 'scripts/analyze_pgn.py';",
        "export const GOLDEN_TEST_TARGET_PATH = 'scripts/golden_test.py';",
        "export const BENCHMARK_RUNNER_TARGET_PATH = 'scripts/benchmark_runner.py';",
        "export const WORKFLOW_TARGET_PATH = '.github/workflows/analyze-chess.yml';",
        "export const GOLDEN_WORKFLOW_TARGET_PATH = '.github/workflows/golden-test.yml';",
        "export const BENCHMARK_WORKFLOW_TARGET_PATH = '.github/workflows/benchmark-suite.yml';",
        "export const WRONG_WORKFLOW_SCRIPTS_DIR = '.github/workflows/scripts';",
    ]
    for const_name, content in files.items():
        out_lines.append(f"export const {const_name} = {_js_str(content)};")
        out_lines.append("")
    out_lines.append("export const ANALYZER_CORE_FILES: ReadonlyArray<{ path: string; content: string }> = [")
    for rel in ANALYZER_CORE_PATHS:
        out_lines.append(f"  {{ path: {_js_str(rel)}, content: {_js_str(_read(rel))} }},")
    out_lines.append("];")
    out_lines.append("")
    target = REPO_ROOT / "src/review/backendBundle.ts"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(out_lines), encoding="utf-8")
    return script_rev, schema_version


def build_workflow_templates() -> None:
    protected = (
        "lab/config.json\n"
        "lab/prompts/constitution.md\n"
        "lab/archive/**\n"
        "lab/core/storage.py\n"
        "lab/core/oracle_verifier.py\n"
        "lab/core/prompt_builder.py\n"
        "lab/data/anchor83/**\n"
        "lab/data/anchor83.sha256\n"
        "lab/data/holdout/**\n"
        "lab/data/canary_suite/**\n"
        "lab/tuner/**\n"
        "tuned_params.json\n"
        ".github/workflows/**\n"
        "AGENTS.md\n"
    )
    out = [
        "// Auto-generated by scripts/build_bundles.py — do not edit manually.",
        f"export const CHESSLAB_LOOP_YML_V6 = {_js_str(_read('.github/workflows/chesslab-loop.yml'))};",
        f"export const DEPLOY_WORKER_YML_V6 = {_js_str(_read('.github/workflows/deploy-worker.yml'))};",
        f"export const BENCHMARK_SUITE_YML_V6 = {_js_str(_read('.github/workflows/benchmark-suite.yml'))};",
        f"export const AI_WATCHDOG_YML_V6 = {_js_str(_read('.github/workflows/ai-watchdog.yml'))};",
        f"export const PROTECTED_PATHS_V6 = {_js_str(protected)};",
        f"export const CHECK_KEYS_YML_V6 = {_js_str(_read('.github/workflows/check-keys.yml'))};",
        f"export const AUTO_TUNER_YML_V7 = {_js_str(_read('.github/workflows/auto-tuner.yml'))};",
        f"export const BUILD_BUNDLES_YML_V7 = {_js_str(_read('.github/workflows/build-bundles.yml'))};",
        f"export const UPDATE_LIVE_CONTEXT_YML_V8 = {_js_str(_read('.github/workflows/update-live-context.yml'))};",
        f"export const PR_GUARD_YML_V8 = {_js_str(_read('.github/workflows/pr-guard.yml'))};",
        f"export const V8_CLEAN_RESET_YML = {_js_str(_read('.github/workflows/v8-clean-reset.yml'))};",
        "",
    ]
    target = REPO_ROOT / "src/components/lab/workflowTemplates.ts"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(out), encoding="utf-8")


def build_lab_bundle() -> Tuple[int, str]:
    lab_cfg = json.loads(_read("lab/config.json"))
    lab_rev = int(lab_cfg.get("scriptRev") or 800)
    hasher = hashlib.sha256()
    entries: List[str] = []
    for rel, create_only in LAB_PATHS:
        content = _read(rel)
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(content.encode("utf-8"))
        hasher.update(b"\n")
        if create_only:
            entries.append(f'  {{ path: {_js_str(rel)}, content: {_js_str(content)}, createIfMissingOnly: true }},')
        else:
            entries.append(f'  {{ path: {_js_str(rel)}, content: {_js_str(content)} }},')
    bundle_hash = hasher.hexdigest()

    out = [
        "// Auto-generated by scripts/build_bundles.py — do not edit manually.",
        "export interface LabBundleFile {",
        "  path: string;",
        "  content: string;",
        "  createIfMissingOnly?: boolean;",
        "}",
        "",
        f"export const LAB_BUNDLE_SCRIPT_REV = {lab_rev};",
        f'export const LAB_BUNDLE_HASH = "{bundle_hash}";',
        f'export const ANALYZER_HASH = "{compute_analyzer_hash()}";',
        "",
        "export const REPLY_KEYBOARD = {",
        "  keyboard: [",
        '    ["تشغيل / استئناف", "إيقاف مؤقت"],',
        '    ["الحالة الحية", "فحص المفاتيح"],',
        '    ["اصنع برومبت الآن", "الأخطاء الحالية"],',
        '    ["تشغيل المُحسّن", "حالة المُحسّن"],',
        '    ["ملخص التحديث", "تحديث كبير الآن"],',
        "  ],",
        "  resize_keyboard: true,",
        "  is_persistent: true,",
        "};",
        "",
        "export const LAB_BUNDLE_FILES: LabBundleFile[] = [",
        *entries,
        "];",
        "",
        "export function getLabBundleFile(filePath: string): LabBundleFile | undefined {",
        "  return LAB_BUNDLE_FILES.find((f) => f.path === filePath);",
        "}",
        "",
    ]
    target = REPO_ROOT / "src/components/lab/labBundle.ts"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(out), encoding="utf-8")
    return lab_rev, bundle_hash


def main() -> int:
    script_rev, schema_ver = build_backend_bundle()
    build_workflow_templates()
    lab_rev, bundle_hash = build_lab_bundle()
    analyzer_hash = compute_analyzer_hash()
    print(f"SCRIPT_REV={script_rev}")
    print(f"SCHEMA_VERSION={schema_ver}")
    print(f"LAB_BUNDLE_SCRIPT_REV={lab_rev}")
    print(f"LAB_BUNDLE_HASH={bundle_hash}")
    print(f"ANALYZER_HASH={analyzer_hash}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
