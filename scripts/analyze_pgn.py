#!/usr/bin/env python3
"""
Single-Source-of-Truth 2-stage backward-pass Stockfish PGN analyzer & report engine (Schema 4.4).
Lightweight CLI + Facade over `scripts/analyzer_core/` (ChessLab v8.0 mechanical decomposition).
- Zero logic, threshold, formula, or Arabic text changes vs original monolithic script.
- Reads PGN_INPUT, JOB_ID, DEPTH, GITHUB_RUN_ID, GITHUB_SHA, and optional offline benchmark flags directly from os.environ.
- Re-exports 100% of original public functions, classes, and constants for backward compatibility.
"""

import json
import os
import sys
from pathlib import Path
from typing import Optional

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

# Canonical constants mirrored explicitly for static bundle validators & anti-downgrade guards
SCHEMA_VERSION = "4.4"
SCRIPT_REV = 421
PROVIDER_ID = "github-actions"

from analyzer_core.engine_io import (
    DEFAULT_CONFIG,
    DEFAULT_CONFIG_PATH,
    MAX_SANE_ENGINE_DEPTH,
    OPENINGS_CACHE_PATH,
    OPENINGS_TSV_FILES,
    PIECE_VALUES,
    PIECE_VALUES_BY_SYM,
    PROVIDER_ID,
    SCHEMA_VERSION,
    SCRIPT_REV,
    VENDOR_OPENINGS_DIR,
    _apply_tuned_params_overlay,
    _deep_merge,
    _env_flag_enabled,
    _make_safe_local_terminal,
    _safe_quit_engine,
    _spawn_recovery_engine,
    analyse_position,
    attach_played_move_eval,
    build_engine_position,
    detect_terminal_type,
    evaluate_elapsed_throttle,
    evaluate_played_root_move,
    evaluate_terminal,
    evaluate_threat_on_board,
    find_stockfish,
    flip_tb_category,
    is_sacrifice_candidate,
    is_sane_engine_depth,
    load_review_config,
    lookup_tablebase,
    query_lichess_cloud_eval,
)
from analyzer_core.scoring import (
    aggregate_accuracy,
    clamp,
    clamp_cp_white,
    compute_balanced_move_accuracy,
    compute_calibrated_move_accuracy,
    compute_dynamic_window_size,
    compute_estimated_rating,
    compute_lichess_move_accuracy,
    compute_match_performance_rating,
    cp_to_win_percent,
    fen_key4,
    mate_to_ordered_cp_white,
    move_acc_lichess,
    score_dict_to_cp_equiv,
    score_to_white_dict,
    white_score_to_win_percent,
    win_white_from_cp,
)
from analyzer_core.mate_rules import (
    compute_move_win_and_cp_loss_v4,
    resolve_canonical_mate_info,
)
from analyzer_core.tactics_meta import (
    TACTIC_PRIORITY_ORDER,
    _attacker_holds_forced_mate,
    _cheapest_legal_capture_on_square,
    _compute_tsv_signature,
    _detect_back_rank_mate_strict,
    _detect_fork,
    _detect_pin_or_skewer,
    _detect_trapped_piece,
    _is_king_trapped_on_back_rank,
    _piece_was_already_hanging_on_before,
    _single_square_trade_net_loss,
    _step_pv,
    _translate_opening_segment,
    _valuable_slider_attacks,
    classify_endgame_type,
    compute_material_trace,
    detect_move_and_refutation_tactics,
    detect_strict_game_phase,
    detect_tactics_along_pv,
    inspect_verified_sacrifice,
    load_lichess_openings_fen_map,
    material_balance_for_side,
    query_lichess_opening_explorer,
    sanitize_move_tactics,
    trace_opening_from_map,
    translate_opening_name,
)
from analyzer_core.classifier import (
    _compute_confidence,
    _compute_engine_choice_rank,
    _compute_pv_gaps_and_alternatives,
    _compute_sharpness,
    classify_move_v4,
    classify_move_v4_with_rule,
)
from analyzer_core.reporting import (
    _build_audit_20_checks,
    _build_audit_24_checks,
    _build_coaching_for_side,
    _compute_player_summary_v4,
    _format_score_short,
    _safe_parse_elo,
    _std_dev,
    _to_worst_diagnostic,
    _uci_list_to_san,
    build_arabic_explanation_lines,
    build_match_summary_verdict_ar,
    check_accuracy_ordering,
    check_classification_invariants,
    check_determinism_budget_sanity,
    check_mate_threat_polarity,
    check_rating_calibration_sanity,
    check_runtime_budget_sanity,
    check_tactical_tag_hygiene,
    compute_practical_error_cost,
    compute_pro_metrics_for_side,
    compute_strict_comparison_counts,
    run_analysis,
)

def _write_invalid_input_result(job_id: str, reason: str, message: str) -> None:
    output_path = Path(f"results/{job_id}.json")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "jobId": job_id,
        "status": "invalid_input",
        "invalidInput": True,
        "reason": reason,
        "message": message,
        "positions": [],
    }
    output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"INVALID_INPUT ({reason}) for {job_id}: {message}")


def main() -> None:
    job_id = os.environ.get("JOB_ID", "").strip()
    if not job_id:
        raise SystemExit("Error: JOB_ID environment variable is required")

    pgn_text = os.environ.get("PGN_INPUT", "").strip()
    if not pgn_text:
        _write_invalid_input_result(job_id, "empty_pgn", "PGN_INPUT environment variable is empty")
        raise SystemExit(2)

    cfg = load_review_config()
    raw_depth = os.environ.get("DEPTH", "").strip()
    deep_depth: Optional[int] = None
    if raw_depth:
        try:
            deep_depth = max(12, min(26, int(raw_depth)))
        except ValueError:
            deep_depth = None

    benchmark_mode = _env_flag_enabled("BENCHMARK_MODE")
    no_cloud_eval = _env_flag_enabled("NO_CLOUD_EVAL") or benchmark_mode
    no_tablebase = _env_flag_enabled("NO_TABLEBASE") or benchmark_mode

    try:
        result = run_analysis(
            pgn_text=pgn_text,
            deep_depth=deep_depth,
            base_depth=None,
            job_id=job_id,
            config=cfg,
            benchmark_mode=benchmark_mode,
            no_cloud_eval=no_cloud_eval,
            no_tablebase=no_tablebase,
        )
    except ValueError as exc:
        msg = str(exc)
        if msg.startswith("invalid_input:") or msg in ("PGN has zero moves", "Invalid PGN text"):
            parts = msg.split(":", 2)
            reason = parts[1] if len(parts) >= 2 and msg.startswith("invalid_input:") else (
                "empty_pgn" if "zero moves" in msg else "invalid_pgn"
            )
            _write_invalid_input_result(job_id, reason, msg)
            raise SystemExit(2)
        raise

    output_path = Path(f"results/{job_id}.json")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_text = json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False)
    output_path.write_text(output_text, encoding="utf-8")
    print(
        f"Saved schema {SCHEMA_VERSION} (rev {SCRIPT_REV}) analysis for {job_id} to {output_path} "
        f"({len(result['positions'])} positions, engine={result['engineMeta']['engineName']})"
    )


if __name__ == "__main__":
    main()
