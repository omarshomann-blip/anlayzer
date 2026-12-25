#!/usr/bin/env python3
"""
Phase 4 Smart Observer for ChessLab v5.0 (scriptRev = 531).
- Strictly BLOCKED from reading lab/data/holdout/ (raises SecurityError).
- Targets real analysis-quality defects (tuned_params_missing, cpLoss mate collapse,
  repeated keyMoves[].label, missing brilliant/miss signal, threefold repetition misclassified)
  instead of exhausted legacy targets (Canary 9/9, HP 0.0038).
- Attaches concrete targetParam & proposedDelta referencing active lab/state/tuned_params.json keys.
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
DEFAULT_EDGE_IDS = frozenset({"fools_mate_edge", "scholars_mate_trap", "threefold_repetition_draw"})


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


def _has_repeated_key_move_labels(games: List[Dict[str, Any]]) -> bool:
    labels: List[str] = []
    for g in games:
        if not isinstance(g, dict):
            continue
        for km in (g.get("keyMoves") or []):
            if isinstance(km, dict):
                lbl = str(km.get("label") or "").strip()
                if lbl:
                    labels.append(lbl)
    return len(labels) >= 3 and len(set(labels)) == 1


def extract_top_3_defects(digest: Dict[str, Any]) -> List[Dict[str, Any]]:
    defects: List[Dict[str, Any]] = []
    m = digest.get("summaryMetrics") or {}
    mb = digest.get("metricsBreakdown") or {}
    real_m = mb.get("realGamesMetrics") or {}
    aud = digest.get("auditChecks") or {}
    canary = digest.get("canarySummary") or {}
    flags = digest.get("expectationFlags") or {}
    counts = digest.get("classificationCounts") or {}
    games = list(digest.get("gamesSummary") or [])
    diag = digest.get("diagnostics") or {}
    tp_used = digest.get("tunedParamsUsed")

    # Priority 1: Missing tuned_params.json record in digest
    if not (isinstance(tp_used, dict) and tp_used.get("loadedFromFile") is True):
        defects.append({
            "id": "hyp_tuned_params_wire_digest",
            "signature": "TUNED_PARAMS_MISSING",
            "priority": 1,
            "frequency": 1,
            "severity": 10,
            "score": 1200,
            "targetParam": "cpLossCap",
            "proposedDelta": 0,
            "allowedFiles": ["lab/state/tuned_params.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": "إنشاء/تحميل lab/state/tuned_params.json وتسجيل القيم المستخدمة داخل digest.json (tunedParamsUsed).",
            "expectedGain": "إزالة خطأ tuned_params_missing واجتياز C27_TUNED_PARAMS_RECORDED.",
            "rollbackCriterion": "خروج أي معامل عن حدود min/max الصلبة.",
        })

    # Priority 2: Uncapped cpLoss / mate spike collapsing real-game CAPS or spiking ACPL
    real_games = [g for g in games if isinstance(g, dict) and not g.get("error") and g.get("id") not in DEFAULT_EDGE_IDS and int(g.get("plies") or 0) > 8]
    min_real_caps = min((float(g["caps"]) for g in real_games if g.get("caps") is not None), default=100.0)
    real_acpl = float(real_m.get("meanAcpl") or 0.0)
    max_raw_cp = int(diag.get("maxRawCpLoss") or 0)
    if (real_games and min_real_caps < 35.0) or real_acpl > 120.0 or (max_raw_cp >= 2000 and int((tp_used or {}).get("cpLossCap") or 1000) > 1000):
        defects.append({
            "id": "hyp_cploss_mate_cap_tune",
            "signature": "REAL_GAME_CAPS_COLLAPSE",
            "priority": 2,
            "frequency": max(1, sum(1 for g in real_games if float(g.get("caps") or 100.0) < 35.0)),
            "severity": 10,
            "score": 1150,
            "targetParam": "cpLossCap",
            "proposedDelta": -200,
            "allowedFiles": ["lab/state/tuned_params.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": f"تقييد سقف cpLoss للمات (الحد الأدنى لـ CAPS الحقيقي={min_real_caps:.1f} وACPL={real_acpl:.1f}) لمنع انهيار التقييم مع حفظ rawCpLoss.",
            "expectedGain": "رفع CAPS للمباريات الحقيقية فوق 35 وخفض ACPL الشاذ دون كسر الدقة.",
            "rollbackCriterion": "تراجع realGamesMetrics عن الهامش أو فشل C26_NO_UNCAPPED_CAPS_COLLAPSE.",
        })

    # Priority 3: Repeated identical keyMoves[].label across moves
    if diag.get("hasRepeatedKeyMoveLabels") is True or _has_repeated_key_move_labels(games):
        defects.append({
            "id": "hyp_key_move_labels_dynamic",
            "signature": "REPEATED_KEY_MOVE_LABELS",
            "priority": 3,
            "frequency": len(games),
            "severity": 9,
            "score": 1100,
            "targetParam": None,
            "proposedDelta": 0,
            "allowedFiles": ["lab/scripts/run_benchmark.py"],
            "proposedChange": "استبدال النص الثابت المكرر في keyMoves[].label بأوصاف عربية ديناميكية تعكس ترتيب ونوع كل نقلة.",
            "expectedGain": "اجتياز C25_KEY_MOVES_LABELS_DIVERSE وتحسين وضوح التحليل.",
            "rollbackCriterion": "فشل C25_KEY_MOVES_LABELS_DIVERSE أو وجود نص فارغ.",
        })

    # Priority 4: Zero brilliant AND zero miss signal across substantial real games
    total_real_plies = sum(int(g.get("plies") or 0) for g in real_games)
    brilliants = int(counts.get("brilliant") or 0)
    misses = int(counts.get("miss") or 0)
    if total_real_plies >= 80 and brilliants == 0 and misses == 0:
        defects.append({
            "id": "hyp_brilliant_miss_calibration",
            "signature": "ZERO_BRILLIANT_OR_MISS_SIGNAL",
            "priority": 4,
            "frequency": max(1, total_real_plies // 40),
            "severity": 8,
            "score": 1050,
            "targetParam": "missMinCpLoss",
            "proposedDelta": -15,
            "allowedFiles": ["lab/state/tuned_params.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": f"معايرة عتبات miss وbrilliant (0 brilliant و0 miss عبر {total_real_plies} نصف نقلة) لالتقاط الفرص الضائعة والتضحيات الحقيقية.",
            "expectedGain": "تفعيل تصنيفي miss وbrilliant بدقة منطقية على المباريات الحقيقية.",
            "rollbackCriterion": "انخفاض realGamesMetrics CAPS أكثر من 0.5 أو زيادة الأخطاء الكاذبة.",
        })

    # Priority 5: Threefold repetition draw misclassified as mistake/blunder
    rep_game = next((g for g in games if isinstance(g, dict) and g.get("id") == "threefold_repetition_draw"), None)
    if rep_game and (int(rep_game.get("mistakes") or 0) > 0 or int(rep_game.get("blunders") or 0) > 0):
        defects.append({
            "id": "hyp_threefold_repetition_exempt",
            "signature": "THREEFOLD_DRAW_MISCLASSIFIED",
            "priority": 5,
            "frequency": int(rep_game.get("mistakes") or 0) + int(rep_game.get("blunders") or 0),
            "severity": 9,
            "score": 1020,
            "targetParam": None,
            "proposedDelta": 0,
            "allowedFiles": ["lab/scripts/run_benchmark.py"],
            "proposedChange": "استثناء نقلات التعادل الإلزامي بالتكرار الثلاثي من تصنيف mistake/blunder.",
            "expectedGain": "صفر أخطاء زائفة في حالة threefold_repetition_draw.",
            "rollbackCriterion": "التأثير على تصنيف allowed_mate أو المباريات الحقيقية.",
        })

    # Legacy guards (ONLY triggered if actually failing)
    hp_ratio = float(m.get("horizonProtectedRatio") or 0.0)
    if hp_ratio > 0.12:
        freq = max(1, int(m.get("horizonProtectedCount") or 1))
        defects.append({
            "id": "hyp_horizon_protected_tighten",
            "signature": "C15_HORIZON_RATIO_SAFE",
            "priority": 6,
            "frequency": freq,
            "severity": 10,
            "score": 960 + freq,
            "targetParam": "horizonMinCpLoss",
            "proposedDelta": 10,
            "allowedFiles": ["lab/state/tuned_params.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": f"خفض نسبة horizonProtected ({hp_ratio:.3f}) تحت السقف 0.120.",
            "expectedGain": "اجتياز C15_HORIZON_RATIO_SAFE.",
            "rollbackCriterion": "تراجع meanCaps بأكثر من 0.5.",
        })

    canary_passed = int(canary.get("passed") or 0) if canary else 0
    canary_total = int(canary.get("total") or 0) if canary else 0
    if flags.get("canaryPassed") is False or (canary_total > 0 and canary_passed < canary_total):
        defects.append({
            "id": "hyp_canary_suite_fix_9_of_9",
            "signature": "C22_CANARY_FLAG",
            "priority": 7,
            "frequency": max(1, canary_total - canary_passed),
            "severity": 10,
            "score": 950,
            "targetParam": None,
            "proposedDelta": 0,
            "allowedFiles": ["lab/data/canary_suite/canary_cases.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": f"إصلاح حالة canary الفاشلة ({canary_passed}/{canary_total or 9}).",
            "expectedGain": "اجتياز C22_CANARY_FLAG بنتيجة كاملة.",
            "rollbackCriterion": "فشل board.is_valid().",
        })

    am_err = int(digest.get("allowedMateDowngrades") or 0)
    if am_err > 0:
        defects.append({
            "id": "hyp_allowed_mate_rule",
            "signature": "allowed_mate_downgrade",
            "priority": 8,
            "frequency": am_err,
            "severity": 10,
            "score": 920 + am_err * 10,
            "targetParam": "allowedMateShortThreshold",
            "proposedDelta": 1,
            "allowedFiles": ["lab/state/tuned_params.json", "lab/scripts/run_benchmark.py"],
            "proposedChange": "تشديد أولوية قاعدة allowed_mate لمنع تخفيض المات القسري القصير.",
            "expectedGain": "صفر حالات allowedMateDowngrades.",
            "rollbackCriterion": "زيادة crashCount أو فشل canary.",
        })

    crashes = int(digest.get("crashCount") or 0)
    if crashes > 0:
        defects.append({
            "id": "hyp_engine_stability_guard",
            "signature": "engine_crash_sigsegv",
            "priority": 9,
            "frequency": crashes,
            "severity": 10,
            "score": 900 + crashes * 10,
            "targetParam": None,
            "proposedDelta": 0,
            "allowedFiles": ["lab/scripts/run_benchmark.py"],
            "proposedChange": "خفض ذاكرة Hash وإعادة المحاولة المعزولة مرة واحدة عند انهيار العملية الفرعية.",
            "expectedGain": "صفر انهيارات (crashCount == 0).",
            "rollbackCriterion": "تجاوز زمن التشغيل المسموح.",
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
            "priority": 10,
            "frequency": len(failed_checks),
            "severity": 8,
            "score": 100 + len(failed_checks) * 8,
            "targetParam": None,
            "proposedDelta": 0,
            "allowedFiles": ["lab/scripts/run_benchmark.py", "lab/state/tuned_params.json"],
            "proposedChange": f"معالجة سبب فشل الفحص {cid}: {fc.get('label')}.",
            "expectedGain": f"رفع passedCount إلى {aud.get('totalCount', 27)}/{aud.get('totalCount', 27)}.",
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
    cooldown = int((cfg.get("evolution") or {}).get("cooldownRejectedRounds", 2))
    rejected = _load_recent_rejected_ids(LEARNING_LOG_FILE, cooldown=cooldown)
    frozen = get_frozen_defect_ids(cooldown_path)
    blocked = rejected | frozen
    top3 = extract_top_3_defects(digest)
    candidate = next((d for d in top3 if d["id"] not in blocked and d["signature"] not in frozen), None)

    return {
        "schemaVersion": "5.0",
        "scriptRev": 531,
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
