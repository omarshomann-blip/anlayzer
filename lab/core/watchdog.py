"""Read-only monitoring & alerting Watchdog for ChessLab V9.

ChessLab V9 Constitutional Policy:
- STRICTLY READ-ONLY / MONITORING ONLY.
- NEVER modifies application source code, calibration parameters, or state files.
- NEVER calls LLMs to generate code patches.
- NEVER commits, pushes, reverts, dispatches workflows, cancels runs, or calls setWebhook.
- Any repair requires explicit human authorization.

All legacy public function names are preserved for backward compatibility so
existing imports and callers continue to work safely in read-only mode.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .storage import (
    CONTROL_PATH,
    DEFECTS_PATH,
    REPO_ROOT,
    SEEN_HASHES_PATH,
    STATE_PATH,
    get_lab_version,
    redact_secrets,
    send_telegram_text,
    utc_now_iso,
)

DEFAULT_WORKER_URL = "https://tele.o-m-a-r-s-ho-m-a-n-n.workers.dev"
MAX_STATE_BYTES = 1_048_576  # 1 MiB
STUCK_RUN_MINUTES = 60
WATCHDOG_MODE = "read_only"

STATE_FILES: Tuple[Tuple[str, Path], ...] = (
    ("lab/state/control.json", CONTROL_PATH),
    ("lab/state/state.json", STATE_PATH),
    ("lab/state/defects.json", DEFECTS_PATH),
    ("lab/state/seen_hashes.json", SEEN_HASHES_PATH),
)

_REQUIRED_KEYS: Dict[str, Tuple[str, ...]] = {
    "lab/state/control.json": ("schemaVersion", "command"),
    "lab/state/state.json": (
        "schemaVersion",
        "scriptRev",
        "status",
        "gamesSinceLastPrompt",
        "totalGamesAllTime",
        "openDefectsCount",
        "apiHealth",
    ),
    "lab/state/defects.json": ("schemaVersion", "openDefects"),
    "lab/state/seen_hashes.json": ("schemaVersion", "hashes", "gameIds"),
}

ALLOW_AUTONOMOUS_PATCHING = False
ALLOW_AUTONOMOUS_GIT = False
ALLOW_STATE_MUTATION = False


def compute_error_hash(kind: str, detail: str) -> str:
    norm = re.sub(r"\s+", " ", f"{kind}:{detail}".strip().lower())
    norm = re.sub(r"\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}z\b", "<ts>", norm)
    norm = re.sub(r"\brun[ =_-]*\d+\b", "run=<id>", norm)
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()[:16]


def is_allowed_patch_target(rel_path: str, repo_root: Path = REPO_ROOT) -> bool:
    """Autonomous patching is permanently disabled in ChessLab V9."""
    _ = (rel_path, repo_root)
    return False


def _strip_js_comments(source: str) -> str:
    no_block = re.sub(r"/\*[\s\S]*?\*/", "", source)
    return re.sub(r"//[^\n]*", "", no_block)


def detect_worker_fetch_cache_option(worker_source: str) -> Optional[str]:
    """Detect forbidden `cache:` option inside `fetch(...)` calls in Cloudflare Worker JS."""
    cleaned = _strip_js_comments(worker_source or "")
    for m in re.finditer(r"\bfetch\s*\(", cleaned):
        start = m.end()
        depth = 1
        i = start
        n = len(cleaned)
        while i < n and depth > 0:
            ch = cleaned[i]
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            i += 1
        call_args = cleaned[start : i - 1]
        if re.search(r"\bcache\s*:", call_args):
            snippet = re.sub(r"\s+", " ", call_args.strip())[:120]
            return f"fetch() contains unsupported cache option: {snippet}"
    return None


def _run_cmd(args: Sequence[str], cwd: Path = REPO_ROOT, timeout: int = 45) -> Tuple[int, str]:
    try:
        proc = subprocess.run(
            list(args),
            cwd=str(cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
            check=False,
        )
        return proc.returncode, redact_secrets((proc.stdout or "").strip())
    except Exception as exc:
        return 1, redact_secrets(f"{type(exc).__name__}: {exc}")


def _parse_iso_ts(val: Optional[str]) -> Optional[float]:
    if not val or not isinstance(val, str):
        return None
    s = val.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(s).astimezone(timezone.utc).timestamp()
    except ValueError:
        return None


def _get_github_env() -> Tuple[str, str, str]:
    token = (os.environ.get("GITHUB_TOKEN") or "").strip()
    repo = (os.environ.get("GITHUB_REPOSITORY") or "").strip()
    branch = (os.environ.get("GITHUB_REF_NAME") or "main").strip()
    return token, repo, branch


def _gh_api_get(url: str, token: str, timeout_sec: int = 20) -> Tuple[Optional[int], Any, str]:
    """Read-only HTTP GET helper for GitHub REST API (POST/PUT/PATCH/DELETE forbidden)."""
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "User-Agent": f"ChessLab-Watchdog/{WATCHDOG_MODE}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}, ""
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        return exc.code, None, redact_secrets(body)[:220]
    except Exception as exc:
        return None, None, redact_secrets(str(exc))[:220]


def _get_expected_worker_url() -> str:
    raw = (os.environ.get("CLOUDFLARE_WORKER_URL") or DEFAULT_WORKER_URL).strip().rstrip("/")
    return raw if raw.startswith("https://") else DEFAULT_WORKER_URL


def _tg_get_webhook_info(timeout_sec: int = 20) -> Tuple[bool, Dict[str, Any], str]:
    """Strictly read-only Telegram `getWebhookInfo` call (setWebhook is forbidden)."""
    token = (os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip()
    if not token:
        return False, {}, "missing_telegram_token"
    url = f"https://api.telegram.org/bot{token}/getWebhookInfo"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            return bool(data.get("ok")), data if isinstance(data, dict) else {}, ""
    except Exception as exc:
        return False, {}, redact_secrets(str(exc))[:200]


def check_and_repair_state_files(repo_root: Path = REPO_ROOT) -> Dict[str, Any]:
    """Read-only JSON integrity, schema, size, and duplicate inspection of `lab/state/*.json`.

    Never creates, edits, restores, compacts, or deletes any file on disk.
    """
    report: Dict[str, Any] = {
        "mode": WATCHDOG_MODE,
        "mutated": False,
        "repairedFiles": [],
        "bloatedFiles": [],
        "issues": [],
    }
    for rel, default_path in STATE_FILES:
        path = repo_root / rel if repo_root != REPO_ROOT else default_path
        if not path.is_file():
            report["issues"].append({
                "kind": "state_file_missing",
                "target": rel,
                "detail": f"Missing required state file: {rel}",
                "blocking": True,
            })
            continue
        size_bytes = path.stat().st_size
        if size_bytes > MAX_STATE_BYTES:
            report["bloatedFiles"].append({"file": rel, "bytes": size_bytes})
            report["issues"].append({
                "kind": "storage_bloat",
                "target": rel,
                "detail": f"{rel} size={size_bytes} bytes exceeds limit={MAX_STATE_BYTES}",
                "blocking": False,
            })
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            report["issues"].append({
                "kind": "state_file_corrupt_json",
                "target": rel,
                "detail": f"{rel} invalid JSON: {type(exc).__name__}: {redact_secrets(str(exc))[:160]}",
                "blocking": True,
            })
            continue
        if not isinstance(data, dict):
            report["issues"].append({
                "kind": "state_file_invalid_type",
                "target": rel,
                "detail": f"{rel} root must be a JSON object, got {type(data).__name__}",
                "blocking": True,
            })
            continue
        missing_keys = [k for k in _REQUIRED_KEYS.get(rel, ()) if k not in data]
        if missing_keys:
            report["issues"].append({
                "kind": "state_file_missing_keys",
                "target": rel,
                "detail": f"{rel} missing required keys: {', '.join(missing_keys)}",
                "blocking": True,
            })
        if rel == "lab/state/seen_hashes.json":
            hashes = data.get("hashes")
            if isinstance(hashes, list):
                dups = len(hashes) - len(set(str(h) for h in hashes))
                if dups > 0:
                    report["issues"].append({
                        "kind": "seen_hashes_duplicates",
                        "target": rel,
                        "detail": f"{rel} contains {dups} duplicate hash entries (read-only report only)",
                        "blocking": False,
                    })
        if rel == "lab/state/defects.json":
            open_defs = data.get("openDefects")
            if isinstance(open_defs, list):
                fps = [str(d.get("fingerprint") or "") for d in open_defs if isinstance(d, dict) and d.get("fingerprint")]
                dups = len(fps) - len(set(fps))
                if dups > 0:
                    report["issues"].append({
                        "kind": "defects_duplicate_fingerprints",
                        "target": rel,
                        "detail": f"{rel} has {dups} duplicate open defect fingerprints (read-only report only)",
                        "blocking": False,
                    })
    return report


def check_and_repair_github_actions(
    repo_root: Path = REPO_ROOT,
    stuck_minutes: int = STUCK_RUN_MINUTES,
) -> Dict[str, Any]:
    """Read-only inspection of GitHub Actions workflow runs (never cancels or mutates state)."""
    _ = repo_root
    report: Dict[str, Any] = {
        "mode": WATCHDOG_MODE,
        "mutated": False,
        "checked": False,
        "stuckRuns": [],
        "failedRuns": [],
        "issues": [],
    }
    token, repo, _ = _get_github_env()
    if not token or not repo:
        report["note"] = "skipped_missing_github_env"
        return report

    url = f"https://api.github.com/repos/{repo}/actions/runs?per_page=20"
    status, data, err = _gh_api_get(url, token)
    if status != 200 or not isinstance(data, dict):
        report["issues"].append({
            "kind": "github_api_error",
            "target": "github_actions",
            "detail": f"GET actions/runs status={status}: {err}",
            "blocking": False,
        })
        return report

    report["checked"] = True
    now_ts = datetime.now(timezone.utc).timestamp()
    cur_run_id = str(os.environ.get("GITHUB_RUN_ID") or "").strip()

    for run in data.get("workflow_runs") or []:
        if not isinstance(run, dict):
            continue
        rid = str(run.get("id") or "")
        if cur_run_id and rid == cur_run_id:
            continue
        wf_name = str(run.get("name") or "")
        st = str(run.get("status") or "")
        conc = str(run.get("conclusion") or "")
        created_ts = _parse_iso_ts(run.get("run_started_at") or run.get("created_at"))
        age_min = (now_ts - created_ts) / 60.0 if created_ts is not None else 0.0

        if st == "in_progress" and age_min >= stuck_minutes:
            info = {"id": rid, "name": wf_name, "ageMinutes": round(age_min, 1)}
            report["stuckRuns"].append(info)
            report["issues"].append({
                "kind": "stuck_workflow_run",
                "target": wf_name or rid,
                "detail": f"Run {rid} ({wf_name}) in_progress for {age_min:.1f}m (monitoring only — no auto-cancel)",
                "blocking": False,
            })
        elif st == "completed" and conc == "failure":
            report["failedRuns"].append({"id": rid, "name": wf_name, "conclusion": conc})

    return report


def check_and_repair_webhook() -> Dict[str, Any]:
    """Read-only inspection of Telegram webhook health (never calls setWebhook)."""
    report: Dict[str, Any] = {
        "mode": WATCHDOG_MODE,
        "mutated": False,
        "checked": False,
        "issues": [],
    }
    ok, data, err = _tg_get_webhook_info()
    if not ok:
        if err != "missing_telegram_token":
            report["issues"].append({
                "kind": "telegram_webhook_check_failed",
                "target": "telegram_webhook",
                "detail": f"getWebhookInfo failed: {err}",
                "blocking": False,
            })
        else:
            report["note"] = "skipped_missing_telegram_token"
        return report

    report["checked"] = True
    result = data.get("result") or {}
    actual_url = str(result.get("url") or "").strip().rstrip("/")
    expected_url = _get_expected_worker_url()
    last_err = str(result.get("last_error_message") or "").strip()

    if actual_url != expected_url:
        report["issues"].append({
            "kind": "webhook_url_mismatch",
            "target": "telegram_webhook",
            "detail": f"Webhook URL mismatch (expected {expected_url}, got {actual_url or '<empty>'}) — manual fix required",
            "blocking": False,
        })
    if last_err:
        report["issues"].append({
            "kind": "webhook_delivery_error",
            "target": "telegram_webhook",
            "detail": f"Webhook last_error_message: {redact_secrets(last_err)[:180]}",
            "blocking": False,
        })
    return report


def check_code_and_anchor(repo_root: Path = REPO_ROOT) -> List[Dict[str, str]]:
    """Read-only syntax, Cloudflare Worker fetch-cache, and anchor83 integrity checks."""
    issues: List[Dict[str, str]] = []

    py_targets: List[Path] = []
    main_py = repo_root / "lab" / "main.py"
    if main_py.is_file():
        py_targets.append(main_py)
    core_dir = repo_root / "lab" / "core"
    if core_dir.is_dir():
        py_targets.extend(sorted(core_dir.glob("*.py")))
    for py_path in py_targets:
        rc, out = _run_cmd([sys.executable, "-m", "py_compile", str(py_path)], cwd=repo_root)
        if rc != 0:
            rel = str(py_path.relative_to(repo_root))
            issues.append({
                "kind": "python_syntax_error",
                "target": rel,
                "detail": out[:300],
            })

    worker_path = repo_root / "cloudflare" / "worker.js"
    if worker_path.is_file():
        src = worker_path.read_text(encoding="utf-8", errors="replace")
        cache_err = detect_worker_fetch_cache_option(src)
        if cache_err:
            issues.append({
                "kind": "worker_fetch_cache_option",
                "target": "cloudflare/worker.js",
                "detail": cache_err,
            })
        rc_node, out_node = _run_cmd(["node", "--check", str(worker_path)], cwd=repo_root)
        if rc_node != 0 and "FileNotFoundError" not in out_node:
            issues.append({
                "kind": "worker_js_syntax_error",
                "target": "cloudflare/worker.js",
                "detail": out_node[:300],
            })

    anchor_sha = repo_root / "lab" / "data" / "anchor83.sha256"
    if anchor_sha.is_file():
        rc_sha, out_sha = _run_cmd(["sha256sum", "-c", str(anchor_sha)], cwd=repo_root)
        if rc_sha != 0:
            issues.append({
                "kind": "anchor83_integrity_failed",
                "target": "lab/data/anchor83.sha256",
                "detail": out_sha[:300],
            })
    return issues


def verify_patched_target(rel_path: str, repo_root: Path = REPO_ROOT) -> Tuple[bool, str]:
    """Read-only syntax check helper retained for backward compatibility."""
    target = (repo_root / rel_path).resolve()
    try:
        target.relative_to(repo_root.resolve())
    except ValueError:
        return False, "path_outside_repo"
    if not target.is_file():
        return False, "file_missing"
    if target.suffix == ".py":
        rc, out = _run_cmd([sys.executable, "-m", "py_compile", str(target)], cwd=repo_root)
        return rc == 0, (out[:200] if rc != 0 else "ok")
    if target.suffix == ".js":
        rc, out = _run_cmd(["node", "--check", str(target)], cwd=repo_root)
        return rc == 0, (out[:200] if rc != 0 else "ok")
    return True, "ok"


def apply_constrained_ai_patch(
    issue: Dict[str, str],
    defects: Dict[str, Any],
    repo_root: Path = REPO_ROOT,
) -> Dict[str, Any]:
    """Disabled in ChessLab V9: Watchdog has zero authority to edit code or call LLMs."""
    _ = (issue, defects, repo_root)
    return {
        "patched": False,
        "status": "disabled_readonly",
        "mode": WATCHDOG_MODE,
        "reason": "Autonomous AI code patching is disabled by ChessLab V9 policy. Human authorization required.",
    }


def _build_readonly_alert_text(
    ver: str,
    all_issues: List[Dict[str, Any]],
) -> str:
    lines = [
        f"ChessLab Watchdog ({ver}, read-only monitor)",
        f"UTC: {utc_now_iso()}",
        f"Issues detected: {len(all_issues)}",
        "Action taken: NONE (read-only mode; human authorization required).",
    ]
    for item in all_issues[:8]:
        kind = str(item.get("kind") or "issue")
        tgt = str(item.get("target") or "?")
        detail = redact_secrets(str(item.get("detail") or ""))[:140]
        lines.append(f"- [{kind}] {tgt}: {detail}")
    return "\n".join(lines)


def run_watchdog(repo_root: Path = REPO_ROOT) -> int:
    """Execute read-only monitoring checks and emit JSON summary (alerts only on issues)."""
    ver, _ = get_lab_version()
    state_report = check_and_repair_state_files(repo_root=repo_root)
    gh_report = check_and_repair_github_actions(repo_root=repo_root)
    webhook_report = check_and_repair_webhook()
    code_issues = check_code_and_anchor(repo_root=repo_root)

    all_issues: List[Dict[str, Any]] = []
    all_issues.extend(state_report.get("issues") or [])
    all_issues.extend(gh_report.get("issues") or [])
    all_issues.extend(webhook_report.get("issues") or [])
    for ci in code_issues:
        entry = dict(ci)
        entry.setdefault("blocking", True)
        all_issues.append(entry)

    blocking_count = sum(1 for item in all_issues if item.get("blocking"))
    summary = {
        "mode": WATCHDOG_MODE,
        "version": ver,
        "checkedAtUtc": utc_now_iso(),
        "mutated": False,
        "autonomousPatchingEnabled": False,
        "autonomousGitEnabled": False,
        "issueCount": len(all_issues),
        "blockingCount": blocking_count,
        "stateReport": state_report,
        "githubActionsReport": gh_report,
        "webhookReport": webhook_report,
        "codeIssues": code_issues,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if blocking_count > 0:
        alert_text = _build_readonly_alert_text(ver, all_issues)
        try:
            send_telegram_text(alert_text)
        except Exception:
            pass
        return 1
    return 0


def main() -> int:
    return run_watchdog(repo_root=REPO_ROOT)


if __name__ == "__main__":
    raise SystemExit(main())
