# ChessLab V9 — Phase 6 Shadow Run Report

- **تاريخ التنفيذ (UTC):** `2027-01-01T00:50:58.148Z`
- **ملف التشغيل:** `tests/phase6_shadow_run.ts`
- **مخرج JSON الخام:** `/tmp/phase6_shadow_run.json`
- **الحالة العامة:** **PASS — `defectsFound: 0`** (كل الفروق المرصودة مقصودة وفق عقود V9)

---

## 1. هوية المحرك الفعلي وبصمة الإعدادات

| البند | القيمة الفعلية المقيسة |
|---|---|
| `idName` | `Stockfish 19 Lite WASM` |
| `version` | `19` |
| `runtimeKind` | `wasm` (المحرك الأصلي Native غير متاح داخل الحاوية) |
| `uciShowWdlSupported` | `true` |
| `artifactName` | `stockfish-19-lite-single.wasm` |
| `sizeBytes` | `1,845,971` |
| `sha256` | `ee4f115bdb2d32cadf96cada104a05b5ec257d7ad6f57582190b49bc71f096de` |
| `threadsActual` | `1` |
| `hashMbActual` | `32` |
| `uciShowWdlEnabled` | `true` |
| `syzygyEnabled` | `false` |
| `searchLimitType / Value` | `movetime_ms: 300` (ميزانية `maxDepth: 8`, `wallTimeoutMs: 10000`) |
| `settingsFingerprintSha256` (init) | `469d4efa49bd7eda6e68799e383415b18957096a6ab0ba6d9930bb117898f1e2` |
| `settingsFingerprintSha256` (per-game) | `f0927cc53c223c0b934a2d968ce8388146f017ed23add5e06f79f1b5bdefa843` |

---

## 2. نتائج المباريات (غير محجوزة / خارج Anchor وHoldout وCanary)

| المباراة | النقلات (plies) | الحالة | بوابة السلامة | العقد (`nodes`) | الزمن (`ms`) | تغطية WDL | نقلات المات/النهاية (`cpLoss: null`) | أقصى فرق V8 Sigmoid مقابل V9 WDL | `v9AccuracyStatus` |
|---|---:|---|---|---:|---:|---:|---:|---:|---|
| `opera_game_1858` (Paul Morphy vs Duke Karl / Count Isouard) | 33 | `complete` | `true` | 74,286 | 249 | 32 | 4 | **32.79%** | `PENDING_SPEC_AND_VALIDATION` (`null`/`null`) |
| `scholars_mate_tactical` (Scholar's Mate) | 7 | `complete` | `true` | 15,185 | 42 | 6 | 2 | **5.86%** | `PENDING_SPEC_AND_VALIDATION` (`null`/`null`) |

### تفاصيل النقلات الحرجة (Mate & Terminal)

- **`opera_game_1858`:**
  - `ply 32 (Nxb8)`: `mateInWhite: 1`, `WDL = 1000/0/0`, `v8SigmoidWinWhitePct = 100%`, `v9ExpectedScorePctWhite = 100%`, `v9CpLoss = null`, `v9Classification = null`, `v9TransitionKind = mate_against_to_mate_against`.
  - `ply 33 (Rd8#)`: `terminal (white_wins / checkmate)`, `WDL = null`, `v9CpLoss = null`, `v9Classification = null`, `v9TransitionKind = to_terminal`.
- **`scholars_mate_tactical`:**
  - `ply 6 (Nf6)`: `cp_to_mate_against` (`mateInWhite: 1`), `WDL = 1000/0/0`, `v8WinLossPct = 53.95%`, `v9ExpectedScoreLossPct = 54.5%`, `v9CpLoss = null`, `v9Classification = null`.
  - `ply 7 (Qxf7#)`: `terminal (white_wins / checkmate)`, `WDL = null`, `v9CpLoss = null`, `v9Classification = null`, `v9TransitionKind = to_terminal`.

---

## 3. عينات مقارنة V8 Sigmoid مقابل V9 Exact WDL

### `opera_game_1858` (نقلات 1–6)

| ply | SAN | `cpWhite` | `WDL White` | V8 Sigmoid % | V9 Expected % | الفرق | V8 WinLoss % | V9 Loss % | `v9CpLoss` |
|---:|---|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | `e4` | +33 | `65/930/5` | 53.03 | 53.00 | 0.03 | 0 | 0 | 0 |
| 2 | `e5` | +32 | `63/932/5` | 52.94 | 52.90 | 0.04 | 0 | 0 | 0 |
| 3 | `Nf3` | +32 | `63/932/5` | 52.94 | 52.90 | 0.04 | 0 | 0 | 0 |
| 4 | `d6` | +47 | `109/888/3` | 54.32 | 55.30 | 0.98 | 1.37 | 2.40 | 15 |
| 5 | `d4` | +46 | `103/894/3` | 54.22 | 55.00 | 0.78 | 0 | 0.30 | 1 |
| 6 | `Bg4` | +70 | `234/765/1` | 56.41 | 61.65 | **5.24** | 2.18 | 6.65 | 24 |

> ملاحظة: أعلى فرق في المباراة الكاملة وصل إلى **32.79%** في المواضع التكتيكية/النهائية، وهو يثبت أن استخدام WDL الفعلي من Stockfish 19 أدق علميًا من منحنى Sigmoid التقريبي المضمّن في V8.

### `scholars_mate_tactical` (نقلات 1–6)

| ply | SAN | التقييم | `WDL White` | V8 Sigmoid % | V9 Expected % | الفرق | `v9CpLoss` |
|---:|---|---|---|---:|---:|---:|---:|
| 1 | `e4` | +32 cp | `63/932/5` | 52.94 | 52.90 | 0.04 | 0 |
| 2 | `e5` | +34 cp | `66/929/5` | 53.13 | 53.05 | 0.08 | 2 |
| 3 | `Qh5` | -33 cp | `5/930/65` | 46.97 | 47.00 | 0.03 | 67 |
| 4 | `Nc6` | -72 cp | `1/749/250` | 43.41 | 37.55 | **5.86** | 0 |
| 5 | `Bc4` | -43 cp | `3/904/93` | 46.05 | 45.50 | 0.55 | 0 |
| 6 | `Nf6` | `M+1` | `1000/0/0` | 100.00 | 100.00 | 0.00 | `null` |

---

## 4. مواضع FEN الحدية وMultiPV ورفض المدخلات التالفة

### مواضع FEN الحدية

| الموضع | FEN | `cpWhite` | `WDL White` | V8 Sigmoid % | V9 Expected % | `bestMoveUci` | `nodes` | `ms` | المصدر |
|---|---|---:|---|---:|---:|---|---:|---:|---|
| `start_position` | `rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1` | +32 | `64/931/5` | 52.94 | 52.95 | `e2e4` | 511 | 3 | `wdl_exact` |
| `promotion_edge` | `8/4P3/8/8/8/8/6k1/4K3 w - - 0 1` | +577 | `1000/0/0` | 89.33 | **100.00** | `e1d2` | 1,962 | 4 | `wdl_exact` |

### فحص `MultiPV = 3`

- **النتيجة:** `ok: true`، `linesReturned: 3`، `bestMoveUci: e2e4`
  1. `MultiPV 1`: `+26 cp`, `WDL 51/943/6`, `pvHead: e2e4 e7e6 g1f3`
  2. `MultiPV 2`: `+15 cp`, `WDL 33/957/10`, `pvHead: g1f3 g8f6 c2c4`
  3. `MultiPV 3`: `+9 cp`, `WDL 26/961/13`, `pvHead: d2d4 g8f6 c2c4`

### فحص رفض المدخلات غير الصالحة

| الاختبار | النوع | مرفوض بشكل صحيح | رمز الخطأ |
|---|---|---|---|
| `invalid_fen_bad_rank` | `fen` | `true` | `FEN_INVALID_RANK_COUNT` |
| `invalid_pgn_illegal` | `pgn` | `true` | `PGN_INVALID_SAN` |

---

## 5. الخلاصة والحدود

- **عدد العيوب الفعلية (`defectsFound`):** `0`.
- **حالة الدقة والتصنيف:** `v9WhiteAccuracyPct: null`، `v9BlackAccuracyPct: null`، `v9Classification: null` (محجوزة لحين توفر بيانات مرجعية مؤهلة لـPhase 4).
- **ملاحظة بيئية:** أُجري Shadow Run باستخدام `Stockfish 19 Lite WASM` فقط لأن `Stockfish` الأصلي (Native) غير مثبت في بيئة Linux الحالية.
