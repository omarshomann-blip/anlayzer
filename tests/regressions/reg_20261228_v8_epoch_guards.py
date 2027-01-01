"""Regression suite migrated from golden_test.py: epoch guards & root-cause invariants.

Covers:
1. Oracle depth gap (`oracleDepth < analyzerDepth`) routed to `inconclusive_depth` (never `classification_mismatch`).
2. Non-best move under forced mate against mover (`mateIn=-3`) never labeled `best` with `mateEvent=None`.
3. White-POV sign parity & `slower_mate` (delta 1..3) vs `delayed_mate` (delta >=4).
4. `evalDiffCp` strictly bounded across mate boundary (never 9735).
5. AI reviewer zero defect-creation authority (`validate_ai_defects` rejects all).
6. 4-family clustering cap (max 5 examples) and moves-only fingerprint ignoring PGN headers.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Dict

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))


def run_checks(ap: Any = None, config: Dict[str, Any] | None = None) -> None:
    if ap is None:
        import analyze_pgn as ap  # type: ignore[no-redef]
    if config is None:
        config = ap.load_review_config()

    from lab.core import ai_reviewer, oracle_verifier, storage

    # 1. Depth gap: oracleDepth < analyzerDepth must go to inconclusive_depth (never classification_mismatch)
    inconc = []
    ov_depth = oracle_verifier.compare_analyzer_with_oracle(
        analyzer_moves=[{
            "ply": 10,
            "san": "Nf3",
            "classification": "good",
            "depth": 20,
            "nodes": 500000,
            "cpBeforeWhite": 20,
            "cpAfterWhite": 10,
            "bestMoveSan": "e4",
            "winLoss": 0.5,
            "cpLoss": 10,
            "mateEvent": None,
        }],
        oracle_moves=[{
            "ply": 10,
            "san": "Nf3",
            "classification": "inaccuracy",
            "depth": 14,
            "nodes": 100000,
            "evalBeforeWhite": 120,
            "evalAfterWhite": 10,
            "bestSan": "e4",
            "winLoss": 0.08,
            "cpLossCapped": 110,
        }],
        game_id="v8_depth_gap",
        inconclusive_out=inconc,
    )
    assert not any(d.get("category") == "classification_mismatch" for d in ov_depth), ov_depth
    assert any(r.get("status") == "inconclusive_depth" for r in inconc), inconc

    # 2. D-D01AE79C: non-best move with oracleMateIn=-3 must never be labeled best with mateEvent=None
    wl_d01 = ap.compute_move_win_and_cp_loss_v4(
        eval_before={"cpWhite": None, "mateWhite": -3, "bestMove": "b3c2", "depth": 18},
        eval_after={"cpWhite": None, "mateWhite": -1, "depth": 18},
        mover_white=True,
        played_uci="b3d5",
        played_san="Bxd5",
        config=config,
    )
    cls_d01, _, _, _ = ap.classify_move_v4_with_rule(
        is_book=False,
        legal_moves_count=10,
        mover_white=True,
        played_uci="b3d5",
        played_san="Bxd5",
        best_move_uci="b3c2",
        win_before=wl_d01.get("winBefore", 0.0),
        win_loss=wl_d01.get("winLoss", 0.0),
        cp_loss=wl_d01.get("cpLoss", 0),
        mate_event=wl_d01.get("mateEvent"),
        pv_gap_win12=0.0,
        is_real_sacrifice=False,
        played_cp_mover=-1000,
        win_after=wl_d01.get("winAfter", 0.0),
        config=config,
    )
    assert not (cls_d01 == "best" and wl_d01.get("mateEvent") is None), (cls_d01, wl_d01)

    # 3. White-POV sign parity & slower_mate (delta 1..3) vs delayed_mate (delta >=4)
    wl_slow = ap.compute_move_win_and_cp_loss_v4(
        eval_before={"cpWhite": None, "mateWhite": 4, "bestMove": "a1a2", "depth": 18},
        eval_after={"cpWhite": None, "mateWhite": 6, "depth": 18},
        mover_white=True,
        played_uci="a1a3",
        played_san="Ra3",
        config=config,
    )
    assert wl_slow.get("mateEvent") == "slower_mate", wl_slow
    wl_delay = ap.compute_move_win_and_cp_loss_v4(
        eval_before={"cpWhite": None, "mateWhite": 4, "bestMove": "a1a2", "depth": 18},
        eval_after={"cpWhite": None, "mateWhite": 10, "depth": 18},
        mover_white=True,
        played_uci="a1a3",
        played_san="Ra3",
        config=config,
    )
    assert wl_delay.get("mateEvent") == "delayed_mate", wl_delay

    # 4. evalDiffCp strictly bounded across mate boundary (never 9735)
    wl_bound = ap.compute_move_win_and_cp_loss_v4(
        eval_before={"cpWhite": 265, "mateWhite": None, "bestMove": "e1f1", "depth": 18},
        eval_after={"cpWhite": None, "mateWhite": -3, "depth": 18},
        mover_white=True,
        played_uci="e1g1",
        played_san="O-O",
        config=config,
    )
    assert abs(wl_bound.get("evalDiffCp", 0)) <= 2000 and abs(wl_bound.get("evalDiffCp", 0)) != 9735, wl_bound

    # 5. AI reviewer cannot create defects (revoked authority)
    kept, rejected_cnt = ai_reviewer.validate_ai_defects(
        [{"category": "classification_mismatch", "gameId": "g1", "ply": 5, "san": "Nf3"}],
        game_id="g1",
        valid_plies={5},
    )
    assert kept == [] and rejected_cnt == 1, (kept, rejected_cnt)

    # 6. 4-family clustering cap (max 5 examples) + moves-only fingerprint ignores headers
    bucket_store: Dict[str, Any] = {}
    for i in range(7):
        storage.upsert_clustered_bucket(
            bucket_store,
            epoch_id="epoch-001",
            category="classification_mismatch",
            direction="over_penalize",
            canonical_rule="over_penalize_test",
            severity="significant",
            game_id=f"g_{i}",
            stratum=f"{'sf' if i % 2 == 0 else 'li'}:1200_1600:mid_40_100",
            win_loss_impact=6.0,
            example={"gameId": f"g_{i}", "ply": 10 + i, "san": "Nf3", "evalDiffCp": 120, "winLoss": 6.0},
            total_games_in_epoch=10,
        )
    assert len(bucket_store) == 1
    only_bucket = next(iter(bucket_store.values()))
    assert len(only_bucket.get("examples", [])) <= 5, only_bucket
    assert len(only_bucket.get("distinctGames", [])) == 7, only_bucket

    pgn_a = '[Event "A"]\n[Date "2024.01.01"]\n\n1. e4 e5 2. Nf3 Nc6 1-0'
    pgn_b = '[Event "B"]\n[Date "2026.12.28"]\n\n1. e4 e5 2. Nf3 Nc6 0-1'
    assert storage.compute_moves_fingerprint(pgn_a) == storage.compute_moves_fingerprint(pgn_b)
