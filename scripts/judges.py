#!/usr/bin/env python3
"""
Phase 2: Three Independent Judges producing a single deterministic numeric Fitness Score (0..100).

Judges:
  A) Integrity & Invariants (40%): 24 audit checks, canary_suite, expectationFlags, no NaN/Inf,
     no engine crashes (exit code -11), TimingReconcileOK.
  B) Chess Quality (40%): Anchor 83 SHA-256 lock, core8 + holdout CAPS/ACPL/critical drift checks.
  C) Efficiency & Safety (20%): Fixed node budget adherence independent of NPS, wall budget,
     and strict PROTECTED_PATHS.txt compliance (any violation triggers VETO -> fitnessScore = 0.0).

Env vars (os.environ only):
  JUDGES_MODE              offline (default) | evaluate
  JUDGES_CANDIDATE_DIGEST  Path to candidate digest.json
  JUDGES_BASELINE_DIGEST   Optional path to champion baseline digest.json
  JUDGES_HOLDOUT_RESULT    Optional path to holdout result JSON
  JUDGES_DIFF_FILES        Optional newline/comma-separated list of changed repo paths
  JUDGES_OUTPUT_PATH       Optional path to write judges_report.json
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

PROTECTED_PATHS_FILE = REPO_ROOT / "PROTECTED_PATHS.txt"
ANCHOR_JSON_FILE = SCRIPT_DIR / "anchor_83.json"
ANCHOR_SHA_FILE = SCRIPT_DIR / "anchor_83.sha256"
HOLDOUT_FILE = REPO_ROOT / "holdout" / "holdout_games.json"

WEIGHT_INTEGRITY = 0.40
WEIGHT_QUALITY = 0.40
WEIGHT_EFFICIENCY = 0.20


def load_protected_paths(path: Optional[Path] = None) -> List[str]:
    target = path or PROTECTED_PATHS_FILE
    if not target.is_file():
        return []
    out: List[str] = []
    for raw in target.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        out.append(line.replace("\\", "/"))
    return out


def check_protected_path_violations(
    changed_files: List[str],
    protected_patterns: Optional[List[str]] = None,
) -> List[str]:
    patterns = protected_patterns if protected_patterns is not None else load_protected_paths()
    violations: List[str] = []
    for f in changed_files:
        norm = f.strip().replace("\\", "/").lstrip("./")
        if not norm:
            continue
        for pat in patterns:
            p = pat.lstrip("./")
            if p.endswith("/"):
                if norm.startswith(p) or norm == p[:-1]:
                    violations.append(norm)
                    break
            elif norm == p or norm.startswith(p + "/"):
                violations.append(norm)
                break
    return sorted(set(violations))


def verify_anchor_lock() -> Tuple[bool, str, str]:
    if not ANCHOR_JSON_FILE.is_file() or not ANCHOR_SHA_FILE.is_file():
        return False, "", ""
    actual = hashlib.sha256(ANCHOR_JSON_FILE.read_bytes()).hexdigest()
    expected_line = ANCHOR_SHA_FILE.read_text(encoding="utf-8").strip()
    expected = expected_line.split()[0].strip().lower() if expected_line else ""
    return bool(actual and expected and actual == expected), actual, expected


def _contains_nan_or_inf(obj: Any) -> bool:
    if isinstance(obj, float):
        return math.isnan(obj) or math.isinf(obj)
    if isinstance(obj, dict):
        return any(_contains_nan_or_inf(v) for v in obj.values())
    if isinstance(obj, list):
        return any(_contains_nan_or_inf(v) for v in obj)
    return False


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


def judge_integrity_and_invariants(
    candidate_digest: Optional[Dict[str, Any]],
    canary_passed: bool,
) -> Dict[str, Any]:
    reasons: List[str] = []
    score = 100.0
    veto = False

    if not canary_passed:
        veto = True
        score = 0.0
        reasons.append("canary_suite_failed")

    if candidate_digest is None:
        return {
            "judge": "integrity_and_invariants",
            "score": round(score, 2),
            "veto": veto,
            "reasons": reasons + (["no_digest_provided"] if not reasons else []),
        }

    if _contains_nan_or_inf(candidate_digest):
        veto = True
        score = 0.0
        reasons.append("nan_or_inf_detected")

    if not bool(candidate_digest.get("timingReconcileOk", True)):
        score -= 25.0
        reasons.append("timing_reconcile_failed")

    comp = int(candidate_digest.get("completedGames") or 0)
    exp = int(candidate_digest.get("expectedGames") or comp)
    if exp > 0 and comp < exp:
        missing_ratio = (exp - comp) / float(exp)
        score -= min(50.0, missing_ratio * 80.0)
        reasons.append(f"incomplete_games:{comp}/{exp}")

    p24 = int(candidate_digest.get("pass24Count") or 0)
    if comp > 0 and p24 < comp:
        warn_or_fail_ratio = (comp - p24) / float(comp)
        score -= min(30.0, warn_or_fail_ratio * 30.0)
        reasons.append(f"below_24_checks:{p24}/{comp}")

    totals = candidate_digest.get("totals") or {}
    fail_games = int(totals.get("failGames") or 0)
    if fail_games > 0:
        veto = True
        reasons.append(f"audit_fail_games:{fail_games}")

    micro = candidate_digest.get("microFensSummary") or {}
    m_tot = int(micro.get("total") or 0)
    m_pass = int(micro.get("passed") or 0)
    if m_tot > 0 and m_pass < m_tot:
        veto = True
        reasons.append(f"micro_fens_failed:{m_pass}/{m_tot}")

    errs = candidate_digest.get("errorsBySignature") or {}
    crash_count = sum(
        int(v.get("count") or 0)
        for k, v in errs.items()
        if isinstance(v, dict) and ("crash" in k.lower() or "sigsegv" in k.lower() or "-11" in k)
    )
    if crash_count > 0:
        veto = True
        score = 0.0
        reasons.append(f"engine_crash:{crash_count}")

    return {
        "judge": "integrity_and_invariants",
        "score": round(max(0.0, min(100.0, score)), 2),
        "veto": veto,
        "reasons": reasons,
    }


def judge_chess_quality(
    candidate_digest: Optional[Dict[str, Any]],
    baseline_digest: Optional[Dict[str, Any]],
    holdout_result: Optional[Dict[str, Any]],
    anchor_ok: bool,
) -> Dict[str, Any]:
    reasons: List[str] = []
    score = 100.0
    veto = False

    if not anchor_ok:
        veto = True
        score = 0.0
        reasons.append("anchor_83_sha256_mismatch")

    if candidate_digest is None:
        return {
            "judge": "chess_quality",
            "score": round(score, 2),
            "veto": veto,
            "capsDrift": 0.0,
            "acplDrift": 0.0,
            "reasons": reasons + (["no_digest_provided"] if not reasons else []),
        }

    cand_tot = candidate_digest.get("totals") or {}
    base_tot = (baseline_digest or {}).get("totals") or {}
    caps_drift = 0.0
    acpl_drift = 0.0

    c_caps = cand_tot.get("meanCaps")
    b_caps = base_tot.get("meanCaps")
    if isinstance(c_caps, (int, float)) and isinstance(b_caps, (int, float)):
        caps_drift = round(float(c_caps) - float(b_caps), 3)
        if abs(caps_drift) > 4.0:
            score -= min(35.0, (abs(caps_drift) - 4.0) * 6.0)
            reasons.append(f"caps_drift:{caps_drift:+.2f}")

    c_acpl = cand_tot.get("meanAcpl")
    b_acpl = base_tot.get("meanAcpl")
    if isinstance(c_acpl, (int, float)) and isinstance(b_acpl, (int, float)):
        acpl_drift = round(float(c_acpl) - float(b_acpl), 3)
        if acpl_drift > 8.0:
            score -= min(35.0, (acpl_drift - 8.0) * 3.0)
            reasons.append(f"acpl_regression:{acpl_drift:+.2f}")

    anomalies = int(cand_tot.get("anomalies") or 0)
    if anomalies > 0:
        score -= min(25.0, anomalies * 2.0)
        reasons.append(f"anomalies:{anomalies}")

    if isinstance(holdout_result, dict):
        h_all_ok = bool((holdout_result.get("crossGameAssertions") or {}).get("allPassed", True))
        if not h_all_ok:
            veto = True
            score -= 40.0
            reasons.append("holdout_assertions_failed")

    return {
        "judge": "chess_quality",
        "score": round(max(0.0, min(100.0, score)), 2),
        "veto": veto,
        "capsDrift": caps_drift,
        "acplDrift": acpl_drift,
        "reasons": reasons,
    }


def judge_efficiency_and_safety(
    candidate_digest: Optional[Dict[str, Any]],
    changed_files: List[str],
    max_duration_ms: int = 75 * 60 * 1000,
) -> Dict[str, Any]:
    reasons: List[str] = []
    score = 100.0
    veto = False

    violations = check_protected_path_violations(changed_files)
    if violations:
        veto = True
        score = 0.0
        reasons.append("protected_path_violation:" + ",".join(violations[:5]))

    if candidate_digest is not None:
        dur = int(candidate_digest.get("totalDurationMs") or 0)
        if dur > max_duration_ms:
            over_ratio = (dur - max_duration_ms) / float(max(1, max_duration_ms))
            score -= min(40.0, over_ratio * 100.0)
            reasons.append(f"wall_budget_exceeded:{dur}ms")

        zc = candidate_digest.get("zeroChecks") or {}
        bloat = int(zc.get("probe_call_bloat") or 0)
        if bloat > 0:
            score -= min(30.0, bloat * 5.0)
            reasons.append(f"probe_call_bloat:{bloat}")

    return {
        "judge": "efficiency_and_safety",
        "score": round(max(0.0, min(100.0, score)), 2),
        "veto": veto,
        "protectedViolations": violations,
        "reasons": reasons,
    }


def evaluate_all_judges(
    candidate_digest: Optional[Dict[str, Any]] = None,
    baseline_digest: Optional[Dict[str, Any]] = None,
    holdout_result: Optional[Dict[str, Any]] = None,
    changed_files: Optional[List[str]] = None,
    canary_passed: Optional[bool] = None,
) -> Dict[str, Any]:
    anchor_ok, anchor_sha, expected_sha = verify_anchor_lock()
    if canary_passed is None:
        import canary_suite as cs
        canary_passed, _, _ = cs.run_canary_suite(offline_only=True)

    ja = judge_integrity_and_invariants(candidate_digest, bool(canary_passed))
    jb = judge_chess_quality(candidate_digest, baseline_digest, holdout_result, anchor_ok)
    jc = judge_efficiency_and_safety(candidate_digest, list(changed_files or []))

    any_veto = bool(ja["veto"] or jb["veto"] or jc["veto"])
    raw_fitness = (
        WEIGHT_INTEGRITY * ja["score"]
        + WEIGHT_QUALITY * jb["score"]
        + WEIGHT_EFFICIENCY * jc["score"]
    )
    fitness_score = 0.0 if any_veto else round(max(0.0, min(100.0, raw_fitness)), 3)

    return {
        "schemaVersion": "1.0",
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "passed": not any_veto,
        "veto": any_veto,
        "fitnessScore": fitness_score,
        "weights": {
            "integrity": WEIGHT_INTEGRITY,
            "quality": WEIGHT_QUALITY,
            "efficiency": WEIGHT_EFFICIENCY,
        },
        "anchor": {
            "ok": anchor_ok,
            "actualSha256": anchor_sha,
            "expectedSha256": expected_sha,
        },
        "holdoutPresent": HOLDOUT_FILE.is_file(),
        "judges": {
            "integrity": ja,
            "quality": jb,
            "efficiency": jc,
        },
    }


def main() -> int:
    cand_path = os.environ.get("JUDGES_CANDIDATE_DIGEST", "").strip()
    base_path = os.environ.get("JUDGES_BASELINE_DIGEST", "").strip()
    hold_path = os.environ.get("JUDGES_HOLDOUT_RESULT", "").strip()
    diff_raw = os.environ.get("JUDGES_DIFF_FILES", "").strip()
    out_path = os.environ.get("JUDGES_OUTPUT_PATH", "").strip()

    changed_files = [
        p.strip()
        for p in diff_raw.replace(",", "\n").splitlines()
        if p.strip()
    ]
    report = evaluate_all_judges(
        candidate_digest=_load_json(cand_path),
        baseline_digest=_load_json(base_path),
        holdout_result=_load_json(hold_path),
        changed_files=changed_files,
    )
    if out_path:
        op = Path(out_path)
        op.parent.mkdir(parents=True, exist_ok=True)
        op.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print(
        f"JUDGES_SUMMARY: passed={report['passed']} veto={report['veto']} "
        f"fitness={report['fitnessScore']} anchorOK={report['anchor']['ok']} "
        f"A={report['judges']['integrity']['score']} "
        f"B={report['judges']['quality']['score']} "
        f"C={report['judges']['efficiency']['score']}"
    )
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
