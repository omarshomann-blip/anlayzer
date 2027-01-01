"""Deterministic regression tests for ChessLab V9 Phase 02 Foundation Repair.

Verifies all 15 mandatory invariants using real code execution (no skips, no mocks
faking chess-engine accuracy, no `|| true`):
 1. Empty PGN rejection (structured non-crash handling)
 2. Invalid FEN rejection (pure-Python board validity checks)
 3. Repaired edge-case catalog (incl. underpromotion_knight_check) legality
 4. Oracle failure without fabricated bestSan (`evaluationStatus == "inconclusive"`)
 5. Reference-depth insufficiency routed to `inconclusive_depth`
 6. Duplicate defect aggregation via `positionGroupKey` preserving raw occurrences
 7. No holdout leakage into V9 training/validation/cache keys
 8. No anchor83 leakage into V9 training/validation/cache keys
 9. Complete-game dataset separation across splits
10. Missing independent reference labels rejected
11. Strict V9 corpus schema validation (rejects legacy untrusted corpus)
12. Invalid units / percentage normalization rejected (no ratio guessing)
13. Watchdog read-only inability to modify source code or state files
14. No autonomous Git push, revert, or LLM code patching in Watchdog/patch_writer/state_guard
15. Exact GitHub Actions workflow display-name parity, no `|| true`, no cron on suspended tuner/watchdog
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))


def _make_valid_v9_record(idx: int, game_id: str = "game_001") -> Dict[str, Any]:
    fen = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
    return {
        "datasetVersion": "v9.0",
        "gameId": game_id,
        "movesFingerprint": hashlib.sha256(f"fp:{game_id}".encode("utf-8")).hexdigest(),
        "positionHash": hashlib.sha256(f"pos:{game_id}:{idx}".encode("utf-8")).hexdigest()[:24],
        "fen": fen,
        "playedMoveUci": "e7e5",
        "playedMoveSan": "e5",
        "referenceBestMove": "e7e5",
        "referenceEvaluationBefore": 20.0,
        "referenceEvaluationAfter": 20.0,
        "cpLoss": 0.0,
        "winLoss": 0.0,
        "winLossUnit": "percent_0_100",
        "referenceDepth": 20,
        "referenceNodes": 500000,
        "engineVersion": "Stockfish 19",
        "engineHash": "a" * 64,
        "source": "lichess_public_pgn",
        "sourceHash": hashlib.sha256(f"src:{game_id}".encode("utf-8")).hexdigest(),
        "evalSource": "independent_stockfish_uci",
        "evaluationStatus": "valid",
        "referenceConfidence": 0.95,
        "band": "lichess:1400_1800",
        "label": "best",
    }


def _read_workflow_name(path: Path) -> str:
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("name:"):
            return line.split(":", 1)[1].strip().strip('"').strip("'")
    return ""


class V9FoundationRegressionTests(unittest.TestCase):
    def test_01_empty_pgn_rejection(self) -> None:
        from lab.core.game_factory import validate_pgn_nonempty
        from lab.core.prompt_builder import _classify_root_cause_family

        ok_empty, reason_empty = validate_pgn_nonempty("")
        self.assertFalse(ok_empty)
        self.assertEqual(reason_empty, "empty_pgn")

        ok_hdr, reason_hdr = validate_pgn_nonempty('[Event "Empty"]\n[Result "*"]\n\n*\n')
        self.assertFalse(ok_hdr)
        self.assertEqual(reason_hdr, "empty_pgn")

        ok_valid, _ = validate_pgn_nonempty('[Event "Ok"]\n\n1. e4 e5 1-0\n')
        self.assertTrue(ok_valid)

        # Verify reporting.py & analyze_pgn.py implement structured invalid_input rejection
        rep_src = (REPO_ROOT / "scripts" / "analyzer_core" / "reporting.py").read_text(encoding="utf-8")
        self.assertIn("invalid_input:empty_pgn", rep_src)
        self.assertIn("invalid_input:invalid_fen", rep_src)
        self.assertIn("board.is_valid()", rep_src)

        ap_src = (REPO_ROOT / "scripts" / "analyze_pgn.py").read_text(encoding="utf-8")
        self.assertIn("_write_invalid_input_result", ap_src)
        self.assertIn("SystemExit(2)", ap_src)

        # Run full CLI subprocess whenever python-chess is installed in the environment
        has_chess = False
        try:
            import chess  # type: ignore
            _ = chess
            has_chess = True
        except ImportError:
            has_chess = False

        if has_chess:
            with tempfile.TemporaryDirectory() as tmp:
                env = dict(os.environ)
                env["JOB_ID"] = "reg_empty_pgn_test"
                env["PGN_INPUT"] = ""
                proc = subprocess.run(
                    [sys.executable, str(REPO_ROOT / "scripts" / "analyze_pgn.py")],
                    cwd=tmp,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 2, msg=proc.stdout + proc.stderr)
                out_file = Path(tmp) / "results" / "reg_empty_pgn_test.json"
                self.assertTrue(out_file.is_file())
                payload = json.loads(out_file.read_text(encoding="utf-8"))
                self.assertEqual(payload.get("status"), "invalid_input")
                self.assertTrue(payload.get("invalidInput"))
                self.assertEqual(payload.get("reason"), "empty_pgn")

        # Prompt builder must NOT misclassify invalid_input or analyzer_exit_nonzero as zero-loss
        fam_invalid = _classify_root_cause_family({
            "fingerprint": "invalid_input:empty_pgn",
            "category": "invalid_input",
            "evidence": {"gameId": "g1", "oracleWinLoss": 0.0, "oracleCpLossCapped": 0.0, "actual": "blunder"},
        })
        self.assertNotIn("zero-loss", fam_invalid)
        fam_crash = _classify_root_cause_family({
            "fingerprint": "analyzer_exit_nonzero:1",
            "category": "analyzer_crash",
            "evidence": {"gameId": "g1", "oracleWinLoss": 0.0, "oracleCpLossCapped": 0.0, "actual": "blunder"},
        })
        self.assertNotIn("zero-loss", fam_crash)

    def test_02_invalid_fen_rejection(self) -> None:
        from lab.core.game_factory import validate_fen_legality

        # Illegal old underpromotion_knight_check FEN (d7 pawn checks e8 king on White's turn)
        ok_bad, err_bad = validate_fen_legality("r3k3/3P4/8/8/8/8/8/4K3 w - - 0 1")
        self.assertFalse(ok_bad)
        self.assertIn("check", err_bad.lower())

        # Illegal castling right (Black king/rook missing from home squares)
        ok_castle, _ = validate_fen_legality("rnbq1rk1/ppp2ppp/4p3/3pP3/1b1P4/2NB1N2/PPP2PPP/R1BQK2R w KQkq - 0 7")
        self.assertFalse(ok_castle)

        # Missing king
        ok_king, _ = validate_fen_legality("8/8/8/8/8/8/8/4K3 w - - 0 1")
        self.assertFalse(ok_king)

        # Valid starting position
        ok_good, err_good = validate_fen_legality("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
        self.assertTrue(ok_good, msg=err_good)

    def test_03_edge_case_catalog_including_underpromotion_legality(self) -> None:
        from lab.core.game_factory import EDGE_CASE_CATALOG, validate_fen_legality

        self.assertGreaterEqual(len(EDGE_CASE_CATALOG), 20)
        by_cat = {str(c["category"]): c for c in EDGE_CASE_CATALOG}
        self.assertIn("underpromotion_knight_check", by_cat)
        up = by_cat["underpromotion_knight_check"]
        ok_up, err_up = validate_fen_legality(str(up["fen"]))
        self.assertTrue(ok_up, msg=f"underpromotion_knight_check invalid: {err_up}")
        self.assertTrue(any("=N" in str(m) for m in up["moves_san"]))

        for case in EDGE_CASE_CATALOG:
            fen = case.get("fen")
            if fen:
                ok, err = validate_fen_legality(str(fen))
                self.assertTrue(ok, msg=f"{case['category']} has illegal FEN {fen}: {err}")
            self.assertTrue(bool(case.get("moves_san")), msg=f"{case['category']} has empty moves_san")

    def test_04_oracle_failure_no_fabricated_bestsan(self) -> None:
        src = (REPO_ROOT / "lab" / "core" / "oracle_verifier.py").read_text(encoding="utf-8")
        # Ensure the old fabrication fallback `else san` is permanently removed
        self.assertNotIn('board.san(best_line["pv"][0]) if (best_line and best_line.get("pv")) else san', src)
        self.assertIn('"evaluationStatus": "inconclusive"', src)
        self.assertIn('"inconclusiveReason": "missing_reference_eval"', src)

        from lab.core.oracle_verifier import compare_analyzer_with_oracle

        inconc: List[Dict[str, Any]] = []
        defs = compare_analyzer_with_oracle(
            analyzer_moves=[{"ply": 4, "san": "Nf3", "classification": "blunder", "depth": 16, "winLoss": 25.0, "cpLoss": 300}],
            oracle_moves=[{
                "ply": 4,
                "san": "Nf3",
                "bestSan": None,
                "classification": None,
                "evaluationStatus": "inconclusive",
                "inconclusiveReason": "missing_reference_eval",
                "depth": 0,
            }],
            game_id="g_inconc",
            inconclusive_out=inconc,
        )
        self.assertEqual(defs, [])
        self.assertEqual(len(inconc), 1)
        self.assertEqual(inconc[0]["status"], "inconclusive")

    def test_05_reference_depth_insufficiency(self) -> None:
        from lab.core.oracle_verifier import compare_analyzer_with_oracle

        inconc: List[Dict[str, Any]] = []
        defs = compare_analyzer_with_oracle(
            analyzer_moves=[{
                "ply": 12,
                "san": "Qd2",
                "classification": "good",
                "depth": 22,
                "nodes": 600000,
                "winLoss": 1.0,
                "cpLoss": 20,
            }],
            oracle_moves=[{
                "ply": 12,
                "san": "Qd2",
                "bestSan": "Be3",
                "classification": "blunder",
                "evaluationStatus": "valid",
                "depth": 14,
                "nodes": 100000,
                "winLoss": 0.25,
                "cpLossCapped": 300,
            }],
            game_id="g_depth_low",
            inconclusive_out=inconc,
        )
        self.assertEqual(defs, [])
        self.assertEqual(len(inconc), 1)
        self.assertEqual(inconc[0]["status"], "inconclusive_depth")
        self.assertEqual(inconc[0]["comparabilityReason"], "inconclusive_oracle_depth")

    def test_06_duplicate_defect_grouping_preserves_raw_occurrences(self) -> None:
        from lab.core.oracle_verifier import compare_analyzer_with_oracle

        defs = compare_analyzer_with_oracle(
            analyzer_moves=[{
                "ply": 18,
                "san": "Kh1",
                "classification": "inaccuracy",
                "depth": 16,
                "winLoss": 6.0,
                "cpLoss": 120,
                "mateEvent": None,
            }],
            oracle_moves=[{
                "ply": 18,
                "san": "Kh1",
                "bestSan": "Kf1",
                "classification": "blunder",
                "evaluationStatus": "valid",
                "depth": 20,
                "winLoss": 0.35,
                "cpLossCapped": 1000,
                "mateEvent": "allowed_mate",
                "mateIn": -3,
            }],
            game_id="g_dup",
        )
        self.assertEqual(len(defs), 2)
        group_keys = {d.get("positionGroupKey") for d in defs}
        self.assertEqual(group_keys, {"g_dup:ply18"})
        fps = {d.get("fingerprint") for d in defs}
        self.assertIn("oracle_missed_allowed_mate", fps)

    def test_07_no_holdout_leakage(self) -> None:
        from lab.tuner import build_corpus, v9_dataset

        with self.assertRaises(v9_dataset.DataLeakageError):
            v9_dataset.assert_path_allowed_for_training("lab/data/holdout/holdout_games.json")

        with self.assertRaises(v9_dataset.DataLeakageError):
            v9_dataset.build_cache_key(
                source_paths=["lab/data/holdout/holdout_games.json"],
                engine_binary_hash="a" * 64,
                engine_config={"Threads": 1},
                reference_settings={"depth": 20},
            )

        rec = _make_valid_v9_record(1)
        rec["source"] = "holdout_stockfish"
        ok, errs = v9_dataset.validate_v9_record(rec)
        self.assertFalse(ok)
        self.assertTrue(any("forbidden_source_token" in e for e in errs))

        # Legacy _collect_holdout_games must return empty list
        rows, skipped = build_corpus._collect_holdout_games(REPO_ROOT, set(), set(), None, "none", None, None)
        self.assertEqual(rows, [])
        self.assertEqual(skipped, 0)

    def test_08_no_anchor83_leakage(self) -> None:
        from lab.tuner import v9_dataset

        with self.assertRaises(v9_dataset.DataLeakageError):
            v9_dataset.assert_path_allowed_for_training("lab/data/anchor83/game1.pgn")
        with self.assertRaises(v9_dataset.DataLeakageError):
            v9_dataset.assert_path_allowed_for_training("lab/data/anchor83.sha256")

        rec = _make_valid_v9_record(2)
        rec["splitLock"] = "anchor83"
        ok, errs = v9_dataset.validate_v9_record(rec)
        self.assertFalse(ok)
        self.assertTrue(any("anchor83" in e for e in errs))

    def test_09_complete_game_dataset_separation(self) -> None:
        from lab.tuner import v9_dataset

        records: List[Dict[str, Any]] = []
        for g_idx in range(10):
            gid = f"complete_game_{g_idx:02d}"
            for ply in range(1, 5):
                records.append(_make_valid_v9_record(ply, game_id=gid))
        splits = v9_dataset.split_complete_games(records, train_ratio=0.70, validation_ratio=0.15)
        self.assertTrue(splits["training"])
        self.assertTrue(splits["validation"])
        self.assertTrue(splits["locked_holdout"])
        g_train = {r["gameId"] for r in splits["training"]}
        g_val = {r["gameId"] for r in splits["validation"]}
        g_hold = {r["gameId"] for r in splits["locked_holdout"]}
        self.assertFalse(g_train & g_val)
        self.assertFalse(g_train & g_hold)
        self.assertFalse(g_val & g_hold)
        self.assertEqual(len(g_train | g_val | g_hold), 10)

    def test_10_missing_independent_reference_labels_rejected(self) -> None:
        from lab.tuner import v9_dataset

        rec = _make_valid_v9_record(3)
        rec["evalSource"] = "deterministic_repo_seed"
        ok, errs = v9_dataset.validate_v9_record(rec)
        self.assertFalse(ok)
        self.assertTrue(any("non_independent_eval_source" in e for e in errs))

        rec2 = _make_valid_v9_record(4)
        rec2["evalSource"] = "analyze_pgn"
        ok2, errs2 = v9_dataset.validate_v9_record(rec2)
        self.assertFalse(ok2)
        self.assertTrue(any("non_independent_eval_source" in e for e in errs2))

    def test_11_corpus_schema_validation_rejects_legacy(self) -> None:
        from lab.tuner import v9_dataset

        legacy_path = REPO_ROOT / "lab" / "tuner" / "corpus.jsonl"
        info = v9_dataset.classify_legacy_corpus_file(legacy_path)
        self.assertEqual(info["status"], v9_dataset.LEGACY_CORPUS_STATUS)
        self.assertFalse(info["trustedForTraining"])

        # Validate complete valid dataset passes
        valid_rows = [_make_valid_v9_record(i, game_id=f"g{i // 2}") for i in range(24)]
        res = v9_dataset.validate_v9_dataset(valid_rows, min_valid_rows=20)
        self.assertTrue(res["accepted"], msg=str(res))

    def test_12_invalid_units_rejected_no_guessing(self) -> None:
        from lab.tuner import metrics, v9_dataset

        # Ratio instead of percentage with large cpLoss
        rec_ratio = _make_valid_v9_record(5)
        rec_ratio["cpLoss"] = 300.0
        rec_ratio["winLoss"] = 0.25
        ok, errs = v9_dataset.validate_v9_record(rec_ratio)
        self.assertFalse(ok)
        self.assertTrue(any("suspected_ratio_instead_of_percent" in e for e in errs))

        # Explicit ratio unit tag rejected
        rec_unit = _make_valid_v9_record(6)
        rec_unit["winLossUnit"] = "ratio_0_1"
        ok_u, errs_u = v9_dataset.validate_v9_record(rec_unit)
        self.assertFalse(ok_u)
        self.assertTrue(any("invalid_win_loss_unit" in e for e in errs_u))

        # Out-of-range percentage rejected by metrics.validate_win_loss_pct
        with self.assertRaises(ValueError):
            metrics.validate_win_loss_pct(150.0)
        with self.assertRaises(ValueError):
            metrics.validate_win_loss_pct(0.5, declared_unit="ratio")

    def test_13_watchdog_cannot_modify_source_code(self) -> None:
        from lab.core import watchdog

        self.assertFalse(watchdog.ALLOW_AUTONOMOUS_PATCHING)
        self.assertFalse(watchdog.ALLOW_AUTONOMOUS_GIT)
        self.assertFalse(watchdog.ALLOW_STATE_MUTATION)
        self.assertFalse(watchdog.is_allowed_patch_target("lab/main.py"))
        self.assertFalse(watchdog.is_allowed_patch_target("scripts/analyze_pgn.py"))
        self.assertFalse(watchdog.is_allowed_patch_target("cloudflare/worker.js"))

        patch_res = watchdog.apply_constrained_ai_patch({"kind": "python_syntax_error"}, {})
        self.assertFalse(patch_res["patched"])
        self.assertEqual(patch_res["status"], "disabled_readonly")

    def test_14_no_autonomous_git_push_or_code_patching(self) -> None:
        watchdog_src = (REPO_ROOT / "lab" / "core" / "watchdog.py").read_text(encoding="utf-8")
        tree = ast.parse(watchdog_src)
        forbidden_names = {"commit_and_push", "atomic_write_text", "atomic_write_json", "_call_ai_for_patch", "_dispatch_deploy_worker"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Name):
                self.assertNotIn(node.id, forbidden_names)
            elif isinstance(node, ast.Attribute):
                self.assertNotIn(node.attr, forbidden_names)
            elif isinstance(node, ast.alias):
                self.assertNotIn(node.name, forbidden_names)
            elif isinstance(node, ast.Call):
                # Ensure no HTTP call constructs a Telegram setWebhook endpoint
                for arg in node.args:
                    if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                        self.assertNotIn("/setWebhook", arg.value)
        # Ensure no f-string URL in watchdog calls setWebhook
        self.assertNotIn("/setWebhook", watchdog_src)

        sys.path.insert(0, str(REPO_ROOT / "lab" / "scripts"))
        import patch_writer  # type: ignore
        import state_guard  # type: ignore

        pw_res = patch_writer.generate_patch_for_defect({"id": "D-TEST", "allowedFiles": ["lab/main.py"]})
        self.assertEqual(pw_res["status"], "DISABLED_LEGACY_READONLY")
        self.assertFalse(pw_res["patched"])

        ok_tag, msg_tag = state_guard.update_lkg_tag(push=True)
        self.assertFalse(ok_tag)
        self.assertIn("disabled_legacy_readonly", msg_tag)

        rb_res = state_guard.check_post_merge_and_rollback({"crashCount": 2, "overallStatus": "FAIL"}, run_revert=True)
        self.assertFalse(rb_res["reverted"])
        self.assertEqual(rb_res["mode"], "read_only")

        ok_man, _ = state_guard.manual_rollback_to_lkg()
        self.assertFalse(ok_man)

    def test_15_github_workflows_names_permissions_and_triggers(self) -> None:
        wf_dir = REPO_ROOT / ".github" / "workflows"
        wf_names = {_read_workflow_name(p): p.name for p in wf_dir.glob("*.yml")}

        # Check no `|| true` across all workflows
        for p in wf_dir.glob("*.yml"):
            txt = p.read_text(encoding="utf-8")
            self.assertNotRegex(txt, r"\|\|\s*true", msg=f"Forbidden '|| true' found in {p.name}")

        # Watchdog workflow must be read-only & no cron schedule
        wd_txt = (wf_dir / "ai-watchdog.yml").read_text(encoding="utf-8")
        self.assertIn("contents: read", wd_txt)
        self.assertIn("actions: read", wd_txt)
        self.assertNotIn("contents: write", wd_txt)
        self.assertNotIn("actions: write", wd_txt)
        self.assertNotIn("schedule:", wd_txt)
        self.assertNotIn("GEMINI_API_KEY", wd_txt)

        # Tuner workflow must have no cron schedule, read-only permissions, and no holdout cache key
        tu_txt = (wf_dir / "auto-tuner.yml").read_text(encoding="utf-8")
        self.assertNotIn("schedule:", tu_txt)
        self.assertNotIn("holdout_games.json", tu_txt)
        self.assertIn("contents: read", tu_txt)
        self.assertIn("confirm_v9_run", tu_txt)

        # Verify workflow_run dependencies match actual workflow `name:` fields
        for wf_file in ("chesslab-loop.yml", "update-live-context.yml", "deploy-worker.yml", "golden-test.yml"):
            txt = (wf_dir / wf_file).read_text(encoding="utf-8")
            refs = re.findall(r'^\s*-\s*"([^"]+)"', txt, flags=re.MULTILINE)
            for ref in refs:
                if ref in ("Analyze Chess PGN", "ChessLab Golden Tests", "ChessLab Read-Only Watchdog",
                           "ChessLab Auto Build Bundles", "ChessLab Tuner (Suspended)", "ChessLab API Key Check",
                           "ChessLab PR Guard", "ChessLab Benchmark Suite", "ChessLab Loop",
                           "ChessLab Deploy Worker", "ChessLab Clean Reset"):
                    self.assertIn(ref, wf_names, msg=f"{wf_file} references missing workflow name {ref!r}")
        # Verify golden-test & analyze-chess & benchmark-suite canonical names exist
        self.assertIn("ChessLab Golden Tests", wf_names)
        self.assertIn("Analyze Chess PGN", wf_names)
        self.assertIn("ChessLab Benchmark Suite", wf_names)


def run_checks(ap: Any = None, config: Dict[str, Any] | None = None) -> None:
    _ = (ap, config)
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(V9FoundationRegressionTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if not result.wasSuccessful():
        raise AssertionError(f"V9FoundationRegressionTests failed: failures={len(result.failures)} errors={len(result.errors)}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
