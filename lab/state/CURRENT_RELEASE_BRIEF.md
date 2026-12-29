# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-001`)

- Generated UTC: `2026-12-29T17:19:09Z` | Cairo: `2026-12-29 19:19:09 EET`
- HEAD: `25063af | Update .github/workflows/chesslab-loop.yml (ChessLab v8.0 rev 800) | 2026-12-29T19:17:54+02:00`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-001` | `STATUS=PAUSED_MANUAL`
- Campaign: `0 / 50` games | WATCHLIST: `0` | CONFIRMED: `0`
- `ANALYZER_HASH` live: `05752e020faeb57e` | state: `unset` | labBundle: `05752e020faeb57e`
- `LAB_BUNDLE_HASH`: `43676a21252991fa`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- 25063af Update .github/workflows/chesslab-loop.yml (ChessLab v8.0 rev 800) (2026-12-29)
- f96ee89 Update scripts/build_bundles.py (ChessLab v8.0 rev 800) (2026-12-29)
- db4d50a Update scripts/build_bundles.py (ChessLab v8.0 rev 800) (2026-12-29)
- e3eb1b1 Update lab/core/watchdog.py (ChessLab v8.0 rev 800) (2026-12-29)
- 9f5d7b8 Update lab/core/storage.py (ChessLab v8.0 rev 800) (2026-12-29)

## Protected-Files Guard
- CLEAN (no protected file touched in last non-`[skip ci]` commit)

## Confirmed Root-Cause Families
- None confirmed yet.

## Watchlist Buckets (Top 6)
- Empty.

## Workflows & Open PRs
- `ai-watchdog.yml`: `success` (run `52517259792`, sha `e9f312fc`)
- `analyze-chess.yml`: `success` (run `52422052138`, sha `349cbaa5`)
- `auto-tuner.yml`: `failure` (run `52557275927`, sha `4197f811`)
  - job `daily_tuner` failed log excerpt:
    - `raise SystemExit("ERROR: lab/tuner/corpus.jsonl is missing or empty after build step.")`
    - `raise SystemExit("ERROR: lab/tuner/corpus.jsonl contains 0 valid JSON objects.")`
    - `FAIL  v4.4 rev 415 kqk_win, bestMove guard, allowed_mate, 0cp/0%w, recap diag, shards, Phase 1 guards: TypeError: classify_move_v4() got an unexpected keyword argument 'mate_after_`
    - `CORE: 33/34 | REGRESSIONS: 0/0 | TOTAL: 33/34`
    - `Golden Test Summary: 33/34 passed`
    - `##[error]Process completed with exit code 1.`
    - `except Exception as exc:`
    - `LD_LIBRARY_PATH: /opt/hostedtoolcache/Python/3.11.18/x64/lib`
    - `STOCKFISH_PATH: /usr/games/stockfish`
    - `TELEGRAM_BOT_TOKEN: ***`
    - `TELEGRAM_CHAT_ID: ***`
    - `RUN_URL: https://github.com/omarshomann-blip/anlayzer/actions/runs/52557275927`
- `benchmark-suite.yml`: `success` (run `51856968839`, sha `100eed23`)
- `build-bundles.yml`: `in_progress` (run `52573087358`, sha `25063afb`)
- `check-keys.yml`: `success` (run `52152159481`, sha `3b3f8d75`)
- `chesslab-loop.yml`: `failure` (run `52570344563`, sha `c8caffff`)
  - job `chesslab_loop` failed log excerpt:
    - `Traceback (most recent call last):`
    - `File "<stdin>", line 25, in <module>`
    - `File "/home/runner/work/anlayzer/anlayzer/lab/core/storage.py", line 96, in get_version_label`
    - `File "/home/runner/work/anlayzer/anlayzer/lab/core/storage.py", line 84, in get_lab_version`
    - `AttributeError: 'dict' object has no attribute 'is_file'`
    - `##[error]Process completed with exit code 1.`
    - `PY`
    - `shell: /usr/bin/bash -e {0}`
    - `env:`
    - `pythonLocation: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `PKG_CONFIG_PATH: /opt/hostedtoolcache/Python/3.11.18/x64/lib/pkgconfig`
    - `Python_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
- `deploy-worker.yml`: `skipped` (run `52573127093`, sha `25063afb`)
- `golden-test.yml`: `success` (run `52573022359`, sha `db4d50a5`)
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52573138128`, sha `25063afb`)
- `v8-clean-reset.yml`: `success` (run `52550167493`, sha `b4df5c85`)
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
