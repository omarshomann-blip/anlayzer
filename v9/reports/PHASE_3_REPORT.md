# ChessLab V9 — Phase 3 Report (Scoring & Reporting)

- **Status:** `IMPLEMENTATION_COMPLETE` / `EXIT_GATE_PASSED`
- **Contract Version:** `9.0.0`
- **Params SHA-256 (`v9/config/params_v9.json`):** `c3676332e9194bad1a48661fd752838513ab743dcf7f46c0f303ac7c9b132679`
- **Accuracy Status:** `PENDING_SPEC_AND_VALIDATION` (`whiteAccuracyPct = null`, `blackAccuracyPct = null`)
- **Classification Status:** `null` (pending Phase 4 calibration approval)

## Modules Created
- `v9/scoring/types.ts` — Scoring contracts, 12 `LossTransitionKind` values, `ScoringValidationError`.
- `v9/scoring/wdlNormalization.ts` — Strict permille validator (`win + draw + loss === 1000`, integers `0..1000`) and White-perspective normalizer.
- `v9/scoring/expectedScore.ts` — `expectedScorePctWhite = (win + 0.5 * draw) / 10`; exact sources `wdl_exact`, `mate_exact`, `terminal_exact`, `unavailable`. Zero sigmoid / mate-to-CP conversion.
- `v9/scoring/scoreTransitions.ts` — Exhaustive 12-transition classifier from mover perspective (`mate 0` rejected).
- `v9/scoring/moveLoss.ts` — Mover-perspective `rawMoverExpectedScoreDeltaPct`, `expectedScoreLossPct`, and integer non-negative `cpLoss` strictly for `cp_to_cp`.
- `v9/scoring/scoringEngine.ts` — Unified `buildPositionEvaluationV9`, `buildMoveRecordV9`, `scoreMovesBatch`.
- `v9/scoring/index.ts` — Barrel export.
- `v9/reporting/types.ts` — Exact 1:1 TypeScript types for `analysis_v9.schema.json`.
- `v9/reporting/reportBuilder.ts` — Strict `AnalysisReportV9` builder reading actual `params_v9.json` bytes for `provenance.paramsSha256`.
- `v9/reporting/reportIntegrityGate.ts` — 15-rule runtime integrity gate enforcing schema strictness (`additionalProperties: false`), non-finite guards, mover-perspective math, completeness consistency, and blocking premature accuracy/classification.
- `v9/reporting/index.ts` — Barrel export.
- `v9/tests/golden_scoring_vectors_v9.json` — Independent hand-derived golden vectors covering all 12 transition kinds, symmetry, boundaries, missing WDL, and invalid inputs.
- `v9/tests/scoring_reporting.test.ts` — `node:test` suite including real Stockfish 19.0.2 WASM end-to-end Fool's Mate analysis.
- `v9/tests/validate_phase3_python.py` — Independent Python stdlib cross-check.

## Executed Verification Results
- `npx --yes tsx --test v9/tests/scoring_reporting.test.ts` → **6/6 pass, 0 fail, 0 skipped** (exit 0)
- `python3 v9/tests/validate_phase3_python.py` → **`PHASE_3_PY_CROSS_CHECK_OK: checked=41 transitions=12/12 params_sha256=c3676332e9194bad1a48661fd752838513ab743dcf7f46c0f303ac7c9b132679`** (exit 0)
- `tsc --noEmit` (`lint_applet`) → **exit 0**
- `compile_applet` → **Build succeeded**

## Defects Found & Fixed During Phase 3
- `v9/scoring/scoreTransitions.ts`: Strict TypeScript narrowing error (`TS2339`) on `mateInWhite` fixed by adding explicit `if (before.kind === 'mate' && after.kind === 'mate')` guard before reading `mateInWhite`.
