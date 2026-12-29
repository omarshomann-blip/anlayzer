# ChessLab v8.0 — Permanent Engineering Constitution (`AGENTS.md`)

> Single source of version truth: `lab/config.json` (`schemaVersion: "8.0"`, `scriptRev: 800`, `campaignTargetGames: 50`).

## Read-First Rule (Mandatory Before Any Edit)
1. Read `AGENTS.md` (this file).
2. Read `lab/state/CURRENT_RELEASE_BRIEF.md` (generated deterministically by `scripts/update_live_context.py`).
3. Read ONLY the target files directly relevant to the requested fix — never read generated bundles (`backendBundle.ts`, `labBundle.ts`, `workflowTemplates.ts`) manually.

## Architecture Map (v8.0 — Clean Foundation / Epoch Architecture)
- `scripts/analyze_pgn.py`: Lightweight CLI + Facade re-exporting 100% of original public symbols (`SCHEMA_VERSION = "4.4"`, `SCRIPT_REV = 421`). Reads inputs strictly via `os.environ` (`PGN_INPUT`, `JOB_ID`, `DEPTH`, `BENCHMARK_MODE`, `NO_CLOUD_EVAL`, `NO_TABLEBASE`).
- `scripts/analyzer_core/`: Mechanically split modules (`engine_io.py`, `scoring.py`, `mate_rules.py`, `tactics_meta.py`, `classifier.py`, `reporting.py`, `__init__.py`). Zero logic/threshold edits allowed without benchmark proof.
- `scripts/review_config.json`: Canonical analyzer thresholds & Arabic copy.
- `scripts/golden_test.py` & `scripts/benchmark_runner.py` & `scripts/canary_suite.py`: Deterministic regression & benchmark suites.
- `scripts/build_bundles.py`: Auto-generates `src/review/backendBundle.ts` (7 core constants + `ANALYZER_CORE_FILES`), `src/components/lab/labBundle.ts`, and `src/components/lab/workflowTemplates.ts`.
- `scripts/update_live_context.py` + `.github/workflows/update-live-context.yml`: Stdlib-only live GitHub bridge updating `lab/state/CURRENT_RELEASE_BRIEF.md` (excluded from `LAB_PATHS` & `ANALYZER_WATCH_PATHS` so hashes never drift).
- `scripts/pr_guard.py` + `.github/workflows/pr-guard.yml`: Silent-deletion PR guard protecting exports, public AST symbols, keyboard buttons, and protected files.
- `lab/main.py`: 50-game stress campaign loop (auto-archives previous epoch on real `analyzerHash` change; stops ONLY on 4 confirmed families, `campaignTargetGames`, 2 independent non-legacy blockers, or `/release`).
- `lab/core/`:
  - `storage.py`: Atomic JSON writes, dynamic version reader, legal-moves fingerprint, 4-family clustering (`over_penalize`, `under_penalize`, `missed_forced_mate`, `numeric_or_sign`), epoch auto-archiving.
  - `oracle_verifier.py`: Deterministic Stockfish verifier (`inconclusive_depth` skips when oracle depth/nodes < analyzer; White-POV parity; `slower_mate` 1..3 vs `delayed_mate` >=4; mate-boundary clamping).
  - `ai_reviewer.py`: Read-only advisory summary ONLY (ZERO defect-creation/write/promotion authority; order: Gemini → Groq → OpenRouter `:free`).
  - `prompt_builder.py`: Renders Batch Release prompts strictly from verified deterministic evidence & clustered buckets.
- `lab/tuner/` + `.github/workflows/auto-tuner.yml`: Strictly isolated mathematical tuner proposing PR-only updates to `tuned_params.json` (`tuner/` branches only).
- `cloudflare/worker.js`: Zero-AI-secret Telegram webhook proxy (`/brief`, `/context`, `/release`, 5-row keyboard, PR approve/reject/revert buttons).
- `src/review/`: TypeScript mirror (`classifier.ts`, `math.ts`, `tactics.ts`, `normalizer.ts`, `auditor.ts`, `reviewPipeline.ts`, `githubSync.ts`).

## Strictly Forbidden Paths & Actions
- NEVER edit, delete, or overwrite `lab/state/{state,defects,seen_hashes,control}.json` manually.
- NEVER modify or delete `lab/archive/*`.
- NEVER modify or delete `lab/data/anchor83.sha256`.
- NEVER modify `tuned_params.json` outside isolated `tuner/` PR branches.
- NEVER manually hand-edit generated bundles (`backendBundle.ts`, `labBundle.ts`, `workflowTemplates.ts`); always run `python3 scripts/build_bundles.py`.
- NEVER use `|| true` to hide failing tests, builds, or CI steps.
- NEVER allow AI/LLMs to create, modify, or promote defects in `defects.json`, or touch engine scoring/classification directly.
- NEVER hardcode or log API keys, PATs, or Telegram tokens anywhere (redact all outbound output).

## Branch, PR & Verification Rules
- All automated or tuner changes targeting `main` MUST go through Pull Requests guarded by `pr-guard.yml`.
- Preserve 3-way byte-for-byte `compute_analyzer_hash()` parity across `scripts/build_bundles.py`, `lab/core/storage.py`, and `cloudflare/worker.js` (sorted, excluding `lab/state/` and `lab/archive/`).
- Isolate the benchmark lab completely from user Firestore history (`users/{uid}/games`, `users/{uid}/puzzles`).
- Before completing any change run: `py_compile`, `scripts/build_bundles.py`, `npx --yes tsx --test src/review/__tests__/reviewSystem.test.ts`, `npx tsc --noEmit`, `node --check cloudflare/worker.js`, and honest test reporting for `golden_test.py` / `benchmark_runner.py`.
