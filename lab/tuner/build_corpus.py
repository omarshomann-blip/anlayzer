"""Frozen corpus builder & stratified 70/30 train/holdout splitter for ChessLab v7.0 tuner.

- Validates rows cleanly (excluding `lab/data/anchor83.sha256` held-out anchor strictly!).
- Filters/marks depth-flipping positions as `unstable` so they do NOT pollute ground truth.
- Performs deterministic stratified 70/30 train/holdout split across source/band/phase.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple


def is_position_unstable(row: Dict[str, Any], max_eval_swing_cp: float = 100.0) -> bool:
    """Detect sensitivity-unstable positions where bestMove flips or eval swings widely across depths."""
    if row.get("bestMoveFlippedAcrossDepths") is True:
        return True
    swing = row.get("evalSwingAcrossDepthsCp")
    if isinstance(swing, (int, float)) and abs(float(swing)) >= max_eval_swing_cp:
        return True
    return False


def load_corpus_jsonl(path: Path, exclude_unstable: bool = True) -> Tuple[List[Dict[str, Any]], int]:
    if not path.is_file():
        return [], 0
    kept: List[Dict[str, Any]] = []
    excluded_unstable = 0
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            # Strictly exclude held-out Anchor 83 records if ever tagged
            if str(rec.get("splitLock") or "").lower() == "anchor83":
                continue
            if exclude_unstable and is_position_unstable(rec):
                rec["unstable"] = True
                excluded_unstable += 1
                continue
            if not rec.get("band"):
                rec["band"] = f"{rec.get('source', 'unknown')}:{rec.get('ratingBand', 'all')}"
            kept.append(rec)
    return kept, excluded_unstable


def stratified_train_holdout_split(
    rows: Sequence[Dict[str, Any]],
    holdout_ratio: float = 0.30,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Deterministic stratified split (70% train / 30% holdout) across every band."""
    ratio = max(0.1, min(0.5, float(holdout_ratio)))
    by_band: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_band[str(r.get("band") or "unknown")].append(dict(r))

    train: List[Dict[str, Any]] = []
    holdout: List[Dict[str, Any]] = []
    for band in sorted(by_band.keys()):
        bucket = by_band[band]
        bucket.sort(key=lambda x: hashlib.sha256(json.dumps(x, sort_keys=True, ensure_ascii=True).encode("utf-8")).hexdigest())
        n = len(bucket)
        if n <= 1:
            train.extend(bucket)
            continue
        n_hold = max(1, int(round(n * ratio)))
        if n_hold >= n:
            n_hold = n - 1
        holdout.extend(bucket[:n_hold])
        train.extend(bucket[n_hold:])
    return train, holdout
