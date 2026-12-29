# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-002`)

- Generated UTC: `2026-12-29T21:40:58Z` | Cairo: `2026-12-29 23:40:58 EET`
- HEAD: `fd9785f | Update .github/workflows/chesslab-loop.yml (ChessLab v8.0 rev 800) | 2026-12-29T23:39:49+02:00`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-002` | `STATUS=RUNNING`
- Campaign: `22 / 50` games | WATCHLIST: `5` | CONFIRMED: `1`
- `ANALYZER_HASH` live: `f24aba864808e4c2` | state: `f24aba864808e4c2` | labBundle: `f24aba864808e4c2`
- `LAB_BUNDLE_HASH`: `d701451cd0f5e91e`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- fd9785f Update .github/workflows/chesslab-loop.yml (ChessLab v8.0 rev 800) (2026-12-29)
- e18ed08 Update .github/workflows/chesslab-loop.yml (ChessLab v8.0 rev 800) (2026-12-29)
- ed3c149 Update lab/core/oracle_verifier.py (ChessLab v8.0 rev 800) (2026-12-29)
- f5a4dfe Update lab/core/game_factory.py (ChessLab v8.0 rev 800) (2026-12-29)
- 262480f Update lab/core/game_factory.py (ChessLab v8.0 rev 800) (2026-12-29)

## Protected-Files Guard
- CLEAN (no protected file touched in last non-`[skip ci]` commit)

## Confirmed Root-Cause Families
- `epoch-002::tactical_mate_error::missed_forced_mate::allowed_mate_missed` dir=`missed_forced_mate` hits=`3` games=`2` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100']` rate=`0.1429` files=`['scripts/analyze_pgn.py']`
  - `{"gameId": "cc_191056036752", "stratum": "chesscom:advanced:mid_40_100", "ply": 88, "san": "Kb4", "actual": null, "expected": "allowed_mate", "analyzerDepth": 5, "oracleDepth": 20,`
  - `{"gameId": "cc_191056036752", "stratum": "chesscom:advanced:mid_40_100", "ply": 90, "san": "Kc4", "actual": null, "expected": "allowed_mate", "analyzerDepth": 5, "oracleDepth": 20,`
  - `{"gameId": "sf_500v2200_85f55e6960", "stratum": "stockfish:sf_unequal:mid_40_100", "ply": 53, "san": "Rd1", "actual": null, "expected": "allowed_mate", "analyzerDepth": 17, "oracle`

## Watchlist Buckets (Top 6)
- `epoch-002::classification_mismatch::over_penalize::inaccuracy_winloss` dir=`over_penalize` hits=`4` games=`4` strata=`['lichess:high:mid_40_100', 'chesscom:high:mid_40_100', 'chesscom:intermediate:mid_40_100', 'lichess:advanced:long_gt100']`
- `epoch-002::classification_mismatch::under_penalize::best_equal_eval` dir=`under_penalize` hits=`1` games=`1` strata=`['chesscom:advanced:mid_40_100']`
- `epoch-002::tactical_mate_error::missed_forced_mate::allowed_mate_missed` dir=`missed_forced_mate` hits=`3` games=`2` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100']`
- `epoch-002::classification_mismatch::under_penalize::excellent_winloss` dir=`under_penalize` hits=`1` games=`1` strata=`['lichess:intermediate:mid_40_100']`
- `epoch-002::classification_mismatch::over_penalize::mate_events` dir=`over_penalize` hits=`1` games=`1` strata=`['stockfish:sf_mid:long_gt100']`

## Advisory Summary (AI Read-Only)
- تم رصد تناقضات دلالية في أوصاف `reasonAr` مقارنة بالقيم الرقمية في `analyzerSummary` لبعض النقلات.

## Workflows & Open PRs
- `ai-watchdog.yml`: `success` (run `52603943461`, sha `2c4aedb1`)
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
- `build-bundles.yml`: `in_progress` (run `52619549742`, sha `e18ed08a`)
- `check-keys.yml`: `success` (run `52152159481`, sha `3b3f8d75`)
- `chesslab-loop.yml`: `failure` (run `52609316247`, sha `c94814ef`)
  - job `chesslab_loop` failed log excerpt:
    - `raise TypeError(f"lab/config.json must be a JSON object, got {type(cfg).__name__}")`
    - `raise TypeError(f"lab/state/state.json must be a JSON object, got {type(state).__name__}")`
    - `raise TypeError(f"lab/state/control.json must be a JSON object, got {type(ctrl).__name__}")`
    - `##[error]Process completed with exit code 124.`
    - `env:`
    - `pythonLocation: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `PKG_CONFIG_PATH: /opt/hostedtoolcache/Python/3.11.18/x64/lib/pkgconfig`
    - `Python_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `Python2_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `Python3_ROOT_DIR: /opt/hostedtoolcache/Python/3.11.18/x64`
    - `LD_LIBRARY_PATH: /opt/hostedtoolcache/Python/3.11.18/x64/lib`
    - `STOCKFISH_PATH: /usr/games/stockfish`
- `deploy-worker.yml`: `skipped` (run `52619565994`, sha `fd9785ff`)
- `golden-test.yml`: `success` (run `52607800639`, sha `505b8207`)
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52619575563`, sha `fd9785ff`)
- `v8-clean-reset.yml`: `success` (run `52550167493`, sha `b4df5c85`)
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
