#!/usr/bin/env python3
"""Deterministic auto bundle builder for ChessLab v8.0.

Reads `sync/manifest.json` as the single canonical source of truth and generates
byte-for-byte synchronized TypeScript bundles directly from disk:
1. `src/review/backendBundle.ts` (7 required backend files per AGENTS.md + `ANALYZER_CORE_FILES`)
2. `src/components/lab/workflowTemplates.ts`
3. `src/components/lab/labBundle.ts` (auto-discovered from `sync/manifest.json`, with
   `createIfMissingOnly: true` strictly on protected state/data files: `lab/state/*`,
   `lab/data/holdout/holdout_games.json`, `tuned_params.json`)

Prints the new `SCRIPT_REV`, `LAB_BUNDLE_HASH`, and `ANALYZER_HASH`. Zero `|| true`, zero AI calls.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = REPO_ROOT / "sync" / "manifest.json"


def _load_manifest() -> Dict[str, Any]:
    if not MANIFEST_PATH.is_file():
        raise FileNotFoundError(f"Canonical sync manifest missing: {MANIFEST_PATH}")
    data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("sync/manifest.json must be a JSON object")
    return data


MANIFEST = _load_manifest()

ANALYZER_CORE_PATHS: List[str] = list(MANIFEST.get("analyzerCorePaths") or [])
ANALYZER_WATCH_PATHS: List[str] = list(MANIFEST.get("analyzerWatchPaths") or [])


def _is_create_if_missing(rel: str, manifest: Dict[str, Any]) -> bool:
    exact = set(manifest.get("createIfMissingExact") or [])
    prefixes = tuple(manifest.get("createIfMissingPrefixes") or [])
    return rel in exact or any(rel.startswith(p) for p in prefixes)


def _is_excluded_from_lab_bundle(rel: str, path_obj: Path, manifest: Dict[str, Any]) -> bool:
    exclude_dirs = set(manifest.get("excludeDirs") or [])
    exclude_exts = {e.lower() for e in (manifest.get("excludeExtensions") or [])}
    exclude_exact = set(manifest.get("excludeExact") or []) | set(manifest.get("labBundleExcludeExact") or [])
    exclude_prefixes = tuple(manifest.get("excludePrefix") or []) + tuple(manifest.get("labBundleExcludePrefixes") or [])

    if any(part in exclude_dirs for part in path_obj.relative_to(REPO_ROOT).parts):
        return True
    if path_obj.suffix.lower() in exclude_exts:
        return True
    if rel in exclude_exact:
        return True
    if any(rel.startswith(p) for p in exclude_prefixes):
        return True
    name = path_obj.name
    if name.startswith(".env") and name != ".env.example":
        return True
    return False


def discover_lab_paths(manifest: Dict[str, Any] = MANIFEST) -> List[Tuple[str, bool]]:
    seen: set[str] = set()
    discovered: List[str] = []

    def add_file(rel: str) -> None:
        norm = rel.replace("\\", "/")
        while norm.startswith("./"):
            norm = norm[2:]
        fp = REPO_ROOT / norm
        if not fp.is_file():
            return
        if _is_excluded_from_lab_bundle(norm, fp, manifest):
            return
        if norm not in seen:
            seen.add(norm)
            discovered.append(norm)

    for root_rel in manifest.get("labBundleIncludeRoots") or []:
        base = REPO_ROOT / root_rel
        if not base.is_dir():
            continue
        for fp in sorted(base.rglob("*")):
            if fp.is_file():
                add_file(fp.relative_to(REPO_ROOT).as_posix())

    for rel in manifest.get("labBundleIncludeRootFiles") or []:
        add_file(rel)

    for rel in manifest.get("labBundleIncludeExtraFiles") or []:
        add_file(rel)

    # Ensure core analyzer files are always included
    for rel in ANALYZER_CORE_PATHS:
        add_file(rel)

    return [(rel, _is_create_if_missing(rel, manifest)) for rel in sorted(discovered)]


LAB_PATHS: List[Tuple[str, bool]] = discover_lab_paths()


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
    protected_file = REPO_ROOT / "lab/config/PROTECTED_PATHS.txt"
    protected = protected_file.read_text(encoding="utf-8") if protected_file.is_file() else ""
    out = [
        "// Auto-generated by scripts/build_bundles.py from sync/manifest.json — do not edit manually.",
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


def build_lab_bundle() -> Tuple[int, str, int]:
    lab_cfg = json.loads(_read("lab/config.json"))
    lab_rev = int(lab_cfg.get("scriptRev") or 800)
    paths = discover_lab_paths()
    hasher = hashlib.sha256()
    entries: List[str] = []
    for rel, create_only in paths:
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
        "// Auto-generated by scripts/build_bundles.py from sync/manifest.json — do not edit manually.",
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
    return lab_rev, bundle_hash, len(paths)


def main() -> int:
    script_rev, schema_ver = build_backend_bundle()
    build_workflow_templates()
    lab_rev, bundle_hash, file_count = build_lab_bundle()
    analyzer_hash = compute_analyzer_hash()
    print(f"SCRIPT_REV={script_rev}")
    print(f"SCHEMA_VERSION={schema_ver}")
    print(f"LAB_BUNDLE_SCRIPT_REV={lab_rev}")
    print(f"LAB_BUNDLE_FILES_COUNT={file_count}")
    print(f"LAB_BUNDLE_HASH={bundle_hash}")
    print(f"ANALYZER_HASH={analyzer_hash}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
