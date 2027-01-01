# ChessLab V9 — Phase 6 Feature Parity Matrix & Cutover Report

- **الوضع الافتراضي الجديد (`primaryEngine`):** `v9` (مخزن في `localStorage['chesslab_primary_engine_v1']`)
- **آلية التراجع الفوري (Rollback):** زر `V9 (الأساسي)` / `V8 (Rollback)` داخل القائمة القابلة للطي **«إعدادات المسارات والتشخيص المتقدمة»** (`data-testid="cutover-mode-v9"` و`data-testid="cutover-mode-v8"`).
- **منع التشغيل المزدوج:** حالة متبادلة `isV9Analyzing` + `externalBusy={isAnalyzing}` + `onRunningChange={setIsV9Analyzing}` تمنع تشغيل V8 وV9 بالتزامن.
- **منع تسرب دقة V8 إلى لوحة V9:** إخفاء شارة دقة اللاعبين في الشريط العلوي عندما يكون `activeTab === 'v9'` (`!isPuzzleMode && activeTab !== 'v9' && analysis`).

---

## 1. مصفوفة تكافؤ الميزات (Feature Parity Matrix)

التصنيفات المعتمدة:
- `MIGRATED_TO_V9`: انتقلت وظيفيًا إلى نواة V9 وأصبحت المسار الأساسي.
- `KEEP`: وظيفة مستقرة ومطلوبة بقيت كما هي دون كسر.
- `LEGACY_REQUIRED`: مطلوبة مؤقتًا لدعم الـRollback أو المسار السحابي/المختبر حتى اعتماد Native Stockfish والمعايرة.
- `RETIRE_SAFE`: بيانات/ملفات زائدة جرى تنظيفها بأمان مع نسخة استرداد.
- `UNKNOWN`: غير قابلة للتحقق الكامل في هذه البيئة.

| # | الميزة / المكوّن | المسار / المرجع الفعلي | التصنيف | الملاحظات والأدلة |
|---:|---|---|---|---|
| 1 | تحليل المباريات والمواضع (Stockfish 19 + WDL) | `server/v9AnalysisService.ts`, `/api/v9/analyze`, `src/v9/V9AnalysisPanel.tsx` | `MIGRATED_TO_V9` | المسار الافتراضي عند التشغيل؛ Shadow Run `defectsFound: 0`، أقصى فرق WDL vs Sigmoid `32.79%`. |
| 2 | التحقق الصارم من FEN وPGN | `/api/v9/validate`, `v9/validation/` | `MIGRATED_TO_V9` | رفض صريح برموز قياسية مثل `FEN_INVALID_RANK_COUNT` و`PGN_INVALID_SAN`. |
| 3 | التقييم المتمايز (`cp` / `mate` / `terminal`) وحساب `expectedScoreLossPct` | `v9/scoring/`, `src/v9/V9AnalysisPanel.tsx` | `MIGRATED_TO_V9` | `cpLoss: null` عند انتقالات المات والنهاية؛ تغطية WDL `32/33` في Opera و`6/7` في Scholar's Mate. |
| 4 | إدارة المهام والإلغاء عبر HTTP API | `GET /api/v9/status`, `GET /api/v9/jobs/:jobId`, `POST /api/v9/jobs/:jobId/cancel` (`server.ts:415-475`) | `MIGRATED_TO_V9` | اختبارات التكامل `tests/phase5_v9_integration.test.ts` ناجحة ضمن `39/39`. |
| 5 | الرقعة التفاعلية والتنقل بين النقلات | `src/App.tsx` (تبويب `moves`) | `KEEP` | تعمل بشكل كامل في Desktop (`1440×900`) وMobile (`390×844`, `overflow: false`). |
| 6 | ملخص المباراة وتصنيفات V8 السحابية | `src/App.tsx` (تبويب `summary`) | `LEGACY_REQUIRED` | متاحة كاحتياطي (Rollback / «تحليل V8 السحابي (احتياطي)») لأن تصنيف ودقة V9 ما زالا `PENDING_SPEC_AND_VALIDATION`. |
| 7 | بنك الذاكرة والمراجعة | `src/App.tsx` (تبويب `memory`) | `KEEP` | لم يُعدَّل أو يُكسر؛ معزول عن محرك V9. |
| 8 | الألغاز التدريبية | `src/App.tsx` (تبويب `puzzles`, `isPuzzleMode`) | `KEEP` | محفوظ بالكامل مع إبقاء فصل حالة اللغز عن شريط دقة V9. |
| 9 | سجل المباريات المحفوظة | `src/App.tsx` (تبويب `history`) | `KEEP` | محفوظ بالكامل دون أي مساس ببيانات Firestore للمستخدمين. |
| 10 | إعدادات المسارات والتشخيص + التراجع الفوري | `src/App.tsx:2135-2156` + `SettingsModal.tsx` | `KEEP` | زر Rollback فوري بين `v9` و`v8` تم اختباره فعليًا في المتصفح (`playwright-cli`). |
| 11 | مختبر المعايرة وأرشيف التوافق (`lab/`, `labBundle.ts`, `backendBundle.ts`) | `lab/`, `AGENTS.md`, `PROTECTED_PATHS.txt` | `LEGACY_REQUIRED` | محمية بموجب قواعد المستودع؛ لم تُعدَّل أو تُحذف. |
| 12 | فحص الاختبارات المرجعية لـV8 (`scripts/golden_test.py`) | `scripts/golden_test.py` | `UNKNOWN` | تعذر تشغيله محليًا بسبب غياب حزمة `python-chess` في الحاوية (`ModuleNotFoundError: No module named 'chess'`). |
| 13 | التحليل عبر Native Stockfish 19 | غير متاح في الحاوية (`which stockfish` فارغ) | `UNKNOWN` | متوفر حاليًا فقط `Stockfish 19 Lite WASM`؛ يتطلب بيئة CI/خادم تثبت Native binary. |
| 14 | ملفات النتائج التاريخية في `results/*.json` (15 ملفًا / `31.2 MB`) | `results/` → `lab/archive/results_phase6_archive_20261231.zip` | `RETIRE_SAFE` | طابقت GitHub `main` بايتًا ببايت (`15/15`) وأُرشفت وتحقق CRC/SHA-256 ثم حُذفت محليًا مع إبقاء `results/` فارغًا. |

---

## 2. التحقق التفاعلي من الـCutover والـRollback في المتصفح

أُجري الاختبار عبر `playwright-cli` على `http://localhost:3000/` بعد إعادة تشغيل الخادم:

1. **الوضع الافتراضي (`1440×900`):** `[data-testid=v9-analysis-panel]` ظاهر تلقائيًا (`hasV9: true`)، وزر التراجع موجود (`hasToggleV8: true`).
2. **التراجع إلى V8 (`cutover-mode-v8`):** تم حفظ `localStorage['chesslab_primary_engine_v1'] = 'v8'`، وأُخفي `v9-analysis-panel` (`hasV9: false`) وتحوّل العرض إلى مسار V8.
3. **العودة إلى V9 (`cutover-mode-v9`):** تم حفظ `localStorage['chesslab_primary_engine_v1'] = 'v9'`، وعاد `v9-analysis-panel` للظهور (`hasV9: true`) مع `v9AccLeak: false` (صفر تسرب لدقة V8).
4. **الشاشات الصغيرة (`390×844`):** `scrollWidth: 390`, `clientWidth: 390`, `overflow: false`.
5. **أخطاء المتصفح:** `Errors: 0, Warnings: 0`.
