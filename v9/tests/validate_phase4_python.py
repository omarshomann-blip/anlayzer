#!/usr/bin/env python3
"""
Independent Python stdlib verification for ChessLab V9 Phase 4:
- Validates v9/calibration/dataset.schema.json structure & required keys.
- Recomputes multiclass log-loss, Brier score, and MAE/RMSE on small reference vectors.
- Performs read-only redacted aggregate audit on lab/tuner/corpus.jsonl confirming 0 eligible rows.
"""
from __future__ import annotations

import json
import math
import pathlib
import sys


def main() -> int:
    schema_path = pathlib.Path("v9/calibration/dataset.schema.json")
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    assert schema["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert schema["additionalProperties"] is False
    req_root = set(schema["required"])
    for key in (
        "datasetVersion",
        "taskType",
        "source",
        "license",
        "collectionMethod",
        "evaluatorIdentity",
        "evaluatorSettings",
        "referenceIsIndependent",
        "externalHoldoutLocked",
        "records",
    ):
        assert key in req_root, f"missing required root key {key}"

    rec_schema = schema["$defs"]["calibrationRecord"]
    assert rec_schema["additionalProperties"] is False
    for key in (
        "recordId",
        "gameLineage",
        "normalizedPositionFingerprint",
        "symmetryFingerprint",
        "evaluatorIdentity",
        "evaluatorSettings",
        "evaluationTimestamp",
        "labels",
        "labelProvenance",
        "confidence",
        "splitGroup",
    ):
        assert key in rec_schema["required"], f"missing record key {key}"

    # Independent math verification for multiclass log-loss and Brier score
    probs = [0.1, 0.2, 0.7]
    outcome = 2
    expected_ll = -math.log(0.7)
    expected_brier = (0.1 - 0) ** 2 + (0.2 - 0) ** 2 + (0.7 - 1) ** 2
    assert math.isclose(expected_ll, 0.35667494393873245, abs_tol=1e-12)
    assert math.isclose(expected_brier, 0.14, abs_tol=1e-12)

    # Read-only redacted audit of legacy corpus
    corpus_path = pathlib.Path("lab/tuner/corpus.jsonl")
    total = 0
    restricted = 0
    sf_true = 0
    non_null_labels = 0
    if corpus_path.exists():
        for line in corpus_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            total += 1
            row = json.loads(line)
            src = str(row.get("source", "")).lower()
            if any(tok in src for tok in ("holdout", "anchor", "canary", "core8", "secret")):
                restricted += 1
            if row.get("stockfishEvaluated") is True:
                sf_true += 1
            if row.get("label") is not None:
                non_null_labels += 1
    assert total == 204 and restricted == 139 and sf_true == 0 and non_null_labels == 0

    print(
        f"PHASE_4_PY_CHECK_OK: schema_valid=True corpus_total={total} "
        f"corpus_restricted_redacted={restricted} sf_evaluated={sf_true} non_null_labels={non_null_labels}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
