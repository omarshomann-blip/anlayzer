#!/usr/bin/env python3
"""
Three independent judges computing a single deterministic Fitness Score (0..1000)
for ChessLab v5.0 (scriptRev = 532).
- Judge 1 (Integrity & Invariants): MANDATORY veto gate.
- Judge 2 (Chess Quality): computed primarily from isolated realGamesMetrics (not skewed by edge cases).
- Judge 3 (Efficiency & Safety): Fixed node budget, determinism, timing, size, PROTECTED_PATHS.txt veto.
"""
from __future__ import annotations

import fnmatch
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from audit_checks import run_24_audit_checks, verify_anchor_sha

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = REPO_ROOT / "lab" / "config" / "lab_config.json"
PROTECTED_FILE = REPO_ROOT / "lab" / "config" / "PROTECTED_PATHS.txt"


def _load_json(path_str: str) -> Optional[Dict[str, Any]]:
    if not path_str:
        return None
    p = Path(path_str)
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def load_protected_patterns(path: Path = PROTECTED_FILE) -> List[str]:
    if not path.is_file():
        return []
    return [ln.strip() for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.strip().startswith("#")]


def find_protected_violations(changed_files: List[str], patterns: Optional[List[str]] = None) -> List[str]:
    pats = patterns if patterns is not None else load_protected_patterns()
    violations: List[str] = []
    for raw in changed_files:
        norm = raw.strip().replace("\\", "/").lstrip("./")
        if not norm:
            continue
        for pat in pats:
            pnorm = pat.replace("\\", "/").lstrip("./")
            if pnorm.endswith("/**"):
                prefix = pnorm[:-3].rstrip("/")
                if norm == prefix or norm.startswith(prefix + "/"):
                    violations.append(norm)
                    break
            elif norm == pnorm or fnmatch.fnmatch(norm, pnorm):
                violations.append(norm)
                break
    return sorted(set(violations))


def judge_1_integrity(digest: Dict[str, Any], audit: Dict[str, Any], canary_passed: bool) -> Dict[str, Any]:
    reasons: List[str] = []
    if not audit["allPassed"]:
        failed = [c["id"] for c in audit["checks"] if not c["passed"]]
        reasons.append(f"audit_failed:{','.join(failed[:5])}")
    if not canary_passed:
        reasons.append("canary_failed")
    if not audit["anchorOk"]:
        reasons.append("anchor83_sha_mismatch")
    if not (audit.get("expectationFlags") or {}).get("allPassed"):
        reasons.append("expectation_flags_failed")
    if int(digest.get("crashCount") or 0) > 0:
        reasons.append("engine_crash_detected")
    passed = len(reasons) == 0
    return {
        "name": "القاضي 1 — الصدق والثوابت",
        "weight": 0.40,
        "maxScore": 400.0,
        "score": 400.0 if passed else 0.0,
        "passed": passed,
        "veto": not passed,
        "reasons": reasons or ["all_checks_and_canary_passed"],
    }


def judge_2_quality(
    digest: Dict[str, Any],
    holdout_summary: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    summary_m = digest.get("summaryMetrics") or {}
    real_m = ((digest.get("metricsBreakdown") or {}).get("realGamesMetrics") or {})
    use_real = int(real_m.get("count") or 0) > 0 and real_m.get("meanCaps") is not None
    m = real_m if use_real else summary_m
    metric_source = "realGamesMetrics" if use_real else "summaryMetrics"

    caps = max(0.0, min(100.0, float(m.get("meanCaps") or 0.0)))
    acpl = max(0.0, float(m.get("meanAcpl") or 0.0))
    crit = max(0.0, min(100.0, float(m.get("criticalAccuracy") if m.get("criticalAccuracy") is not None else summary_m.get("criticalAccuracy") or 0.0)))
    horizon_ratio = max(0.0, min(1.0, float(m.get("horizonProtectedRatio") if m.get("horizonProtectedRatio") is not None else summary_m.get("horizonProtectedRatio") or 0.0)))
    loc_ok = bool(summary_m.get("arabicLocalizationComplete", True))
    allowed_mate_err = int(digest.get("allowedMateDowngrades") or 0)

    caps_pts = (caps / 100.0) * 140.0
    acpl_pts = max(0.0, 90.0 - min(90.0, acpl * 0.9))
    crit_pts = (crit / 100.0) * 70.0
    horizon_pts = max(0.0, 40.0 - horizon_ratio * 250.0)
    mate_pts = 30.0 if allowed_mate_err == 0 else 0.0
    loc_pts = 30.0 if loc_ok else 10.0

    # Holdout contributes gentle calibration if supplied (never exposing individual holdout games)
    holdout_adj = 0.0
    if isinstance(holdout_summary, dict) and isinstance(holdout_summary.get("scoreDelta"), (int, float)):
        holdout_adj = max(-20.0, min(20.0, float(holdout_summary["scoreDelta"])))

    raw = max(0.0, min(400.0, caps_pts + acpl_pts + crit_pts + horizon_pts + mate_pts + loc_pts + holdout_adj))
    return {
        "name": "القاضي 2 — الجودة الشطرنجية",
        "weight": 0.40,
        "maxScore": 400.0,
        "score": round(raw, 2),
        "passed": allowed_mate_err == 0,
        "veto": False,
        "details": {
            "metricSource": metric_source,
            "meanCaps": caps,
            "meanAcpl": acpl,
            "criticalAccuracy": crit,
            "horizonProtectedRatio": horizon_ratio,
            "allowedMateDowngrades": allowed_mate_err,
            "arabicLocalizationComplete": loc_ok,
        },
    }


def judge_3_efficiency_safety(
    digest: Dict[str, Any],
    changed_files: List[str],
    config: Dict[str, Any],
) -> Dict[str, Any]:
    reasons: List[str] = []
    violations = find_protected_violations(changed_files)
    if violations:
        reasons.append(f"protected_path_violation:{','.join(violations[:5])}")

    pack_cfg = config.get("packaging") or {}
    max_digest_bytes = int(pack_cfg.get("maxDigestBytes", 65536))
    digest_bytes = len(json.dumps(digest, ensure_ascii=False).encode("utf-8"))
    timing = digest.get("timing") or {}
    iso = digest.get("isolation") or {}

    pts = 200.0
    if digest_bytes > max_digest_bytes:
        pts -= 60.0
        reasons.append(f"digest_too_large:{digest_bytes}>{max_digest_bytes}")
    if timing.get("timingReconcileOk") is not True:
        pts -= 50.0
        reasons.append("timing_reconcile_failed")
    if iso.get("nodeMode") is not True or iso.get("noCloudEval") is not True or iso.get("noTablebase") is not True:
        pts -= 80.0
        reasons.append("isolation_violation")
    if int(digest.get("bundleFileCount") or 0) > int(pack_cfg.get("maxBundleFiles", 10)):
        pts -= 40.0
        reasons.append("bundle_file_cap_exceeded")

    veto = bool(violations)
    score = 0.0 if veto else max(0.0, min(200.0, round(pts, 2)))
    return {
        "name": "القاضي 3 — الكفاءة والأمان",
        "weight": 0.20,
        "maxScore": 200.0,
        "score": score,
        "passed": (not veto) and score >= 120.0,
        "veto": veto,
        "protectedViolations": violations,
        "digestBytes": digest_bytes,
        "reasons": reasons or ["efficiency_and_safety_ok"],
    }


def check_subset_regression_guard(
    champion_digest: Optional[Dict[str, Any]],
    challenger_digest: Dict[str, Any],
    caps_margin: float = 0.5,
    acpl_margin: float = 2.0,
) -> List[str]:
    """
    Prevents accepting a challenger that improves one case while regressing in
    realGamesMetrics OR edgeCasesMetrics beyond the safety margin.
    """
    if not isinstance(champion_digest, dict):
        return []
    ch_b = champion_digest.get("metricsBreakdown") or {}
    nw_b = challenger_digest.get("metricsBreakdown") or {}
    reasons: List[str] = []
    for subset_key, label in (("realGamesMetrics", "real_games"), ("edgeCasesMetrics", "edge_cases")):
        c_m = ch_b.get(subset_key) or {}
        n_m = nw_b.get(subset_key) or {}
        if c_m.get("meanCaps") is not None and n_m.get("meanCaps") is not None:
            if float(n_m["meanCaps"]) < float(c_m["meanCaps"]) - caps_margin:
                reasons.append(f"{label}_caps_regression:{n_m['meanCaps']}<{c_m['meanCaps']}-{caps_margin}")
        if c_m.get("meanAcpl") is not None and n_m.get("meanAcpl") is not None:
            if float(n_m["meanAcpl"]) > float(c_m["meanAcpl"]) + acpl_margin:
                reasons.append(f"{label}_acpl_regression:{n_m['meanAcpl']}>{c_m['meanAcpl']}+{acpl_margin}")
    return reasons


def evaluate_judges(
    digest: Dict[str, Any],
    changed_files: Optional[List[str]] = None,
    canary_passed: bool = True,
    holdout_summary: Optional[Dict[str, Any]] = None,
    champion_digest: Optional[Dict[str, Any]] = None,
    root: Path = REPO_ROOT,
) -> Dict[str, Any]:
    cfg = _load_json(str(root / "lab" / "config" / "lab_config.json")) or {}
    audit = run_24_audit_checks(digest, cfg, root=root)
    j1 = judge_1_integrity(digest, audit, canary_passed)
    j2 = judge_2_quality(digest, holdout_summary)
    j3 = judge_3_efficiency_safety(digest, list(changed_files or []), cfg)
    subset_regs = check_subset_regression_guard(champion_digest, digest)

    veto = bool(j1["veto"] or j3["veto"] or subset_regs)
    fitness = 0.0 if veto else round(j1["score"] + j2["score"] + j3["score"], 2)
    anchor_ok, anchor_sha, _ = verify_anchor_sha(root)

    return {
        "schemaVersion": "5.0",
        "scriptRev": 532,
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "verdict": "PASS" if not veto else "REJECT",
        "veto": veto,
        "subsetRegressions": subset_regs,
        "fitnessScore": fitness,
        "maxFitness": 1000.0,
        "anchorOk": anchor_ok,
        "anchorSha256": anchor_sha,
        "auditPassed": audit["passedCount"],
        "auditTotal": audit["totalCount"],
        "judges": {
            "judge1": j1,
            "judge2": j2,
            "judge3": j3,
        },
    }


def main() -> int:
    digest_path = os.environ.get("JUDGES_DIGEST_PATH", str(REPO_ROOT / "lab" / "state" / "latest_digest.json"))
    out_path = os.environ.get("JUDGES_OUTPUT_PATH", "").strip()
    diff_raw = os.environ.get("JUDGES_CHANGED_FILES", "").strip()
    holdout_sum_path = os.environ.get("JUDGES_HOLDOUT_SUMMARY", "").strip()
    champ_digest_path = os.environ.get("JUDGES_CHAMPION_DIGEST_PATH", "").strip()
    canary_ok = os.environ.get("JUDGES_CANARY_PASSED", "true").strip().lower() != "false"

    digest = _load_json(digest_path)
    if not digest:
        print(f"JUDGES_ERROR: missing or invalid digest at {digest_path}")
        return 1
    changed = [x.strip() for x in diff_raw.replace(",", "\n").splitlines() if x.strip()]
    report = evaluate_judges(
        digest=digest,
        changed_files=changed,
        canary_passed=canary_ok,
        holdout_summary=_load_json(holdout_sum_path),
        champion_digest=_load_json(champ_digest_path),
    )
    if out_path:
        op = Path(out_path)
        op.parent.mkdir(parents=True, exist_ok=True)
        op.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"JUDGES_SUMMARY: verdict={report['verdict']} fitness={report['fitnessScore']}/1000 "
        f"J1={report['judges']['judge1']['score']} J2={report['judges']['judge2']['score']} J3={report['judges']['judge3']['score']}"
    )
    return 0 if report["verdict"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
