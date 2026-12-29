# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-001`)

- Generated UTC: `2026-12-29T16:05:41Z` | Cairo: `2026-12-29 18:05:41 EET`
- HEAD: `e847cfa | chore: auto-sync ChessLab bundles [skip ci] | 2026-12-29T16:03:53Z`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-001` | `STATUS=PAUSED_MANUAL`
- Campaign: `0 / 50` games | WATCHLIST: `0` | CONFIRMED: `0`
- `ANALYZER_HASH` live: `05752e020faeb57e` | state: `unset` | labBundle: `05752e020faeb57e`
- `LAB_BUNDLE_HASH`: `43676a21252991fa`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- e847cfa chore: auto-sync ChessLab bundles [skip ci] (2026-12-29)
- 365dd81 Update scripts/analyzer_core/classifier.py (ChessLab v6.0 rev 800) (2026-12-29)
- 6c6930a Update scripts/analyzer_core/classifier.py (ChessLab v6.0 rev 800) (2026-12-29)
- d38a0be chore(context): update CURRENT_RELEASE_BRIEF.md [skip ci] (2026-12-29)
- 4197f81 chore(context): update CURRENT_RELEASE_BRIEF.md [skip ci] (2026-12-29)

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
- `build-bundles.yml`: `success` (run `52558840916`, sha `6c6930a4`)
- `check-keys.yml`: `success` (run `52152159481`, sha `3b3f8d75`)
- `chesslab-loop.yml`: `success` (run `52540162882`, sha `cc63a714`)
- `deploy-worker.yml`: `success` (run `52559281492`, sha `e847cfa6`)
- `golden-test.yml`: `success` (run `52558840763`, sha `6c6930a4`)
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52559373539`, sha `e847cfa6`)
- `v8-clean-reset.yml`: `success` (run `52550167493`, sha `b4df5c85`)
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
