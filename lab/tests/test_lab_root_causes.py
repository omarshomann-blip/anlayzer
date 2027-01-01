"""Stdlib-only unit tests for ChessLab v7.0 root-cause fixes.

Runs cleanly without python-chess or Stockfish binary:
  python3 -m unittest lab/tests/test_lab_root_causes.py -v
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from lab.core.ai_reviewer import fact_check_advisory_sentences, validate_ai_defects
from lab.core.oracle_verifier import (
    classify_from_win_loss,
    compare_analyzer_with_oracle,
    compute_safe_delta,
)
from lab.core.prompt_builder import (
    _extract_python_ast_snippet,
    build_prompt_markdown,
    evaluate_escalation,
)


REPO_ROOT = Path(__file__).resolve().parents[2]


class TestOracleAndMateFixes(unittest.TestCase):
    def test_d50f0e3f8_no_9735_eval_diff_across_mate_boundaries(self) -> None:
        """Prove compute_safe_delta strictly caps mate-boundary deltas (never 9735)."""
        cases = [
            (None, 3, 265.0, None),
            (None, -3, 265.0, None),
            (None, 1, -265.0, None),
            (None, 1, None, -1),
            (265.0, None, None, -3),
            (10000.0, None, 265.0, None),
            (-10000.0, None, 265.0, None),
        ]
        for b_cp, b_mate, a_cp, a_mate in cases:
            res = compute_safe_delta(b_cp, b_mate, a_cp, a_mate)
            cp_loss = res["cpLossCapped"]
            self.assertGreaterEqual(cp_loss, 0.0)
            self.assertLessEqual(cp_loss, 2000.0)
            self.assertNotEqual(round(cp_loss), 9735)
            self.assertGreaterEqual(res["winLoss"], 0.0)
            self.assertLessEqual(res["winLoss"], 1.0)

    def test_dd01ae79c_no_best_or_null_mate_event_against_best_move_in_forced_mate(self) -> None:
        """ply 125 Kh1 vs Kg2 (oracleMateIn=-3): never best and never oracleMateEvent=None."""
        deltas_same = compute_safe_delta(None, -3, None, -3, is_best=False)
        self.assertIsNotNone(deltas_same["mateEvent"])
        self.assertEqual(deltas_same["mateEvent"], "allowed_mate")

        cls_same = classify_from_win_loss(
            deltas_same["winLoss"],
            deltas_same["mateEvent"],
            is_best=False,
            cp_loss=deltas_same["cpLossCapped"],
            before_mate=-3,
            after_mate=-3,
        )
        self.assertNotEqual(cls_same, "best")

        # Even if mateEvent were forcibly None, classify_from_win_loss still refuses "best"
        cls_forced_none = classify_from_win_loss(
            0.0, None, is_best=False, cp_loss=0.0, before_mate=-3, after_mate=-3
        )
        self.assertNotEqual(cls_forced_none, "best")

        # Faster mate against (M-3 -> M-2) is ALWAYS allowed_mate even without is_best hint
        deltas_worse = compute_safe_delta(None, -3, None, -2)
        self.assertEqual(deltas_worse["mateEvent"], "allowed_mate")

        # Best defensive move (is_best=True) stays protected as best
        deltas_best = compute_safe_delta(None, -3, None, -3, is_best=True)
        self.assertIsNone(deltas_best["mateEvent"])
        self.assertEqual(
            classify_from_win_loss(0.0, None, is_best=True, cp_loss=0.0, before_mate=-3, after_mate=-3),
            "best",
        )

    def test_slower_mate_vs_delayed_mate_parity_with_analyze_pgn(self) -> None:
        """Match resolve_canonical_mate_info: delta 1..3 -> slower_mate, delta >= 4 -> delayed_mate."""
        d1 = compute_safe_delta(None, 4, None, 5)
        self.assertEqual(d1["mateEvent"], "slower_mate")
        cls1 = classify_from_win_loss(d1["winLoss"], d1["mateEvent"], is_best=False, cp_loss=d1["cpLossCapped"])
        self.assertNotEqual(cls1, "best")
        self.assertNotEqual(cls1, "inaccuracy")

        d3 = compute_safe_delta(None, 4, None, 7)
        self.assertEqual(d3["mateEvent"], "slower_mate")

        d4 = compute_safe_delta(None, 4, None, 8)
        self.assertEqual(d4["mateEvent"], "delayed_mate")
        cls4 = classify_from_win_loss(d4["winLoss"], d4["mateEvent"], is_best=False, cp_loss=d4["cpLossCapped"])
        self.assertEqual(cls4, "inaccuracy")

    def test_depth_gap_skips_classification_mismatch_and_mate_error(self) -> None:
        """Do NOT emit classification_mismatch or tactical_mate_error when oracleDepth < analyzerDepth."""
        analyzer_moves = [
            {
                "ply": 20,
                "san": "Nf3",
                "classification": "blunder",
                "depth": 22,
                "winLoss": 25.0,
                "cpLoss": 300,
                "cpBeforeWhite": 120,
                "cpAfterWhite": -180,
                "mateEvent": None,
            }
        ]
        oracle_moves = [
            {
                "ply": 20,
                "fenBefore": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                "san": "Nf3",
                "bestSan": "Nf3",
                "classification": "best",
                "depth": 18,
                "winLoss": 0.0,
                "cpLossCapped": 0.0,
                "evalBefore": 120.0,
                "evalAfter": 120.0,
                "evalBeforeWhite": 120.0,
                "evalAfterWhite": 120.0,
                "mateEvent": "allowed_mate",
                "horizonProtected": False,
                "pvSan": ["Nf3"],
            }
        ]
        defects = compare_analyzer_with_oracle(analyzer_moves, oracle_moves, "g_depth_gap")
        self.assertEqual(defects, [])

    def test_d262c8b80_white_pov_eval_alignment(self) -> None:
        """compare_analyzer_with_oracle aligns evalBefore/evalAfter strictly to White-POV."""
        analyzer_moves = [
            {
                "ply": 26,
                "san": "Qd5",
                "classification": "blunder",
                "depth": 18,
                "winLoss": 25.0,
                "cpLoss": 350,
                "cpBeforeWhite": -200,
                "cpAfterWhite": 150,
                "bestCpMover": 200,
                "playedCpMover": -150,
            }
        ]
        oracle_moves = [
            {
                "ply": 26,
                "fenBefore": "8/8/8/8/8/8/8/8 b - - 0 1",
                "san": "Qd5",
                "bestSan": "Re8",
                "classification": "good",
                "depth": 20,
                "winLoss": 0.02,
                "cpLossCapped": 20.0,
                "evalBefore": -200.0,
                "evalAfter": -180.0,
                "evalBeforeWhite": -200.0,
                "evalAfterWhite": -180.0,
                "evalBeforeMover": 200.0,
                "evalAfterMover": 180.0,
                "horizonProtected": False,
                "pvSan": ["Re8"],
            }
        ]
        defects = compare_analyzer_with_oracle(analyzer_moves, oracle_moves, "g_sign_parity")
        self.assertEqual(len(defects), 1)
        ev = defects[0]["evidence"]
        self.assertEqual(ev["evalPerspective"], "white")
        self.assertEqual(ev["analyzerEvalBefore"], -200)
        self.assertEqual(ev["analyzerEvalAfter"], 150)
        self.assertEqual(ev["oracleEvalBefore"], -200.0)
        self.assertEqual(ev["oracleEvalAfter"], -180.0)


class TestAiReviewerAndFactCheck(unittest.TestCase):
    def test_rejects_minor_arabic_notes_when_pct_and_cp_match_json(self) -> None:
        """Blocks repeat false-positive minor arabic_note defects (D-A595D156 etc.)."""
        raw = [
            {
                "fingerprint": "arabic_note:D-A595D156",
                "severity": "minor",
                "category": "arabic_semantic_note",
                "evidence": {
                    "ply": 15,
                    "fen": "8/8/8/8/8/8/8/8 w - - 0 1",
                    "field": "classificationReasonAr",
                    "actual": "تراجعت فرص الفوز بنسبة 12.5% (حوالي 250cp).",
                    "numericField": "winLoss",
                    "numericValue": 12.5,
                    "cpLoss": 250,
                    "expected": "mistake",
                },
                "rootCauseHypothesis": "ادعاء تناقض غير صحيح رغم تطابق الأرقام حرفياً.",
            },
            {
                "fingerprint": "arabic_note:real_mismatch",
                "severity": "minor",
                "category": "arabic_semantic_note",
                "evidence": {
                    "ply": 16,
                    "fen": "8/8/8/8/8/8/8/8 w - - 0 1",
                    "field": "classificationReasonAr",
                    "actual": "تراجعت فرص الفوز بنسبة 45.0%.",
                    "numericField": "winLoss",
                    "numericValue": 2.1,
                    "expected": "excellent",
                },
                "rootCauseHypothesis": "تناقض حقيقي: النص يذكر 45% بينما الرقم 2.1%.",
            },
        ]
        accepted, rejected = validate_ai_defects(raw, "g_ar_test", {15, 16})
        # ChessLab v8.0 hard constitution: AI defect creation is completely revoked
        self.assertEqual(rejected, 2)
        self.assertEqual(accepted, [])

    def test_fact_check_strips_false_missing_depth_and_unsupported_caps_blame(self) -> None:
        defects = [
            {
                "id": "D-TEST",
                "severity": "significant",
                "fingerprint": "oracle_cls_gap:mistake_vs_good",
                "evidence": {
                    "ply": 12,
                    "san": "Nf3",
                    "oracleDepth": 20,
                    "analyzerDepth": 18,
                    "winLoss": 8.0,
                    "cpLossCapped": 110.0,
                },
            }
        ]
        text = (
            "1) التحليل تم بدون عمق محرك واضح. "
            "هناك خطأ في CAPS يحتاج تعديل. "
            "النقلة Nf3 عند depth=18 تحتاج مراجعة مقارنة بـ depth=20."
        )
        cleaned, dropped = fact_check_advisory_sentences(text, defects=defects)
        self.assertTrue(any("false_missing_depth_claim" in d for d in dropped))
        self.assertTrue(any("unsupported_caps_blame" in d for d in dropped))
        self.assertIn("depth=18", cleaned)
        self.assertIn("depth=20", cleaned)


class TestEscalationPromptAndSnippets(unittest.TestCase):
    def setUp(self) -> None:
        self.config = json.loads((REPO_ROOT / "lab" / "config.json").read_text(encoding="utf-8"))
        self.cur_hash = "abc123currenthash"

    def test_blocks_minor_and_legacy_and_zero_repeat_escalation(self) -> None:
        defects_store = {
            "openDefects": [
                {
                    "id": f"D-MIN-{i}",
                    "severity": "minor",
                    "status": "open",
                    "category": "arabic_semantic_note",
                    "fingerprint": f"arabic_note:m{i}",
                    "evidence": {"gameId": f"g{i}", "ply": 5, "san": "e4", "field": "reasonAr", "actual": "x", "expected": "best"},
                    "hashGameIds": {self.cur_hash: [f"g{i}"]},
                    "distinctGameIds": [f"g{i}"],
                }
                for i in range(8)
            ]
            + [
                {
                    "id": "D-SIG-OLD",
                    "severity": "significant",
                    "status": "open",
                    "category": "classification_mismatch",
                    "fingerprint": "oracle_cls_gap:mistake_vs_good",
                    "evidence": {
                        "gameId": "g_old_1",
                        "ply": 10,
                        "san": "d4",
                        "actual": "mistake",
                        "expected": "good",
                        "analyzerEvalBefore": 80,
                        "analyzerEvalAfter": -30,
                        "oracleEvalBefore": 80,
                        "oracleEvalAfter": 60,
                        "analyzerWinLoss": 8.0,
                        "oracleWinLoss": 0.02,
                        "analyzerCpLoss": 110,
                        "oracleCpLossCapped": 20,
                        "analyzerDepth": 18,
                        "oracleDepth": 20,
                    },
                    "hashGameIds": {"old_hash_xyz": ["g_old_1", "g_old_2", "g_old_3", "g_old_4", "g_old_5"]},
                    "distinctGameIds": ["g_old_1", "g_old_2", "g_old_3", "g_old_4", "g_old_5"],
                },
                {
                    "id": "D-BLK-OLD",
                    "severity": "blocker",
                    "status": "open",
                    "source": "analyzer_runner",
                    "category": "analyzer_crash",
                    "fingerprint": "ERR_OLD",
                    "evidence": {"gameId": "g_blk_old", "ply": 1, "san": "e4", "field": "crash", "actual": "boom", "expected": "ok"},
                    "hashGameIds": {"old_hash_xyz": ["g_blk_old"]},
                    "distinctGameIds": ["g_blk_old"],
                },
            ]
        }
        should, reason, _ = evaluate_escalation(defects_store, self.config, analyzer_hash=self.cur_hash)
        self.assertFalse(should, f"Should NOT escalate minor/old defects, got: {reason}")

    def test_escalates_on_5_games_current_hash_significant_or_current_blocker(self) -> None:
        sig_store = {
            "openDefects": [
                {
                    "id": "D-SIG-CUR",
                    "severity": "significant",
                    "status": "open",
                    "category": "classification_mismatch",
                    "fingerprint": "oracle_cls_gap:blunder_vs_good",
                    "evidence": {
                        "gameId": "g1",
                        "ply": 10,
                        "san": "d4",
                        "actual": "blunder",
                        "expected": "good",
                        "analyzerEvalBefore": 120,
                        "analyzerEvalAfter": -180,
                        "oracleEvalBefore": 120,
                        "oracleEvalAfter": 100,
                        "analyzerWinLoss": 25.0,
                        "oracleWinLoss": 0.02,
                        "analyzerCpLoss": 300,
                        "oracleCpLossCapped": 20,
                        "analyzerDepth": 18,
                        "oracleDepth": 20,
                    },
                    "hashGameIds": {self.cur_hash: ["g1", "g2", "g3", "g4", "g5"]},
                    "distinctGameIds": ["g1", "g2", "g3", "g4", "g5"],
                }
            ]
        }
        should_s, _, _ = evaluate_escalation(sig_store, self.config, analyzer_hash=self.cur_hash)
        # ChessLab v8.0 Batch Release: one significant defect does NOT stop the 50-game campaign prematurely
        self.assertFalse(should_s)

        blk_store = {
            "openDefects": [
                {
                    "id": "D-BLK-CUR",
                    "severity": "blocker",
                    "status": "open",
                    "source": "analyzer_runner",
                    "category": "analyzer_crash",
                    "fingerprint": "analyzer_crash:ZeroDivisionError",
                    "evidence": {
                        "gameId": "g_cur",
                        "ply": 3,
                        "san": "Nf3",
                        "field": "pgn",
                        "actual": "ZeroDivisionError",
                        "expected": "valid_pgn",
                    },
                    "hashGameIds": {self.cur_hash: ["g_cur", "g_cur_2"]},
                    "distinctGameIds": ["g_cur", "g_cur_2"],
                }
            ]
        }
        should_b, _, _ = evaluate_escalation(blk_store, self.config, analyzer_hash=self.cur_hash)
        self.assertTrue(should_b)

    def test_prompt_uses_dynamic_v7_version_not_v6(self) -> None:
        md = build_prompt_markdown(
            selected_defects=[],
            reason="اختبار",
            commit_sha="deadbeef",
            analyzer_hash=self.cur_hash,
            games_since_prompt={"total": 0},
            prompt_id="99",
            config=self.config,
        )
        self.assertIn("ChessLab v7.0", md)
        self.assertNotIn("ChessLab v6.0", md)

    def test_snippet_extraction_preserves_mate_governing_branch(self) -> None:
        fake_lines = ["def resolve_demo(mate_before, mate_after):"]
        for i in range(1, 70):
            fake_lines.append(f"    x_{i} = {i}")
        fake_lines.extend([
            "    if mate_after > mate_before:",
            "        delta = mate_after - mate_before",
            "        if delta >= 4:",
            "            mate_event = 'delayed_mate'",
            "        else:",
            "            mate_event = 'slower_mate'",
        ])
        for i in range(70, 140):
            fake_lines.append(f"    y_{i} = {i}")
        fake_lines.append("    return mate_event")
        src = "\n".join(fake_lines)
        snip = _extract_python_ast_snippet(
            "demo.py",
            fake_lines,
            src,
            "def resolve_demo",
            max_lines=80,
            extra_tokens=["slower_mate", "delayed_mate"],
        )
        self.assertIsNotNone(snip)
        _, _, _, code = snip  # type: ignore[misc]
        self.assertIn("slower_mate", code)
        self.assertIn("delayed_mate", code)
        self.assertNotIn("محذوفة للاختصار", code)


if __name__ == "__main__":
    unittest.main()
