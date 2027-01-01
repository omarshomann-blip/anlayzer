# ChessLab V9 — Phase 6 Final Release Readiness

- **القرار النهائي (Release Readiness Verdict):** **`READY_WITH_LIMITATIONS`**
- **المحرك الافتراضي الفعّال:** `v9` (`Stockfish 19 Lite WASM`, قابل للتراجع الفوري إلى `v8`)
- **حالة المحرك الأصلي (Native):** `NATIVE_ENGINE_UNAVAILABLE` (غير مثبت في بيئة Linux الحالية)
- **حالة المعايرة العلمية (Phase 4):** `CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET`
- **سلامة ملفات Phase 1–4 المحمية:** **`57/57` مطابقة (`missing=0, changed=0`)**

---

## 1. ملخص ما أُنجز وتم التحقق منه

1. **التحويل الآمن (Safe Cutover & Rollback):**
   - `src/App.tsx`: الافتراضي `primaryEngine = 'v9'` عبر `localStorage['chesslab_primary_engine_v1']`، وتبويب البداية هو `v9`.
   - منع التشغيل المزدوج بين V8 وV9 (`isV9Analyzing` + `externalBusy` + `onRunningChange`).
   - منع تسرب دقة V8 إلى شاشة V9 (`!isPuzzleMode && activeTab !== 'v9' && analysis`).
   - زر تراجع فوري داخل «إعدادات المسارات والتشخيص المتقدمة» (`cutover-mode-v9` / `cutover-mode-v8`) تم إثبات عمله بالمتصفح.
2. **Shadow Run حقيقي (`tests/phase6_shadow_run.ts`):**
   - `opera_game_1858` (33 نقلة): `complete`, `integrityGateOk: true`, `74,286` عقدة، `249 ms`, `32` نقلة WDL، `4` نقلات مات/نهاية بـ`cpLoss: null`، أقصى فرق V8 Sigmoid vs V9 WDL = **`32.79%`**.
   - `scholars_mate_tactical` (7 نقلات): `complete`, `integrityGateOk: true`, `15,185` عقدة، `42 ms`, `6` نقلات WDL، أقصى فرق **`5.86%`**.
   - `promotion_edge`: V8 Sigmoid `89.33%` مقابل V9 exact WDL **`100.00%`**.
   - `MultiPV=3`: `ok: true` (`3` خطوط).
   - المدخلات التالفة: رفض صريح `FEN_INVALID_RANK_COUNT` و`PGN_INVALID_SAN`.
   - `defectsFound: 0`.
3. **الاختبارات والبناء:**
   - اختبارات TypeScript (`phase5` + `v9/tests/*.test.ts`): **`39/39 PASSED`**, `0` failed, `0` skipped (`5.1s`).
   - عقود Python (`v9/tests/validate_contracts.py`): **`45/45 PASSED`**.
   - فحص Phase 3 Python (`v9/tests/validate_phase3_python.py`): **`checked=41`, `transitions=12/12`**, `params_sha256=c3676332e9194bad1a48661fd752838513ab743dcf7f46c0f303ac7c9b132679`.
   - فحص Phase 4 Python (`v9/tests/validate_phase4_python.py`): **`schema_valid=True`, `corpus_total=204`, `corpus_restricted_redacted=139`, `sf_evaluated=0`, `non_null_labels=0`**.
   - `npm run lint` (`tsc --noEmit`): **`exit 0`**.
   - `npm run build`: **`exit 0`** في `3.67s`، `nodeLeaksInDist: []`.
   - التحقق بالمتصفح (`playwright-cli`): الافتراضي V9 يعمل، Rollback إلى V8 والعودة إلى V9 يعملان، `v9AccLeak: false`، شاشة الجوال `390×844` بلا تجاوز أفقي (`scrollWidth=390`)، Console `Errors: 0, Warnings: 0`.
4. **الأداء وحجم الحزمة الأولية:**

| المرحلة | ملف JS الأساسي | الحجم الخام | الحجم المضغوط (gzip) | عدد Chunks | زمن البناء |
|---|---|---:|---:|---:|---:|
| خط أساس Phase 5 (قبل التقسيم) | `index-BMdMjKFG.js` | `4,747,036 B` | `1,252,510 B` | `1` | `3.23s` |
| بعد Phase 5 | — | `1,379,169 B` | `401,905 B` | `22` | `2.47s` |
| بعد Cutover Phase 6 | `index-CfWIyqah.js` | **`1,382,566 B` (`-70.9%`)** | **`402,439 B` (`-67.9%`)** | `22` | `3.67s` |

5. **تنظيف المستودع (`results/`):**
   - تحقق `15/15` من GitHub `main` (`HTTP 200` + SHA-256).
   - أرشفة وتحقق CRC/SHA-256 في `lab/archive/results_phase6_archive_20261231.zip` و`chesslab-v9-phase6-data-archive.zip` (`2,282,708 B`).
   - حجم مساحة العمل انخفض من **`59,021,620 B` (`56.29 MB`)** إلى **`32,384,273 B` (`30.88 MB`)** (**`-45.1%`**).

---

## 2. القيود المتبقية والمعلنة بوضوح

1. **`NATIVE_ENGINE_UNAVAILABLE`:** محرك Stockfish 19 الأصلي (Native binary) غير متوفر داخل هذه الحاوية؛ تم التحقق على `Stockfish 19 Lite WASM` فقط.
2. **`CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET`:** لا توجد مجموعة بيانات مرجعية مؤهلة ومقيَّمة بـStockfish خارج Anchor/Holdout لتفعيل `accuracyPct` أو `classification` في V9. لذلك تبقى هذه القيم `null` بوضوح ولا يُستعار أي رقم من V8 داخل واجهة V9.
3. **غياب `python-chess` محليًا:** تعذر تشغيل اختبار V8 القديم `scripts/golden_test.py` محليًا (`ModuleNotFoundError: No module named 'chess'`). لم تُثبَّت اعتماديات جديدة احترامًا لقواعد المرحلة.
4. **غياب مستودع Git محلي وتوكن كتابة:** لا يوجد `.git` في مساحة العمل و`GH_TOKEN_SET=false`؛ لم يُنفَّذ أي `git commit` أو `git push` أو نشر خارجي.

---

## 3. التوصية للخطوة التالية

1. مراجعة الحزمة الخفيفة `chesslab-v9-phase6-review.zip` ورفع التغييرات المعتمدة على فرع مستقل للمراجعة في GitHub Actions (مع تشغيل `scripts/golden_test.py` وNative Stockfish 19 في CI).
2. توفير مجموعة بيانات مرجعية مستقلة وخالية من التسرب لفك حظر Phase 4 واعتماد معادلة `accuracyPct` وحدود التصنيف رسميًا.
