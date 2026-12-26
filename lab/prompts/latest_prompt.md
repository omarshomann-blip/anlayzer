# برومبت إصلاح جذري — ChessLab v6.0 (`P-003-20261226`)

- **التاريخ (UTC):** `2026-12-26T15:44:30Z`
- **سبب التصعيد:** تصعيد لتكرار 4 عيب significant في مباراتين مختلفتين أو أكثر
- **Commit SHA المقفل:** `368c6f51819050f230b6cbdbd2503f7cd0b31e4a`
- **Analyzer SHA-256 المقفل:** `da309046e29fc5229e8a9f29f29f52d5a779ed72585d48fc96eab55284f5702e`
- **مباريات منذ آخر برومبت:** `3` (Chess.com: `1`, Lichess: `1`, Stockfish: `0`, EdgeCase: `1`)

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## العيوب المرصودة بالأدلة (6)

### 1. [SIGNIFICANT] `D-4CA7EDDA` — `oracle_cls_gap:inaccuracy_vs_best`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, li_8e014a8d69a7` (التكرار: `7`)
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

### 2. [SIGNIFICANT] `D-D01AE79C` — `oracle_cls_gap:blunder_vs_best`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, li_8e014a8d69a7` (التكرار: `8`)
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

### 3. [SIGNIFICANT] `D-577BA165` — `oracle_cls_gap:mistake_vs_best`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_43a46d0a7aa0, li_8e014a8d69a7` (التكرار: `4`)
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

### 4. [SIGNIFICANT] `D-12177701` — `oracle_missed_allowed_mate`
- **التصنيف:** `tactical_mate_error`
- **المباريات المختلفة:** `sf_500v2200_04b0bc03a4, li_8e014a8d69a7` (التكرار: `3`)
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

### 5. [SIGNIFICANT] `D-971D546A` — `oracle_cls_gap:miss_vs_good`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `edge_fifty_move_rule` (التكرار: `1`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Ra3 عند ply 1: المحلل أعطى miss بينما Oracle العميق أعطى good (أفضل نقلة: Rxh1).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "edge_fifty_move_rule",
  "ply": 1,
  "fen": "8/8/8/8/4k3/8/4K3/R6r w - - 98 120",
  "san": "Ra3",
  "field": "classification",
  "actual": "miss",
  "expected": "good",
  "oracleWinLoss": 0.3682,
  "oracleCpLossCapped": 512.0,
  "oracleBestSan": "Rxh1",
  "oraclePv": [
    "Rxh1",
    "Kd5",
    "Rd1+",
    "Kc4",
    "Rd8"
  ]
}
```

### 6. [SIGNIFICANT] `D-45E46FBC` — `oracle_cls_gap:excellent_vs_blunder`
- **التصنيف:** `classification_mismatch`
- **المباريات المختلفة:** `li_8e014a8d69a7` (التكرار: `1`)
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Kxa7 عند ply 89: المحلل أعطى excellent بينما Oracle العميق أعطى blunder (أفضل نقلة: Kxa7).
- **الدليل القابل لإعادة الإنتاج:**
```json
{
  "gameId": "li_8e014a8d69a7",
  "ply": 89,
  "fen": "8/pK6/5p2/6p1/P5kp/1P6/8/8 w - - 0 45",
  "san": "Kxa7",
  "field": "classification",
  "actual": "excellent",
  "expected": "blunder",
  "oracleWinLoss": 0.059,
  "oracleCpLossCapped": 248.0,
  "oracleBestSan": "Kxa7",
  "oraclePv": [
    "Kxa7",
    "h3",
    "b4",
    "h2",
    "b5"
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
