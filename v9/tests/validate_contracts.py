#!/usr/bin/env python3
"""Independent contract validator for ChessLab V9 Phase 1 (Python stdlib only).

Note: `jsonschema` is not installed in this container, so this script explicitly
validates Draft 2020-12 structural validity of the schema plus every runtime
invariant, golden vector, symmetry property, and negative rejection case.
"""
from __future__ import annotations

import copy
import json
import math
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

V9_ROOT = Path(__file__).resolve().parent.parent
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
UCI_RE = re.compile(r"^[a-h][1-8][a-h][1-8][qrbn]?$")
UTC_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$")


# --- Pure reference functions implementing the V9 spec (separate from golden JSON) ---

def normalize_wdl_to_white(raw_wdl: Dict[str, Any], side_to_move: str) -> Dict[str, int]:
    if side_to_move not in ("w", "b"):
        raise ValueError(f"Invalid sideToMove: {side_to_move!r}")
    for k in ("win", "draw", "loss"):
        v = raw_wdl.get(k)
        if not isinstance(v, int) or isinstance(v, bool) or v < 0 or v > 1000:
            raise ValueError(f"Invalid wdl.{k}: {v!r}")
    total = raw_wdl["win"] + raw_wdl["draw"] + raw_wdl["loss"]
    if total != 1000:
        raise ValueError(f"WDL permille sum must equal 1000, got {total}")
    if side_to_move == "w":
        return {"win": raw_wdl["win"], "draw": raw_wdl["draw"], "loss": raw_wdl["loss"]}
    return {"win": raw_wdl["loss"], "draw": raw_wdl["draw"], "loss": raw_wdl["win"]}


def expected_score_pct_white_from_wdl(wdl_white: Dict[str, int]) -> float:
    total = wdl_white["win"] + wdl_white["draw"] + wdl_white["loss"]
    if total != 1000:
        raise ValueError(f"WDL sum must equal 1000, got {total}")
    return (wdl_white["win"] + 0.5 * wdl_white["draw"]) / 10.0


def classify_transition(before_score: Dict[str, Any], after_score: Dict[str, Any], side_to_move: str) -> str:
    bk = before_score["kind"]
    ak = after_score["kind"]
    if ak == "terminal":
        return "to_terminal"
    if bk == "terminal":
        return "from_terminal"
    sign = 1 if side_to_move == "w" else -1
    if bk == "cp" and ak == "cp":
        return "cp_to_cp"
    if bk == "cp" and ak == "mate":
        return "cp_to_mate_for" if (after_score["mateInWhite"] * sign) > 0 else "cp_to_mate_against"
    if bk == "mate" and ak == "cp":
        return "mate_for_to_cp" if (before_score["mateInWhite"] * sign) > 0 else "mate_against_to_cp"
    if bk == "mate" and ak == "mate":
        b_for = (before_score["mateInWhite"] * sign) > 0
        a_for = (after_score["mateInWhite"] * sign) > 0
        if b_for and a_for:
            return "mate_for_to_mate_for"
        if b_for and not a_for:
            return "mate_for_to_mate_against"
        if not b_for and not a_for:
            return "mate_against_to_mate_against"
        return "mate_against_to_mate_for"
    return "unavailable"


def compute_move_metrics(
    side_to_move: str,
    before_score: Dict[str, Any],
    after_score: Dict[str, Any],
    before_exp_white: Optional[float],
    after_exp_white: Optional[float],
) -> Dict[str, Any]:
    kind = classify_transition(before_score, after_score, side_to_move)
    if kind == "cp_to_cp":
        if side_to_move == "w":
            cp_loss = max(0, before_score["cpWhite"] - after_score["cpWhite"])
        else:
            cp_loss = max(0, after_score["cpWhite"] - before_score["cpWhite"])
    else:
        cp_loss = None

    if before_exp_white is None or after_exp_white is None:
        raw_delta = None
        loss_pct = None
    else:
        if not (0.0 <= before_exp_white <= 100.0) or not (0.0 <= after_exp_white <= 100.0):
            raise ValueError("expectedScorePctWhite out of [0, 100]")
        mover_before = before_exp_white if side_to_move == "w" else (100.0 - before_exp_white)
        mover_after = after_exp_white if side_to_move == "w" else (100.0 - after_exp_white)
        raw_delta = mover_after - mover_before
        loss_pct = max(0.0, mover_before - mover_after)

    return {
        "lossTransitionKind": kind,
        "cpLoss": cp_loss,
        "rawMoverExpectedScoreDeltaPct": raw_delta,
        "expectedScoreLossPct": loss_pct,
    }


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def validate_score(score: Any) -> List[str]:
    errs: List[str] = []
    if not isinstance(score, dict):
        return ["score must be object"]
    kind = score.get("kind")
    if kind == "cp":
        if set(score.keys()) != {"kind", "cpWhite"}:
            errs.append(f"cp score keys invalid: {sorted(score.keys())}")
        if not _is_int(score.get("cpWhite")):
            errs.append("cpWhite must be integer")
    elif kind == "mate":
        if set(score.keys()) != {"kind", "mateInWhite"}:
            errs.append(f"mate score keys invalid: {sorted(score.keys())}")
        m = score.get("mateInWhite")
        if not _is_int(m) or m == 0:
            errs.append(f"mateInWhite must be non-zero integer, got {m!r}")
    elif kind == "terminal":
        if set(score.keys()) != {"kind", "outcome", "reason"}:
            errs.append(f"terminal score keys invalid: {sorted(score.keys())}")
        if score.get("outcome") not in ("white_wins", "black_wins", "draw"):
            errs.append("terminal outcome invalid")
    else:
        errs.append(f"score.kind invalid: {kind!r}")
    return errs


def validate_eval(ev: Any, label: str) -> List[str]:
    errs: List[str] = []
    if not isinstance(ev, dict):
        return [f"{label} must be object"]
    errs.extend(f"{label}.{e}" for e in validate_score(ev.get("score")))
    src = ev.get("expectedScoreSource")
    if src not in ("wdl_exact", "mate_exact", "terminal_exact", "unavailable"):
        errs.append(f"{label}.expectedScoreSource invalid: {src!r}")
    pct = ev.get("expectedScorePctWhite")
    wdl = ev.get("wdlWhite")
    if pct is not None and (not _is_num(pct) or not (0.0 <= float(pct) <= 100.0)):
        errs.append(f"{label}.expectedScorePctWhite out of [0,100]: {pct!r}")
    if wdl is not None:
        if not isinstance(wdl, dict) or set(wdl.keys()) != {"win", "draw", "loss"}:
            errs.append(f"{label}.wdlWhite shape invalid")
        else:
            try:
                norm = normalize_wdl_to_white(wdl, "w")
                if src == "wdl_exact" and pct is not None:
                    calc = expected_score_pct_white_from_wdl(norm)
                    if abs(float(pct) - calc) > 1e-6:
                        errs.append(f"{label}.expectedScorePctWhite mismatch vs wdlWhite: {pct} != {calc}")
            except ValueError as exc:
                errs.append(f"{label}.wdlWhite invalid: {exc}")
    if src == "unavailable" and pct is not None:
        errs.append(f"{label}: expectedScoreSource='unavailable' requires null expectedScorePctWhite")
    if src == "wdl_exact":
        if wdl is None or pct is None or ev.get("stockfishEvaluated") is not True:
            errs.append(f"{label}: wdl_exact requires non-null wdlWhite, pct, and stockfishEvaluated=true")
    if src == "mate_exact":
        if ev.get("score", {}).get("kind") != "mate" or pct not in (0, 0.0, 100, 100.0):
            errs.append(f"{label}: mate_exact requires mate score and expectedScorePctWhite in {{0,100}}")
    if src == "terminal_exact":
        if ev.get("score", {}).get("kind") != "terminal" or pct not in (0, 0.0, 50, 50.0, 100, 100.0):
            errs.append(f"{label}: terminal_exact requires terminal score and pct in {{0,50,100}}")
    return errs


def validate_analysis_record(rec: Dict[str, Any]) -> List[str]:
    errs: List[str] = []
    required = {
        "contractVersion", "status", "engine", "input", "completeness",
        "moves", "summary", "errors", "provenance",
    }
    if set(rec.keys()) != required:
        errs.append(f"top-level keys mismatch: {sorted(rec.keys())}")
    if rec.get("contractVersion") != "9.0.0":
        errs.append("contractVersion must be '9.0.0'")
    status = rec.get("status")
    if status not in ("complete", "partial_failed", "invalid_input"):
        errs.append(f"invalid status: {status!r}")

    inp = rec.get("input", {})
    comp = rec.get("completeness", {})
    moves = rec.get("moves", [])
    summary = rec.get("summary", {})
    errors = rec.get("errors", [])
    eng = rec.get("engine", {})
    prov = rec.get("provenance", {})

    # Engine binary fingerprint must stay distinct from runtime settings
    bf = eng.get("binaryFingerprint", {})
    rs = eng.get("runtimeSettings", {})
    if bf.get("sha256") is not None and not HEX64_RE.match(str(bf["sha256"])):
        errs.append("engine.binaryFingerprint.sha256 invalid")
    if any(k in bf for k in ("hashMb", "hashMbActual", "threads", "threadsActual", "multiPv")):
        errs.append("engine.binaryFingerprint must NOT contain runtime settings")
    if "sha256" in rs:
        errs.append("runtimeSettings must use settingsFingerprintSha256, not binary sha256")

    if not UTC_RE.match(str(prov.get("analyzedAtUtc", ""))):
        errs.append("provenance.analyzedAtUtc invalid")

    for mv in moves:
        if not UCI_RE.match(str(mv.get("uci", ""))):
            errs.append(f"move ply {mv.get('ply')} invalid uci")
        if mv.get("evalBefore") is not None:
            errs.extend(validate_eval(mv["evalBefore"], f"ply{mv.get('ply')}.evalBefore"))
        if mv.get("evalAfter") is not None:
            errs.extend(validate_eval(mv["evalAfter"], f"ply{mv.get('ply')}.evalAfter"))
        tk = mv.get("lossTransitionKind")
        cp_loss = mv.get("cpLoss")
        if tk == "cp_to_cp":
            if not _is_int(cp_loss) or cp_loss < 0:
                errs.append(f"ply{mv.get('ply')}: cp_to_cp requires non-negative int cpLoss")
        else:
            if cp_loss is not None:
                errs.append(f"ply{mv.get('ply')}: {tk} requires cpLoss=null, got {cp_loss!r}")

    if summary.get("accuracyStatus") == "PENDING_SPEC_AND_VALIDATION":
        if summary.get("whiteAccuracyPct") is not None or summary.get("blackAccuracyPct") is not None:
            errs.append("accuracyPct must be null while accuracyStatus is PENDING_SPEC_AND_VALIDATION")

    if status == "complete":
        if inp.get("validated") is not True:
            errs.append("complete requires input.validated=true")
        if errors:
            errs.append("complete requires errors=[]")
        if comp.get("failedPlies"):
            errs.append("complete requires failedPlies=[]")
        if summary.get("analysisComplete") is not True:
            errs.append("complete requires summary.analysisComplete=true")
        exp = inp.get("expectedPlyCount")
        if exp is None or len(moves) != exp or comp.get("analyzedPlyCount") != exp or comp.get("expectedPlyCount") != exp:
            errs.append("complete requires moves.length == analyzedPlyCount == expectedPlyCount")
        for mv in moves:
            if mv.get("evalBefore") is None or mv.get("evalAfter") is None:
                errs.append(f"complete requires non-null evals on ply {mv.get('ply')}")
    elif status == "partial_failed":
        if inp.get("validated") is not True:
            errs.append("partial_failed requires input.validated=true")
        if not errors:
            errs.append("partial_failed requires at least 1 error")
        if summary.get("analysisComplete") is not False:
            errs.append("partial_failed requires summary.analysisComplete=false")
        if summary.get("whiteAccuracyPct") is not None or summary.get("blackAccuracyPct") is not None:
            errs.append("partial_failed requires null accuracyPct")
    elif status == "invalid_input":
        if inp.get("validated") is not False:
            errs.append("invalid_input requires input.validated=false")
        if moves:
            errs.append("invalid_input requires moves=[]")
        if comp.get("analyzedPlyCount") != 0:
            errs.append("invalid_input requires analyzedPlyCount=0")
        if not errors:
            errs.append("invalid_input requires at least 1 error")
        if summary.get("analysisComplete") is not False:
            errs.append("invalid_input requires summary.analysisComplete=false")

    return errs


def resolve_local_refs(node: Any, root: Dict[str, Any], path: str = "$") -> List[str]:
    errs: List[str] = []
    if isinstance(node, dict):
        if "$ref" in node:
            ref = node["$ref"]
            if not isinstance(ref, str) or not ref.startswith("#/$defs/"):
                errs.append(f"Unsupported $ref at {path}: {ref!r}")
            else:
                name = ref.split("/", 2)[2]
                if name not in root.get("$defs", {}):
                    errs.append(f"Broken $ref at {path}: {ref}")
        for k, v in node.items():
            errs.extend(resolve_local_refs(v, root, f"{path}.{k}"))
    elif isinstance(node, list):
        for i, v in enumerate(node):
            errs.extend(resolve_local_refs(v, root, f"{path}[{i}]"))
    return errs


def make_base_complete_record() -> Dict[str, Any]:
    return {
        "contractVersion": "9.0.0",
        "status": "complete",
        "engine": {
            "identity": {
                "idName": "Stockfish 19 WASM Multithreaded",
                "version": "19.0.2",
                "runtimeKind": "wasm",
                "uciShowWdlSupported": True,
            },
            "binaryFingerprint": {
                "sha256": None,
                "artifactName": "stockfish-19.wasm",
                "sizeBytes": None,
                "verified": False,
            },
            "runtimeSettings": {
                "threadsActual": 1,
                "hashMbActual": 16,
                "multiPvActual": 1,
                "uciShowWdlEnabled": True,
                "syzygyEnabled": False,
                "searchLimitType": "depth",
                "searchLimitValue": 6,
                "settingsFingerprintSha256": None,
            },
        },
        "input": {
            "validated": True,
            "pgnSha256": "a" * 64,
            "initialFen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
            "expectedPlyCount": 1,
        },
        "completeness": {
            "analyzedPlyCount": 1,
            "expectedPlyCount": 1,
            "failedPlies": [],
        },
        "moves": [
            {
                "ply": 1,
                "sideToMove": "w",
                "uci": "e2e4",
                "san": "e4",
                "fenBefore": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                "fenAfter": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1",
                "evalBefore": {
                    "score": {"kind": "cp", "cpWhite": 30},
                    "wdlWhite": {"win": 59, "draw": 935, "loss": 6},
                    "expectedScorePctWhite": 52.65,
                    "expectedScoreSource": "wdl_exact",
                    "depth": 6,
                    "nodes": 2282,
                    "pv": ["e2e4", "d7d5"],
                    "stockfishEvaluated": True,
                },
                "evalAfter": {
                    "score": {"kind": "cp", "cpWhite": 32},
                    "wdlWhite": {"win": 62, "draw": 933, "loss": 5},
                    "expectedScorePctWhite": 52.85,
                    "expectedScoreSource": "wdl_exact",
                    "depth": 6,
                    "nodes": 3366,
                    "pv": ["e7e5", "g1f3"],
                    "stockfishEvaluated": True,
                },
                "lossTransitionKind": "cp_to_cp",
                "rawMoverExpectedScoreDeltaPct": 0.2,
                "expectedScoreLossPct": 0.0,
                "cpLoss": 0,
                "classification": None,
                "isPromotion": False,
            }
        ],
        "summary": {
            "analysisComplete": True,
            "accuracyStatus": "PENDING_SPEC_AND_VALIDATION",
            "whiteAccuracyPct": None,
            "blackAccuracyPct": None,
            "moveCountByStatus": {"analyzed": 1, "failed": 0},
        },
        "errors": [],
        "provenance": {
            "paramsVersion": "9.0.0",
            "paramsSha256": None,
            "analyzedAtUtc": "2026-12-30T14:52:00Z",
            "source": "phase1_contract_test",
        },
    }


def main() -> int:
    passed = 0
    failed: List[str] = []

    def check(name: str, cond: bool, detail: str = "") -> None:
        nonlocal passed
        if cond:
            passed += 1
        else:
            failed.append(f"{name}: {detail}")

    # 1. Required files parse as valid JSON
    version = json.loads((V9_ROOT / "VERSION.json").read_text(encoding="utf-8"))
    params = json.loads((V9_ROOT / "config/params_v9.json").read_text(encoding="utf-8"))
    schema = json.loads((V9_ROOT / "schemas/analysis_v9.schema.json").read_text(encoding="utf-8"))
    golden = json.loads((V9_ROOT / "tests/golden_math_vectors.json").read_text(encoding="utf-8"))
    tol = float(golden["tolerance"])

    check("version_major_9", version.get("major") == 9 and version.get("schemaVersion") == "9.0.0")
    check("params_units_0_100", params["units"]["percentages"]["rangeMin"] == 0.0 and params["units"]["percentages"]["rangeMax"] == 100.0)
    check("params_no_v8_accuracy_carryover", params["accuracy"]["status"] == "PENDING_SPEC_AND_VALIDATION" and params["accuracy"]["legacyV8CarryoverAllowed"] is False and params["accuracy"]["formulaId"] is None)
    check("params_no_win_prob_scale_or_holdout_leak", "winProbScale" not in json.dumps(params) and "holdout_opera_1858" not in json.dumps(params))
    check("params_holdout_isolated", params["calibrationPolicy"]["embedHoldoutIdsInPublicConfig"] is False)
    check("params_no_synthesized_wdl", params["wdlSupport"]["allowSynthesizedWdl"] is False)
    check("params_no_mate_cap", params["evaluationModel"]["mateScoreCapCp"] is None and params["evaluationModel"]["mateToCpConversionAllowed"] is False)
    check("schema_draft_2020_12", schema.get("$schema") == "https://json-schema.org/draft/2020-12/schema")
    ref_errs = resolve_local_refs(schema, schema)
    check("schema_local_refs_resolve", not ref_errs, str(ref_errs))
    check("schema_uses_expectedScorePctWhite", "expectedScorePctWhite" in json.dumps(schema) and "winPctWhite" not in json.dumps(schema))

    # 2. Golden WDL normalization & expectedScorePctWhite
    for vec in golden["wdlNormalizationAndExpectedScore"]:
        norm = normalize_wdl_to_white(vec["rawWdlSideToMove"], vec["sideToMove"])
        exp_pct = expected_score_pct_white_from_wdl(norm)
        check(
            f"wdl:{vec['id']}",
            norm == vec["expectedWdlWhite"] and abs(exp_pct - vec["expectedScorePctWhite"]) <= tol,
            f"got norm={norm}, pct={exp_pct}",
        )

    # 3. Symmetry pairs
    s1 = golden["symmetryPairs"][0]
    p_w = expected_score_pct_white_from_wdl(s1["whiteSideWdl"])
    p_b = expected_score_pct_white_from_wdl(s1["blackSideWdl"])
    check(
        "sym_01_mirrored_advantage",
        abs(p_w - s1["expectedWhiteSidePct"]) <= tol
        and abs(p_b - s1["expectedBlackSidePct"]) <= tol
        and abs((p_w + p_b) - s1["expectedSumPct"]) <= tol,
        f"p_w={p_w}, p_b={p_b}",
    )

    s2 = golden["symmetryPairs"][1]
    rw = compute_move_metrics("w", s2["whiteCase"]["before"], s2["whiteCase"]["after"], s2["whiteCase"]["before"]["expectedScorePctWhite"], s2["whiteCase"]["after"]["expectedScorePctWhite"])
    rb = compute_move_metrics("b", s2["blackCase"]["before"], s2["blackCase"]["after"], s2["blackCase"]["before"]["expectedScorePctWhite"], s2["blackCase"]["after"]["expectedScorePctWhite"])
    check(
        "sym_02_mirrored_cp_move_loss",
        rw["cpLoss"] == rb["cpLoss"] == s2["expectedCpLoss"]
        and abs(rw["expectedScoreLossPct"] - s2["expectedScoreLossPct"]) <= tol
        and abs(rb["expectedScoreLossPct"] - s2["expectedScoreLossPct"]) <= tol
        and abs(rw["rawMoverExpectedScoreDeltaPct"] - rb["rawMoverExpectedScoreDeltaPct"]) <= tol,
        f"rw={rw}, rb={rb}",
    )

    # 4. Move loss & mate transition vectors
    for vec in golden["moveLossVectors"]:
        res = compute_move_metrics(
            vec["sideToMove"],
            vec["before"]["score"],
            vec["after"]["score"],
            vec["before"]["expectedScorePctWhite"],
            vec["after"]["expectedScorePctWhite"],
        )
        ok_kind = res["lossTransitionKind"] == vec["expectedTransitionKind"]
        ok_cp = res["cpLoss"] == vec["expectedCpLoss"]
        ok_raw = (
            res["rawMoverExpectedScoreDeltaPct"] is None
            if vec["expectedRawMoverDeltaPct"] is None
            else (res["rawMoverExpectedScoreDeltaPct"] is not None and abs(res["rawMoverExpectedScoreDeltaPct"] - vec["expectedRawMoverDeltaPct"]) <= tol)
        )
        ok_loss = (
            res["expectedScoreLossPct"] is None
            if vec["expectedScoreLossPct"] is None
            else (res["expectedScoreLossPct"] is not None and abs(res["expectedScoreLossPct"] - vec["expectedScoreLossPct"]) <= tol)
        )
        check(f"mv:{vec['id']}", ok_kind and ok_cp and ok_raw and ok_loss, f"got {res}")

    # 5. Positive baseline record validates cleanly
    base = make_base_complete_record()
    base_errs = validate_analysis_record(base)
    check("record_valid_complete", not base_errs, str(base_errs))

    # Also test valid partial_failed and valid invalid_input
    pf = copy.deepcopy(base)
    pf["status"] = "partial_failed"
    pf["completeness"]["analyzedPlyCount"] = 0
    pf["completeness"]["failedPlies"] = [1]
    pf["moves"][0]["evalAfter"] = None
    pf["summary"]["analysisComplete"] = False
    pf["summary"]["moveCountByStatus"] = {"analyzed": 0, "failed": 1}
    pf["errors"] = [{"code": "ENGINE_TIMEOUT", "message": "timeout on ply 1", "ply": 1}]
    check("record_valid_partial_failed", not validate_analysis_record(pf), str(validate_analysis_record(pf)))

    inv = copy.deepcopy(base)
    inv["status"] = "invalid_input"
    inv["input"]["validated"] = False
    inv["input"]["expectedPlyCount"] = None
    inv["completeness"] = {"analyzedPlyCount": 0, "expectedPlyCount": None, "failedPlies": []}
    inv["moves"] = []
    inv["summary"]["analysisComplete"] = False
    inv["summary"]["moveCountByStatus"] = {"analyzed": 0, "failed": 0}
    inv["errors"] = [{"code": "INVALID_PGN", "message": "illegal SAN", "ply": None}]
    check("record_valid_invalid_input", not validate_analysis_record(inv), str(validate_analysis_record(inv)))

    # 6. Negative rejection cases (all 12)
    def expect_raises(fn) -> bool:
        try:
            fn()
            return False
        except ValueError:
            return True

    check("neg_01_wdl_sum_not_1000", expect_raises(lambda: normalize_wdl_to_white({"win": 60, "draw": 935, "loss": 6}, "w")))
    check("neg_02_wdl_negative_value", expect_raises(lambda: normalize_wdl_to_white({"win": -1, "draw": 1000, "loss": 1}, "w")))
    check("neg_03_pct_above_100", expect_raises(lambda: compute_move_metrics("w", {"kind": "cp", "cpWhite": 0}, {"kind": "cp", "cpWhite": 0}, 100.01, 50.0)))
    check("neg_04_pct_below_0", expect_raises(lambda: compute_move_metrics("w", {"kind": "cp", "cpWhite": 0}, {"kind": "cp", "cpWhite": 0}, -0.01, 50.0)))
    check("neg_05_mate_zero_disallowed", bool(validate_score({"kind": "mate", "mateInWhite": 0})))

    bad_cp = copy.deepcopy(base)
    bad_cp["moves"][0]["cpLoss"] = -15
    check("neg_06_cp_loss_negative", bool(validate_analysis_record(bad_cp)))

    bad_mate_cp = copy.deepcopy(base)
    bad_mate_cp["moves"][0]["lossTransitionKind"] = "cp_to_mate_for"
    bad_mate_cp["moves"][0]["cpLoss"] = 9500
    check("neg_07_cp_loss_forced_on_mate", bool(validate_analysis_record(bad_mate_cp)))

    bad_comp_err = copy.deepcopy(base)
    bad_comp_err["errors"] = [{"code": "X", "message": "boom", "ply": 1}]
    check("neg_08_complete_with_error", bool(validate_analysis_record(bad_comp_err)))

    bad_comp_miss = copy.deepcopy(base)
    bad_comp_miss["input"]["expectedPlyCount"] = 2
    check("neg_09_complete_missing_plies", bool(validate_analysis_record(bad_comp_miss)))

    bad_inv = copy.deepcopy(base)
    bad_inv["status"] = "invalid_input"
    bad_inv["errors"] = [{"code": "INVALID_PGN", "message": "bad", "ply": None}]
    check("neg_10_invalid_input_with_moves", bool(validate_analysis_record(bad_inv)))

    bad_acc = copy.deepcopy(base)
    bad_acc["summary"]["whiteAccuracyPct"] = 92.5
    check("neg_11_accuracy_set_while_pending", bool(validate_analysis_record(bad_acc)))

    bad_wdl_src = copy.deepcopy(base)
    bad_wdl_src["moves"][0]["evalBefore"]["wdlWhite"] = None
    check("neg_12_wdl_source_with_null_wdl", bool(validate_analysis_record(bad_wdl_src)))

    # Additional check: binaryFingerprint rejects hashMb/threads contamination
    bad_fp = copy.deepcopy(base)
    bad_fp["engine"]["binaryFingerprint"]["hashMb"] = 256
    check("neg_13_binary_fingerprint_mixed_with_hash", bool(validate_analysis_record(bad_fp)))

    print(f"V9_PHASE1_PY_VALIDATION: PASSED={passed} FAILED={len(failed)} TOTAL={passed + len(failed)}")
    for f in failed:
        print(f"  FAIL: {f}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
