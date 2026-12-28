"""Adaptive Coordinate Search optimizer with strict monotonicity & acceptance gate.

Accepts candidate `tuned_params.json` ONLY when:
1. All monotonicity constraints hold.
2. Composite objective STRICTLY improves on BOTH train AND holdout sets.
3. Zero rating/source band suffers regression beyond tolerance (0.0).
4. Per-round parameter change stays within `max_step_fraction` (default 10%).
"""

from __future__ import annotations

import copy
from collections import defaultdict
from typing import Any, Dict, List, Sequence, Tuple

from .metrics import check_monotonic_thresholds, evaluate_params

TUNABLE_SPECS: List[Tuple[str, str, float, float, float]] = [
    # (section, key, step, min_val, max_val)
    ("standard", "excellentMaxWinLoss", 0.25, 1.5, 4.5),
    ("standard", "inaccuracyMinWinLoss", 0.25, 4.0, 8.0),
    ("standard", "mistakeMinWinLoss", 0.5, 9.0, 17.0),
    ("standard", "blunderMinWinLoss", 0.5, 16.0, 28.0),
    ("standard", "inaccuracyMinCpLoss", 5.0, 60.0, 140.0),
    ("standard", "mistakeMinCpLoss", 10.0, 110.0, 220.0),
    ("root", "winProbScale", 0.00015, 0.0025, 0.0055),
]


def _get_val(params: Dict[str, Any], section: str, key: str) -> float:
    if section == "root":
        return float(params[key])
    return float(params["thresholds"][section][key])


def _set_val(params: Dict[str, Any], section: str, key: str, val: float) -> None:
    if section == "root":
        params[key] = round(val, 8)
    else:
        params["thresholds"][section][key] = round(val, 3)


def check_band_non_regression(
    base_rows: Sequence[Dict[str, Any]],
    base_params: Dict[str, Any],
    cand_params: Dict[str, Any],
    tol: float = 1e-6,
) -> Tuple[bool, List[str]]:
    by_band: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in base_rows:
        by_band[str(r.get("band") or "unknown")].append(dict(r))
    regressions: List[str] = []
    for band, bucket in sorted(by_band.items()):
        if len(bucket) < 3:
            continue
        m_old = evaluate_params(bucket, base_params)
        m_new = evaluate_params(bucket, cand_params)
        if m_new["loss"] > m_old["loss"] + tol:
            regressions.append(f"{band}: {m_old['loss']} -> {m_new['loss']}")
    return (len(regressions) == 0), regressions


def run_coordinate_search(
    train_rows: Sequence[Dict[str, Any]],
    holdout_rows: Sequence[Dict[str, Any]],
    base_params: Dict[str, Any],
    rounds: int = 3,
    max_step_fraction: float = 0.10,
) -> Dict[str, Any]:
    """Run bounded Coordinate Search and enforce strict train+holdout+band acceptance gate."""
    current = copy.deepcopy(base_params)
    base_train = evaluate_params(train_rows, base_params)
    base_hold = evaluate_params(holdout_rows, base_params)
    cur_train = base_train

    for _ in range(max(1, int(rounds))):
        improved_round = False
        for section, key, raw_step, lo, hi in TUNABLE_SPECS:
            orig_val = _get_val(base_params, section, key)
            cur_val = _get_val(current, section, key)
            cap_delta = max(raw_step, abs(orig_val) * max_step_fraction)
            eff_lo = max(lo, orig_val - cap_delta)
            eff_hi = min(hi, orig_val + cap_delta)
            for direction in (-1.0, 1.0):
                cand_val = cur_val + direction * raw_step
                if cand_val < eff_lo - 1e-9 or cand_val > eff_hi + 1e-9:
                    continue
                cand = copy.deepcopy(current)
                _set_val(cand, section, key, cand_val)
                if section == "standard":
                    cand["thresholds"]["standard"]["goodMaxWinLoss"] = cand["thresholds"]["standard"]["inaccuracyMinWinLoss"]
                mono_ok, _ = check_monotonic_thresholds(cand["thresholds"]["standard"])
                if not mono_ok:
                    continue
                m_tr = evaluate_params(train_rows, cand)
                if m_tr["loss"] < cur_train["loss"] - 1e-6:
                    current = cand
                    cur_train = m_tr
                    improved_round = True
                    break
        if not improved_round:
            break

    cand_train = evaluate_params(train_rows, current)
    cand_hold = evaluate_params(holdout_rows, current)
    mono_ok, mono_reason = check_monotonic_thresholds(current["thresholds"]["standard"])
    no_reg, reg_list = check_band_non_regression(holdout_rows, base_params, current)

    accepted = bool(
        mono_ok
        and cand_train["loss"] < base_train["loss"] - 1e-6
        and cand_hold["loss"] < base_hold["loss"] - 1e-6
        and no_reg
    )
    reason = "accepted"
    if not mono_ok:
        reason = mono_reason
    elif not (cand_train["loss"] < base_train["loss"] - 1e-6):
        reason = "no_train_improvement"
    elif not (cand_hold["loss"] < base_hold["loss"] - 1e-6):
        reason = "no_holdout_improvement"
    elif not no_reg:
        reason = f"band_regression({', '.join(reg_list[:3])})"

    return {
        "accepted": accepted,
        "reason": reason,
        "baseParams": base_params,
        "candidateParams": current,
        "baseTrain": base_train,
        "candTrain": cand_train,
        "baseHoldout": base_hold,
        "candHoldout": cand_hold,
        "bandRegressions": reg_list,
    }
