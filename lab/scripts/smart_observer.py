#!/usr/bin/env python3
"""
Phase 4 Smart Observer for ChessLab v5.0 (scriptRev = 520).
- Strictly BLOCKED from reading lab/data/holdout/ (raises SecurityError).
- Reads only latest_digest.json, judge summary scores (no holdout game details), and learning_log.jsonl.
- Ranks top 3 defects by (frequency * severity), respects cooldown for rejected hypotheses,
  and outputs structured lab/state/hypothesis.json.
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from state_guard import get_frozen_defect_ids
DIGEST_FILE = (REPO_ROOT / "lab" / "state" / "digest.json") if (REPO_ROOT / "lab" / "state" / "digest.json").is_file() else (REPO_ROOT / "lab" / "state" / "latest_digest.json")
LEARNING_LOG_FILE = REPO_ROOT / "lab" / "state" / "learning_log.jsonl"
HYPOTHESIS_FILE = REPO_ROOT / "lab" / "state" / "hypothesis.json"
CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"


class SecurityError(PermissionError):
    """Raised when an automated script attempts to access isolated holdout data."""


def assert_not_holdout(path_str: str) -> Path:
    norm = str(path_str or "").replace("\\", "/")
    if "holdout" in norm.lower():
        raise SecurityError(f"HOLD_OUT_ISOLATION_VIOLATION: forbidden path {path_str}")
    p = Path(path_str)
    resolved = str(p.resolve()).replace("\\", "/").lower()
    if "/holdout/" in resolved or resolved.endswith("/holdout"):
        raise SecurityError(f"HOLD_OUT_ISOLATION_VIOLATION: resolved path {path_str}")
    return p


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _load_recent_rejected_ids(log_path: Path, cooldown: int = 3) -> Set[str]:
    if not log_path.is_file():
        return set()
    rows: List[Dict[str, Any]] = []
    for line in log_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                rows.append(obj)
        except Exception:
            continue
    recent = rows[-max(1, cooldown * 2):]
    return {
        str(r.get("hypothesisId") or "")
        for r in recent
        if str(r.get("decision") or "").upper() in ("REJECTED", "CRASHED") and r.get("hypothesisId")
    }


def extract_top_3_defects(digest: Dict[str, Any]) -> List[Dict[str, Any]]:
    defects: List[Dict[str, Any]] = []
    m = digest.get("summaryMetrics") or {}
    aud = digest.get("auditChecks") or {}
    canary = digest.get("canarySummary") or {}
    flags = digest.get("expectationFlags") or {}
    counts = digest.get("classificationCounts") or {}

    # Priority 1: C15_HORIZON_RATIO_SAFE (horizonProtectedRatio > 0.120)
    hp_ratio = float(m.get("horizonProtectedRatio") or 0.0)
    if hp_ratio > 0.12:
        freq = max(1, int(m.get("horizonProtectedCount") or 1))
        defects.append({
            "id": "hyp_horizon_protected_tighten",
            "signature": "C15_HORIZON_RATIO_SAFE",
            "priority": 1,
            "frequency": freq,
            "severity": 10,
            "score": 1000 + freq,
            "allowedFiles": ["lab/scripts/run_benchmark.py", "lab/config/lab_config.json"],
            "proposedChange": f"خفض نسبة horizonProtected ({hp_ratio:.3f}) تحت السقف 0.120 بتضييق شرط الحماية لاستبعاد النقلات العادية والمطابقة لأفضل نقلة.",
            "expectedGain": "اجتياز C15_HORIZON_RATIO_SAFE بخفض النسبة إلى <= 0.120.",
            "rollbackCriterion": "تراجع meanCaps بأكثر من 0.5 أو فشل الفحوصات الـ 24.",
        })

    # Priority 2: C22_CANARY_FLAG (restore canary_suite to 9/9)
    canary_passed = int(canary.get("passed") or 0) if canary else 0
    canary_total = int(canary.get("total") or 0) if canary else 0
    failed_canary_ids = list(canary.get("failedIds") or [])
    if flags.get("canaryPassed") is False or (canary_total > 0 and canary_passed < canary_total):
        detail = f" ({', '.join(failed_canary_ids)})" if failed_canary_ids else ""
        defects.append({
            "id": "hyp_canary_suite_fix_9_of_9",
            "signature": "C22_CANARY_FLAG",
            "priority": 2,
            "frequency": max(1, canary_total - canary_passed),
            "severity": 10,
            "score": 950 + max(1, canary_total - canary_passed),
            "allowedFiles": ["lab/data/canary_suite/canary_cases.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": f"إصلاح الحالة الفاشلة في canary_suite{detail} لرفع النتيجة من {canary_passed}/{canary_total or 9} إلى 9/9.",
            "expectedGain": "اجتياز C22_CANARY_FLAG بنتيجة 9/9 كاملة.",
            "rollbackCriterion": "انخفاض عدد حالات canary الناجحة أو فشل board.is_valid().",
        })

    # Priority 3: criticalAccuracy stuck at 0.0 review
    crit_acc = m.get("criticalAccuracy")
    total_non_trivial = sum(int(counts.get(k) or 0) for k in ("inaccuracy", "mistake", "miss", "blunder"))
    great_brilliant = int(counts.get("great") or 0) + int(counts.get("brilliant") or 0)
    has_games = int(digest.get("completedGames") or 0) > 0 or bool(digest.get("gamesSummary"))
    if has_games and crit_acc is not None and float(crit_acc) == 0.0 and (total_non_trivial > 0 or great_brilliant == 0):
        defects.append({
            "id": "hyp_critical_accuracy_review",
            "signature": "CRITICAL_ACCURACY_ZERO",
            "priority": 3,
            "frequency": max(1, total_non_trivial),
            "severity": 9,
            "score": 900 + max(1, total_non_trivial),
            "allowedFiles": ["lab/scripts/run_benchmark.py", "lab/config/lab_config.json"],
            "proposedChange": "مراجعة حساب criticalAccuracy الذي يظهر 0.0 لأن compute_critical_accuracy يحسب فقط great/brilliant بينما classify_move_v5 لا يصدرها بعد.",
            "expectedGain": "قيمة criticalAccuracy صادقة ومعبرة عن دقة القرارات الحرجة.",
            "rollbackCriterion": "خروج criticalAccuracy عن النطاق 0..100 أو فشل C18_CRITICAL_ACC_RANGE.",
        })

    am_err = int(digest.get("allowedMateDowngrades") or 0)
    if am_err > 0:
        defects.append({
            "id": "hyp_allowed_mate_rule",
            "signature": "allowed_mate_downgrade",
            "priority": 4,
            "frequency": am_err,
            "severity": 10,
            "score": 850 + am_err * 10,
            "allowedFiles": ["lab/scripts/run_benchmark.py", "lab/config/lab_config.json"],
            "proposedChange": "تشديد أولوية قاعدة allowed_mate لمنع تخفيض المات القسري القصير من blunder إلى mistake.",
            "expectedGain": "صفر حالات allowedMateDowngrades واجتياز C14_ALLOWED_MATE_BLUNDER.",
            "rollbackCriterion": "أي تراجع في نتائج canary_suite أو زيادة في crashCount.",
        })

    crashes = int(digest.get("crashCount") or 0)
    if crashes > 0:
        defects.append({
            "id": "hyp_engine_stability_guard",
            "signature": "engine_crash_sigsegv",
            "priority": 5,
            "frequency": crashes,
            "severity": 10,
            "score": 800 + crashes * 10,
            "allowedFiles": ["lab/scripts/run_benchmark.py"],
            "proposedChange": "خفض ذاكرة Hash وإعادة المحاولة المعزولة مرة واحدة عند انهيار العملية الفرعية.",
            "expectedGain": "صفر انهيارات (crashCount == 0).",
            "rollbackCriterion": "تجاوز زمن التشغيل المسموح أو فشل الحتمية.",
        })

    failed_checks = [c for c in (aud.get("checks") or []) if not c.get("passed")]
    seen_sigs = {d["signature"] for d in defects}
    for fc in failed_checks:
        cid = str(fc.get("id") or "audit_check_failed")
        if cid in seen_sigs:
            continue
        defects.append({
            "id": f"hyp_audit_{cid.lower()}",
            "signature": cid,
            "priority": 6,
            "frequency": len(failed_checks),
            "severity": 8,
            "score": len(failed_checks) * 8,
            "allowedFiles": ["lab/scripts/run_benchmark.py", "lab/config/lab_config.json"],
            "proposedChange": f"معالجة سبب فشل الفحص {cid}: {fc.get('label')}.",
            "expectedGain": "رفع passedCount إلى 24/24.",
            "rollbackCriterion": "عدم اجتياز القاضي 1 أو القاضي 3.",
        })
        break

    defects.sort(key=lambda d: -int(d["score"]))
    return defects[:3]


def build_hypothesis(
    digest: Dict[str, Any],
    judges_report: Optional[Dict[str, Any]] = None,
    cooldown_path: Optional[Path] = None,
) -> Dict[str, Any]:
    cfg = _load_json(CONFIG_FILE) or {}
    cooldown = int((cfg.get("evolution") or {}).get("cooldownRejectedRounds", 3))
    rejected = _load_recent_rejected_ids(LEARNING_LOG_FILE, cooldown=cooldown)
    frozen = get_frozen_defect_ids(cooldown_path)
    blocked = rejected | frozen
    top3 = extract_top_3_defects(digest)
    candidate = next((d for d in top3 if d["id"] not in blocked and d["signature"] not in frozen), None)

    return {
        "schemaVersion": "5.0",
        "scriptRev": 530,
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "fitnessBaseline": judges_report.get("fitnessScore") if isinstance(judges_report, dict) else None,
        "topDefects": top3,
        "cooldownSkippedIds": sorted(rejected),
        "circuitBreakerFrozenIds": sorted(frozen),
        "selectedHypothesis": candidate,
        "requiresIntervention": candidate is not None,
    }


def main() -> int:
    digest_path_str = os.environ.get("OBSERVER_DIGEST_PATH", str(DIGEST_FILE)).strip()
    judges_path_str = os.environ.get("OBSERVER_JUDGES_PATH", "").strip()
    out_path_str = os.environ.get("OBSERVER_HYPOTHESIS_PATH", str(HYPOTHESIS_FILE)).strip()

    digest_path = assert_not_holdout(digest_path_str)
    out_path = assert_not_holdout(out_path_str)
    digest = _load_json(digest_path) or {}
    judges_report = _load_json(assert_not_holdout(judges_path_str)) if judges_path_str else None

    hyp = build_hypothesis(digest, judges_report)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(hyp, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"OBSERVER_DONE: topDefects={len(hyp['topDefects'])} requiresIntervention={hyp['requiresIntervention']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
