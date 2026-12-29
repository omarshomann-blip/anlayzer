# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-001`)

- Generated UTC: `2026-12-29T19:59:44Z` | Cairo: `2026-12-29 21:59:44 EET`
- HEAD: `6b60452 | chore(chesslab): fatal error stop (epoch-001, rev 800) [skip ci] | 2026-12-29T19:58:39Z`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-001` | `STATUS=ERROR_STOPPED`
- Campaign: `1 / 50` games | WATCHLIST: `0` | CONFIRMED: `0`
- `ANALYZER_HASH` live: `05752e020faeb57e` | state: `05752e020faeb57e` | labBundle: `05752e020faeb57e`
- `LAB_BUNDLE_HASH`: `82de8f519f5c1441`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- 6b60452 chore(chesslab): fatal error stop (epoch-001, rev 800) [skip ci] (2026-12-29)
- 1a0e4ea chore(chesslab): campaign 1/50 cc_1045519882 (chesscom:high:mid_40_100, epoch-001, rev 800) [skip ci] (2026-12-29)
- 13879ad chore(control): run [skip ci] (2026-12-29)
- 75a3fa1 chore(context): update CURRENT_RELEASE_BRIEF.md [skip ci] (2026-12-29)
- a377046 chore(context): update CURRENT_RELEASE_BRIEF.md [skip ci] (2026-12-29)

## Protected-Files Guard
- CLEAN (no protected file touched in last non-`[skip ci]` commit)

## Confirmed Root-Cause Families
- None confirmed yet.

## Watchlist Buckets (Top 6)
- Empty.

## Advisory Summary (AI Read-Only)
- تم رصد تناقضات دلالية في أوصاف النقلات (reasonAr) مقارنة بالبيانات الرقمية في JSON.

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
- `build-bundles.yml`: `success` (run `52573087358`, sha `25063afb`)
- `check-keys.yml`: `success` (run `52152159481`, sha `3b3f8d75`)
- `chesslab-loop.yml`: `failure` (run `52601573897`, sha `13879ad6`)
  - job `chesslab_loop` failed log excerpt:
    - `raise TypeError(f"lab/config.json must be a JSON object, got {type(cfg).__name__}")`
    - `raise TypeError(f"lab/state/state.json must be a JSON object, got {type(state).__name__}")`
    - `raise TypeError(f"lab/state/control.json must be a JSON object, got {type(ctrl).__name__}")`
    - `FATAL ERROR: EngineTerminatedError: engine process died unexpectedly (exit code: -11)`
    - `##[error]Process completed with exit code 1.`
    - `shell: /usr/bin/bash -e {0}`
    - `env:`
    - `pythonLocation: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `PKG_CONFIG_PATH: /opt/hostedtoolcache/Python/3.11.18/x64/lib/pkgconfig`
    - `Python_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `Python2_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `Python3_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
- `deploy-worker.yml`: `success` (run `52573518703`, sha `133b5adf`)
- `golden-test.yml`: `success` (run `52573022359`, sha `db4d50a5`)
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52601932896`, sha `6b604520`)
- `v8-clean-reset.yml`: `success` (run `52550167493`, sha `b4df5c85`)
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
