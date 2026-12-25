#!/usr/bin/env python3
"""
Deterministic + semantic integrity, invariant, and schema 5.0 audit checks (scriptRev = 532).
Includes C01..C24 core checks plus semantic quality checks C25..C27:
  - C25: reject identical repeated keyMoves[].label across all key moves
  - C26: detect uncapped cpLoss spikes collapsing real-game CAPS below floor despite few mistakes
  - C27: verify tuned_params.json was actively loaded and recorded inside digest.json
"""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = REPO_ROOT / "lab" / "config" / "lab_config.json"
DEFAULT_EDGE_IDS = frozenset({"fools_mate_edge", "scholars_mate_trap", "threefold_repetition_draw"})


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _has_non_finite(obj: Any) -> bool:
    if isinstance(obj, float):
        return not math.isfinite(obj)
    if isinstance(obj, dict):
        return any(_has_non_finite(v) for v in obj.values())
    if isinstance(obj, list):
        return any(_has_non_finite(v) for v in obj)
    return False


def verify_anchor_sha(root: Path = REPO_ROOT) -> Tuple[bool, str, str]:
    sha_file = root / "lab" / "data" / "anchor83.sha256"
    manifest = root / "lab" / "data" / "anchor83" / "anchor83_manifest.json"
    if not sha_file.is_file() or not manifest.is_file():
        return False, "", ""
    expected = sha_file.read_text(encoding="utf-8").strip().split()[0].lower()
    actual = hashlib.sha256(manifest.read_bytes()).hexdigest().lower()
    return actual == expected, actual, expected


def _check_key_move_labels_diverse(games: List[Dict[str, Any]]) -> Tuple[bool, str]:
    labels: List[str] = []
    for g in games:
        if not isinstance(g, dict):
            continue
        for km in (g.get("keyMoves") or []):
            if isinstance(km, dict):
                lbl = str(km.get("label") or "").strip()
                if lbl:
                    labels.append(lbl)
    if len(labels) < 3:
        return True, f"labels={len(labels)}"
    uniq = set(labels)
    if len(uniq) == 1:
        return False, f"repeated_label:{next(iter(uniq))[:40]} (n={len(labels)})"
    return True, f"unique={len(uniq)}/{len(labels)}"


def _check_real_games_caps_collapse(games: List[Dict[str, Any]], floor: float = 35.0) -> Tuple[bool, str]:
    suspects: List[str] = []
    for g in games:
        if not isinstance(g, dict) or g.get("error"):
            continue
        gid = str(g.get("id") or "")
        plies = int(g.get("plies") or 0)
        if gid in DEFAULT_EDGE_IDS or plies <= 8:
            continue
        caps = g.get("caps")
        if caps is None:
            continue
        caps_val = float(caps)
        blunders = int(g.get("blunders") or 0)
        mistakes = int(g.get("mistakes") or 0)
        if caps_val < floor and (blunders + mistakes) <= 2:
            suspects.append(f"{gid}:caps={caps_val}")
    if suspects:
        return False, ",".join(suspects[:3])
    return True, f"floor={floor}"


def run_24_audit_checks(
    digest: Dict[str, Any],
    config: Optional[Dict[str, Any]] = None,
    root: Path = REPO_ROOT,
) -> Dict[str, Any]:
    cfg = config or _load_json(CONFIG_PATH) or {}
    eng_cfg = cfg.get("engine") or {}
    cls_cfg = cfg.get("classificationLimits") or {}
    pack_cfg = cfg.get("packaging") or {}

    anchor_ok, anchor_actual, anchor_expected = verify_anchor_sha(root)
    metrics = digest.get("summaryMetrics") or {}
    counts = digest.get("classificationCounts") or {}
    strict_counts = digest.get("strictComparisonCounts") or {}
    games = digest.get("gamesSummary") or []
    timing = digest.get("timing") or {}
    isolation = digest.get("isolation") or {}
    flags = digest.get("expectationFlags") or {}
    crashes = int(digest.get("crashCount") or 0)
    expected_games = int(digest.get("expectedGames") or 0)
    completed_games = int(digest.get("completedGames") or 0)
    max_horizon_ratio = float(cls_cfg.get("maxHorizonProtectedRatio", 0.12))
    caps_floor_warn = float(cls_cfg.get("realGameCapsFloorWarn", 35.0))
    max_digest_bytes = int(pack_cfg.get("maxDigestBytes", 65536))
    horizon_ratio = float(metrics.get("horizonProtectedRatio") or 0.0)
    raw_bytes = len(json.dumps(digest, ensure_ascii=False).encode("utf-8"))

    checks: List[Dict[str, Any]] = []

    def add(cid: str, label: str, passed: bool, detail: str = "") -> None:
        checks.append({"id": cid, "label": label, "passed": bool(passed), "detail": detail})

    add("C01_SCHEMA_5_0", "مخطط التقرير يساوي 5.0", str(digest.get("schemaVersion")) == "5.0", str(digest.get("schemaVersion")))
    add("C02_SCRIPT_REV_500", "إصدار السكربت >= 500", int(digest.get("scriptRev") or 0) >= 500, str(digest.get("scriptRev")))
    add("C03_NO_NON_FINITE", "خلو التقرير من NaN أو Infinity", not _has_non_finite(digest))
    add("C04_ANCHOR_SHA_MATCH", "مطابقة بصمة Anchor 83 SHA-256", anchor_ok, anchor_actual[:12])
    add("C05_REQUIRED_KEYS", "توفر الحقول الإلزامية في digest", all(k in digest for k in ("suiteMode", "overallStatus", "expectedGames", "completedGames", "summaryMetrics")))
    add("C06_GAMES_COMPLETENESS", "اكتمال جميع المباريات المتوقعة", expected_games > 0 and completed_games == expected_games, f"{completed_games}/{expected_games}")
    add("C07_ZERO_CRASHES", "صفر انهيارات أو إشارة -11", crashes == 0, f"crashes={crashes}")
    add("C08_NO_CLOUD_EVAL", "عزل تام عن التقييم السحابي", isolation.get("noCloudEval") is True)
    add("C09_NO_TABLEBASE", "عزل تام عن Tablebase الشبكي", isolation.get("noTablebase") is True)
    add("C10_HASH_CLEARED", "تصفير Hash بين المباريات", isolation.get("hashClearedBetweenGames") is True)
    add("C11_FIXED_NODE_BUDGET", "ميزانية عقد ثابتة مستقلة عن NPS", isolation.get("nodeMode") is True and int(isolation.get("pass1Nodes") or 0) == int(eng_cfg.get("pass1Nodes", 750000)))
    add("C12_ENGINE_IS_SF17", "معرف المحرك Stockfish", "stockfish" in str(digest.get("engineName") or "").lower(), str(digest.get("engineName") or ""))
    add("C13_COUNTS_STRICT_SYNC", "تطابق counts مع strictComparisonCounts في blunder", int(counts.get("blunder") or 0) == int(strict_counts.get("blunder") or 0), f"{counts.get('blunder')}/{strict_counts.get('blunder')}")
    add("C14_ALLOWED_MATE_BLUNDER", "التزام قاعدة allowed_mate كـ blunder", int(digest.get("allowedMateDowngrades") or 0) == 0, str(digest.get("allowedMateDowngrades") or 0))
    add("C15_HORIZON_RATIO_SAFE", "نسبة horizonProtected ضمن السقف الصحي", horizon_ratio <= max_horizon_ratio, f"{horizon_ratio:.3f}<={max_horizon_ratio:.3f}")
    add("C16_CAPS_RANGE", "قيمة CAPS ضمن 0..100", 0.0 <= float(metrics.get("meanCaps") or 0.0) <= 100.0, str(metrics.get("meanCaps")))
    add("C17_ACPL_NON_NEG", "قيمة ACPL غير سالبة", float(metrics.get("meanAcpl") or 0.0) >= 0.0, str(metrics.get("meanAcpl")))
    add("C18_CRITICAL_ACC_RANGE", "قيمة criticalAccuracy ضمن 0..100", 0.0 <= float(metrics.get("criticalAccuracy") or 0.0) <= 100.0, str(metrics.get("criticalAccuracy")))
    add("C19_MPR_REALISTIC", "واقعية matchPerformanceRating", 100 <= int(metrics.get("matchPerformanceRating") or 0) <= 3600, str(metrics.get("matchPerformanceRating")))
    add("C20_TIMING_RECONCILE", "توازن الأزمنة timingReconcileOk", timing.get("timingReconcileOk") is True, str(timing.get("timingReconcileOk")))
    add("C21_DIGEST_COMPACT", "صغر حجم digest.json للهاتف", raw_bytes <= max_digest_bytes, f"{raw_bytes}B<={max_digest_bytes}B")
    add("C22_CANARY_FLAG", "نجاح canary_suite", flags.get("canaryPassed") is not False, str(flags.get("canaryPassed")))
    add("C23_GAMES_SUMMARY_VALID", "سلامة قائمة gamesSummary", isinstance(games, list) and len(games) == completed_games, f"len={len(games)}")
    add("C24_CONTENT_SHA_PRESENT", "وجود بصمة محتوى SHA-256", isinstance(digest.get("contentSha256"), str) and len(str(digest.get("contentSha256"))) == 64)

    # Semantic quality checks (rev 532)
    lbl_ok, lbl_detail = _check_key_move_labels_diverse(games)
    add("C25_KEY_MOVES_LABELS_DIVERSE", "تنوع أوصاف النقلات الحاسمة (منع التكرار الثابت)", lbl_ok, lbl_detail)
    caps_ok, caps_detail = _check_real_games_caps_collapse(games, floor=caps_floor_warn)
    add("C26_NO_UNCAPPED_CAPS_COLLAPSE", "سلامة سقف cpLoss (منع انهيار CAPS للمباريات الحقيقية)", caps_ok, caps_detail)
    tp_used = digest.get("tunedParamsUsed")
    tp_ok = isinstance(tp_used, dict) and tp_used.get("loadedFromFile") is True and isinstance(tp_used.get("values"), dict)
    add("C27_TUNED_PARAMS_RECORDED", "تسجيل قيم tuned_params.json الفعلية داخل digest", tp_ok, "loaded" if tp_ok else "missing")

    total_count = len(checks)
    passed_count = sum(1 for c in checks if c["passed"])
    all_passed = passed_count == total_count
    return {
        "totalCount": total_count,
        "passedCount": passed_count,
        "allPassed": all_passed,
        "anchorOk": anchor_ok,
        "anchorActualSha256": anchor_actual,
        "anchorExpectedSha256": anchor_expected,
        "checks": checks,
        "expectationFlags": {
            "allPassed": all_passed,
            "anchorValid": anchor_ok,
            "noCrashes": crashes == 0,
            "isolationValid": all(c["passed"] for c in checks if c["id"] in ("C08_NO_CLOUD_EVAL", "C09_NO_TABLEBASE", "C10_HASH_CLEARED", "C11_FIXED_NODE_BUDGET")),
            "allowedMateConsistent": int(digest.get("allowedMateDowngrades") or 0) == 0,
            "horizonProtectedHealthy": horizon_ratio <= max_horizon_ratio,
            "semanticLabelsDiverse": lbl_ok,
            "capsSpikeFree": caps_ok,
            "tunedParamsRecorded": tp_ok,
        },
    }


def main() -> int:
    in_path = Path(os.environ.get("AUDIT_DIGEST_PATH", str(REPO_ROOT / "lab" / "state" / "digest.json")))
    if not in_path.is_file():
        in_path = REPO_ROOT / "lab" / "state" / "latest_digest.json"
    out_path = os.environ.get("AUDIT_OUTPUT_PATH", "").strip()
    digest = _load_json(in_path)
    if not digest:
        print(f"AUDIT_ERROR: digest file missing or invalid: {in_path}")
        return 1
    result = run_24_audit_checks(digest)
    if out_path:
        op = Path(out_path)
        op.parent.mkdir(parents=True, exist_ok=True)
        op.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"AUDIT_SUMMARY: passed={result['passedCount']}/{result['totalCount']} allPassed={result['allPassed']} anchorOk={result['anchorOk']}")
    return 0 if result["allPassed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
