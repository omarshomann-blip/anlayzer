#!/usr/bin/env python3
"""One-shot stdlib-only cleanup script for resetting pre-v8 artifacts cleanly.

Safety guarantees:
- NEVER touches code files, `lab/data/anchor83.sha256`, `lab/data/anchor83/**`,
  `lab/data/openings_mini.json`, `lab/tuner/corpus.jsonl`,
  `lab/prompts/constitution.md`, `tests/regressions/**`, or root `tuned_params.json`.
- Detects live references across code/workflows before flagging any `lab/state/*` file.
- Defaults to `--dry-run`. Requires `--apply --confirm DELETE_PRE_V8` to mutate.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Set, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]

CANONICAL_STATE_FILES: Set[str] = {
    "lab/state/control.json",
    "lab/state/state.json",
    "lab/state/defects.json",
    "lab/state/seen_hashes.json",
}
EPHEMERAL_LIVE_STATE_FILES: Set[str] = {
    "lab/state/CURRENT_RELEASE_BRIEF.md",
}

PROTECTED_EXACT: Set[str] = {
    "lab/data/anchor83.sha256",
    "lab/data/openings_mini.json",
    "lab/tuner/corpus.jsonl",
    "lab/prompts/constitution.md",
    "tuned_params.json",
}
PROTECTED_PREFIXES: Tuple[str, ...] = (
    "lab/data/anchor83/",
    "tests/regressions/",
)

CODE_SCAN_ROOTS: Tuple[str, ...] = (
    "scripts",
    "lab/core",
    "lab/tuner",
    "lab/tests",
    "cloudflare",
    ".github/workflows",
    "src",
)
CODE_SCAN_EXACT: Tuple[str, ...] = ("lab/main.py", "lab/config.json")
DUPLICATE_SUFFIX_RE = re.compile(r"(_v2|_new|_old|_backup|_copy)(\.[A-Za-z0-9]+)?$|\.bak$", re.IGNORECASE)
IGNORED_BUNDLE_FILES: Set[str] = {
    "src/review/backendBundle.ts",
    "src/components/lab/labBundle.ts",
    "src/components/lab/workflowTemplates.ts",
}


def _is_protected(rel: str) -> bool:
    norm = rel.replace("\\", "/").strip("/")
    if norm in PROTECTED_EXACT:
        return True
    if any(norm.startswith(p) for p in PROTECTED_PREFIXES):
        return True
    if norm in CANONICAL_STATE_FILES or norm in EPHEMERAL_LIVE_STATE_FILES:
        return True
    return False


def _collect_live_code_text() -> str:
    chunks: List[str] = []
    for rel in CODE_SCAN_EXACT:
        fp = REPO_ROOT / rel
        if fp.is_file():
            chunks.append(fp.read_text(encoding="utf-8", errors="replace"))
    for root_rel in CODE_SCAN_ROOTS:
        root = REPO_ROOT / root_rel
        if not root.is_dir():
            continue
        for fp in root.rglob("*"):
            if not fp.is_file():
                continue
            rel = fp.relative_to(REPO_ROOT).as_posix()
            if rel in IGNORED_BUNDLE_FILES:
                continue
            if fp.suffix in {".py", ".js", ".ts", ".tsx", ".yml", ".yaml", ".json", ".sh", ".toml"}:
                try:
                    chunks.append(fp.read_text(encoding="utf-8", errors="replace"))
                except OSError:
                    continue
    return "\n".join(chunks)


def _find_state_file_references(rel: str, corpus: str) -> List[str]:
    name = Path(rel).name
    hits: List[str] = []
    if rel in corpus:
        hits.append(f"exact:{rel}")
    if name and re.search(rf"(?<![A-Za-z0-9_]){re.escape(name)}(?![A-Za-z0-9_])", corpus):
        hits.append(f"basename:{name}")
    return hits


def scan_repo(delete_archive: bool = True) -> Dict[str, List[Tuple[str, str]]]:
    corpus = _collect_live_code_text()
    to_delete: List[Tuple[str, str]] = []
    to_keep: List[Tuple[str, str]] = []

    # 1. Inspect lab/state/*
    state_dir = REPO_ROOT / "lab" / "state"
    if state_dir.is_dir():
        for fp in sorted(state_dir.rglob("*")):
            if not fp.is_file():
                continue
            rel = fp.relative_to(REPO_ROOT).as_posix()
            if rel in CANONICAL_STATE_FILES:
                to_keep.append((rel, "canonical v8 state file (reset to clean epoch-001 on --apply)"))
                continue
            if rel in EPHEMERAL_LIVE_STATE_FILES:
                to_keep.append((rel, "live generated context brief (updated by update-live-context.yml)"))
                continue
            if fp.name == "tuned_params.json":
                to_delete.append((rel, "duplicate tuned_params.json inside lab/state/ (canonical path is root tuned_params.json)"))
                continue
            refs = _find_state_file_references(rel, corpus)
            if refs:
                to_keep.append((rel, f"referenced in live code ({', '.join(refs)})"))
            else:
                to_delete.append((rel, "orphan lab/state file with zero live code references"))

    # 2. Inspect lab/archive/*
    archive_dir = REPO_ROOT / "lab" / "archive"
    if archive_dir.is_dir():
        for fp in sorted(archive_dir.rglob("*")):
            if not fp.is_file():
                continue
            rel = fp.relative_to(REPO_ROOT).as_posix()
            if delete_archive:
                to_delete.append((rel, "pre-v8 archive artifact (delete_archive=true)"))
            else:
                to_keep.append((rel, "archive retained (delete_archive=false)"))

    # 3. Inspect lab/prompts/* (protect constitution.md)
    prompts_dir = REPO_ROOT / "lab" / "prompts"
    if prompts_dir.is_dir():
        for fp in sorted(prompts_dir.rglob("*")):
            if not fp.is_file():
                continue
            rel = fp.relative_to(REPO_ROOT).as_posix()
            if rel == "lab/prompts/constitution.md":
                to_keep.append((rel, "protected engineering constitution"))
            else:
                to_delete.append((rel, "legacy prompt artifact outside constitution.md"))

    # 4. Detect duplicate-suffix files outside lab/archive/ and .git/node_modules
    seen_del = {p for p, _ in to_delete}
    for fp in sorted(REPO_ROOT.rglob("*")):
        if not fp.is_file():
            continue
        rel = fp.relative_to(REPO_ROOT).as_posix()
        if any(seg in {".git", "node_modules", "dist"} for seg in fp.parts):
            continue
        if rel.startswith("lab/archive/") or rel in IGNORED_BUNDLE_FILES or _is_protected(rel):
            continue
        if rel in seen_del:
            continue
        if DUPLICATE_SUFFIX_RE.search(fp.name):
            to_delete.append((rel, f"duplicate backup suffix detected ({fp.name})"))
            seen_del.add(rel)

    # 5. Explicitly list protected canonical anchors/data kept untouched
    for p in sorted(PROTECTED_EXACT):
        if (REPO_ROOT / p).exists():
            to_keep.append((p, "protected canonical asset (never deleted)"))
    if (REPO_ROOT / "lab" / "data" / "anchor83").is_dir():
        to_keep.append(("lab/data/anchor83/**", "protected Anchor 83 dataset (never deleted)"))
    if (REPO_ROOT / "tests" / "regressions").is_dir():
        to_keep.append(("tests/regressions/**", "protected regression suite (never deleted)"))

    return {"delete": to_delete, "keep": to_keep}


def _default_canonical_state_payloads() -> Dict[str, Dict]:
    cfg_path = REPO_ROOT / "lab" / "config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else {}
    version = str(cfg.get("version") or cfg.get("schemaVersion") or "8.0")
    script_rev = int(cfg.get("scriptRev") or 800)
    target_games = int(cfg.get("campaignTargetGames") or 50)
    seen_limit = int(cfg.get("seenHashesLimit") or 5000)
    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # Preserve monotonic promptSeq if state.json exists
    prev_seq = 0
    state_p = REPO_ROOT / "lab" / "state" / "state.json"
    if state_p.is_file():
        try:
            prev_seq = int(json.loads(state_p.read_text(encoding="utf-8")).get("promptSeq") or 0)
        except Exception:
            prev_seq = 0

    return {
        "lab/state/control.json": {
            "command": "none",
            "commandId": None,
            "requestedAtUtc": None,
            "forcePromptRequested": False,
        },
        "lab/state/state.json": {
            "schemaVersion": version,
            "version": version,
            "scriptRev": script_rev,
            "epochId": "epoch-001",
            "status": "PAUSED_MANUAL",
            "statusReason": "Clean baseline reset (epoch-001)",
            "campaignGamesAnalyzed": 0,
            "campaignTargetGames": target_games,
            "totalGamesAnalyzed": 0,
            "promptSeq": prev_seq,
            "updatedAtUtc": now_utc,
            "analyzerHash": None,
            "commitSha": None,
            "lastError": None,
            "lastGame": None,
        },
        "lab/state/defects.json": {
            "schemaVersion": version,
            "epochId": "epoch-001",
            "updatedAtUtc": now_utc,
            "watchedBuckets": {},
            "confirmedBuckets": {},
            "defects": [],
        },
        "lab/state/seen_hashes.json": {
            "schemaVersion": version,
            "epochId": "epoch-001",
            "limit": seen_limit,
            "hashes": [],
            "updatedAtUtc": now_utc,
        },
    }


def _git_rm(rel: str) -> None:
    tracked = subprocess.run(
        ["git", "ls-files", "--error-unmatch", "--", rel],
        cwd=str(REPO_ROOT),
        capture_output=True,
        check=False,
    )
    if tracked.returncode == 0:
        res = subprocess.run(
            ["git", "rm", "-f", "--", rel],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            raise RuntimeError(f"git rm failed for {rel}: {res.stderr.strip()}")
    else:
        fp = REPO_ROOT / rel
        if fp.is_file():
            fp.unlink()


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Reset pre-v8 artifacts cleanly with full dry-run reporting.")
    parser.add_argument("--dry-run", action="store_true", help="Report planned deletions and keeps without mutating disk.")
    parser.add_argument("--apply", action="store_true", help="Apply deletions and reset canonical state files to epoch-001.")
    parser.add_argument("--confirm", default="", help="Must equal DELETE_PRE_V8 when using --apply.")
    parser.add_argument("--keep-archive", action="store_true", help="Keep lab/archive/ intact.")
    args = parser.parse_args(argv)

    if args.apply and args.confirm != "DELETE_PRE_V8":
        print("ERROR: --apply requires --confirm DELETE_PRE_V8", file=sys.stderr)
        return 1

    do_apply = bool(args.apply) and not bool(args.dry_run)
    delete_archive = not bool(args.keep_archive)
    plan = scan_repo(delete_archive=delete_archive)

    print(f"=== ChessLab Clean Reset ({'APPLY' if do_apply else 'DRY-RUN'}) ===")
    print(f"Delete candidates: {len(plan['delete'])}")
    for rel, reason in plan["delete"]:
        print(f"  [DELETE] {rel} — {reason}")
    print(f"Kept files: {len(plan['keep'])}")
    for rel, reason in plan["keep"]:
        print(f"  [KEEP]   {rel} — {reason}")

    if not do_apply:
        print("DRY_RUN_COMPLETE (no files modified)")
        return 0

    for rel, _ in plan["delete"]:
        if _is_protected(rel):
            raise RuntimeError(f"Refusing to delete protected file: {rel}")
        _git_rm(rel)

    payloads = _default_canonical_state_payloads()
    for rel, data in payloads.items():
        fp = REPO_ROOT / rel
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"  [RESET]  {rel}")

    print("CLEAN_RESET_APPLIED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
