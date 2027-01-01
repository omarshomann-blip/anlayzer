# ChessLab V9 — Release Hardening Report

- **الحالة النهائية (Verdict):** **`HARDENING_COMPLETE_WITH_LIMITATIONS`**
- **سلامة ملفات Phase 1–4 المحمية:** **`57/57` مطابقة لبصمة SHA-256 الأساسية (`missing=0, changed=0`)**
- **حالة المحرك الأصلي (Native):** `NATIVE_ENGINE_UNAVAILABLE` (التحقق الفعلي تم على `Stockfish 19 Lite WASM`)
- **حالة المعايرة العلمية (Phase 4):** `CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET` (`whiteAccuracyPct: null`, `blackAccuracyPct: null`, `classification: null`, `activeProfile: null`)
- **المسار الافتراضي والتراجع:** `v9` افتراضي مع بقاء `V8` ومسار Rollback (`localStorage['chesslab_primary_engine_v1']`) سليمَين بالكامل.

---

## 1. الإصلاحات الجذرية المنفَّذة

### أ) إصلاح تمرير PGN الخام وإلغاء الإصلاح الصامت (`src/engine/chessLogic.ts`, `src/App.tsx`, `server/v9AnalysisService.ts`)
- **المشكلة المكتشفة:** `parsePgnGame()` كان يستدعي `loader.loadPgn(trimmed, { strict: false })` ويعيد توليد النص عبر `loader.pgn()` قبل وصوله إلى V9، مما يسمح بالإصلاح أو التعديل الصامت للمدخل.
- **الإصلاح:**
  1. تغيير `parsePgnGame()` إلى `{ strict: true }` وإضافة الحقل `rawPgn` للاحتفاظ بالنص الأصلي الخام حرفيًا دون إعادة توليد (`pgn: rawPgn, rawPgn`).
  2. تمرير `pendingRawPgn ?? game.rawPgn ?? game.pgn` من `src/App.tsx` إلى `V9AnalysisPanel` ومنه إلى `/api/v9/validate` و`/api/v9/analyze` دون تعديل.
  3. حفظ `inputSha256` المحسوب على النص الأصلي الخام (`computeStringSha256(content)`) في كل `V9JobSnapshot` وفي `AnalysisReportV9.input.pgnSha256`.
  4. عرض جميع أخطاء التحقق الصارم (`code`, `gameIndex`, `line`, `column`, `ply`, `token`) داخل الواجهة عبر `data-testid="v9-validation-issues"`.

### ب) دعم PGN متعدد المباريات (Batch Analysis + رفض `partial_invalid`)
- **المشكلة المكتشفة:** كان `V9AnalysisService` يختار `pgnCheck.games[0]` فقط ويتجاهل المباريات الإضافية بصمت.
- **الإصلاح:**
  1. إذا كان الملف متعدد المباريات و**جميع** مبارياته صالحة (`status === 'valid'`): يتم تحليل **كل** المباريات كدفعة (`batchReports: V9BatchGameReport[]` و`batchSummary`) مع حفظ `AnalysisReportV9` مستقل وفحص `validateReportIntegrity` لكل مباراة، وإضافة محدد مباريات في الواجهة (`data-testid="v9-batch-selector"`).
  2. إذا احتوى الملف على أي مباراة تالفة (`status === 'partial_invalid'`): يُرفض الملف **بالكامل** كـ`invalid_input` مع جميع أخطاء كل مباراة ورقم السطر والعمود، ولا تُحلل المباراة الأولى وحدها أبدًا.
  3. في `src/App.tsx`: اكتشاف ملفات PGN متعددة المباريات وتوجيهها مباشرة إلى تبويب `v9` مع التحقق عبر `/api/v9/validate` لمنع محرك العرض الفردي من إسقاط المباريات `2..N`.

### ج) استبدال `defectsFound: 0` الثابت بكاشف عيوب فعلي (`tests/shadowDefectDetector.ts`, `tests/phase6_shadow_run.ts`)
- أُزيل الثابت `defectsFound = 0` وأُزيلت عتبة `0.1%` العشوائية.
- أُنشئ كاشف عيوب حتمي يفصل بين 6 تصنيفات قياسية:
  `expected_semantic_difference`, `actual_functional_defect`, `invalid_input`, `engine_failure`, `reporting_inconsistency`, `incomplete_analysis`.
- يختبر: قانونية النقلات و`bestMove`، الترقية، المات الإجباري الفائت والمسموح به، الحالات النهائية (`checkmate`/`stalemate`)، تطبيع WDL، منظور الأبيض والأسود، قواعد `cpLoss` (مع إجبار `null` على المات والنهاية)، صدق المعايرة (`null`)، واكتمال واتساق التقرير.
- **مكسب حقيقي فوري أثناء الاختبار:** اكتشف الكاشف فور تشغيله عدم تطابق أسماء `LossTransitionKind` في `TRANSITION_LABELS_AR` (`src/v9/v9Client.ts`) مع عقد Phase 3 (`cp_to_mate_against` بدل `cp_to_mate_against_mover`) وتم تصحيحه فورًا.

### د) تجربة FEN مستقلة كاملة في الواجهة (`src/v9/V9AnalysisPanel.tsx`, `src/App.tsx`)
- أُضيف مبدّل واضح بين `تحليل مباراة PGN` (`v9-mode-pgn`) و`تحليل وضعية FEN` (`v9-mode-fen`).
- يتحقق المسار من صيغة FEN عبر `/api/v9/validate` قبل الإرسال، ويعرض الوضعية على الرقعة الرئيسية عبر `onPreviewFen`، ويعرض الدور الحالي (`الأبيض (w)` / `الأسود (b)`)، ويشغّل تقييم Stockfish 19 WASM، ويعرض التقييم وأفضل نقلة و`WDL` و`E%` و`PV` و`inputSha256`.
- يتعامل بوضوح مع الحالات النهائية (`Terminal`) والمات (`Mate`) و`Invalid FEN` دون اختراع تاريخ نقلات أو تقرير مباراة وهمي.

### هـ) إدارة Jobs والذاكرة (`server/v9AnalysisService.ts`)
- **المشكلة المكتشفة:** `inputKeyToJobId` لم يكن له أي تنظيف TTL أو حد أقصى أو مزامنة عند حذف الوظائف القديمة.
- **سياسة الاحتفاظ الموثّقة (`retentionPolicy`):**
  - `dedupWindowMs = 300,000 ms` (5 دقائق لمفاتيح منع التكرار).
  - `jobRetentionMs = 900,000 ms` (15 دقيقة للوظائف المنتهية).
  - `maxStoredJobs = 20` و`maxDedupKeys = 50` (قابل للتخصيص بالحقن في الاختبارات).
  - `maxPgnPlies = 240`, `maxBatchGames = 25`, `maxBatchTotalPlies = 600`.
- **الضمانات:** `pruneExpiredEntries()` ينظف الخريطتين بالتزامن دون حذف أي وظيفة `queued`/`running`؛ قفل ذري `startingJobLock` لمنع السباقات؛ حذف مؤشرات `activeAdapter` و`dedup` عند الإلغاء أو الفشل.

### و) إصلاح `buildTerminalEvaluation()` (`server/v9AnalysisService.ts`)
- أُزيل التعيين الثابت `sideToMove: 'w'`.
- تستخرج الدالة `extractSideToMoveFromFen()` الدور الفعلي من FEN الموثوق فقط، وتتحقق من عدم تناقض الدور مع نتيجة المات (`white_wins` لا يمكن أن يكون الدور `'w'`).
- عند غياب أو تناقض الدور، تُعيد الدالة `evaluation: null` مع `sideToMove: null` و`sideToMoveAvailable: false` ولا تُنتج Metadata مضللة.

### ز) حفظ واستيراد وتصدير التقارير (`src/v9/v9Client.ts`, `src/v9/V9AnalysisPanel.tsx`)
- معالجة صريحة لـ`QuotaExceededError` دون إفساد التقارير المحفوظة.
- مفتاح إزالة تكرار مركب (`pgnSha256 + binarySha256 + settingsFingerprint + paramsSha256 + analyzedAtUtc`) مع حفظ `contractVersion` وبصمة المحرك والإعدادات.
- إضافة **استيراد JSON** (`parseImportedV9ReportJson` مع تحقق بنيوي صارم لـ`AnalysisReportV9` دون إعادة حساب) بجانب **تصدير JSON**.
- توضيح صادق بأن حفظ تقارير V9 محلي فقط (`localStorage`) ولا توجد مزامنة سحابية بين الأجهزة (تبقى بيانات Firestore للمستخدمين معزولة وفق `AGENTS.md`).

---

## 2. القيود المعلنة (سبب `HARDENING_COMPLETE_WITH_LIMITATIONS`)
1. **`NATIVE_ENGINE_UNAVAILABLE`:** محرك Stockfish 19 الأصلي (Native) غير مثبت في الحاوية؛ اقتصر التحقق على `Stockfish 19 Lite WASM`.
2. **`CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET`:** لا توجد مجموعة بيانات مرجعية مؤهلة لـPhase 4، فتبقى `whiteAccuracyPct: null`, `blackAccuracyPct: null`, `classification: null`, `activeProfile: null`.
3. **غياب `python-chess` محليًا:** تعذر تشغيل اختبار V8 القديم `scripts/golden_test.py` محليًا (`ModuleNotFoundError: No module named 'chess'`). لم تُثبَّت أي اعتماديات جديدة.
4. **ملاحظة متصفح خارجية:** سُجّل رد `HTTP 429` واحد في وحدة التحكم من خدمة `https://lichess.org/api/cloud-eval` الخارجية بسبب تحديد معدل الطلبات (صفر أخطاء من تطبيقنا أو مسارات `/api/v9/*`).
5. **لا مزامنة سحابية لتقارير V9 ولا عمليات Git:** الحفظ محلي مع Export/Import، ولم يُنفَّذ أي `git commit` أو `push` أو نشر خارجي.
