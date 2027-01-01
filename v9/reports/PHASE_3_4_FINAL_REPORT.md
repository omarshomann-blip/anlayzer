# ChessLab V9 — التقرير النهائي للمرحلتين Phase 3 وPhase 4

## 1. الملفات المنشأة ووظيفة كل منها
- **Phase 3 — Scoring (`v9/scoring/`):** `types.ts`, `wdlNormalization.ts`, `expectedScore.ts`, `scoreTransitions.ts`, `moveLoss.ts`, `scoringEngine.ts`, `index.ts`.
- **Phase 3 — Reporting (`v9/reporting/`):** `types.ts`, `reportBuilder.ts`, `reportIntegrityGate.ts`, `index.ts`.
- **Phase 3 — Tests & Golden Vectors:** `v9/tests/golden_scoring_vectors_v9.json`, `v9/tests/scoring_reporting.test.ts`, `v9/tests/validate_phase3_python.py`.
- **Phase 4 — Calibration Laboratory (`v9/calibration/`):** `dataset.schema.json`, `types.ts`, `provenance.ts`, `lineage.ts`, `datasetEligibility.ts`, `leakageGuard.ts`, `splitStrategy.ts`, `calibrationMetrics.ts`, `accuracyCalibration.ts`, `classificationCalibration.ts`, `thresholdSearch.ts`, `calibrationPipeline.ts`, `calibrationReport.ts`, `index.ts`.
- **Phase 4 — Tests:** `v9/tests/calibration.test.ts`, `v9/tests/validate_phase4_python.py`.
- **التقارير والحالة والمخرجات:** `v9/reports/PHASE_3_REPORT.md`, `v9/reports/PHASE_4_REPORT.md`, `v9/reports/PHASE_3_4_FINAL_REPORT.md`, `v9/PHASE_STATUS.json`, `v9/manifests/phase3_phase4_manifest.json`, `v9/exports/chesslab-v9-phase-3-4.zip`.

## 2. المعادلات المعتمدة وتعريف كل حقل
- **WDL normalization (`permille`, sum `= 1000`):**
  - White to move: `{ win: w, draw: d, loss: l }`
  - Black to move: `{ win: l, draw: d, loss: w }`
- **Expected Score (`0..100`, White perspective):**
  - `expectedScorePctWhite = (win + 0.5 * draw) / 10` (عند `wdl_exact` من Stockfish فقط).
  - `mate_exact`: `mateInWhite > 0 => 100`, `mateInWhite < 0 => 0` (`mate 0` مرفوض).
  - `terminal_exact`: `white_wins => 100`, `draw => 50`, `black_wins => 0`.
  - `unavailable`: `expectedScorePctWhite = null` (ممنوع استخدام sigmoid أو تقريب CP).
- **Move Loss (من منظور اللاعب الناقل):**
  - `moverPct = side == 'w' ? whitePct : 100 - whitePct`
  - `rawMoverExpectedScoreDeltaPct = afterMoverPct - beforeMoverPct`
  - `expectedScoreLossPct = max(0, beforeMoverPct - afterMoverPct)`
- **CP Loss (`cp_to_cp` فقط، عدد صحيح غير سالب، وإلا `null`):**
  - White: `max(0, beforeCpWhite - afterCpWhite)`
  - Black: `max(0, afterCpWhite - beforeCpWhite)`
- **أنواع الانتقال (`12/12`):** `cp_to_cp`, `cp_to_mate_for`, `cp_to_mate_against`, `mate_for_to_cp`, `mate_against_to_cp`, `mate_for_to_mate_for`, `mate_for_to_mate_against`, `mate_against_to_mate_against`, `mate_against_to_mate_for`, `to_terminal`, `from_terminal`, `unavailable`.

## 3. الحالات الرياضية التي جرى اختبارها
- تطبيع WDL للأبيض والأسود، القيم الحدية (`0`, `50`, `100`)، القيم الفردية، التناظر العكسي بين الأبيض والأسود، جميع أنواع الانتقال الـ12، مات في نقلة واحدة، انقلاب المات لصالح/ضد، الوضعيات المنتهية (فوز/تعادل/جمود)، غياب WDL، التقييم `null`، رفض `mate 0` و`NaN` و`Infinity` والقيم الكسرية والسالبة.

## 4. نتائج جميع الاختبارات الفعلية
- `npx --yes tsx --test v9/tests/scoring_reporting.test.ts` → **6/6 pass, 0 fail, 0 skipped** (exit 0) — يتضمن اختبارًا فعليًا من البداية للنهاية بـStockfish 19.0.2 WASM على `Fool's Mate`.
- `python3 v9/tests/validate_phase3_python.py` → **`PHASE_3_PY_CROSS_CHECK_OK: checked=41 transitions=12/12 params_sha256=c3676332e9194bad1a48661fd752838513ab743dcf7f46c0f303ac7c9b132679`** (exit 0).
- `npx --yes tsx --test v9/tests/calibration.test.ts` → **8/8 pass, 0 fail, 0 skipped** (exit 0).
- `python3 v9/tests/validate_phase4_python.py` → **`PHASE_4_PY_CHECK_OK: schema_valid=True corpus_total=204 corpus_restricted_redacted=139 sf_evaluated=0 non_null_labels=0`** (exit 0).
- فحص الاستيرادات والاعتماديات الدائرية → **`IMPORT_LEAKS=0`**, **`CIRCULAR_DEPS=0`**.
- `lint_applet` (`tsc --noEmit`) → **نجح (exit 0)**.
- `compile_applet` → **Build succeeded**.

## 5. مقارنة النتائج المتوقعة والفعلية
- جميع المتجهات في `v9/tests/golden_math_vectors.json` (Phase 1) و`v9/tests/golden_scoring_vectors_v9.json` (Phase 3) تطابقت رياضيًا في كل من TypeScript وPython stdlib ضمن هامش `1e-6` دون أي فشل.

## 6. نتائج التحقق من سلامة Schema
- `ReportIntegrityGate` فرض جميع القواعد الـ15 ونجح في قبول التقارير السليمة (`complete`, `partial_failed`, `invalid_input`) ورفض **15/15** حالة تلاعب متعمد (مفتاح زائد/ناقص، `mate 0`، مجموع WDL، خطأ منظور، `cpLoss` على المات أو سالب، `NaN`، تكرار `ply`، اكتمال مع خطأ أو نقص نقلات، دقة/تصنيف مبكر، فبركة نقلة فاشلة).
- `provenance.paramsSha256` حُسب من البايتات الفعلية لـ`v9/config/params_v9.json`.

## 7. نتائج Data Eligibility
- فحص `lab/tuner/corpus.jsonl` للقراءة فقط: **`204` سجل إجمالي / `0` مؤهل** (`204` مصدرها `deterministic_repo_seed`، `0` مقيّمة بـStockfish، `0` تحمل labels غير فارغة، `139` تطابق مصادر تقييم محظورة ومُحجّبة بالكامل دون كشف أي معرف أو مسار).
- `lab/tuner/v9_dataset.py` (الأسطر `662–663`) يستخدم معادلة logistic CP متعارضة مع عقد V9 ومُستبعد كمصدر موثوق.

## 8. نتائج Leakage Guard
- تم التحقق من جميع الأبعاد الثمانية: `game_id`, `normalized_pgn`, `canonical_fen_transposition`, `symmetry_fingerprint`, `source_game_ref`, `game_lineage`, `split_group`, `cross_source_shared_position`.
- نجح الحارس في رفض التسرب المتعمد بالتناظر والمشاركة عبر المصادر، ونجح التقسيم الحتمي على مستوى المجموعات (Union-Find) بنتيجة **`0` تسرب**.

## 9. حالة Accuracy
- **`PENDING_SPEC_AND_VALIDATION`** — تبقى `whiteAccuracyPct = null` و`blackAccuracyPct = null` دون نقل أي صيغة أو معاملات من V8.

## 10. حالة Classification
- **`null` (غير معتمدة)** — لم تُنقل أي عتبات من V8 ولا توجد بيانات مرجعية مستقلة لاعتماد حدود تصنيف جديدة.

## 11. حالة Calibration Profile
- **`activeProfile = null`** | `implementationStatus = IMPLEMENTATION_COMPLETE` | `calibrationStatus = CALIBRATION_BLOCKED` | `blockReason = CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET`.

## 12. القيود التي تمنع اعتمادًا علميًا كاملًا
1. غياب مجموعة بيانات مرجعية مؤهلة وموثقة الترخيص والمصدر وبها Labels بشرية/مستقلة وتقييم Stockfish 19 فعلي.
2. عدم وجود `External Locked Holdout` حقيقي مقفل في خزنة خارجية ضمن مساحة العمل الحالية.
3. عدم توفر ثنائي **Stockfish 19 Native** في هذه الحاوية (تم التحقق فقط من WASM 19.0.2).
4. المجلد الحالي ليس مستودع Git، لذا لم تُنفذ أي عمليات Git.

## 13. المشكلات التي أُصلحت
1. تضييق TypeScript (`TS2339`) في `v9/scoring/scoreTransitions.ts`.
2. تقسيم مفتاح `cross_source_shared_position` في `v9/calibration/leakageGuard.ts` لالتقاط الوضعيات المتماثلة عبر مصادر مختلفة.
3. إصلاح regex حذف الرمز `*` في `v9/calibration/lineage.ts`.
4. تصحيح توقعات الاختبار في `v9/tests/calibration.test.ts` لتطابق FEN المعياري من 4 حقول.

## 14. الملفات المحمية (21 ملفًا: 7 Phase 1 + 14 Phase 2)
- يتم إثبات عدم تغير بصمات SHA-256 لجميع الملفات الـ21 في `v9/manifests/phase3_phase4_manifest.json` والتحقق البرمجي الآلي منها.

## 15. الخطوة التالية نحو Phase 5
- تأمين مجموعة بيانات مرجعية مؤهلة بترخيص ومصدر واضحين و`External Locked Holdout` خارجي مع تشغيل التحقق على Stockfish 19 Native في بيئة Linux CI، ثم تشغيل `v9/calibration/calibrationPipeline.ts` عليها قبل أي اعتماد لـ`accuracyPct` أو عتبات التصنيف أو بدء Phase 5.
