#!/usr/bin/env python3
"""
Hardening, Safe State Persistence, Circuit Breaker, and LKG Auto-Rollback
for ChessLab v5.0 (scriptRev = 510).
- Safe atomic JSON writes with JSON validation, .bak backup, and automatic corruption recovery.
- Log rotation moving records older than 30 days or beyond 500 lines to lab/state/archive/.
- Defect circuit breaker (lab/state/defect_cooldown.json): freezes a defect for 24h after
  3 consecutive failed attempts and sends a Telegram alert with a ready Google AI Studio prompt.
- LKG (lkg-verified) checkpoint tag update, automatic post-merge git revert ([skip ci]),
  and manual /rollback helper.
- Strictly avoids holdout files and never leaks secrets/tokens.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from telegram_notify import mask_token, send_event_alert

SCRIPT_REV = 530
SCHEMA_VERSION = "5.0"
LKG_TAG = "lkg-verified"
MAX_CONSECUTIVE_FAILURES = 2
COOLDOWN_HOURS = 24
MAX_AUTO_MERGES_PER_24H = 3
MAX_LOG_AGE_DAYS = 30
MAX_LOG_LINES = 500

STATE_DIR = REPO_ROOT / "lab" / "state"
ARCHIVE_DIR = STATE_DIR / "archive"
COOLDOWN_FILE = STATE_DIR / "defect_cooldown.json"
ROLLBACK_STATE_FILE = STATE_DIR / "rollback_state.json"
AUTO_MERGE_LEDGER_FILE = STATE_DIR / "auto_merge_ledger.json"
REMOTE_CONTROL_FILE = STATE_DIR / "remote_control.json"
TUNED_PARAMS_FILE = STATE_DIR / "tuned_params.json"
HOURLY_AUDIT_FILE = STATE_DIR / "hourly_audit.json"


def can_auto_merge(ledger_path: Optional[Path] = None, max_merges: int = MAX_AUTO_MERGES_PER_24H, now: Optional[datetime] = None) -> Tuple[bool, int, str]:
    p = ledger_path or AUTO_MERGE_LEDGER_FILE
    cur = now.astimezone(timezone.utc) if now else _now_utc()
    cutoff = cur - timedelta(hours=24)
    data = safe_read_json(p, default={"merges": []})
    merges = data.get("merges") if isinstance(data, dict) and isinstance(data.get("merges"), list) else []
    recent = [
        m for m in merges
        if isinstance(m, dict) and (_parse_iso(str(m.get("timestampUtc") or "")) or datetime.min.replace(tzinfo=timezone.utc)) >= cutoff
    ]
    if len(recent) >= max_merges:
        return False, len(recent), f"auto_merge_daily_cap_reached:{len(recent)}/{max_merges}"
    return True, len(recent), "ok"


def record_auto_merge(commit_sha: str, summary: str = "", ledger_path: Optional[Path] = None, now: Optional[datetime] = None) -> Dict[str, Any]:
    p = ledger_path or AUTO_MERGE_LEDGER_FILE
    cur = now.astimezone(timezone.utc) if now else _now_utc()
    cutoff = cur - timedelta(hours=24)
    data = safe_read_json(p, default={"schemaVersion": SCHEMA_VERSION, "scriptRev": SCRIPT_REV, "maxMergesPer24h": MAX_AUTO_MERGES_PER_24H, "merges": []})
    if not isinstance(data, dict):
        data = {"merges": []}
    merges = [
        m for m in (data.get("merges") or [])
        if isinstance(m, dict) and (_parse_iso(str(m.get("timestampUtc") or "")) or datetime.min.replace(tzinfo=timezone.utc)) >= cutoff
    ]
    merges.append({
        "commitSha": str(commit_sha or "")[:16],
        "summary": mask_token(str(summary or ""))[:140],
        "timestampUtc": _now_iso(cur),
    })
    out = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "maxMergesPer24h": MAX_AUTO_MERGES_PER_24H,
        "merges": merges[-20:],
        "updatedAtUtc": _now_iso(cur),
    }
    safe_write_json(p, out)
    return out


def set_remote_pause(paused: bool, reason: str, updated_by: str = "state_guard", remote_path: Optional[Path] = None) -> Dict[str, Any]:
    p = remote_path or REMOTE_CONTROL_FILE
    data = safe_read_json(p, default={})
    if not isinstance(data, dict):
        data = {}
    ts = _now_iso()
    data.update({
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "paused": bool(paused),
        "pauseReason": mask_token(str(reason or ""))[:240] if paused else "",
        "updatedAtUtc": ts,
        "updatedUtc": ts,
        "updatedBy": str(updated_by)[:60],
        "continuousEnabled": bool(data.get("continuousEnabled", data.get("continuousMode", False))),
        "continuousMode": bool(data.get("continuousMode", data.get("continuousEnabled", False))),
    })
    safe_write_json(p, data)
    return data


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso(now: Optional[datetime] = None) -> str:
    return (now.astimezone(timezone.utc) if now else _now_utc()).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(ts: str) -> Optional[datetime]:
    raw = (ts or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def safe_write_json(path: Path, data: Any) -> bool:
    """
    Validates JSON serialization, preserves existing valid file as .bak,
    and writes atomically via a temporary file.
    """
    payload = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    # Verify round-trip JSON integrity before touching disk
    json.loads(payload)
    path.parent.mkdir(parents=True, exist_ok=True)
    bak_path = path.with_suffix(path.suffix + ".bak")
    if path.is_file():
        try:
            json.loads(path.read_text(encoding="utf-8"))
            shutil.copy2(path, bak_path)
        except Exception:
            pass
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    tmp_path.write_text(payload, encoding="utf-8")
    os.replace(tmp_path, path)
    return True


def safe_read_json(path: Path, default: Any = None, restore_on_corrupt: bool = True) -> Any:
    """
    Reads JSON safely; if primary file is corrupt or unreadable, automatically
    restores from <path>.bak when valid.
    """
    bak_path = path.with_suffix(path.suffix + ".bak")
    if path.is_file():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            if restore_on_corrupt and bak_path.is_file():
                try:
                    recovered = json.loads(bak_path.read_text(encoding="utf-8"))
                    safe_write_json(path, recovered)
                    print(f"STATE_RECOVERED: restored {path.name} from {bak_path.name}")
                    return recovered
                except Exception:
                    pass
    elif restore_on_corrupt and bak_path.is_file():
        try:
            recovered = json.loads(bak_path.read_text(encoding="utf-8"))
            safe_write_json(path, recovered)
            print(f"STATE_RECOVERED: restored missing {path.name} from {bak_path.name}")
            return recovered
        except Exception:
            pass
    return default


def archive_old_logs(
    log_path: Path,
    archive_dir: Optional[Path] = None,
    max_age_days: int = MAX_LOG_AGE_DAYS,
    max_lines: int = MAX_LOG_LINES,
    now: Optional[datetime] = None,
) -> Dict[str, int]:
    """
    Moves JSONL rows older than max_age_days OR exceeding the newest max_lines
    into lab/state/archive/<stem>-<YYYY-MM>.jsonl so repository state stays compact.
    """
    if not log_path.is_file():
        return {"kept": 0, "archived": 0}
    target_dir = archive_dir or ARCHIVE_DIR
    cur = now.astimezone(timezone.utc) if now else _now_utc()
    cutoff = cur - timedelta(days=max_age_days)

    raw_lines = [ln.strip() for ln in log_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    keep: List[str] = []
    archive_buckets: Dict[str, List[str]] = {}

    for ln in raw_lines:
        is_old = False
        bucket_key = cur.strftime("%Y-%m")
        try:
            obj = json.loads(ln)
            if isinstance(obj, dict):
                dt = _parse_iso(str(obj.get("timestampUtc") or ""))
                if dt:
                    bucket_key = dt.strftime("%Y-%m")
                    if dt < cutoff:
                        is_old = True
        except Exception:
            pass
        if is_old:
            archive_buckets.setdefault(bucket_key, []).append(ln)
        else:
            keep.append(ln)

    if len(keep) > max_lines:
        overflow = keep[:-max_lines]
        keep = keep[-max_lines:]
        for ln in overflow:
            bk = cur.strftime("%Y-%m")
            try:
                obj = json.loads(ln)
                dt = _parse_iso(str(obj.get("timestampUtc") or "")) if isinstance(obj, dict) else None
                if dt:
                    bk = dt.strftime("%Y-%m")
            except Exception:
                pass
            archive_buckets.setdefault(bk, []).append(ln)

    archived_count = sum(len(v) for v in archive_buckets.values())
    if archived_count > 0:
        target_dir.mkdir(parents=True, exist_ok=True)
        for bk, rows in archive_buckets.items():
            af = target_dir / f"{log_path.stem}-{bk}.jsonl"
            with af.open("a", encoding="utf-8") as fh:
                fh.write("\n".join(rows) + "\n")
        bak_path = log_path.with_suffix(log_path.suffix + ".bak")
        shutil.copy2(log_path, bak_path)
        tmp_path = log_path.with_suffix(log_path.suffix + ".tmp")
        tmp_path.write_text(("\n".join(keep) + "\n") if keep else "", encoding="utf-8")
        os.replace(tmp_path, log_path)

    return {"kept": len(keep), "archived": archived_count}


# ---------------------------------------------------------------------------
# Defect Circuit Breaker (lab/state/defect_cooldown.json)
# ---------------------------------------------------------------------------

def load_cooldown_state(path: Optional[Path] = None) -> Dict[str, Any]:
    target = path or COOLDOWN_FILE
    data = safe_read_json(target, default={})
    if not isinstance(data, dict):
        data = {}
    defects = data.get("defects")
    if not isinstance(defects, dict):
        defects = {}
    return {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "maxConsecutiveFailures": int(data.get("maxConsecutiveFailures") or MAX_CONSECUTIVE_FAILURES),
        "cooldownHours": int(data.get("cooldownHours") or COOLDOWN_HOURS),
        "defects": defects,
        "updatedUtc": str(data.get("updatedUtc") or ""),
    }


def get_frozen_defect_ids(path: Optional[Path] = None, now: Optional[datetime] = None) -> Set[str]:
    state = load_cooldown_state(path)
    cur = now.astimezone(timezone.utc) if now else _now_utc()
    frozen: Set[str] = set()
    for did, info in (state.get("defects") or {}).items():
        if not isinstance(info, dict):
            continue
        until = _parse_iso(str(info.get("frozenUntilUtc") or ""))
        if until and cur < until:
            frozen.add(str(did))
    return frozen


def record_defect_attempt(
    defect_id: str,
    improved: bool,
    reason: str = "",
    cooldown_path: Optional[Path] = None,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    did = str(defect_id or "").strip()
    if not did:
        return {"frozen": False, "consecutiveFailures": 0}
    target = cooldown_path or COOLDOWN_FILE
    cur = now.astimezone(timezone.utc) if now else _now_utc()
    state = load_cooldown_state(target)
    max_fails = int(state["maxConsecutiveFailures"])
    cd_hours = int(state["cooldownHours"])

    entry = state["defects"].setdefault(did, {
        "consecutiveFailures": 0,
        "totalFailures": 0,
        "frozenUntilUtc": "",
        "lastReason": "",
        "lastAttemptUtc": "",
    })
    entry["lastAttemptUtc"] = _now_iso(cur)
    entry["lastReason"] = mask_token(reason)[:160]
    newly_frozen = False

    if improved:
        entry["consecutiveFailures"] = 0
        entry["frozenUntilUtc"] = ""
    else:
        entry["consecutiveFailures"] = int(entry.get("consecutiveFailures") or 0) + 1
        entry["totalFailures"] = int(entry.get("totalFailures") or 0) + 1
        if entry["consecutiveFailures"] >= max_fails:
            until_iso = _now_iso(cur + timedelta(hours=cd_hours))
            entry["frozenUntilUtc"] = until_iso
            newly_frozen = True

    state["updatedUtc"] = _now_iso(cur)
    safe_write_json(target, state)

    if newly_frozen:
        tp_data = safe_read_json(TUNED_PARAMS_FILE, default={})
        tp_vals = tp_data.get("params") if isinstance(tp_data, dict) else {}
        prompt = (
            f"قاطع الدائرة جمّد العيب ({did}) لمدة {cd_hours} ساعة في ChessLab v{SCHEMA_VERSION} rev{SCRIPT_REV} "
            f"بعد {entry['consecutiveFailures']} محاولات فاشلة متتالية.\n"
            f"آخر سبب: {entry['lastReason'] or 'لم يتحسن القياس'}.\n"
            f"قيم tuned_params.json الحالية: {json.dumps(tp_vals, ensure_ascii=False)}\n"
            f"المطلوب: افحص جذور العيب في المستودع omarshomann-blip/anlayzer واقترح إصلاحاً دقيقاً دون لمس الملفات المحمية أو holdout."
        )
        notifier = notify_fn or (lambda ev, msg: send_event_alert(ev, msg))
        try:
            notifier(
                "studio_update_required",
                f"⛔ قاطع الدائرة: تم تجميد العيب {did} لمدة {cd_hours} ساعة بعد {entry['consecutiveFailures']} محاولات فاشلة.\n\nبرومبت جاهز للنسخ:\n{prompt}",
            )
        except Exception:
            pass

    return {
        "defectId": did,
        "consecutiveFailures": int(entry["consecutiveFailures"]),
        "frozen": bool(entry.get("frozenUntilUtc")) and (cur < (_parse_iso(entry["frozenUntilUtc"]) or cur)),
        "newlyFrozen": newly_frozen,
        "frozenUntilUtc": str(entry.get("frozenUntilUtc") or ""),
    }


# ---------------------------------------------------------------------------
# LKG Checkpoint Tag & Auto/Manual Rollback
# ---------------------------------------------------------------------------

def _run_git(args: List[str], repo_root: Path = REPO_ROOT, timeout: int = 20) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return proc.returncode, (proc.stdout or "").strip(), (proc.stderr or "").strip()
    except Exception as exc:
        return 1, "", type(exc).__name__


def update_lkg_tag(
    repo_root: Path = REPO_ROOT,
    tag_name: str = LKG_TAG,
    push: bool = False,
    require_hourly_audit_pass: bool = True,
    audit_path: Optional[Path] = None,
) -> Tuple[bool, str]:
    if require_hourly_audit_pass:
        ap = audit_path or HOURLY_AUDIT_FILE
        audit = safe_read_json(ap, default={})
        verdict = str((audit or {}).get("verdict") or "").upper()
        if verdict != "PASS":
            return False, f"hourly_audit_not_pass:{verdict or 'MISSING'}"
    rc, sha, err = _run_git(["rev-parse", "--short=12", "HEAD"], repo_root)
    if rc != 0 or not sha:
        return False, f"rev_parse_failed:{err}"
    rc_t, _, err_t = _run_git(["tag", "-f", tag_name, "HEAD"], repo_root)
    if rc_t != 0:
        return False, f"tag_failed:{err_t}"
    if push:
        rc_p, _, err_p = _run_git(["push", "--force", "origin", tag_name], repo_root)
        if rc_p != 0:
            return False, f"tag_push_failed:{mask_token(err_p)[:120]}"
    return True, sha


def check_post_merge_and_rollback(
    digest: Dict[str, Any],
    commit_sha: str = "",
    rollback_state_path: Optional[Path] = None,
    repo_root: Path = REPO_ROOT,
    run_revert: bool = False,
    notify_fn: Optional[Callable[[str, str], Any]] = None,
) -> Dict[str, Any]:
    """
    Tracks post-merge smoke/core8 health. Triggers automatic git revert ([skip ci])
    when crashCount > 0 OR 2 consecutive post-merge checks fail.
    """
    rpath = rollback_state_path or ROLLBACK_STATE_FILE
    rstate = safe_read_json(rpath, default={"consecutivePostMergeFailures": 0, "lastCheckedSha": "", "lastRevertedSha": ""})
    if not isinstance(rstate, dict):
        rstate = {"consecutivePostMergeFailures": 0, "lastCheckedSha": "", "lastRevertedSha": ""}

    crashes = int(digest.get("crashCount") or 0)
    overall_ok = str(digest.get("overallStatus") or "").upper() == "OK" and crashes == 0
    reason = ""
    if crashes > 0:
        reason = f"crashCount={crashes}"
        rstate["consecutivePostMergeFailures"] = int(rstate.get("consecutivePostMergeFailures") or 0) + 1
    elif not overall_ok:
        reason = f"overallStatus={digest.get('overallStatus') or 'UNKNOWN'}"
        rstate["consecutivePostMergeFailures"] = int(rstate.get("consecutivePostMergeFailures") or 0) + 1
    else:
        rstate["consecutivePostMergeFailures"] = 0

    rstate["lastCheckedSha"] = (commit_sha or os.environ.get("GITHUB_SHA", ""))[:12]
    rstate["updatedUtc"] = _now_iso()
    should_revert = crashes > 0 or int(rstate["consecutivePostMergeFailures"]) >= 2

    reverted = False
    revert_detail = "not_needed"
    if should_revert:
        target_sha = rstate["lastCheckedSha"]
        if run_revert and target_sha:
            rc, _, err = _run_git(["revert", "--no-edit", target_sha], repo_root)
            if rc == 0:
                _run_git(["commit", "--amend", "-m", f"revert: auto-rollback {target_sha} ({reason}) [skip ci]"], repo_root)
                reverted = True
                rstate["lastRevertedSha"] = target_sha
                rstate["consecutivePostMergeFailures"] = 0
                revert_detail = f"reverted:{target_sha}"
            else:
                revert_detail = f"revert_failed:{mask_token(err)[:120]}"
        else:
            revert_detail = f"revert_recommended:{target_sha or 'HEAD'}"

        set_remote_pause(True, f"post_merge_failure:{reason}:{target_sha or 'HEAD'}", updated_by="auto_rollback")
        notifier = notify_fn or (lambda ev, msg: send_event_alert(ev, msg))
        try:
            notifier(
                "error",
                f"🔄 التراجع التلقائي والإيقاف المؤقت (Auto-Rollback): {'تم التراجع عن' if reverted else 'توصية بالتراجع عن'} الالتزام {target_sha or 'HEAD'} | السبب: {reason} | تم ضبط paused=true | الحالة: {revert_detail}",
            )
        except Exception:
            pass

    safe_write_json(rpath, rstate)
    return {
        "healthy": overall_ok,
        "shouldRevert": should_revert,
        "reverted": reverted,
        "reason": reason or "ok",
        "consecutiveFailures": int(rstate["consecutivePostMergeFailures"]),
        "detail": revert_detail,
    }


def manual_rollback_to_lkg(repo_root: Path = REPO_ROOT, tag_name: str = LKG_TAG) -> Tuple[bool, str]:
    rc_tag, target_sha, _ = _run_git(["rev-list", "-n", "1", tag_name], repo_root)
    if rc_tag != 0 or not target_sha:
        return False, f"⚠️ لا يوجد وسم {tag_name} مسجل بعد في هذا المستودع. سيتم إنشاؤه تلقائياً بعد أول جولة فحص ناجحة بالكامل."
    rc_head, head_sha, _ = _run_git(["rev-parse", "HEAD"], repo_root)
    if rc_head == 0 and head_sha.strip() == target_sha.strip():
        return True, f"✅ المستودع يقف بالفعل على آخر نسخة موثّقة {tag_name} ({target_sha[:10]})."
    rc_rev, _, err = _run_git(["revert", "--no-edit", f"{target_sha}..HEAD"], repo_root)
    if rc_rev != 0:
        _run_git(["revert", "--abort"], repo_root)
        return False, f"⚠️ تعذر التراجع التلقائي إلى {tag_name} ({target_sha[:10]}): {mask_token(err)[:140]}"
    _run_git(["commit", "--amend", "-m", f"revert: manual /rollback to {tag_name} ({target_sha[:10]}) [skip ci]"], repo_root)
    return True, f"✅ تم التراجع يدوياً إلى وسم {tag_name} ({target_sha[:10]}) مع [skip ci]."


def main() -> int:
    action = os.environ.get("STATE_GUARD_ACTION", "rotate").strip().lower()
    if action == "rotate":
        r = archive_old_logs(STATE_DIR / "learning_log.jsonl")
        print(f"STATE_ROTATE_DONE: kept={r['kept']} archived={r['archived']}")
        return 0
    if action == "update_lkg":
        ok, info = update_lkg_tag(push=os.environ.get("PUSH_LKG_TAG", "").strip() == "1")
        print(f"LKG_TAG_UPDATE: ok={ok} info={info}")
        return 0 if ok else 1
    if action == "post_merge_check":
        digest = safe_read_json(STATE_DIR / "digest.json", default=None)
        if not isinstance(digest, dict):
            digest = safe_read_json(STATE_DIR / "latest_digest.json", default={})
        res = check_post_merge_and_rollback(
            digest=digest if isinstance(digest, dict) else {},
            commit_sha=os.environ.get("GITHUB_SHA", ""),
            run_revert=os.environ.get("AUTO_ROLLBACK_APPLY", "").strip() == "1",
        )
        print(f"POST_MERGE_CHECK: {json.dumps(res, ensure_ascii=False)}")
        return 0
    print(f"STATE_GUARD_UNKNOWN_ACTION: {action}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
