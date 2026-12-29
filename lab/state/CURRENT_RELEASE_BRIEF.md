# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-002`)

- Generated UTC: `2026-12-29T22:17:22Z` | Cairo: `2026-12-30 00:17:22 EET`
- HEAD: `db04c27 | chore(chesslab): handoff after 8 games (epoch-002, rev 800) [skip ci] | 2026-12-29T22:16:16Z`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-002` | `STATUS=RUNNING`
- Campaign: `30 / 50` games | WATCHLIST: `5` | CONFIRMED: `1`
- `ANALYZER_HASH` live: `f24aba864808e4c2` | state: `f24aba864808e4c2` | labBundle: `f24aba864808e4c2`
- `LAB_BUNDLE_HASH`: `a00bd64a16e84923`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- db04c27 chore(chesslab): handoff after 8 games (epoch-002, rev 800) [skip ci] (2026-12-29)
- 4f4b176 chore(chesslab): campaign 30/50 li_4aa879fb5645 (lichess:advanced:mid_40_100, epoch-002, rev 800) [skip ci] (2026-12-29)
- 2882321 chore(chesslab): campaign 29/50 edge_overloading_deflection (edgeCase:edgeCase:short_lt40, epoch-002, rev 800) [skip ci] (2026-12-
- 548623a chore(chesslab): campaign 28/50 edge_insufficient_material_knights (edgeCase:edgeCase:short_lt40, epoch-002, rev 800) [skip ci] (2
- 634b966 chore(chesslab): campaign 27/50 sf_2200v600_3363a94257 (stockfish:sf_unequal:mid_40_100, epoch-002, rev 800) [skip ci] (2026-12-29

## Protected-Files Guard
- CLEAN (no protected file touched in last non-`[skip ci]` commit)

## Confirmed Root-Cause Families
- `epoch-002::tactical_mate_error::missed_forced_mate::allowed_mate_missed` dir=`missed_forced_mate` hits=`6` games=`3` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100']` rate=`0.1111` files=`['scripts/analyze_pgn.py']`
  - `{"gameId": "cc_191056036752", "stratum": "chesscom:advanced:mid_40_100", "ply": 88, "san": "Kb4", "actual": null, "expected": "allowed_mate", "analyzerDepth": 5, "oracleDepth": 20,`
  - `{"gameId": "cc_191056036752", "stratum": "chesscom:advanced:mid_40_100", "ply": 90, "san": "Kc4", "actual": null, "expected": "allowed_mate", "analyzerDepth": 5, "oracleDepth": 20,`
  - `{"gameId": "sf_500v2200_85f55e6960", "stratum": "stockfish:sf_unequal:mid_40_100", "ply": 53, "san": "Rd1", "actual": null, "expected": "allowed_mate", "analyzerDepth": 17, "oracle`

## Watchlist Buckets (Top 6)
- `epoch-002::classification_mismatch::over_penalize::inaccuracy_winloss` dir=`over_penalize` hits=`7` games=`6` strata=`['lichess:high:mid_40_100', 'chesscom:high:mid_40_100', 'chesscom:intermediate:mid_40_100', 'lichess:advanced:long_gt100', 'stockfish:sf_mid:mid_40_100', 'chesscom:high:long_gt100']`
- `epoch-002::classification_mismatch::under_penalize::best_equal_eval` dir=`under_penalize` hits=`4` games=`2` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100']`
- `epoch-002::tactical_mate_error::missed_forced_mate::allowed_mate_missed` dir=`missed_forced_mate` hits=`6` games=`3` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100']`
- `epoch-002::classification_mismatch::under_penalize::excellent_winloss` dir=`under_penalize` hits=`1` games=`1` strata=`['lichess:intermediate:mid_40_100']`
- `epoch-002::classification_mismatch::over_penalize::mate_events` dir=`over_penalize` hits=`1` games=`1` strata=`['stockfish:sf_mid:long_gt100']`

## Advisory Summary (AI Read-Only)
- تم رصد تناقضات دلالية في أوصاف النقلات (reasonAr) مقارنة بالقيم الرقمية في JSON.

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
- `build-bundles.yml`: `success` (run `52619549742`, sha `e18ed08a`)
- `check-keys.yml`: `success` (run `52152159481`, sha `3b3f8d75`)
- `chesslab-loop.yml`: `in_progress` (run `52625619781`, sha `db04c27f`)
- `deploy-worker.yml`: `success` (run `52619949728`, sha `bdf31377`)
- `golden-test.yml`: `success` (run `52607800639`, sha `505b8207`)
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52625633054`, sha `db04c27f`)
- `v8-clean-reset.yml`: `success` (run `52550167493`, sha `b4df5c85`)
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
