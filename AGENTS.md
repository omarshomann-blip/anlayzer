# ChessLab — Permanent Engineering Constitution (`AGENTS.md`)

> Single source of version truth: `lab/config.json` (`version` / `schemaVersion`, `scriptRev`, `campaignTargetGames`).
> Single canonical tuner parameters path: root `tuned_params.json` (never duplicate inside `lab/state/`).

## Read-First Rule (Mandatory Before Any Edit)
1. Read `AGENTS.md` (this file).
2. Read `lab/state/CURRENT_RELEASE_BRIEF.md` (generated deterministically by `scripts/update_live_context.py`).
3. Read ONLY the target files directly relevant to the task — never read generated bundles (`backendBundle.ts`, `labBundle.ts`, `workflowTemplates.ts`) manually.

## Edit-in-Place & Regression Rules
- **Edit in place:** Modify existing files directly. NEVER create duplicate-suffix files (`_v2`, `_new`, `_old`, `_backup`, `_copy`, `.bak`) outside `lab/archive/`.
- **Add new code cleanly:** New modules under existing folders are welcome; `scripts/repo_hygiene.py` uses pattern/AST checks with NO rigid allowlist.
- **Zero-friction regressions:** Add future bug regressions as standalone files under `tests/regressions/`:
  - Python: `reg_<YYYYMMDD>_<slug>.py` exposing `run_checks(ap=None, config=None)` or `unittest.TestCase`.
  - JSON: `reg_<YYYYMMDD>_<slug>.json` following `tests/regressions/_example_schema.json` (`classify_move`, `oracle_compare`, `eval_diff_bounds`).
  - `scripts/golden_test.py` auto-discovers all `reg_*` files and prints `CORE: X/X | REGRESSIONS: Y/Y | TOTAL: (X+Y)/(X+Y)`.
  - `scripts/pr_guard.py` blocks deleting or renaming existing `tests/regressions/reg_*` files unless the PR carries the `allow-test-removal` label.
- **No skips / no masking:** NEVER use `|| true`, `@unittest.skip`, `self.skipTest`, `pytest.mark.skip`, or `xfail`.

## Debounce Build Gate & Workflow Chain (Eternal Names — No Versions)
- **Sole `main` push coordinator:** `.github/workflows/build-bundles.yml` (`ChessLab Auto Build Bundles`) waits **120 seconds** on `push`, checks `git diff` against `origin/main` excluding ignored paths (`lab/state/**`, `lab/prompts/**`, `lab/archive/**`, `**/*.md`, generated bundles), yields if newer code arrived, and otherwise runs `scripts/build_bundles.py` + `scripts/git_safe_push.sh` (`[skip ci]`).
- **Downstream `workflow_run` chain (zero direct `push:` triggers):**
  - `ChessLab Auto Build Bundles` (`success`) → `ChessLab Golden Tests`, `ChessLab Benchmark Suite`, `ChessLab Deploy Worker`.
  - `ChessLab Golden Tests` (`success`) → `ChessLab Loop` (respects `control.json` pause).
  - All 11 other workflows (`completed`) → `ChessLab Live Context Bridge` (45s debounce, pushes `lab/state/CURRENT_RELEASE_BRIEF.md` via `scripts/git_safe_push.sh` with non-empty + tracked assertion; never lists itself).
- **Safe concurrent pushes:** All automated commits use `scripts/git_safe_push.sh` (jittered retries, `--regen-cmd` reset or `--rebase` with conflict abort, mandatory `[skip ci]`).
- **One-shot pre-v8 cleanup:** Manual `.github/workflows/v8-clean-reset.yml` (`ChessLab Clean Reset`) runs `scripts/reset_to_v8_clean.py` (`--dry-run` default; `--apply --confirm DELETE_PRE_V8` to execute).

## Architecture Map
- `scripts/analyze_pgn.py` + `scripts/analyzer_core/`: Facade + split deterministic Stockfish analyzer (`os.environ` inputs only).
- `scripts/review_config.json`: Canonical analyzer thresholds & Arabic copy.
- `scripts/golden_test.py`, `scripts/benchmark_runner.py`, `scripts/canary_suite.py`: Deterministic verification suites.
- `scripts/build_bundles.py`: Generates `backendBundle.ts`, `labBundle.ts`, `workflowTemplates.ts` (`CURRENT_RELEASE_BRIEF.md` and `tests/regressions/**` excluded so hashes stay stable).
- `scripts/update_live_context.py`: Stdlib-only live GitHub bridge producing `lab/state/CURRENT_RELEASE_BRIEF.md`.
- `scripts/pr_guard.py` + `scripts/repo_hygiene.py`: Silent-deletion, export/AST, regression-retention, and hygiene gates.
- `lab/main.py` & `lab/core/`: Stress campaign orchestrator (`storage.py`, `oracle_verifier.py`, `ai_reviewer.py`, `prompt_builder.py`, `check_keys.py`, `watchdog.py`).
- `lab/tuner/` + `auto-tuner.yml`: Isolated daily tuner (PR-only on `tuner/` branches touching root `tuned_params.json`).
- `cloudflare/worker.js`: Zero-AI-secret Telegram proxy (`/brief`, `/context`, `/release`, 5-row keyboard, PR approve/reject/revert).

## Strictly Forbidden Paths & Actions
- NEVER edit/delete `lab/data/anchor83.sha256`, `lab/data/anchor83/**`, `lab/data/openings_mini.json`, `lab/tuner/corpus.jsonl`, `lab/prompts/constitution.md`, or root `tuned_params.json` outside `tuner/` PRs.
- NEVER manually edit `lab/state/{control,state,defects,seen_hashes}.json` or generated bundles.
- NEVER grant AI/LLMs defect-creation authority or edit engine scoring/thresholds manually.
- NEVER hardcode or log API keys, PATs, or Telegram tokens.
- Keep 3-way `compute_analyzer_hash()` parity across `scripts/build_bundles.py`, `lab/core/storage.py`, and `cloudflare/worker.js`.
- Isolate benchmark lab completely from user Firestore history (`users/{uid}/games`, `users/{uid}/puzzles`).
