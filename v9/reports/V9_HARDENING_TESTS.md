# ChessLab V9 — Release Hardening Test Evidence

جميع النتائج التالية مستخرجة من تشغيل فعلي داخل مساحة العمل دون أي Mock يُقدَّم كدليل على المحرك الحقيقي.

---

## 1. ملخص التشغيلات

| الاختبار / الفحص | الأمر | النتيجة الفعلية |
|---|---|---|
| اختبارات Hardening + Phase 5 + Phase 1–4 (TypeScript) | `npx --yes tsx --test tests/v9_hardening.test.ts tests/phase5_v9_integration.test.ts v9/tests/*.test.ts` | **`46/46 PASSED`**, `0 failed`, `0 skipped` (`4.23s`) |
| إعادة تشغيل Hardening بعد ضبط `StopReason: 'engine_crash'` | `npx --yes tsx --test tests/v9_hardening.test.ts` | **`7/7 PASSED`**, `0 failed`, `0 skipped` (`2.38s`) |
| عقود Phase 1 (Python) | `python3 v9/tests/validate_contracts.py` | **`PASSED=45 FAILED=0 TOTAL=45`** |
| تحقق Phase 3 المتقاطع (Python) | `python3 v9/tests/validate_phase3_python.py` | **`checked=41 transitions=12/12 params_sha256=c3676332e9194bad1a48661fd752838513ab743dcf7f46c0f303ac7c9b132679`** |
| تحقق Phase 4 (Python) | `python3 v9/tests/validate_phase4_python.py` | **`schema_valid=True corpus_total=204 corpus_restricted_redacted=139 sf_evaluated=0 non_null_labels=0`** |
| Shadow Run الديناميكي (Stockfish 19 WASM حقيقي) | `npx --yes tsx tests/phase6_shadow_run.ts` | **`defectsFound: 0`**, `expected_semantic_difference: 43`, `invalid_input: 2`, `engine_failure: 0`, `reporting_inconsistency: 0`, `incomplete_analysis: 0` |
| فحص TypeScript | `npm run lint` (`tsc --noEmit`) | **`exit 0`** |
| بناء الإنتاج | `npm run build` | **`exit 0` (`1.25s`, `22` chunks)** |
| اختبار V8 القديم `scripts/golden_test.py` | غير متاح محليًا | **`NOT_RUN_MISSING_PYTHON_CHESS`** |

---

## 2. نتائج Shadow Run الحقيقية (`DYNAMIC_INVARIANT_AND_PARITY_DETECTOR_V1`)

- **الحدث الأهم:** في أول تشغيل، اكتشف الكاشف **عيبين حقيقيين** ناجمَين عن اختلاف أسماء `LossTransitionKind` (`cp_to_mate_against` مقابل `cp_to_mate_against_mover`)؛ وبعد تصحيحهما في `tests/shadowDefectDetector.ts` و`src/v9/v9Client.ts` أصبحت النتيجة:

| المباراة | النقلات | الحالة | بوابة السلامة | تغطية WDL | نقلات `cpLoss: null` | أقصى فرق WDL vs Sigmoid | `defectsFound` | الزمن / العقد |
|---|---:|---|---|---:|---:|---:|---:|---|
| `opera_game_1858` | 33 | `complete` | `true` | 32 | 4 | **32.79%** | **0** | `204 ms` / `74,286` |
| `scholars_mate_tactical` | 7 | `complete` | `true` | 6 | 2 | **5.86%** | **0** | `38 ms` / `15,185` |
| `promotion_tactical_sample` | 3 | `complete` | `true` | 3 | 0 | **9.25%** | **0** | `76 ms` / `48,328` |

- **مواضع FEN الحدية:**
  - `start_position`: `+22 cp`, `WDL 42/950/8`, V8 Sigmoid `52.02%` vs V9 WDL `51.7%`, `best=e2e4`, `8,188 nodes`, `17 ms`.
  - `promotion_edge`: `+629 cp`, `WDL 1000/0/0`, V8 Sigmoid `91.02%` vs V9 WDL **`100.0%`**, `best=e7e8q`, `2,307 nodes`, `4 ms`.
- **`MultiPV=3`:** `linesReturned: 3`.
- **رفض المدخلات التالفة:** `invalid_fen_bad_rank` → `FEN_INVALID_RANK_COUNT`، `invalid_pgn_illegal` → `PGN_INVALID_SAN`.

---

## 3. اختبارات HTTP الحية (`http://localhost:3000/api/v9/*`)

1. **`GET /api/v9/status`:** أعاد `contract: "9.0.0"`, `native: false`, `wasm: true`, `cal: "CALIBRATION_BLOCKED"`, `block: "CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET"`, وسياسة `retention` كاملة.
2. **`POST /api/v9/validate` (multi-game `partial_invalid`):** أعاد `ok: false`, `status: "partial_invalid"`, `gameCount: 2`, `invalidGameCount: 1`, `firstErr: { code: "PGN_ILLEGAL_MOVE", gameIndex: 2, line: 7, column: 13, ply: 3, token: "Kf7" }`.
3. **`POST /api/v9/analyze` (FEN حقيقي):** أعاد `status: "completed"`, `side: "w"`, `bestMove: "e1e2"`, `eval: +657 cp`, `wdl: 1000/0/0`, `shaPrefix: "41ed898c8fb9"`.

---

## 4. التحقق في المتصفح (`playwright-cli`)

- **Desktop `1440×900`:**
  - التبديل إلى `تحليل وضعية FEN`، إدخال `8/4P3/8/8/8/8/6k1/4K3 w - - 0 1`، التحقق وعرض القطع فعليًا على الرقعة الرئيسية.
  - الدور الظاهر: `الأبيض (w)`؛ بعد تشغيل التحليل الحقيقي ظهرت بطاقة `v9-fen-result`: `+657 cp`, `bestMove: e1e2`, `WDL: 1000/0/0`, `E%: 100.0%`, `PV: e1e2 g2g3 e2d3 g3h3 d3c4 h3g4 (d=8, nodes=1646)`, `inputSha256: 41ed898c8fb9...`.
  - اختبار FEN خاطئ (`8/8/8/8/8/8/8 w - - 0 1`): ظهرت رسالة `FEN_INVALID_RANK_COUNT [سطر 1، عمود 1]: Expected 8 ranks separated by '/', found 7.` داخل `v9-validation-issues`.
- **Mobile `390×844`:** `scrollWidth: 390`, `clientWidth: 390`, **`overflow: false`**.
- **Console:** `0` أخطاء من التطبيق أو `/api/v9/*`؛ `1` خطأ خارجي (`HTTP 429` من `lichess.org/api/cloud-eval` بسبب تحديد معدل الطلبات).

---

## 5. التحقق من الحماية

- **ملفات Phase 1–4 المحمية داخل `v9/`:** **`57/57` مطابقة لبصمة SHA-256 الأساسية (`missing=0, changed=0`)**.
- **ملفات `AGENTS.md`, `package.json`, `bun.lock`, `.github/workflows/**`, `lab/state/**`, `lab/archive/**`:** لم يُعدَّل أو يُحذف أي منها.
