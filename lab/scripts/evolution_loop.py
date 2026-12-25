#!/usr/bin/env python3
"""
Phase 5 Champion vs Challenger Evolution Loop Orchestrator for ChessLab v5.0 (scriptRev = 520).
Implements the strict 8-step decision gate with noiseMargin, veto protection,
explicit skip reason reporting (never silent evolve=skipped), learning_log.jsonl recording,
latest_cvc.json, and status_manifest.json updates.
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from audit_checks import verify_anchor_sha
from judges import check_subset_regression_guard
from manifest_builder import build_status_manifest
from state_guard import archive_old_logs, can_auto_merge, record_auto_merge, record_defect_attempt, safe_write_json
from telegram_notify import send_event_alert

CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"
LOCK_FILE = REPO_ROOT / "lab" / "state" / "lock_state.json"
REMOTE_CONTROL_FILE = REPO_ROOT / "lab" / "state" / "remote_control.json"
LATEST_CVC_FILE = REPO_ROOT / "lab" / "state" / "latest_cvc.json"
LEARNING_LOG_FILE = REPO_ROOT / "lab" / "state" / "learning_log.jsonl"


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def evaluate_gate(
    champion_judges: Dict[str, Any],
    challenger_judges: Dict[str, Any],
    champion_digest: Optional[Dict[str, Any]] = None,
    challenger_digest: Optional[Dict[str, Any]] = None,
    noise_margin: float = 12.0,
) -> Dict[str, Any]:
    reasons: List[str] = []
    j1_ok = bool((challenger_judges.get("judges") or {}).get("judge1", {}).get("passed"))
    j3_ok = not bool((challenger_judges.get("judges") or {}).get("judge3", {}).get("veto")) and bool(
        (challenger_judges.get("judges") or {}).get("judge3", {}).get("passed")
    )
    if not j1_ok:
        reasons.append("judge1_integrity_failed")
    if not j3_ok:
        reasons.append("judge3_efficiency_or_protection_failed")

    c_fit = float(champion_judges.get("fitnessScore") or 0.0)
    n_fit = float(challenger_judges.get("fitnessScore") or 0.0)
    delta = round(n_fit - c_fit, 2)
    if n_fit < c_fit + noise_margin:
        reasons.append(f"fitness_below_noise_margin:{delta:+.2f}<{noise_margin}")

    if isinstance(champion_digest, dict) and isinstance(challenger_digest, dict):
        if int(challenger_digest.get("crashCount") or 0) > int(champion_digest.get("crashCount") or 0):
            reasons.append("crash_count_regression")
        if int(challenger_digest.get("allowedMateDowngrades") or 0) > int(champion_digest.get("allowedMateDowngrades") or 0):
            reasons.append("allowed_mate_regression")
        if str(challenger_digest.get("schemaVersion")) != "5.0":
            reasons.append("schema_version_mismatch")
        ch_can = (challenger_digest.get("canarySummary") or {}).get("passed")
        cl_can = (champion_digest.get("canarySummary") or {}).get("passed")
        if ch_can is not None and cl_can is not None and int(cl_can) < int(ch_can):
            reasons.append("canary_regression")
        if (challenger_digest.get("expectationFlags") or {}).get("canaryPassed") is False:
            reasons.append("canary_failed")
        reasons.extend(check_subset_regression_guard(champion_digest, challenger_digest))

    accepted = len(reasons) == 0
    return {
        "accepted": accepted,
        "decision": "ACCEPTED" if accepted else "REJECTED",
        "championFitness": c_fit,
        "challengerFitness": n_fit,
        "delta": delta,
        "noiseMargin": noise_margin,
        "failedGate": None if accepted else reasons[0],
        "reasons": reasons or ["all_four_gates_passed"],
    }


def _next_round_number() -> int:
    if not LEARNING_LOG_FILE.is_file():
        return 1
    max_r = 0
    for line in LEARNING_LOG_FILE.read_text(encoding="utf-8").splitlines():
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                max_r = max(max_r, int(obj.get("round") or 0))
        except Exception:
            continue
    return max_r + 1


def main() -> int:
    enabled = os.environ.get("AUTO_LOOP_ENABLED", "").strip().lower() == "true"
    if not enabled:
        reason = "AUTO_LOOP_ENABLED != 'true' (فعّل المتغير من إعدادات GitHub Actions أو أرسل /continuous)"
        print(f"AUTO_LOOP_DISABLED: {reason}")
        build_status_manifest(extra_note=f"توقف التطوير التلقائي: {reason}")
        return 0

    remote = _load_json(REMOTE_CONTROL_FILE) or {}
    if remote.get("paused") is True:
        reason = "تم الإيقاف المؤقت من تليجرام (/pause)"
        print(f"REMOTE_PAUSED: {reason}")
        build_status_manifest(extra_note=reason)
        return 0

    lock = _load_json(LOCK_FILE) or {}
    if lock.get("emergencyStop") is True:
        reason = "توقف طوارئ مفعل في lab/state/lock_state.json"
        print(f"EMERGENCY_STOP_ACTIVE: {reason}")
        build_status_manifest(extra_note=reason)
        return 0

    anchor_ok, anchor_sha, _ = verify_anchor_sha(REPO_ROOT)
    if not anchor_ok:
        print("ANCHOR83_MISMATCH: aborting evolution loop.")
        send_event_alert("error", "توقفت جولة التطور الذاتي بسبب عدم تطابق بصمة Anchor 83.", error_line="ANCHOR83_MISMATCH")
        build_status_manifest(extra_note="فشل مطابقة بصمة Anchor 83 SHA-256")
        return 1

    cfg = _load_json(CONFIG_FILE) or {}
    noise_margin = float(os.environ.get("NOISE_MARGIN") or (cfg.get("evolution") or {}).get("noiseMargin", 12.0))
    merge_mode = os.environ.get("AUTO_MERGE_MODE", "pr").strip().lower()
    hyp_id = os.environ.get("HYPOTHESIS_ID", "manual_round").strip()
    branch = os.environ.get("CHALLENGER_BRANCH", "challenger/manual").strip()

    champ_j_path = os.environ.get("CHAMPION_JUDGES_PATH", "").strip()
    chall_j_path = os.environ.get("CHALLENGER_JUDGES_PATH", "").strip()
    champ_j = _load_json(Path(champ_j_path)) if champ_j_path else None
    chall_j = _load_json(Path(chall_j_path)) if chall_j_path else None
    champ_d = _load_json(Path(os.environ.get("CHAMPION_DIGEST_PATH", ""))) if os.environ.get("CHAMPION_DIGEST_PATH", "").strip() else None
    chall_d = _load_json(Path(os.environ.get("CHALLENGER_DIGEST_PATH", ""))) if os.environ.get("CHALLENGER_DIGEST_PATH", "").strip() else None

    if not champ_j or not chall_j:
        missing = []
        if not champ_j:
            missing.append("تقرير قضاة البطل (champion)")
        if not chall_j:
            missing.append("تقرير قضاة المنافس (challenger)")
        reason = f"تخطي المقارنة لعدم اكتمال: {', '.join(missing)}"
        print(f"CVC_SKIP: {reason}")
        build_status_manifest(extra_note=reason)
        return 0

    res = evaluate_gate(champ_j, chall_j, champ_d, chall_d, noise_margin=noise_margin)
    round_num = _next_round_number()
    final_status = "REJECTED"
    if res["accepted"]:
        if merge_mode == "auto_merge":
            merge_ok, _, merge_reason = can_auto_merge()
            if merge_ok:
                final_status = "MERGED"
                record_auto_merge(os.environ.get("GITHUB_SHA", branch), f"round {round_num} {hyp_id}")
            else:
                final_status = "PR_OPENED"
                res["reasons"].append(merge_reason)
        else:
            final_status = "PR_OPENED"

    record = {
        "schemaVersion": "5.0",
        "scriptRev": 530,
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "round": round_num,
        "kind": "champion_vs_challenger",
        "hypothesisId": hyp_id,
        "challengerBranch": branch,
        "mergeMode": merge_mode,
        "decision": final_status,
        "accepted": res["accepted"],
        "championFitness": res["championFitness"],
        "challengerFitness": res["challengerFitness"],
        "delta": res["delta"],
        "noiseMargin": noise_margin,
        "failedGate": res["failedGate"],
        "reasons": res["reasons"],
        "anchorSha256": anchor_sha,
    }
    LATEST_CVC_FILE.parent.mkdir(parents=True, exist_ok=True)
    safe_write_json(LATEST_CVC_FILE, record)
    with LEARNING_LOG_FILE.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    archive_old_logs(LEARNING_LOG_FILE)
    record_defect_attempt(
        defect_id=hyp_id,
        improved=bool(res["accepted"]),
        reason=str(res["failedGate"] or "accepted"),
    )

    build_status_manifest(extra_note=f"الجولة {round_num}: {final_status} (فارق {res['delta']:+.2f})")
    if final_status == "PR_OPENED":
        send_event_alert("pr_opened", f"الجولة {round_num} فتحت PR للفرع {branch} | الفارق: {res['delta']:+.2f}")
    elif final_status == "MERGED":
        send_event_alert("pr_merged", f"الجولة {round_num} اعتُمدت ودمجت من {branch} | الفارق: {res['delta']:+.2f}")
    else:
        send_event_alert("round_finished", f"الجولة {round_num}: {final_status} | السبب: {res['failedGate'] or '-'} | الفارق: {res['delta']:+.2f}")
    print(f"CVC_DONE: round={round_num} decision={final_status} delta={res['delta']:+.2f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
