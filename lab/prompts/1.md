# برومبت إصلاح جذري — ChessLab v6.0 (`1.md`)

- **رقم البرومبت المتسلسل:** `1` (ملف: `lab/prompts/1.md`)
- **التاريخ (UTC):** `2026-12-27T16:17:04Z`
- **سبب التصعيد:** تصعيد لتكرار 2 عيب significant في مباراتين مختلفتين أو أكثر
- **Commit SHA المقفل:** `341a83cc8bdf3615e5e004967ce081fa096e2b66`
- **Analyzer SHA-256 المقفل:** `da309046e29fc5229e8a9f29f29f52d5a779ed72585d48fc96eab55284f5702e`
- **مباريات منذ آخر برومبت:** `1` (Chess.com: `1`, Lichess: `0`, Stockfish: `0`, EdgeCase: `0`)
- **ملخص آخر مباراة مرصودة:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2842 / 2686` | التحكم بالوقت: `blitz`

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `groq`)

**1) محاكمة المرجع (Oracle Trial)**  
العيوب الثلاثة (D‑8AE2149D، D‑4CA7EDDA، D‑A298FD6A) جميعها تُشير إلى “oracle_cls_gap” – فجوة في تصنيف الحركات التي يُحسبها الـ Oracle.  
الملف المسؤول عن هذه التصنيفات هو **`lab/core/oracle_verifier.py`**، إذ يُنفّذ المنطق الذي يقرّر ما إذا كانت الحركة “miss”، “inaccuracy”، “best” أو “mistake”.  
لذلك، العيب يُعزى إلى `lab/core/oracle_verifier.py` وليس إلى `scripts/analyze_pgn.py` أو أفق البحث.

---

**2) التشخيص الجذري المجمّع (Root‑Cause Plan)**  

| عائلة السبب الجذري | خطة قصيرة (مرتبة حسب العائلة) |
|---------------------|--------------------------------|
| **معادلات الدقة وCAPS والترتيب النسبي** | 1. مراجعة معادلات حساب الـ CAPS في `oracle_verifier.py`. <br>2. التأكد من أن عوامل الوزن (cpLossCapped, oracleCpLossCapped) تُحسب وفقاً للمعايير المتوقعة. <br>3. اختبار الدالة مع مجموعة مختارة من الحركات المعروفة لتأكيد أن النتائج تتطابق مع التصنيفات المتوقعة. |
| **تضخم الخسارة الصفرية (zero‑loss vs best)** | 1. فحص شرط “zero‑loss” في الكود وتحديد ما إذا كان يُعامل كـ“best” أو “inaccuracy”. <

## تجميع العيوب حسب عائلة السبب الجذري
- **معادلات الدقة وCAPS والترتيب النسبي** (1): `D-8AE2149D`
- **تضخم الخسارة الصفرية (zero-loss vs best)** (1): `D-4CA7EDDA`
- **تباين عام في التصنيف أو التحقق** (1): `D-A298FD6A`

## مقتطفات الكود المشتبه بها تلقائياً (بأرقام الأسطر)
### `scripts/analyze_pgn.py` (الأسطر 2771–2792)
```python
2771: def compute_lichess_move_accuracy(win_loss: float, config: Optional[Dict[str, Any]] = None) -> float:
2772:     return round(move_acc_lichess(win_loss, config), 2)
2773: 
2774: 
2775: def compute_calibrated_move_accuracy(
2776:     win_loss: float,
2777:     cp_loss: float,
2778:     best_cp_mover: Optional[float] = None,
2779:     mate_event: Optional[str] = None,
2780:     config: Optional[Dict[str, Any]] = None,
2781:     mate_delay_plies: Optional[int] = None,
2782: ) -> float:
2783:     """
2784:     v4.1 Strict CAPS move accuracy:
2785:       cpPenalty = min(18.0, 0.025 * cpLossClamped)
2786:       matePenalty = { delayed_mate (delay > 4): 3.5, lost_mate_to_position: 10.0, missed_mate: 20.0, allowed_mate: 22.0 }
2787:       effWinLoss = winLoss + cpPenalty + matePenalty
2788:       moveAccCaps = min(moveAccLichess(winLoss), moveAccLichess(effWinLoss))
2789:     Guaranteed mathematically: moveAccCaps <= moveAccLichess on every move.
2790:     """
2791:     _ = best_cp_mover  # retained for signature compatibility
2792:     cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("calibrated", {})
```

### `lab/core/oracle_verifier.py` (الأسطر 352–373)
```python
352: 
353:     return defects
354: 
355: 
356: def compare_analyzer_with_oracle(
357:     analyzer_moves: Sequence[Dict[str, Any]],
358:     oracle_moves: Sequence[Dict[str, Any]],
359:     game_id: str,
360: ) -> List[Dict[str, Any]]:
361:     """Compare real analyzer move classifications/best moves against deterministic Oracle."""
362:     defects: List[Dict[str, Any]] = []
363:     oracle_by_ply = {int(m["ply"]): m for m in oracle_moves if m.get("ply") is not None}
364: 
365:     for mv in analyzer_moves:
366:         ply = mv.get("ply")
367:         if ply is None or int(ply) not in oracle_by_ply:
368:             continue
369:         om = oracle_by_ply[int(ply)]
370:         a_cls = str(mv.get("classification") or "")
371:         o_cls = str(om.get("classification") or "")
372:         if _is_severity_gap(a_cls, o_cls) and not om.get("horizonProtected"):
373:             sev = "significant"
```

### `scripts/analyze_pgn.py` (الأسطر 3268–3289)
```python
3268:     action_score = (10.0 if ("x" in san or "+" in san or "#" in san) else 0.0)
3269:     return int(round(clamp(0.0, 100.0, balance_tension + gap_score + tactic_score + action_score)))
3270: 
3271: 
3272: def classify_move_v4_with_rule(
3273:     is_book: bool,
3274:     legal_moves_count: int,
3275:     mover_white: bool,
3276:     played_uci: str,
3277:     played_san: str,
3278:     best_move_uci: Optional[str],
3279:     win_before: float,
3280:     win_loss: float,
3281:     cp_loss: int,
3282:     mate_event: Optional[str],
3283:     pv_gap_win12: Optional[float],
3284:     is_real_sacrifice: bool,
3285:     played_cp_mover: Optional[int],
3286:     tb_before: Optional[Dict[str, Any]] = None,
3287:     tb_after: Optional[Dict[str, Any]] = None,
3288:     preset_id: str = "standard",
3289:     config: Optional[Dict[str, Any]] = None,
```

### `src/review/classifier.ts` (الأسطر 224–245)
```typescript
224:   materialDeltaAfter: number;
225:   explanationAr: string;
226: }
227: 
228: export function classifyMoveDeterministically(
229:   input: DeterministicClassifyInput,
230: ): DeterministicClassifyOutput {
231:   const {
232:     isBook,
233:     openingNameAr,
234:     legalMovesCount,
235:     mover,
236:     playedUci,
237:     playedSan,
238:     fenBefore,
239:     fenAfter,
240:     piece,
241:     captured,
242:     evalBefore,
243:     evalAfter,
244:     winBefore,
245:     winAfter,
```

## الأدلة الخام المحمية برمجياً (3)

### 1. [SIGNIFICANT] `D-8AE2149D` — `oracle_cls_gap:miss_vs_inaccuracy`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** معادلات الدقة وCAPS والترتيب النسبي
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, cc_188296699275` (التكرار: `4`)
- **تفاصيل المباراة / التصنيف:** المصدر: `غير متوفر في اللقطة` | التصنيف: `غير متوفر في اللقطة` | التحكم بالوقت: `غير متوفر في اللقطة`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Bxb2 عند ply 30: المحلل أعطى miss بينما Oracle العميق أعطى inaccuracy (أفضل نقلة: Qc7).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب:**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `miss` | `inaccuracy` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss | `غير متوفر في اللقطة` | `0.1018` |
| cpLossCapped | `غير متوفر في اللقطة` | `214.0` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `oracleBestSan=Qf8` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Qf8, Qb5, Rxf3, Qxb6, Rc3` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_188296699275",
  "ply": 86,
  "fen": "q5k1/1R1Qp1pp/1b2Pp2/5P2/1p6/r4NPK/7P/8 b - - 6 43",
  "san": "Bc5",
  "field": "classification",
  "actual": "miss",
  "expected": "inaccuracy",
  "oracleWinLoss": 0.1018,
  "oracleCpLossCapped": 214.0,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qf8",
  "oraclePv": [
    "Qf8",
    "Qb5",
    "Rxf3",
    "Qxb6",
    "Rc3"
  ],
  "analyzerEvalBefore": null,
  "analyzerEvalAfter": null,
  "analyzerDepth": null,
  "analyzerWinLoss": 19.41,
  "analyzerCpLoss": 292,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "analyzerReasonAr": "فرصة ضائعة: لم يُستثمر خطأ الخصم السابق، فتراجعت الفرص بمقدار 19.4% (292cp)."
}
```

### 2. [SIGNIFICANT] `D-4CA7EDDA` — `oracle_cls_gap:inaccuracy_vs_best`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, li_8e014a8d69a7, cc_188296699275` (التكرار: `8`)
- **تفاصيل المباراة / التصنيف:** المصدر: `غير متوفر في اللقطة` | التصنيف: `غير متوفر في اللقطة` | التحكم بالوقت: `غير متوفر في اللقطة`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Rc3 عند ply 40: المحلل أعطى inaccuracy بينما Oracle العميق أعطى best (أفضل نقلة: Rc4).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب:**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `best` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss | `غير متوفر في اللقطة` | `0.0` |
| cpLossCapped | `غير متوفر في اللقطة` | `0.0` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `oracleBestSan=Kg2` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Kg2, Rdd3, Kh3, Qc8+, e6` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_188296699275",
  "ply": 53,
  "fen": "3r2k1/pq2pppp/1b6/4P3/Pp2RP2/1Pr2NP1/7P/1Q2R2K w - - 2 27",
  "san": "Kg2",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Kg2",
  "oraclePv": [
    "Kg2",
    "Rdd3",
    "Kh3",
    "Qc8+",
    "e6"
  ],
  "analyzerEvalBefore": null,
  "analyzerEvalAfter": null,
  "analyzerDepth": null,
  "analyzerWinLoss": 4.36,
  "analyzerCpLoss": 77,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 4.4% (77cp)."
}
```

### 3. [SIGNIFICANT] `D-A298FD6A` — `oracle_cls_gap:excellent_vs_mistake`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `cc_188296699275` (التكرار: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `غير متوفر في اللقطة` | التصنيف: `غير متوفر في اللقطة` | التحكم بالوقت: `غير متوفر في اللقطة`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف حاد في تصنيف النقلة Re4 عند ply 41: المحلل أعطى excellent بينما Oracle العميق أعطى mistake (أفضل نقلة: Rg2).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب:**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `mistake` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss | `غير متوفر في اللقطة` | `0.1395` |
| cpLossCapped | `غير متوفر في اللقطة` | `161.0` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `oracleBestSan=Rg2` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Rg2, Rc5, h4, Qg6, Qe1` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_188296699275",
  "ply": 41,
  "fen": "3r2k1/p1b1pppp/q7/3rP3/Pp3P2/1P3NP1/2P1R2P/Q4RK1 w - - 1 21",
  "san": "Re4",
  "field": "classification",
  "actual": "excellent",
  "expected": "mistake",
  "oracleWinLoss": 0.1395,
  "oracleCpLossCapped": 161.0,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rg2",
  "oraclePv": [
    "Rg2",
    "Rc5",
    "h4",
    "Qg6",
    "Qe1"
  ],
  "analyzerEvalBefore": null,
  "analyzerEvalAfter": null,
  "analyzerDepth": null,
  "analyzerWinLoss": 3.41,
  "analyzerCpLoss": 38,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "analyzerReasonAr": "نقلة ممتازة قريبة من الأدق بفارق 38cp (3.4%)."
}
```

## تذكير إلزامي قبل التسليم (ممنوع استخدام `|| true`)
1. شغّل `python3 scripts/golden_test.py` و`python3 scripts/benchmark_runner.py` (بدون `|| true`) ووثّق النتيجة الصريحة.
2. زامن الحزمة `src/components/lab/labBundle.ts` و`src/components/lab/workflowTemplates.ts` (و`src/review/backendBundle.ts` عند تعديل أي من ملفات الخلفية السبعة) تطابقاً بايت ببايت.
3. تحقّق من بقاء `lab/state/{control,state,defects,seen_hashes}.json` و`lab/data/anchor83.sha256` و`tuned_params.json` محمية دون لمس.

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
