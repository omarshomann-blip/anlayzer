# ChessLab V9 — Phase 1: Foundation Contracts

هذا المجلد معزول بالكامل عن ملفات الإنتاج القديمة (V8 وما قبلها)، ولا يغيّر المحلل أو الواجهة أو المختبر أو `corpus.jsonl` أو `holdout` أو `.github/workflows/*.yml` أو `package.json`.

## المحتويات
- `v9/VERSION.json` — مصدر الإصدار الوحيد لـ V9 (`9.0.0-alpha.1`، `schemaVersion: "9.0.0"`).
- `v9/config/params_v9.json` — عقد الإعدادات والوحدات الموحدة دون نقل ثوابت V8 ودون تضمين أي معرفات Holdout.
- `v9/schemas/analysis_v9.schema.json` — مخطط JSON Schema (`Draft 2020-12`) لعقد بيانات التحليل الموحد.
- `v9/tests/golden_math_vectors.json` — متجهات ذهبية مكتوبة ومشتقة يدويًا بشكل مستقل عن أي كود اختبار، بالإضافة إلى حالات الرفض السالبة.
- `v9/tests/validate_contracts.py` — فاحص مستقل (Python stdlib فقط) يتحقق من جميع القواعد والثوابت المتقاطعة و`golden_math_vectors.json`.
- `v9/tests/validate_contracts.test.ts` — مجموعة اختبارات مستقلة (Node/TSX) لنفس العقد والمتجهات للتأكد من تطابق اللغتين.

## قواعد العقد الأساسية
1. **النسب المئوية:** جميعها بوحدة `0..100` دون استثناء.
2. **`expectedScorePctWhite`:** النقاط المتوقعة للأبيض (`Win=1`, `Draw=0.5`, `Loss=0`) بوحدة `0..100`:
   $$\text{expectedScorePctWhite} = \frac{\text{win}_{\text{white}} + 0.5 \times \text{draw}}{10}$$
   *(ليست احتمال فوز صافٍ `win / 10`).*
3. **استخراج WDL والتحقق الفعلي:**
   - **Stockfish 19 WASM (`stockfish@19.0.2`):** **مُثبَت تجريبيًا داخل هذه البيئة**. يعلن المحرك `option name UCI_ShowWDL type check default false` ويُخرج `wdl W D L` بمنظور اللاعب الناقل ومجموع `1000`:
     - `startpos` (depth 6، دور الأبيض): `score cp 30 wdl 59 935 6` → `expectedScorePctWhite = 52.65`.
     - بعد `e2e4` (depth 6، دور الأسود): `score cp -32 wdl 5 933 62` → بعد التحويل للأبيض `{win:62, draw:933, loss:5}` → `expectedScorePctWhite = 52.85`.
     - كش مات في نقلة (`6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1`، depth 4): `score mate 1 wdl 1000 0 0` → `100.0`.
   - **Stockfish 19 الأصلي (Native Linux):** **غير مُثبَت داخل هذه الحاوية** لعدم توفر ملف المحرك التنفيذي أو `python-chess` محليًا. يجب اختباره على بيئة Linux CI قبل تفعيله.
   - **منع الاختراع:** عند غياب `UCI_ShowWDL`، تكون `wdlWhite = null` و`expectedScoreSource = "unavailable"` دون معادلة sigmoid مجهولة.
4. **منظور اللاعب الناقل (`expectedScoreLossPct`):**
   - للأبيض: `mover = expectedScorePctWhite`.
   - للأسود: `mover = 100 - expectedScorePctWhite`.
   - تُسجَّل القيمة الخام الموقّعة `rawMoverExpectedScoreDeltaPct = moverAfter - moverBefore` والقيمة غير السالبة `expectedScoreLossPct = max(0, moverBefore - moverAfter)`.
5. **فصل `cp` عن `mate` عن `terminal`:** عبر نوع تقييم متمايز (`score.kind`). لا يُسمح بـ `mateInWhite = 0`، ولا يُفرض `cpLoss` رقميًا في انتقالات المات أو المواضع النهائية (`cpLoss = null`).
6. **`accuracyPct`:** غير معتمدة بعد (`status = "PENDING_SPEC_AND_VALIDATION"`). يجب أن تبقى `whiteAccuracyPct` و`blackAccuracyPct` بقيمة `null` حتى مراجعة المعادلة واعتمادها. لا تُنقل ثوابت V8 تلقائيًا.
7. **حالات التحليل:** ثلاث حالات واضحة غير متناقضة فقط: `complete`، `partial_failed`، `invalid_input`.
8. **فصل بصمة المحرك عن إعداداته:** `engine.binaryFingerprint.sha256` لبصمة ملف المحرك/WASM فقط، بينما `Hash` و`Threads` و`MultiPV` و`UCI_ShowWDL` داخل `engine.runtimeSettings`.
9. **عزل Holdout:** ممنوع وضع أي بيانات أو معرفات Holdout في `params_v9.json`.

## مسائل رياضية وهندسية لم تُحسم بعد (مؤجَّلة عمدًا)
- معادلة `accuracyPct` الرسمية ومعاملاتها واختباراتها الإحصائية.
- عتبات التصنيف (Best/Excellent/Good/Inaccuracy/Mistake/Blunder) لمعايرة V9.
- التحقق العملي من `UCI_ShowWDL` على ثنائي Stockfish 19 الأصلي (Linux).
- سياسة التعامل مع غياب WDL في محركات/واجهات سحابية لا تدعم `UCI_ShowWDL` (هل تبقى `null` أم تعتمد نموذجًا موثقًا ومستقلًا لاحقًا؟).
- أسلوب فحص JSON Schema باستخدام مكتبة كاملة مثل `jsonschema` أو `ajv` (غير مثبتتين حاليًا في الحاوية؛ الفاحصون الحاليون يطبقون تحققًا صريحًا ومباشرًا لجميع القواعد المطلوبة باستخدام stdlib فقط).

## تشغيل الاختبارات
```bash
python3 v9/tests/validate_contracts.py
npx tsx --test v9/tests/validate_contracts.test.ts
```
