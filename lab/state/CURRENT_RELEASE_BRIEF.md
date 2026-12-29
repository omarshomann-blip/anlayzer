# ChessLab v8.0 — CURRENT_RELEASE_BRIEF (`epoch-002`)

- Generated UTC: `2026-12-29T23:35:36Z` | Cairo: `2026-12-30 01:35:36 EET`
- HEAD: `fee6f29 | chore(chesslab): pause manually (rev 800) [skip ci] | 2026-12-29T23:34:35Z`
- Version: `v8.0` | `SCRIPT_REV=800` | `EPOCH=epoch-002` | `STATUS=PAUSED_MANUAL`
- Campaign: `50 / 50` games | WATCHLIST: `8` | CONFIRMED: `3`
- `ANALYZER_HASH` live: `f24aba864808e4c2` | state: `f24aba864808e4c2` | labBundle: `f24aba864808e4c2`
- `LAB_BUNDLE_HASH`: `a00bd64a16e84923`
- `tuned_params.json`: enabled=`True` | `corpus.jsonl`: `0` rows

## Last 5 Commits
- fee6f29 chore(chesslab): pause manually (rev 800) [skip ci] (2026-12-29)
- 315a54b chore(control): pause [skip ci] (2026-12-30)
- 5028759 chore(chesslab): batch release 4.md (epoch-002, 50/50, rev 800) [skip ci] (2026-12-29)
- ad5aedf chore(chesslab): campaign 49/50 edge_early_resign_single_move (edgeCase:edgeCase:short_lt40, epoch-002, rev 800) [skip ci] (2026-1
- 1e6c031 chore(chesslab): campaign 48/50 cc_185785144286 (chesscom:intermediate:short_lt40, epoch-002, rev 800) [skip ci] (2026-12-29)

## Protected-Files Guard
- CLEAN (no protected file touched in last non-`[skip ci]` commit)

## Confirmed Root-Cause Families
- `epoch-002::tactical_mate_error::missed_forced_mate::allowed_mate_missed` dir=`missed_forced_mate` hits=`14` games=`6` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100', 'stockfish:sf_mid:mid_40_100', 'stockfish:sf_mid:long_gt100']` rate=`0.12` files=`['scripts/analyze_pgn.py']`
  - `{"gameId": "cc_191056036752", "stratum": "chesscom:advanced:mid_40_100", "ply": 88, "san": "Kb4", "actual": null, "expected": "allowed_mate", "analyzerDepth": 5, "oracleDepth": 20,`
  - `{"gameId": "cc_191056036752", "stratum": "chesscom:advanced:mid_40_100", "ply": 90, "san": "Kc4", "actual": null, "expected": "allowed_mate", "analyzerDepth": 5, "oracleDepth": 20,`
  - `{"gameId": "sf_500v2200_85f55e6960", "stratum": "stockfish:sf_unequal:mid_40_100", "ply": 53, "san": "Rd1", "actual": null, "expected": "allowed_mate", "analyzerDepth": 17, "oracle`
- `epoch-002::classification_mismatch::under_penalize::excellent_winloss` dir=`under_penalize` hits=`7` games=`7` strata=`['lichess:intermediate:mid_40_100', 'chesscom:advanced:mid_40_100', 'stockfish:sf_mid:mid_40_100', 'chesscom:high:mid_40_100', 'stockfish:sf_mid:long_gt100', 'stockfish:sf_strong:long_gt100']` rate=`0.14` files=`['scripts/analyze_pgn.py', 'src/review/classifier.ts']`
  - `{"gameId": "li_a1158413051e", "stratum": "lichess:intermediate:mid_40_100", "ply": 12, "san": "Bh5", "actual": "excellent", "expected": "inaccuracy", "analyzerDepth": 17, "oracleDe`
  - `{"gameId": "cc_1031874642", "stratum": "chesscom:advanced:mid_40_100", "ply": 2, "san": "g6", "actual": "excellent", "expected": "inaccuracy", "analyzerDepth": 14, "oracleDepth": 1`
  - `{"gameId": "sf_1100v1100_3763ba043f", "stratum": "stockfish:sf_mid:mid_40_100", "ply": 70, "san": "Qd5", "actual": "excellent", "expected": "inaccuracy", "analyzerDepth": 18, "orac`
- `epoch-002::classification_mismatch::over_penalize::mistake_winloss` dir=`over_penalize` hits=`2` games=`2` strata=`['chesscom:high:mid_40_100', 'stockfish:sf_mid:long_gt100']` rate=`0.0488` files=`['scripts/analyze_pgn.py', 'src/review/classifier.ts']`
  - `{"gameId": "cc_184804309552", "stratum": "chesscom:high:mid_40_100", "ply": 84, "san": "e4", "actual": "mistake", "expected": "good", "analyzerDepth": 17, "oracleDepth": 17, "winLo`
  - `{"gameId": "sf_1900v1900_bf44e38454", "stratum": "stockfish:sf_mid:long_gt100", "ply": 91, "san": "Qb8", "actual": "mistake", "expected": "excellent", "analyzerDepth": 17, "oracleD`

## Watchlist Buckets (Top 6)
- `epoch-002::classification_mismatch::over_penalize::inaccuracy_winloss` dir=`over_penalize` hits=`10` games=`8` strata=`['lichess:high:mid_40_100', 'chesscom:high:mid_40_100', 'chesscom:intermediate:mid_40_100', 'lichess:advanced:long_gt100', 'stockfish:sf_mid:mid_40_100', 'chesscom:high:long_gt100', 'stockfish:sf_mid:long_gt100', 'lichess:high:long_gt100']`
- `epoch-002::classification_mismatch::under_penalize::best_equal_eval` dir=`under_penalize` hits=`13` games=`6` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100', 'stockfish:sf_mid:mid_40_100', 'stockfish:sf_mid:long_gt100']`
- `epoch-002::tactical_mate_error::missed_forced_mate::allowed_mate_missed` dir=`missed_forced_mate` hits=`14` games=`6` strata=`['chesscom:advanced:mid_40_100', 'stockfish:sf_unequal:mid_40_100', 'stockfish:sf_mid:mid_40_100', 'stockfish:sf_mid:long_gt100']`
- `epoch-002::classification_mismatch::under_penalize::excellent_winloss` dir=`under_penalize` hits=`7` games=`7` strata=`['lichess:intermediate:mid_40_100', 'chesscom:advanced:mid_40_100', 'stockfish:sf_mid:mid_40_100', 'chesscom:high:mid_40_100', 'stockfish:sf_mid:long_gt100', 'stockfish:sf_strong:long_gt100']`
- `epoch-002::classification_mismatch::over_penalize::mate_events` dir=`over_penalize` hits=`2` games=`2` strata=`['stockfish:sf_mid:long_gt100', 'chesscom:intermediate:short_lt40']`
- `epoch-002::classification_mismatch::over_penalize::mistake_winloss` dir=`over_penalize` hits=`2` games=`2` strata=`['chesscom:high:mid_40_100', 'stockfish:sf_mid:long_gt100']`

## Advisory Summary (AI Read-Only)
- تم رصد تناقضات دلالية في وصف النقلات (reasonAr) مقارنة بالقيم الرقمية في JSON، بالإضافة إلى وجود عيوب تصنيفية وتكتيكية جسيمة تم رصدها بواسطة Oracle.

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
- `chesslab-loop.yml`: `success` (run `52637829144`, sha `315a54b8`)
- `deploy-worker.yml`: `success` (run `52619949728`, sha `bdf31377`)
- `golden-test.yml`: `success` (run `52607800639`, sha `505b8207`)
- `pr-guard.yml`: no runs
- `update-live-context.yml`: `in_progress` (run `52637914256`, sha `fee6f29d`)
- `v8-clean-reset.yml`: `success` (run `52550167493`, sha `b4df5c85`)
- Open PRs: 0

## Locked Rules
- Forbidden edits: `lab/state/*`, `lab/archive/*`, `lab/data/anchor83.sha256`, `tuned_params.json` (outside `tuner/` PRs).
- AI has ZERO defect-creation authority; advisory summary only.
- Never use `|| true` or edit generated bundles by hand.
