"""Stdlib-only mathematical objectives for ChessLab tuner.

Includes:
- Inverse-frequency band weights (preventing dominant rating bands from drowning rare bands)
- Weighted ordinal classification error (heavier penalty for e.g. blunder vs best)
- Quadratic Weighted Kappa (QWK)
- Brier Score & Log-Loss for the Win% logistic curve
- Strict monotonicity verification
"""

from __future__ import annotations

import math
from collections import Counter
from typing import Any, Dict, List, Sequence, Tuple

CLASS_LABELS = ("best", "excellent", "good", "inaccuracy", "mistake", "blunder")
CLASS_TO_IDX = {c: i for i, c in enumerate(CLASS_LABELS)}


def check_monotonic_thresholds(std: Dict[str, float]) -> Tuple[bool, str]:
    exc = float(std.get("excellentMaxWinLoss", 3.5))
    inacc = float(std.get("inaccuracyMinWinLoss", 5.0))
    mist = float(std.get("mistakeMinWinLoss", 13.0))
    blund = float(std.get("blunderMinWinLoss", 20.0))
    if not (0.0 < exc <= inacc < mist < blund < 60.0):
        return False, f"monotonicity failed: exc={exc}, inacc={inacc}, mist={mist}, blund={blund}"
    inacc_cp = float(std.get("inaccuracyMinCpLoss", 100.0))
    mist_cp = float(std.get("mistakeMinCpLoss", 150.0))
    if not (20.0 <= inacc_cp < mist_cp <= 400.0):
        return False, f"cp monotonicity failed: inacc_cp={inacc_cp}, mist_cp={mist_cp}"
    return True, "ok"


def classify_with_params(win_loss_pct: float, cp_loss: float, std: Dict[str, float]) -> str:
    if win_loss_pct <= 0.0 and cp_loss <= 0.0:
        return "best"
    if win_loss_pct >= float(std["blunderMinWinLoss"]):
        return "blunder"
    if win_loss_pct >= float(std["mistakeMinWinLoss"]) or (
        cp_loss >= float(std.get("mistakeMinCpLoss", 150.0))
        and win_loss_pct >= float(std.get("subWinLossCpMistakeFloor", 7.0))
    ):
        return "mistake"
    if win_loss_pct >= float(std["inaccuracyMinWinLoss"]) or (
        cp_loss >= float(std.get("inaccuracyMinCpLoss", 100.0))
        and win_loss_pct >= float(std.get("subWinLossCpInaccuracyFloor", 4.0))
    ):
        return "inaccuracy"
    if win_loss_pct <= float(std["excellentMaxWinLoss"]):
        return "excellent"
    return "good"


def compute_band_weights(rows: Sequence[Dict[str, Any]]) -> Dict[str, float]:
    counts = Counter(str(r.get("band") or "unknown") for r in rows)
    if not counts:
        return {}
    n_total = float(len(rows))
    k = float(len(counts))
    return {b: n_total / (k * float(c)) for b, c in counts.items()}


def quadratic_weighted_kappa(y_true: Sequence[int], y_pred: Sequence[int], num_classes: int = 6) -> float:
    n = len(y_true)
    if n == 0 or len(y_pred) != n:
        return 0.0
    o = [[0.0] * num_classes for _ in range(num_classes)]
    ht = [0.0] * num_classes
    hp = [0.0] * num_classes
    for t, p in zip(y_true, y_pred):
        ti = max(0, min(num_classes - 1, int(t)))
        pi = max(0, min(num_classes - 1, int(p)))
        o[ti][pi] += 1.0
        ht[ti] += 1.0
        hp[pi] += 1.0
    denom_norm = float((num_classes - 1) ** 2)
    num = 0.0
    den = 0.0
    for i in range(num_classes):
        for j in range(num_classes):
            w = ((i - j) ** 2) / denom_norm
            e = (ht[i] * hp[j]) / float(n)
            num += w * o[i][j]
            den += w * e
    if den <= 1e-12:
        return 1.0 if num <= 1e-12 else 0.0
    return 1.0 - (num / den)


def win_prob_logistic(cp_white: float, scale: float) -> float:
    clamped = max(-4000.0, min(4000.0, float(cp_white)))
    return 1.0 / (1.0 + math.exp(-scale * clamped))


def brier_and_logloss(rows: Sequence[Dict[str, Any]], win_scale: float) -> Tuple[float, float]:
    """Compute Brier Score and Log-Loss for rows carrying `cpWhite` and `outcome` in {0.0, 0.5, 1.0}."""
    labeled = [r for r in rows if r.get("cpWhite") is not None and r.get("outcome") is not None]
    if not labeled:
        return 0.0, 0.0
    brier_sum = 0.0
    ll_sum = 0.0
    eps = 1e-6
    for r in labeled:
        p = max(eps, min(1.0 - eps, win_prob_logistic(float(r["cpWhite"]), win_scale)))
        y = max(0.0, min(1.0, float(r["outcome"])))
        brier_sum += (p - y) ** 2
        ll_sum += -(y * math.log(p) + (1.0 - y) * math.log(1.0 - p))
    n = float(len(labeled))
    return brier_sum / n, ll_sum / n


def validate_win_loss_pct(val: Any, declared_unit: str = "percent_0_100") -> float:
    """Validate explicit percentage unit (`0.0..100.0`) without guessing ratio vs percent."""
    unit_low = str(declared_unit or "percent_0_100").strip().lower()
    if unit_low not in ("percent_0_100", "percent", "%"):
        raise ValueError(f"Unsupported winLoss unit: {declared_unit!r} (expected percent_0_100)")
    if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(float(val)):
        raise ValueError(f"Invalid winLossPct value: {val!r}")
    wl = float(val)
    if wl < 0.0 or wl > 100.0:
        raise ValueError(f"winLossPct out of [0, 100] range: {wl}")
    return wl


def evaluate_params(rows: Sequence[Dict[str, Any]], params: Dict[str, Any]) -> Dict[str, float]:
    std = ((params.get("thresholds") or {}).get("standard")) or {}
    scale = float(params.get("winProbScale") or 0.00368208)
    weights = compute_band_weights(rows)
    y_true: List[int] = []
    y_pred: List[int] = []
    w_ord_sum = 0.0
    w_tot = 0.0

    for r in rows:
        label = str(r.get("label") or r.get("oracleLabel") or "").lower()
        if label not in CLASS_TO_IDX:
            continue
        raw_wl = r.get("winLossPct")
        if raw_wl is None:
            raw_wl = r.get("winLoss")
        if raw_wl is None:
            continue
        wl_pct = validate_win_loss_pct(raw_wl, str(r.get("winLossUnit") or "percent_0_100"))
        t_idx = CLASS_TO_IDX[label]
        p_cls = classify_with_params(wl_pct, float(r.get("cpLoss") or 0.0), std)
        p_idx = CLASS_TO_IDX[p_cls]
        w = weights.get(str(r.get("band") or "unknown"), 1.0)
        # Heavy quadratic penalty for severe inversions (e.g., blunder vs best)
        w_ord_sum += w * ((t_idx - p_idx) ** 2)
        w_tot += w
        y_true.append(t_idx)
        y_pred.append(p_idx)

    ordinal_mse = (w_ord_sum / w_tot) if w_tot > 0 else 0.0
    qwk = quadratic_weighted_kappa(y_true, y_pred, num_classes=len(CLASS_LABELS))
    brier, log_loss = brier_and_logloss(rows, scale)
    # Composite objective (lower is better)
    loss = ordinal_mse + 0.5 * (1.0 - qwk) + 0.8 * brier
    return {
        "loss": round(loss, 6),
        "ordinalMse": round(ordinal_mse, 6),
        "qwk": round(qwk, 6),
        "brier": round(brier, 6),
        "logLoss": round(log_loss, 6),
        "count": float(len(y_true)),
    }
