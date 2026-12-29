# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-001`)

- Generated UTC: `2026-12-29T14:40:09Z` | Cairo: `2026-12-29 16:40:09 EET`
- HEAD: `3430789 | Update .github/workflows/v8-clean-reset.yml (ChessLab v6.0 rev 800) | 2026-12-29T16:38:59+02:00`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-001` | `STATUS=ERROR_STOPPED`
- Campaign: `0 / 50` games | WATCHLIST: `0` | CONFIRMED: `0`
- `ANALYZER_HASH` live: `45ffa42ef633839e` | state: `1a6164219f22ec29` | labBundle: `absent`
- `LAB_BUNDLE_HASH`: `86cc00f88bbdad59`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- 3430789 Update .github/workflows/v8-clean-reset.yml (ChessLab v6.0 rev 800) (2026-12-29)
- 41dc9ec Update .github/workflows/v8-clean-reset.yml (ChessLab v6.0 rev 800) (2026-12-29)
- a4353b0 Update .github/workflows/update-live-context.yml (ChessLab v6.0 rev 800) (2026-12-29)
- 19bca5d Update .github/workflows/build-bundles.yml (ChessLab v6.0 rev 800) (2026-12-29)
- 520b930 Update .github/workflows/build-bundles.yml (ChessLab v6.0 rev 800) (2026-12-29)

## Protected-Files Guard
- CLEAN (no protected file touched in last non-`[skip ci]` commit)

## Confirmed Root-Cause Families
- None confirmed yet.

## Watchlist Buckets (Top 6)
- Empty.

## Workflows & Open PRs
- `ai-watchdog.yml`: `success` (run `52517259792`, sha `e9f312fc`)
- `analyze-chess.yml`: `success` (run `52422052138`, sha `349cbaa5`)
- `auto-tuner.yml`: `failure` (run `52500599654`, sha `19e84add`)
  - job `daily_tuner` failed log excerpt:
    - `raise SystemExit("ERROR: lab/tuner/corpus.jsonl is missing or empty after build step.")`
    - `raise SystemExit("ERROR: lab/tuner/corpus.jsonl contains 0 valid JSON objects.")`
    - `FAIL  v4.4 rev 415 kqk_win, bestMove guard, allowed_mate, 0cp/0%w, recap diag, shards, Phase 1 guards: (False, [{'id': 'canary_1_mate_in_1', 'passed': True, 'detail': 'checkmate_ve`
    - `FAIL  v8.0 Epoch 001 & root-cause guards (depth gap, D-D01AE79C, mate rules, clamp, AI ban, clustering, moves fingerprint): ModuleNotFoundError: No module named 'lab'`
    - `Golden Test Summary: 33/35 passed`
    - `##[error]Process completed with exit code 1.`
    - `except Exception as exc:`
    - `LD_LIBRARY_PATH: /opt/hostedtoolcache/Python/3.11.18/x64/lib`
    - `STOCKFISH_PATH: /usr/games/stockfish`
    - `TELEGRAM_BOT_TOKEN: ***`
    - `TELEGRAM_CHAT_ID: ***`
    - `RUN_URL: https://github.com/omarshomann-blip/anlayzer/actions/runs/52500599654`
- `benchmark-suite.yml`: `success` (run `51856968839`, sha `100eed23`)
- `build-bundles.yml`: `in_progress` (run `52543385729`, sha `41dc9ec1`)
- `check-keys.yml`: `success` (run `52152159481`, sha `3b3f8d75`)
- `chesslab-loop.yml`: `success` (run `52540162882`, sha `cc63a714`)
- `deploy-worker.yml`: `skipped` (run `52543414778`, sha `34307894`)
- `golden-test.yml`: `failure` (run `52540162868`, sha `cc63a714`)
  - job `golden-test` failed log excerpt:
    - `FAIL  v4.4 rev 415 kqk_win, bestMove guard, allowed_mate, 0cp/0%w, recap diag, shards, Phase 1 guards: (False, [{'id': 'canary_1_mate_in_1', 'passed': True, 'detail': 'checkmate_ve`
    - `CORE: 33/34 | REGRESSIONS: 0/0 | TOTAL: 33/34`
    - `Golden Test Summary: 33/34 passed`
    - `##[error]Process completed with exit code 1.`
    - `PASS  v4.3 Lichess cloud-eval safety (depth>=24, 429, fallback, polarity)`
    - `PASS  v4.3 flat rules: catastrophic blunder, miss, missed_mate->blunder`
    - `PASS  v4.3 strictComparisonCounts.miss consistency & Check 24 invariants`
    - `PASS  v4.3 Tablebase unit polarity + blunder + safe live KQK probe`
    - `PASS  v4.4 rev 412 Benchmark Suite (8 PGNs, 5 microFens, offline flags, crossGameAssertions)`
    - `PASS  v4.4 rev 412 crash guards (stalemate, multipv=1) & partial aggregate`
    - `PASS  v4.4 rev 412 great/brilliant exclusions, threefold detection, CAPS blend, mate tags`
    - `PASS  v4.4 rev 412 decoupled Mate/Sacrifice helpers, zero_loss_is_best, depth_sanity, invariants`
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52543422719`, sha `34307894`)
- `v8-clean-reset.yml`: no runs
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
