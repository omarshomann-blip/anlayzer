#!/usr/bin/env python3
"""Deterministic, stdlib-only, zero-AI live GitHub bridge for ChessLab v8.0.

Generates `lab/state/CURRENT_RELEASE_BRIEF.md` (strictly capped at 240 lines / 14 KB)
so any engineering session has exact, secret-free live truth in a single file read.

IMPORTANT:
- `lab/state/CURRENT_RELEASE_BRIEF.md` is excluded from `LAB_PATHS` and `ANALYZER_WATCH_PATHS`
  so updating the brief NEVER changes `ANALYZER_HASH` or `LAB_BUNDLE_HASH`.
- On HTTP 302 redirects from GitHub job log downloads, follows the redirect WITHOUT forwarding
  the `Authorization` header (required for pre-signed blob URLs and security).
"""

from __future__ import annotations

import argparse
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
from zoneinfo import ZoneInfo

REPO_ROOT = Path(__file__).resolve().parents[1]
BRIEF_PATH = REPO_ROOT / "lab" / "state" / "CURRENT_RELEASE_BRIEF.md"
MAX_LINES = 240
MAX_BYTES = 14 * 1024

PROTECTED_PREFIXES = (
    "lab/state/",
    "lab/archive/",
)
PROTECTED_EXACT = (
    "lab/data/anchor83.sha256",
    "tuned_params.json",
)

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+")
_CRITICAL_LINE_RE = re.compile(
    r"(Traceback|File \"|Error:|ERROR:|FAIL\s+|HYGIENE_FAIL|Exception|ModuleNotFoundError|"
    r"FileNotFoundError|TypeError|NameError|AssertionError|actual=|expected=|expected\s+|"
    r"exit code|Process completed with exit code|CORE:|REGRESSIONS:|Golden Test Summary)"
)
_SECRET_PATTERNS: Tuple[re.Pattern[str], ...] = (
    re.compile(r"gh[pousr]_[A-Za-z0-9_]{12,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"AIza[0-9A-Za-z\-_]{20,}"),
    re.compile(r"AQ\.[0-9A-Za-z\-_]{16,}"),
    re.compile(r"gsk_[A-Za-z0-9]{16,}"),
    re.compile(r"sk-or-v1-[A-Za-z0-9]{16,}"),
    re.compile(r"sk-[A-Za-z0-9\-_]{20,}"),
    re.compile(r"\b\d{8,12}:[A-Za-z0-9_\-]{30,}\b"),
    re.compile(r"(?i)(Bearer\s+)[^\s\"']+"),
    re.compile(r"(?i)(Authorization\s*:\s*)[^\n\"']+"),
)


def redact_secrets(text: str) -> str:
    out = str(text or "")
    for env_key in (
        "GH_PAT",
        "GITHUB_TOKEN",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_WEBHOOK_SECRET",
        "GEMINI_API_KEY",
        "GEMINI_API_KEYS",
        *(f"GEMINI_API_KEY_{i}" for i in range(1, 10)),
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY",
        "OPENROUTER_API_KEYS",
        "CLOUDFLARE_API_TOKEN",
    ):
        val = os.environ.get(env_key, "")
        if not val:
            continue
        for tok in re.split(r"[\s,;\"'\[\]]+", val):
            if len(tok) >= 8:
                out = out.replace(tok, "[REDACTED]")
    for pat in _SECRET_PATTERNS:
        if pat.groups >= 1:
            out = pat.sub(r"\1[REDACTED]", out)
        else:
            out = pat.sub("[REDACTED]", out)
    return out


def _read_json(path: Path, default: Any = None) -> Any:
    if not path.is_file():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _run_git(args: Sequence[str], timeout: int = 15) -> str:
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ""
    except Exception:
        return ""


def _compute_analyzer_hash(watch_paths: Sequence[str]) -> str:
    h = hashlib.sha256()
    for rel in sorted(str(p).strip() for p in watch_paths if str(p).strip()):
        if rel.startswith("lab/state/") or rel.startswith("lab/archive/"):
            continue
        fp = REPO_ROOT / rel
        h.update(f"PATH:{rel}\n".encode("utf-8"))
        if fp.is_file():
            h.update(fp.read_bytes())
        else:
            h.update(b"<MISSING>")
        h.update(b"\n---\n")
    return h.hexdigest()


def _extract_bundle_hash() -> str:
    lb = REPO_ROOT / "src" / "components" / "lab" / "labBundle.ts"
    if not lb.is_file():
        return "missing"
    txt = lb.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"LAB_BUNDLE_HASH\s*=\s*['\"]([0-9a-fA-F]{16,64})['\"]", txt)
    if m:
        return m.group(1)
    return hashlib.sha256(txt.encode("utf-8")).hexdigest()[:16]


def _extract_backend_hash_from_ts() -> str:
    lb = REPO_ROOT / "src" / "components" / "lab" / "labBundle.ts"
    if not lb.is_file():
        return "missing"
    txt = lb.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"ANALYZER_HASH\s*=\s*['\"]([0-9a-fA-F]{16,64})['\"]", txt)
    return m.group(1) if m else "absent"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _github_get_json(url: str, token: str, timeout: int = 15) -> Tuple[Optional[Any], int, str]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "ChessLab-LiveContext/8.0",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw), resp.status, ""
    except urllib.error.HTTPError as exc:
        return None, exc.code, redact_secrets(str(exc.reason))
    except Exception as exc:
        return None, 0, redact_secrets(type(exc).__name__)


def _github_fetch_job_logs(repo: str, job_id: int, token: str, timeout: int = 20) -> Tuple[str, int, str]:
    """Fetch GitHub Actions job logs, following HTTP 302 redirects WITHOUT Authorization header."""
    url = f"https://api.github.com/repos/{repo}/actions/jobs/{job_id}/logs"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "ChessLab-LiveContext/8.0",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    opener = urllib.request.build_opener(_NoRedirectHandler())
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", errors="replace"), resp.status, ""
    except urllib.error.HTTPError as exc:
        if exc.code in (301, 302, 303, 307, 308):
            loc = exc.headers.get("Location")
            if not loc:
                return "", exc.code, "redirect_missing_location"
            # CRITICAL: follow redirect WITHOUT Authorization header
            redir_req = urllib.request.Request(loc, headers={"User-Agent": "ChessLab-LiveContext/8.0"}, method="GET")
            try:
                with urllib.request.urlopen(redir_req, timeout=timeout) as r2:
                    return r2.read().decode("utf-8", errors="replace"), r2.status, ""
            except urllib.error.HTTPError as e2:
                return "", e2.code, redact_secrets(str(e2.reason))
            except Exception as e2:
                return "", 0, redact_secrets(type(e2).__name__)
        return "", exc.code, redact_secrets(str(exc.reason))
    except Exception as exc:
        return "", 0, redact_secrets(type(exc).__name__)


def _extract_error_excerpt(raw_log: str) -> List[str]:
    clean_lines: List[str] = []
    for ln in raw_log.splitlines():
        s = _ANSI_RE.sub("", ln)
        s = _TS_RE.sub("", s).strip()
        if s:
            clean_lines.append(redact_secrets(s)[:180])
    crit = [ln for ln in clean_lines if _CRITICAL_LINE_RE.search(ln)]
    tail = clean_lines[-30:]
    combined = list(dict.fromkeys([*crit[:20], *tail]))
    return combined[:32]


def _check_protected_last_commit() -> List[str]:
    """Inspect last non-`[skip ci]` commit for unauthorized modifications to protected files."""
    log_out = _run_git(["log", "-n", "15", "--pretty=format:%H\t%s"])
    target_sha = ""
    for line in log_out.splitlines():
        parts = line.split("\t", 1)
        if len(parts) == 2 and "[skip ci]" not in parts[1]:
            target_sha = parts[0].strip()
            break
    if not target_sha:
        return []
    changed = _run_git(["diff-tree", "--no-commit-id", "--name-only", "-r", target_sha])
    violations: List[str] = []
    for rel in changed.splitlines():
        p = rel.strip()
        if not p or p == "lab/state/CURRENT_RELEASE_BRIEF.md":
            continue
        if p in PROTECTED_EXACT or any(p.startswith(pref) for pref in PROTECTED_PREFIXES):
            violations.append(f"{target_sha[:8]}:{p}")
    return violations


def _build_workflow_section(offline: bool) -> Tuple[List[str], List[str]]:
    wf_dir = REPO_ROOT / ".github" / "workflows"
    wf_files = sorted(wf_dir.glob("*.yml")) if wf_dir.is_dir() else []
    lines: List[str] = []
    alerts: List[str] = []

    if offline:
        lines.append("- Mode: offline-dry-run (GitHub REST API skipped)")
        for wf in wf_files:
            txt = wf.read_text(encoding="utf-8", errors="replace")
            m = re.search(r"^name:\s*(.+)$", txt, flags=re.MULTILINE)
            nm = m.group(1).strip().strip("'\"") if m else wf.name
            lines.append(f"- `{wf.name}` ({nm}): offline")
        return lines, alerts

    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if not repo:
        lines.append("- GITHUB_REPOSITORY not set — workflow status unavailable")
        return lines, alerts

    for wf in wf_files:
        url = f"https://api.github.com/repos/{repo}/actions/workflows/{wf.name}/runs?per_page=1"
        data, status, err = _github_get_json(url, token)
        if status != 200 or not isinstance(data, dict):
            lines.append(f"- `{wf.name}`: fetch failed (HTTP {status} {err})")
            continue
        runs = data.get("workflow_runs") or []
        if not runs:
            lines.append(f"- `{wf.name}`: no runs")
            continue
        r = runs[0]
        concl = str(r.get("conclusion") or r.get("status") or "unknown")
        run_id = r.get("id")
        lines.append(f"- `{wf.name}`: `{concl}` (run `{run_id}`, sha `{str(r.get('head_sha') or '')[:8]}`)")
        if concl in ("failure", "cancelled", "timed_out") and run_id:
            jobs_data, j_st, j_err = _github_get_json(
                f"https://api.github.com/repos/{repo}/actions/runs/{run_id}/jobs", token
            )
            if j_st != 200 or not isinstance(jobs_data, dict):
                lines.append(f"  - jobs fetch failed (HTTP {j_st} {j_err})")
                continue
            for job in (jobs_data.get("jobs") or [])[:2]:
                if job.get("conclusion") in ("failure", "cancelled", "timed_out"):
                    jid = job.get("id")
                    raw_log, l_st, l_err = _github_fetch_job_logs(repo, int(jid), token)
                    if l_st == 200 and raw_log:
                        excerpt = _extract_error_excerpt(raw_log)
                        lines.append(f"  - job `{job.get('name')}` failed log excerpt:")
                        for ex_ln in excerpt[:12]:
                            lines.append(f"    - `{ex_ln}`")
                    else:
                        lines.append(f"  - job `{job.get('name')}` log fetch failed (HTTP {l_st} {l_err})")

    # Open PRs
    prs, p_st, p_err = _github_get_json(f"https://api.github.com/repos/{repo}/pulls?state=open&per_page=10", token)
    if p_st == 200 and isinstance(prs, list):
        if prs:
            lines.append("- Open PRs:")
            for pr in prs[:10]:
                lines.append(
                    f"  - #{pr.get('number')} `{str(pr.get('head', {}).get('ref') or '')}`: "
                    f"{redact_secrets(str(pr.get('title') or ''))[:80]}"
                )
        else:
            lines.append("- Open PRs: 0")
    else:
        lines.append(f"- Open PRs: fetch failed (HTTP {p_st} {p_err})")

    return lines, alerts


def _send_telegram_alert(text: str) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        return
    payload = json.dumps({
        "chat_id": chat_id,
        "text": redact_secrets(text)[:3500],
        "disable_web_page_preview": True,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            print(f"TELEGRAM_ALERT_HTTP={resp.status}")
    except Exception as exc:
        print(f"TELEGRAM_ALERT_ERROR={type(exc).__name__}")


def build_brief(offline: bool = False) -> Tuple[str, List[str]]:
    cfg = _read_json(REPO_ROOT / "lab" / "config.json", {})
    state = _read_json(REPO_ROOT / "lab" / "state" / "state.json", {})
    defects = _read_json(REPO_ROOT / "lab" / "state" / "defects.json", {})
    tp = _read_json(REPO_ROOT / "tuned_params.json", {})

    ver = str(cfg.get("version") or cfg.get("schemaVersion") or "8.0")
    rev = cfg.get("scriptRev", 800)
    target_games = cfg.get("campaignTargetGames", 50)
    epoch = str(state.get("epochId") or "epoch-001")
    analyzed = int(state.get("campaignGamesAnalyzed") or 0)
    status = str(state.get("status") or "UNKNOWN")

    watch_paths = list(cfg.get("analyzerWatchPaths") or [])
    live_hash = _compute_analyzer_hash(watch_paths)
    state_hash = str(state.get("analyzerHash") or "unset")
    bundle_analyzer_hash = _extract_backend_hash_from_ts()
    lab_bundle_hash = _extract_bundle_hash()

    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        now_cairo = datetime.now(ZoneInfo("Africa/Cairo")).strftime("%Y-%m-%d %H:%M:%S %Z")
    except Exception:
        now_cairo = now_utc

    head_info = _run_git(["log", "-n", "1", "--pretty=format:%h | %s | %cI"]) or "unavailable"
    last5 = _run_git(["log", "-n", "5", "--pretty=format:- %h %s (%cs)"]) or "- unavailable"

    corpus_path = REPO_ROOT / "lab" / "tuner" / "corpus.jsonl"
    corpus_rows = 0
    if corpus_path.is_file():
        corpus_rows = sum(1 for ln in corpus_path.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip())

    watched = defects.get("watchedBuckets") if isinstance(defects.get("watchedBuckets"), dict) else {}
    confirmed = defects.get("confirmedBuckets") if isinstance(defects.get("confirmedBuckets"), dict) else {}
    violations = _check_protected_last_commit()
    wf_lines, wf_alerts = _build_workflow_section(offline=offline)

    lines: List[str] = [
        f"# ChessLab v{ver} — CURRENT_RELEASE_BRIEF (`{epoch}`)",
        "",
        f"- Generated UTC: `{now_utc}` | Cairo: `{now_cairo}`",
        f"- HEAD: `{redact_secrets(head_info)[:140]}`",
        f"- Version: `v{ver}` | `SCRIPT_REV={rev}` | `EPOCH={epoch}` | `STATUS={status}`",
        f"- Campaign: `{analyzed} / {target_games}` games | WATCHLIST: `{len(watched)}` | CONFIRMED: `{len(confirmed)}`",
        f"- `ANALYZER_HASH` live: `{live_hash[:16]}` | state: `{state_hash[:16] if state_hash != 'unset' else 'unset'}` | labBundle: `{bundle_analyzer_hash[:16]}`",
        f"- `LAB_BUNDLE_HASH`: `{lab_bundle_hash[:16]}`",
        f"- `tuned_params.json`: enabled=`{tp.get('enabled')}` | `corpus.jsonl`: `{corpus_rows}` rows",
        "",
        "## Last 5 Commits",
        *[redact_secrets(ln)[:140] for ln in last5.splitlines()[:5]],
        "",
        "## Protected-Files Guard",
        *(["- VIOLATIONS: " + ", ".join(violations)] if violations else ["- CLEAN (no protected file touched in last non-`[skip ci]` commit)"]),
        "",
        "## Confirmed Root-Cause Families",
    ]
    if confirmed:
        for k, b in list(confirmed.items())[:8]:
            if not isinstance(b, dict):
                continue
            lines.append(
                f"- `{k}` dir=`{b.get('direction')}` hits=`{b.get('totalHits')}` "
                f"games=`{len(b.get('distinctGames') or [])}` strata=`{b.get('strataSeen')}` "
                f"rate=`{b.get('reproductionRate')}` files=`{b.get('affectedFiles')}`"
            )
            for ex in (b.get("examples") or [])[:3]:
                lines.append(f"  - `{json.dumps(ex, ensure_ascii=False)[:180]}`")
    else:
        lines.append("- None confirmed yet.")

    lines.extend(["", "## Watchlist Buckets (Top 6)"])
    if watched:
        for k, b in list(watched.items())[:6]:
            if not isinstance(b, dict):
                continue
            lines.append(
                f"- `{k}` dir=`{b.get('direction')}` hits=`{b.get('totalHits')}` "
                f"games=`{len(b.get('distinctGames') or [])}` strata=`{b.get('strataSeen')}`"
            )
    else:
        lines.append("- Empty.")

    last_game = state.get("lastGame") if isinstance(state.get("lastGame"), dict) else {}
    adv_sum = str(last_game.get("advisorySummary") or "").strip()
    if adv_sum:
        lines.extend(["", "## Advisory Summary (AI Read-Only)", f"- {redact_secrets(adv_sum)[:300]}"])

    lines.extend(["", "## Workflows & Open PRs", *wf_lines])

    lines.extend([
        "",
        "## Locked Rules",
        "- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).",
        "- AI has ZERO defect-creation authority; advisory summary only.",
        "- Never use `|| true` or edit generated bundles by hand.",
    ])

    # Enforce strict 240 lines / 14 KB cap
    trimmed = lines[: MAX_LINES - 1]
    text = redact_secrets("\n".join(trimmed) + "\n")
    encoded = text.encode("utf-8")
    if len(encoded) > MAX_BYTES:
        text = encoded[: MAX_BYTES - 32].decode("utf-8", errors="ignore") + "\n...(truncated)\n"
    alerts = wf_alerts + ([f"Protected file violation in commit: {', '.join(violations)}"] if violations else [])
    return text, alerts


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Generate lab/state/CURRENT_RELEASE_BRIEF.md deterministically.")
    parser.add_argument("--offline-dry-run", action="store_true", help="Skip GitHub API and print preview only.")
    args = parser.parse_args(argv)

    text, alerts = build_brief(offline=bool(args.offline_dry_run))
    if args.offline_dry_run:
        print(text)
        print(f"DRY_RUN_OK lines={len(text.splitlines())} bytes={len(text.encode('utf-8'))}")
        return 0

    BRIEF_PATH.parent.mkdir(parents=True, exist_ok=True)
    prev = BRIEF_PATH.read_text(encoding="utf-8") if BRIEF_PATH.is_file() else ""
    if prev != text:
        BRIEF_PATH.write_text(text, encoding="utf-8")
        print(f"BRIEF_UPDATED path={BRIEF_PATH} lines={len(text.splitlines())} bytes={len(text.encode('utf-8'))}")
    else:
        print("BRIEF_UNCHANGED")

    cfg = _read_json(REPO_ROOT / "lab" / "config.json", {})
    ver = str(cfg.get("version") or cfg.get("schemaVersion") or "8.0")
    for alert in alerts:
        _send_telegram_alert(f"ChessLab v{ver} Guard Alert:\n{alert}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
