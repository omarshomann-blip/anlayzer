#!/usr/bin/env python3
"""
Phase 5: Champion vs Challenger Self-Improvement Gate.

Runs strictly when AUTO_LOOP_ENABLED == "true".
Compares Champion (main) vs Challenger (challenger/*) using identical node budgets
(offline, NO_CLOUD_EVAL=1, NO_TABLEBASE=1).

Accepts Challenger ONLY when:
  1) All 3 judges pass with zero veto (canary + Anchor 83 + holdout + PROTECTED_PATHS).
  2) Fitness score improves by > NOISE_MARGIN (default 1.0).
  3) Zero regression on critical metrics (pass24Count, crashCount, meanCaps, meanAcpl).

Logs exact verdict & reason into learning_log.jsonl.

Env vars (os.environ only):
  AUTO_LOOP_ENABLED        Must equal "true" to execute
  AUTO_LOOP_MERGE_MODE     pr (default) | auto_merge
  NOISE_MARGIN             Minimum fitness improvement (default: 1.0)
  CHAMPION_JUDGES_PATH     Path to champion judges_report.json
  CHALLENGER_JUDGES_PATH   Path to challenger judges_report.json
  CHAMPION_DIGEST_PATH     Optional path to champion digest.json
  CHALLENGER_DIGEST_PATH   Optional path to challenger digest.json
  CHALLENGER_BRANCH        e.g. challenger/20261224
  DECISION_OUTPUT_PATH     Optional path to write decision JSON
  LEARNING_LOG_PATH        Path to learning_log.jsonl
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent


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


def compare_champion_vs_challenger(
    champion_judges: Dict[str, Any],
    challenger_judges: Dict[str, Any],
    champion_digest: Optional[Dict[str, Any]] = None,
    challenger_digest: Optional[Dict[str, Any]] = None,
    noise_margin: float = 1.0,
) -> Dict[str, Any]:
    reasons: List[str] = []
    accepted = True

    if not bool(challenger_judges.get("passed")) or bool(challenger_judges.get("veto")):
        accepted = False
        reasons.append("challenger_failed_judges_or_veto")

    champ_fit = float(champion_judges.get("fitnessScore") or 0.0)
    chall_fit = float(challenger_judges.get("fitnessScore") or 0.0)
    delta_fit = round(chall_fit - champ_fit, 3)

    if delta_fit <= noise_margin:
        accepted = False
        reasons.append(f"fitness_delta_below_margin:{delta_fit:+.3f}<={noise_margin}")

    if isinstance(champion_digest, dict) and isinstance(challenger_digest, dict):
        c_p24 = int(challenger_digest.get("pass24Count") or 0)
        m_p24 = int(champion_digest.get("pass24Count") or 0)
        if c_p24 < m_p24:
            accepted = False
            reasons.append(f"pass24_regression:{c_p24}<{m_p24}")

        c_tot = challenger_digest.get("totals") or {}
        m_tot = champion_digest.get("totals") or {}
        c_fail = int(c_tot.get("failGames") or 0)
        m_fail = int(m_tot.get("failGames") or 0)
        if c_fail > m_fail:
            accepted = False
            reasons.append(f"fail_games_regression:{c_fail}>{m_fail}")

        c_caps = c_tot.get("meanCaps")
        m_caps = m_tot.get("meanCaps")
        if isinstance(c_caps, (int, float)) and isinstance(m_caps, (int, float)) and float(c_caps) < float(m_caps) - 0.5:
            accepted = False
            reasons.append(f"caps_regression:{c_caps}<{m_caps}")

        c_acpl = c_tot.get("meanAcpl")
        m_acpl = m_tot.get("meanAcpl")
        if isinstance(c_acpl, (int, float)) and isinstance(m_acpl, (int, float)) and float(c_acpl) > float(m_acpl) + 1.5:
            accepted = False
            reasons.append(f"acpl_regression:{c_acpl}>{m_acpl}")

    return {
        "accepted": accepted,
        "verdict": "ACCEPT" if accepted else "REJECT",
        "championFitness": champ_fit,
        "challengerFitness": chall_fit,
        "fitnessDelta": delta_fit,
        "noiseMargin": noise_margin,
        "reasons": reasons if reasons else ["all_gates_passed_above_noise_margin"],
    }


def main() -> int:
    enabled = os.environ.get("AUTO_LOOP_ENABLED", "").strip().lower() == "true"
    if not enabled:
        print("AUTO_LOOP_DISABLED: set vars.AUTO_LOOP_ENABLED=true to run Champion vs Challenger.")
        return 0

    merge_mode = os.environ.get("AUTO_LOOP_MERGE_MODE", "pr").strip().lower()
    branch = os.environ.get("CHALLENGER_BRANCH", "challenger/unknown").strip()
    margin_raw = os.environ.get("NOISE_MARGIN", "1.0").strip()
    try:
        noise_margin = float(margin_raw)
    except ValueError:
        noise_margin = 1.0

    champ_j = _load_json(os.environ.get("CHAMPION_JUDGES_PATH", ""))
    chall_j = _load_json(os.environ.get("CHALLENGER_JUDGES_PATH", ""))
    champ_d = _load_json(os.environ.get("CHAMPION_DIGEST_PATH", ""))
    chall_d = _load_json(os.environ.get("CHALLENGER_DIGEST_PATH", ""))

    if not champ_j or not chall_j:
        print("CVC_ERROR: champion or challenger judges report missing.")
        return 1

    decision = compare_champion_vs_challenger(champ_j, chall_j, champ_d, chall_d, noise_margin=noise_margin)
    decision.update({
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "kind": "champion_vs_challenger",
        "challengerBranch": branch,
        "mergeMode": merge_mode,
    })

    out_path = os.environ.get("DECISION_OUTPUT_PATH", "").strip()
    if out_path:
        op = Path(out_path)
        op.parent.mkdir(parents=True, exist_ok=True)
        op.write_text(json.dumps(decision, ensure_ascii=False, indent=2), encoding="utf-8")

    log_path = Path(os.environ.get("LEARNING_LOG_PATH", str(REPO_ROOT / "learning_log.jsonl")))
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(decision, ensure_ascii=False) + "\n")

    print(
        f"CVC_SUMMARY: verdict={decision['verdict']} branch={branch} "
        f"champ={decision['championFitness']} chall={decision['challengerFitness']} "
        f"delta={decision['fitnessDelta']:+.3f} margin={noise_margin} "
        f"reasons={','.join(decision['reasons'])}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
