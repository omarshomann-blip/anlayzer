# برومبت إصلاح جذري — ChessLab v6.0 (`P-002-20261226`)

- **التاريخ (UTC):** `2026-12-26T14:26:14Z`
- **سبب التصعيد:** تصعيد لتكرار 5 عيب significant في مباراتين مختلفتين أو أكثر
- **Commit SHA المقفل:** `dead1cf2bdbdf0ae59484c0f05bac1603a61b022`
- **Analyzer SHA-256 المقفل:** `8525dec814f6b57be62854316c935079d241fd71a9079e620dfe91243e85a166`
- **مباريات منذ آخر برومبت:** `1` (Chess.com: `0`, Lichess: `0`, Stockfish: `1`, EdgeCase: `0`)

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## العيوب المرصودة بالأدلة (9)

### 1. [SIGNIFICANT] `D-8AE2149D` — `oracle_cls_gap:miss_vs_inaccuracy`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4` (التكرار: `2`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Bxb2 عند ply 30: المحلل أعطى miss بينما Oracle العميق أعطى inaccuracy (أفضل نقلة: Qc7).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 30,
  "fen": "2rqk1n1/1b2pp2/pn1p2p1/1p5N/3bP2P/5P2/PPPQ4/1K1R1BNR b - - 0 15",
  "san": "Bxb2",
  "field": "classification",
  "actual": "miss",
  "expected": "inaccuracy",
  "oracleWinLoss": 0.1189,
  "oracleCpLossCapped": 130.0,
  "oracleBestSan": "Qc7",
  "oraclePv": [
    "Qc7",
    "c3",
    "Be5",
    "Nf4",
    "b4"
  ]
}
```

### 2. [SIGNIFICANT] `D-4CA7EDDA` — `oracle_cls_gap:inaccuracy_vs_best`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4` (التكرار: `4`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Rc3 عند ply 40: المحلل أعطى inaccuracy بينما Oracle العميق أعطى best (أفضل نقلة: Rc4).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 40,
  "fen": "2r1k1n1/1b2pp2/p2p2p1/qp6/4PN1P/3Q1P2/nKP5/3R1BNR b - - 1 20",
  "san": "Rc3",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "oracleWinLoss": 0.0092,
  "oracleCpLossCapped": 16.0,
  "oracleBestSan": "Rc4",
  "oraclePv": [
    "Rc4",
    "Qb3",
    "Rb4",
    "Nge2",
    "Rxb3+"
  ]
}
```

### 3. [SIGNIFICANT] `D-AB65FC87` — `oracle_cls_gap:inaccuracy_vs_excellent`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4` (التكرار: `6`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Bc2 عند ply 57: المحلل أعطى inaccuracy بينما Oracle العميق أعطى excellent (أفضل نقلة: Kc2).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 57,
  "fen": "4k3/1b2pp2/p2p1np1/1p6/4Pq1P/3B1P2/8/RK4NR w - - 2 29",
  "san": "Bc2",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "oracleWinLoss": 0.0303,
  "oracleCpLossCapped": 88.0,
  "oracleBestSan": "Kc2",
  "oraclePv": [
    "Kc2",
    "Kf8",
    "Rd1",
    "Bc8",
    "Ne2"
  ]
}
```

### 4. [SIGNIFICANT] `D-99C47F8B` — `oracle_cls_gap:mistake_vs_good`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4` (التكرار: `4`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Rxc3 عند ply 83: المحلل أعطى mistake بينما Oracle العميق أعطى good (أفضل نقلة: Kb2).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 83,
  "fen": "4k3/4pp2/p5p1/1pqb2N1/3R3P/2nR1P2/2B5/2K5 w - - 5 42",
  "san": "Rxc3",
  "field": "classification",
  "actual": "mistake",
  "expected": "good",
  "oracleWinLoss": 0.0353,
  "oracleCpLossCapped": 109.0,
  "oracleBestSan": "Kb2",
  "oraclePv": [
    "Kb2",
    "b4",
    "Bb3",
    "Ne2",
    "Bxd5"
  ]
}
```

### 5. [SIGNIFICANT] `D-D01AE79C` — `oracle_cls_gap:blunder_vs_best`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4` (التكرار: `7`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Bxd5 عند ply 95: المحلل أعطى blunder بينما Oracle العميق أعطى best (أفضل نقلة: Bc2).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 95,
  "fen": "4k3/5p2/p3pqp1/3b4/1p3P2/1BR5/1K6/8 w - - 0 48",
  "san": "Bxd5",
  "field": "classification",
  "actual": "blunder",
  "expected": "best",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleBestSan": "Bc2",
  "oraclePv": [
    "Bc2",
    "Qxc3+",
    "Kb1",
    "Qe1+",
    "Kb2"
  ]
}
```

### 6. [SIGNIFICANT] `D-577BA165` — `oracle_cls_gap:mistake_vs_best`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0` (التكرار: `1`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Kb1 عند ply 97: المحلل أعطى mistake بينما Oracle العميق أعطى best (أفضل نقلة: Ka2).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 97,
  "fen": "8/4kp2/p3pqp1/3B4/1p3P2/2R5/1K6/8 w - - 1 49",
  "san": "Kb1",
  "field": "classification",
  "actual": "mistake",
  "expected": "best",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleBestSan": "Ka2",
  "oraclePv": [
    "Ka2",
    "Qxc3",
    "Be4",
    "Qc4+",
    "Kb2"
  ]
}
```

### 7. [SIGNIFICANT] `D-12177701` — `oracle_missed_allowed_mate`
- **التصنيف:** `tactical_mate_error`
- **المباريات المختلفة:** `sf_500v2200_04b0bc03a4` (التكرار: `2`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** المحلل لم يرصد السماح بكش مات قسري رصده Oracle العميق.
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "sf_500v2200_04b0bc03a4",
  "ply": 67,
  "fen": "1rq2bk1/5ppp/8/8/1P6/PR1pr2P/5PR1/3NK3 w - - 0 34",
  "san": "Kf1",
  "field": "mateEvent",
  "actual": null,
  "expected": "allowed_mate"
}
```

### 8. [SIGNIFICANT] `D-77688871` — `oracle_cls_gap:inaccuracy_vs_miss`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `sf_500v2200_04b0bc03a4` (التكرار: `1`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Rxh3 عند ply 68: المحلل أعطى inaccuracy بينما Oracle العميق أعطى miss (أفضل نقلة: Qc1).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "sf_500v2200_04b0bc03a4",
  "ply": 68,
  "fen": "1rq2bk1/5ppp/8/8/1P6/PR1pr2P/5PR1/3N1K2 b - - 1 34",
  "san": "Rxh3",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "miss",
  "oracleWinLoss": 0.0088,
  "oracleCpLossCapped": 0.0,
  "oracleBestSan": "Qc1",
  "oraclePv": [
    "Qc1",
    "Rxg7+",
    "Bxg7",
    "fxe3",
    "Qxd1+"
  ]
}
```

### 9. [SIGNIFICANT] `D-69852FFD` — `oracle_cls_gap:best_vs_miss`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `sf_500v2200_04b0bc03a4` (التكرار: `1`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Qh3+ عند ply 72: المحلل أعطى best بينما Oracle العميق أعطى miss (أفضل نقلة: Qc1).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "sf_500v2200_04b0bc03a4",
  "ply": 72,
  "fen": "1rq2bk1/5ppp/8/1P6/8/PR1p2r1/5P2/3N1K2 b - - 0 36",
  "san": "Qh3+",
  "field": "classification",
  "actual": "best",
  "expected": "miss",
  "oracleWinLoss": 0.0057,
  "oracleCpLossCapped": 0.0,
  "oracleBestSan": "Qc1",
  "oraclePv": [
    "Qc1",
    "fxg3",
    "Qxd1+",
    "Kg2",
    "Qxb3"
  ]
}
```

---

## المرجع الدستوري الثابت

# دستور المراجعة والتشخيص وصناعة البرومبت — ChessLab v6.0 (rev 600)

## 1. القاعدة الذهبية: إلغاء صلاحية التعديل التلقائي نهائياً
- يُمنع منعاً باتاً على أي نموذج ذكاء اصطناعي (Gemini أو Groq أو OpenRouter) تعديل الكود أو ضبط المعاملات أو كتابة رقعة (patch) أو فتح Pull Request أو تنفيذ دمج تلقائي.
- صلاحية الذكاء الاصطناعي محصورة في:
  1. مراجعة تقرير المباراة مقابل المرجع الحتمي Stockfish (`oracle_verifier`).
  2. كشف التناقضات الرقمية والتكتيكية والمنطقية واللغوية العربية.
  3. مراجعة الصحة التشغيلية وتنوّع المصادر وسلامة الحفظ والمفاتيح.
  4. التدقيق المتبادل بين Groq وOpenRouter، وتحكيم Gemini عند أي خلاف.
  5. إصدار تشخيص موثّق بالأدلة فقط ليقوم `prompt_builder` بكتابة ملف `lab/prompts/latest_prompt.md`.

## 2. شروط قبول أي عيب (Evidence-First Contract)
لا يُقبل أي ادّعاء بوجود عيب إلا إذا تضمّن دليلاً قابلاً لإعادة الإنتاج من JSON المباراة الحالية:
- `ply` أو رقم النقلة الصريح.
- `fen` الصحيح للوضعية (عند العيوب التكتيكية/التقييمية) أو اسم الحقل وقيمته الفعلية (`actual`) مقابل المتوقعة (`expected`).
- وصف واضح لسبب العيب الجذري المحتمل (`rootCauseHypothesis`) وبصمة جذرية موحّدة (`fingerprint`) لدمج التكرارات.
- يُرفض فوراً أي ادّعاء يستخدم أرقاماً مخترعة أو غير موجودة في JSON الممرّر للنموذج.

## 3. تصنيف الخطورة وقواعد التصعيد
- **`blocker`** (تصعيد فوري بعد مباراة واحدة):
  - انهيار المحلل، مهلة منتهية، JSON ناقص أو غير صالح، NaN/Infinity، عدم قانونية نقلة، عكس الفائز/الخاسر، إفساد حسابات Win%/CP مثل خلط فروقات المات في delta، أو فساد فادح في الحفظ.
- **`significant`** (تصعيد عند تكراره في مباراتين مختلفتين على الأقل `distinctGameIds >= 2`):
  - تصنيف نقلة خاطئ جوهرياً مقارنةً بـ Oracle العميق، تفويت كش مات أو تكتيك واضح، خطأ في حالات التعادل/التكرار الثلاثي/قاعدة 50 نقلة/الترقية/الأخذ بالتجاوز/التبييت، أو تناقض رقم داخل الشرح العربي مع التقييم الفعلي.
- **`minor`** (يُجمَّع حتى 6 عيوب مميزة مفتوحة):
  - صياغة عربية غير دقيقة أو مربكة، نقص تفصيل غير مؤثر رقمياً، عدم اتساق طفيف في الوسوم الثانوية.

## 4. عقيدة الإصلاح الدائمة داخل كل برومبت صادر لـ Google AI Studio
عندما يجهّز `prompt_builder` ملف `lab/prompts/latest_prompt.md`، يجب إلزام المصلح بما يلي:
1. **إصلاح جذري شامل للملف المتأثر فقط:** لا تكتفِ بترقيع الحالة الفردية المذكورة؛ أصلح السبب الجذري وجميع الحالات المماثلة داخل الملف المتأثر نفسه بالكامل.
2. **حماية الملفات السليمة:** يُمنع لمس أي ملف سليم غير مرتبط بالعيب.
3. **قفل العقود المشتركة:** حافظ على أسماء الحقول والدوال والعقود المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. **اختبار انحدار إلزامي لكل عيب:** أضف اختباراً حتمياً يعيد إنتاج كل عيب ويثبت إصلاحه دون كسر الاختبارات السابقة.
5. **عدم خداع الفحص:** ممنوع استخدام `|| true` لإخفاء فشل الاختبارات أو Git، وممنوع تصفير القيم غير المقاسة أو اختراع أرقام حصة API.
6. **تحديث الحزمة الموحدة:** يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل عند رفع التحديث إلى GitHub؛ تغيير `lab/state/*` وحده لا يُعتبر تحديثاً ولا يسمح باستئناف الحلقة.

## 5. قواعد الدقة الرقمية واللغوية العربية
- يجب فصل `Win% / Expected Points` عن `CP` المقصوص (capped CP) عند حساب `cpLoss` و`winLoss` و`delta`، خصوصاً في وضعيات الكش مات.
- لا يجوز أن ينتقد الشرح العربي نقلة باعتبارها «خطأ فادحاً» بينما `winLoss` ضئيل أو الوضعية تعادل إجباري/تكرار ثلاثي/تأمين فوز.
- عند ذكر أفضل نقلة أو تفريع PV أو عدد نقلات للمات، يجب أن يطابق ما هو محسوب في حقول JSON حرفياً.
- يجب أن يظهر بوضوح ما إذا كان رقم الحصة/الرصيد مقيساً فعلياً من ترويسة API أم أنه `(تتبع محلي — لا يعرض API رصيداً مباشراً)`، وما لم يُقَس يُعرض `لم يُقَس بعد`.
