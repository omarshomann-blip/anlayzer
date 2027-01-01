# ChessLab V9 — Phase 4 Report (Calibration Laboratory)

- **Implementation Status:** `IMPLEMENTATION_COMPLETE`
- **Calibration Outcome Status:** `CALIBRATION_BLOCKED`
- **Block Reason:** `CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET`
- **Accuracy Status:** `PENDING_SPEC_AND_VALIDATION` (`whiteAccuracyPct = null`, `blackAccuracyPct = null`)
- **Active Calibration Profile:** `null`
- **Approved Classification Thresholds:** `null`
- **External Locked Holdout Accessible:** `false` (no locked external vault exists in this workspace)

## Data Eligibility Audit (Read-Only, Redacted)
- Audited `lab/tuner/corpus.jsonl`:
  - Total records: `204`
  - Eligible records: `0`
  - `evalSource == 'deterministic_repo_seed'`: `204/204`
  - `stockfishEvaluated == True`: `0/204`
  - Non-null reference labels: `0/204`
  - Restricted evaluation source matches (redacted; zero IDs or paths exposed): `139`
  - Result: **`CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET`**
- Noted `lab/tuner/v9_dataset.py` lines 662–663 contain a logistic CP formula (`100.0 / (1.0 + math.exp(-win_scale * ...))`) incompatible with V9 contracts; excluded as a trusted source.

## Modules Created (`v9/calibration/`)
- `dataset.schema.json` — Strict Draft 2020-12 schema for calibration datasets & record provenance.
- `types.ts` — Full contract types separating `IMPLEMENTATION_COMPLETE` from `CALIBRATION_VALIDATED` / `CALIBRATION_BLOCKED` / `APPROVAL_PENDING`.
- `provenance.ts` — Provenance validator, evaluator independence check (rejects Stockfish-vs-same-Stockfish), and restricted-source redactor.
- `lineage.ts` — Canonical 4-field FEN transposition hashing, color/rank flip symmetry, safe horizontal file mirror (only when castling `=== '-'`), normalized PGN hashing, and deterministic Union-Find split grouping.
- `datasetEligibility.ts` — Strict eligibility gate + redacted read-only legacy corpus auditor.
- `leakageGuard.ts` — 8-dimension split leakage checker (`game_id`, `normalized_pgn`, `canonical_fen_transposition`, `symmetry_fingerprint`, `source_game_ref`, `game_lineage`, `split_group`, `cross_source_shared_position`).
- `splitStrategy.ts` — Deterministic SHA-256 group-level splitter (`train` / `validation` / `external_locked_holdout`), never row-level, redacting holdout identifiers.
- `calibrationMetrics.ts` — WDL Log Loss/Brier/ECE/Reliability bins; Expected Score MAE/RMSE/Bias/bins; Classification Confusion Matrix, per-class Precision/Recall/F1/FPR/support, Balanced Accuracy, Macro F1; Pearson/Spearman/Monotonicity; seeded group-cluster bootstrap CIs; `insufficientData` guards.
- `accuracyCalibration.ts` — Structural & empirical benchmarking framework for candidate accuracy formulas (zero V8 carryover, zero pre-approval).
- `classificationCalibration.ts` — Per-class threshold evaluation framework (zero V8 thresholds).
- `thresholdSearch.ts` — Train/Val threshold selection, SHA-256 candidate profile freezing, and `OneShotHoldoutEvaluator` lock preventing post-holdout peeking.
- `calibrationPipeline.ts` — 9-point scientific Approval Gate refusing to activate unverified profiles.
- `calibrationReport.ts` — Redacted Markdown summary generator.
- `index.ts` — Barrel export.
- `v9/tests/calibration.test.ts` — Comprehensive unit tests (using explicitly marked synthetic fixtures ONLY for code verification — never used as calibration data!).
- `v9/tests/validate_phase4_python.py` — Independent Python stdlib schema, math, and redacted corpus check.

## Executed Verification Results
- `npx --yes tsx --test v9/tests/calibration.test.ts` → **8/8 pass, 0 fail, 0 skipped** (exit 0)
- `python3 v9/tests/validate_phase4_python.py` → **`PHASE_4_PY_CHECK_OK: schema_valid=True corpus_total=204 corpus_restricted_redacted=139 sf_evaluated=0 non_null_labels=0`** (exit 0)
- Import isolation check → **`IMPORT_LEAKS=0`**, **`CIRCULAR_DEPS=0`**

## Defects Found & Fixed During Phase 4
- `v9/calibration/leakageGuard.ts`: Split `cross_source_shared_position` tracking into separate canonical FEN and symmetry keys so symmetry-equivalent positions across distinct sources are caught.
- `v9/calibration/lineage.ts`: Replaced `\b` regex around PGN result tokens with whitespace lookarounds so trailing `*` is stripped cleanly.
- `v9/tests/calibration.test.ts`: Updated two test assertions to match canonical 4-field FEN output (clocks stripped).
