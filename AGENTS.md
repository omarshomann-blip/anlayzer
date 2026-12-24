# القواعد الدائمة لتطوير محلل الشطرنج

## قاعدة إلزامية دائمة لكل التحديثات المستقبلية

> **في كل تعديل مستقبلي يمس التحليل أو مخطط JSON أو الحقول أو عمق البحث أو العتبات أو الاختبارات الذهبية أو المختبر المرجعي أو منطق GitHub Actions: يجب تحديث الملفات السبعة معاً والحزمة المضمّنة داخل نفس التعديل، ورفع قيمة `BACKEND_BUNDLE_REV` و `SCRIPT_REV` (و `SCHEMA_VERSION` عند تغيّر البنية) حتى يدفع التطبيق النسخة المحدّثة إلى GitHub تلقائياً بمجرد فتحه.**

## قائمة التحقق قبل أي حفظ أو دفع
1. تطابق تام (بايت ببايت) بين الملفات السبعة على القرص والحزمة المضمّنة `src/review/backendBundle.ts`:
   - `scripts/review_config.json` (`REVIEW_CONFIG_JSON`)
   - `scripts/analyze_pgn.py` (`ANALYZE_PGN_PY`)
   - `scripts/golden_test.py` (`GOLDEN_TEST_PY`)
   - `scripts/benchmark_runner.py` (`BENCHMARK_RUNNER_PY`)
   - `.github/workflows/analyze-chess.yml` (`ANALYZE_CHESS_YML`)
   - `.github/workflows/golden-test.yml` (`GOLDEN_TEST_YML`)
   - `.github/workflows/benchmark-suite.yml` (`BENCHMARK_SUITE_YML`)
   - الثوابت الحالية: `BACKEND_BUNDLE_REV = 405` و `SCRIPT_REV = 405` و `TARGET_SCHEMA_VERSION = "4.4"`
2. حماية ضد الرجوع للوراء (`Anti-Downgrade`): إذا كانت قيمة `SCRIPT_REV` على GitHub أكبر من أو تساوي المحلية (مع اختلاف SHA)، يُمنع الكتابة فوقها نهائياً لحماية أي تعديل يجريه المستخدم مباشرة على GitHub (405 يكتب فوق 404 ويحمي 405 وما فوق).
3. التحقق من تمرير متغيرات البيئة مباشرةً (`PGN_INPUT`, `JOB_ID`, `DEPTH`, `GITHUB_RUN_ID`, `GITHUB_SHA`, `BENCHMARK_MODE`, `NO_CLOUD_EVAL`, `NO_TABLEBASE`, `BENCHMARK_SINGLE_GAME`, `BENCHMARK_PHASE`, `BENCHMARK_OUTPUT_PATH`, `BENCHMARK_PARTS_DIR`) عبر `os.environ` فقط دون استخدام `argparse` أو `--job-id` أو `INPUT_PGN` أو `--mode`.
4. الدفع إلى GitHub يتم بالتتابع ملفاً تلو الآخر (ممنوع `Promise.all` للدفع)، مع `contents: write` و `git pull --rebase` قبل الدفع.
5. عزل المختبر المرجعي تماماً عن السجل وذاكرة اللاعب والألغاز والمزامنة السحابية (`users/{uid}/games` و `users/{uid}/puzzles`).
6. عدم تضمين أو تسجيل أي توكن أو سر أو مفتاح خاص أو توكن GitHub (PAT) في الكود المصدري أو Firestore أو تقارير التشخيص أو سجل المزامنة.
7. الالتزام بعدم استخدام أي نموذج لغوي أو Gemini في تقييم الوضعيات أو تصنيف النقلات أو الشرح أو توليد ملفات الخلفية.
