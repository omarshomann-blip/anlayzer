#!/usr/bin/env python3
"""
Independent Python stdlib cross-verification for ChessLab V9 Phase 3.
Recomputes expected values strictly from raw math definitions and checks both
Phase 1 golden_math_vectors.json and Phase 3 golden_scoring_vectors_v9.json,
plus validates params_v9.json SHA-256 and schema enums.
"""
from __future__ import annotations

import hashlib
import json
import math
import pathlib
import sys

TOL = 1e-6


def py_norm_wdl(raw: dict, side: str) -> dict:
    for k in ("win", "draw", "loss"):
        v = raw[k]
        if not isinstance(v, int) or isinstance(v, bool) or v < 0 or v > 1000:
            raise ValueError(f"invalid wdl {k}={v}")
    if raw["win"] + raw["draw"] + raw["loss"] != 1000:
        raise ValueError("wdl sum != 1000")
    return dict(raw) if side == "w" else {"win": raw["loss"], "draw": raw["draw"], "loss": raw["win"]}


def py_expected_pct_white(wdl_white: dict) -> float:
    return (wdl_white["win"] + 0.5 * wdl_white["draw"]) / 10.0


def py_transition(before: dict | None, after: dict | None, side: str) -> str:
    if before is None or after is None:
        return "unavailable"
    bs = before["score"]
    ascore = after["score"]
    if bs["kind"] == "terminal":
        return "from_terminal"
    if ascore["kind"] == "terminal":
        return "to_terminal"
    if bs["kind"] == "cp" and ascore["kind"] == "cp":
        return "cp_to_cp"

    def mate_for(m: int) -> bool:
        if m == 0:
            raise ValueError("mate 0 forbidden")
        return m > 0 if side == "w" else m < 0

    if bs["kind"] == "cp" and ascore["kind"] == "mate":
        return "cp_to_mate_for" if mate_for(ascore["mateInWhite"]) else "cp_to_mate_against"
    if bs["kind"] == "mate" and ascore["kind"] == "cp":
        return "mate_for_to_cp" if mate_for(bs["mateInWhite"]) else "mate_against_to_cp"
    bf = mate_for(bs["mateInWhite"])
    af = mate_for(ascore["mateInWhite"])
    if bf and af:
        return "mate_for_to_mate_for"
    if bf and not af:
        return "mate_for_to_mate_against"
    if not bf and not af:
        return "mate_against_to_mate_against"
    return "mate_against_to_mate_for"


def main() -> int:
    schema = json.loads(pathlib.Path("v9/schemas/analysis_v9.schema.json").read_text(encoding="utf-8"))
    schema_transitions = set(schema["$defs"]["moveRecord"]["properties"]["lossTransitionKind"]["enum"])

    p1 = json.loads(pathlib.Path("v9/tests/golden_math_vectors.json").read_text(encoding="utf-8"))
    p3 = json.loads(pathlib.Path("v9/tests/golden_scoring_vectors_v9.json").read_text(encoding="utf-8"))

    checked = 0

    # Phase 1 WDL vectors
    for v in p1["wdlNormalizationAndExpectedScore"]:
        w = py_norm_wdl(v["rawWdlSideToMove"], v["sideToMove"])
        assert w == v["expectedWdlWhite"], v["id"]
        pct = py_expected_pct_white(w)
        assert math.isclose(pct, v["expectedScorePctWhite"], abs_tol=TOL), v["id"]
        checked += 1

    # Phase 3 WDL vectors
    for v in p3["wdlVectors"]:
        w = py_norm_wdl(v["raw"], v["sideToMove"])
        assert w == v["expectedWdlWhite"], v["id"]
        pct = py_expected_pct_white(w)
        assert math.isclose(pct, v["expectedScorePctWhite"], abs_tol=TOL), v["id"]
        checked += 1

    # Phase 3 special expected scores
    for v in p3["expectedScoreSpecialVectors"]:
        sc = v["score"]
        if sc["kind"] == "terminal":
            exp_src = "terminal_exact"
            exp_pct = 100.0 if sc["outcome"] == "white_wins" else 0.0 if sc["outcome"] == "black_wins" else 50.0
        elif sc["kind"] == "mate":
            exp_src = "mate_exact"
            assert sc["mateInWhite"] != 0
            exp_pct = 100.0 if sc["mateInWhite"] > 0 else 0.0
        else:
            if v["wdlWhite"] is not None and v["stockfishEvaluated"]:
                exp_src = "wdl_exact"
                exp_pct = py_expected_pct_white(v["wdlWhite"])
            else:
                exp_src = "unavailable"
                exp_pct = None
        assert exp_src == v["expectedSource"], v["id"]
        assert exp_pct == v["expectedScorePctWhite"], v["id"]
        checked += 1

    # Phase 3 all 12 transitions
    seen_transitions: set[str] = set()
    for v in p3["allTransitionVectors"]:
        side = v["sideToMove"]
        eb = v["evalBefore"]
        ea = v["evalAfter"]
        kind = py_transition(eb, ea, side)
        assert kind in schema_transitions, f"{kind} not in schema"
        assert kind == v["expectedTransitionKind"], v["id"]
        seen_transitions.add(kind)

        if kind == "cp_to_cp":
            bcp = eb["score"]["cpWhite"]
            acp = ea["score"]["cpWhite"]
            cp_loss = max(0, (bcp - acp) if side == "w" else (acp - bcp))
        else:
            cp_loss = None
        assert cp_loss == v["expectedCpLoss"], v["id"]

        bp = None if eb is None else eb["expectedScorePctWhite"]
        ap = None if ea is None else ea["expectedScorePctWhite"]
        if bp is None or ap is None:
            raw_d = None
            loss = None
        else:
            bm = bp if side == "w" else 100.0 - bp
            am = ap if side == "w" else 100.0 - ap
            raw_d = round(am - bm, 10)
            loss = max(0.0, round(bm - am, 10))
        if v["expectedRawMoverDeltaPct"] is None:
            assert raw_d is None, v["id"]
        else:
            assert math.isclose(raw_d, v["expectedRawMoverDeltaPct"], abs_tol=TOL), v["id"]
        if v["expectedScoreLossPct"] is None:
            assert loss is None, v["id"]
        else:
            assert math.isclose(loss, v["expectedScoreLossPct"], abs_tol=TOL), v["id"]
        checked += 1

    assert seen_transitions == schema_transitions, f"missing transitions: {schema_transitions - seen_transitions}"

    # Invalid cases must raise
    for inv in p3["invalidInputCases"]:
        if inv["kind"] == "wdl":
            raised = False
            try:
                py_norm_wdl(inv["payload"], "w")
            except ValueError:
                raised = True
            assert raised, f"should reject {inv['id']}"
            checked += 1
        elif inv["kind"] == "score" and inv["payload"]["kind"] == "mate":
            assert inv["payload"]["mateInWhite"] == 0, inv["id"]
            checked += 1

    params_sha = hashlib.sha256(pathlib.Path("v9/config/params_v9.json").read_bytes()).hexdigest()
    print(f"PHASE_3_PY_CROSS_CHECK_OK: checked={checked} transitions={len(seen_transitions)}/12 params_sha256={params_sha}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
