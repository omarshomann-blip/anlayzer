# برومبت إصلاح جذري — ChessLab v6.0 (`2.md`)

- **رقم البرومبت المتسلسل:** `2` (ملف: `lab/prompts/2.md`)
- **التاريخ (UTC):** `2026-12-27T19:12:01Z`
- **سبب التصعيد:** اكتمال دفعة 9 عيوب مميزة مفتوحة
- **Commit SHA المقفل:** `b2d4087c10890c3b82a9e8ce0241867a379936f5`
- **Analyzer SHA-256 المقفل:** `5631c200b0ef7edb51c60634f78ba9e764b6e571b0d4ed585272e3c84a02444e`
- **مباريات منذ آخر برومبت:** `7` (Chess.com: `1`, Lichess: `1`, Stockfish: `3`, EdgeCase: `2`)
- **ملخص آخر مباراة مرصودة:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`

## محاسبة العيوب المفتوحة (مطابقة لـ `defects.json` و`state.json`)
- **إجمالي العيوب المفتوحة:** `20` (`blocker=1`, `significant=17`, `minor=2`)
- **المدرجة في هذا البرومبت:** `10` (`blocker=1`, `significant=7`, `minor=2`)
- **المؤجلة / المستبعدة مع السبب:** `10`
  - `D-8AE2149D` [SIGNIFICANT] (`oracle_cls_gap:miss_vs_inaccuracy`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-99C47F8B` [SIGNIFICANT] (`oracle_cls_gap:mistake_vs_good`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-77688871` [SIGNIFICANT] (`oracle_cls_gap:inaccuracy_vs_miss`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-69852FFD` [SIGNIFICANT] (`oracle_cls_gap:best_vs_miss`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-971D546A` [SIGNIFICANT] (`oracle_cls_gap:miss_vs_good`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-45E46FBC` [SIGNIFICANT] (`oracle_cls_gap:excellent_vs_blunder`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-A298FD6A` [SIGNIFICANT] (`oracle_cls_gap:excellent_vs_mistake`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-E738AB13` [SIGNIFICANT] (`ERR_MATE_EVAL_MISMATCH_001`): legacy_incomplete (non_deterministic_ai_legacy_defect, non_canonical_expected)
  - `D-25E5B3AD` [SIGNIFICANT] (`oracle_cls_gap:miss_vs_best`): legacy_incomplete (missing_san, missing_core_comparison_numbers)
  - `D-6F0F2C52` [SIGNIFICANT] (`oracle_cls_gap:mistake_vs_excellent`): legacy_incomplete (missing_san, missing_core_comparison_numbers)

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `gemini`)

بصفتي مستشار التشخيص لمختبر ChessLab v6.0، إليك التقرير الفني بناءً على البيانات المقدمة:

### 1) محاكمة المرجع (Oracle Trial)
تتوزع أسباب العيوب المرصودة كالتالي:
*   **`scripts/analyze_pgn.py`**: هو المسؤول المباشر عن العيوب `D-EEF50C52` و `D-F4610EBA` (تنبيهات معاقبة النقلة الأفضل)، وعن العيب `D-50F0E3F8` المتعلق بتجاوز نطاق التقييم (9735 cp).
*   **`lab/core/oracle_verifier.py`**: هو المسؤول عن التباين في تصنيف النقلات (مثل `D-4CA7EDDA`, `D-D01AE79C`, `D-577BA165`, `D-AB65FC87`) حيث تظهر فجوة بين تصنيف المحلل وتوقعات المرجع.
*   **عمق البحث**: يظهر تأثيره في العيوب المرتبطة بـ `mateEvent` (مثل `D-12177701`) حيث لم يتم رصد حالة `allowed_mate` بشكل صحيح، مما يشير إلى قصور في عمق البحث أو معالجة شجرة النقلات.

### 2) التشخيص الجذري المجمّع (Root-Cause Plan)
تم ترتيب الخطة وفقاً لعائلات الأسباب الجذرية:

1.  **معاقبة أفضل نقلة محرك (`D-EEF50C52`, `D-F4610EBA`):** مراجعة منطق اختيار `bestMove` في `scripts/analyze_pgn.py` لضمان عدم تصنيف النقلات المطابقة للمرجع كـ `mistake` أو `inaccuracy`.
2.  **تباين عتبات تصنيف النقلات (`D-AB65FC87`):** معايرة عتبات `oracle_cls_gap` في `lab/core/oracle_verifier.py` لتقليل الفجوة بين تقييم المحلل والمرجع عند وجود تباين في `CpLoss`.
3.  **تضخم الخسارة الصفرية (`D-4CA7EDDA`, `D-D01AE79C`, `D-577BA165`):** معالجة منطق التصنيف في `lab/core/oracle_verifier.py` للحالات التي تكون فيها `analyzerCpLoss` صفراً ومع ذلك يتم تصنيف النقلة كـ `blunder` أو `mistake`.
4.  **تباين عام في التصنيف (`D-50F0E3F8`, `D-3EA82361`, `D-28612EFC`):** وضع قيود (Clamping) على قيم `evalDiffCp` في `scripts/analyze_pgn.py` لمنع تجاوز النطاق المنطقي [-2000, 2000]، ومراجعة منطق تصنيف النقلات الأولى والثالثة.
5.  **تصنيف المات (`D-12177701`):** تحديث منطق رصد `mateEvent` لضمان التقاط حالات `allowed_mate` المفقودة.

## بوابة المرجع أولاً (Oracle-First Gate Warnings)
- ⚠️ `D-EEF50C52`: تنبيه المحلل: النقلة `Rcc5` مطابقة لـ `oracleBestSan=Rcc5` (`oracleWinLoss=0.00%`) لكن المحلل عاقبها بتصنيف `mistake` — افحص اختيار `bestMove` وعمق البحث في `scripts/analyze_pgn.py`.
- ⚠️ `D-F4610EBA`: تنبيه المحلل: النقلة `Rxa7` مطابقة لـ `oracleBestSan=Rxa7` (`oracleWinLoss=0.00%`) لكن المحلل عاقبها بتصنيف `inaccuracy` — افحص اختيار `bestMove` وعمق البحث في `scripts/analyze_pgn.py`.

## تجميع العيوب حسب عائلة السبب الجذري
- **تباين عام في التصنيف أو التحقق** (3): `D-50F0E3F8`, `D-3EA82361`, `D-28612EFC`
- **تضخم الخسارة الصفرية (zero-loss vs best)** (3): `D-4CA7EDDA`, `D-D01AE79C`, `D-577BA165`
- **تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)** (1): `D-AB65FC87`
- **تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)** (1): `D-12177701`
- **معاقبة أفضل نقلة محرك (bestMove == san penalized)** (2): `D-EEF50C52`, `D-F4610EBA`

## مقتطفات الكود المشتبه بها تلقائياً (بأرقام الأسطر)
### `scripts/analyze_pgn.py` (الأسطر 3287–3595)
```python
3287: def classify_move_v4_with_rule(
3288:     is_book: bool,
3289:     legal_moves_count: int,
3290:     mover_white: bool,
3291:     played_uci: str,
3292:     played_san: str,
3293:     best_move_uci: Optional[str],
3294:     win_before: float,
3295:     win_loss: float,
3296:     cp_loss: int,
3297:     mate_event: Optional[str],
3298:     pv_gap_win12: Optional[float],
3299:     is_real_sacrifice: bool,
3300:     played_cp_mover: Optional[int],
3301:     tb_before: Optional[Dict[str, Any]] = None,
3302:     tb_after: Optional[Dict[str, Any]] = None,
3303:     preset_id: str = "standard",
3304:     config: Optional[Dict[str, Any]] = None,
3305:     prev_opp_win_loss: float = 0.0,
3306:     prev_opp_cp_loss: int = 0,
3307:     win_after: Optional[float] = None,
3308:     prev_move_to_square: Optional[str] = None,
3309:     prev_move_captured: Optional[str] = None,
3310:     piece_moved: Optional[str] = None,
3311:     is_capture: bool = False,
3312:     played_to_square: Optional[str] = None,
3313:     pv_gap_cp: Optional[int] = None,
3314:     prev_opp_classification: Optional[str] = None,
3315:     runner_up_san: Optional[str] = None,
3316:     sac_piece_symbol: Optional[str] = None,
3317:     sac_net_points: Optional[int] = None,
3318:     sac_tag: Optional[str] = None,
3319:     already_counted_hanging_sac: bool = False,
3320:     mate_before_white: Optional[int] = None,
3321:     mate_after_white: Optional[int] = None,
3322:     canonical_mate_tag: Optional[str] = None,
3323:     prev_move_is_capture: Optional[bool] = None,
3324:     best_cp_mover: Optional[int] = None,
3325: ) -> Tuple[str, str, bool, str]:
3326:     """
3327:     v4.4 rev 409 Flat Universal Classification Matrix returning (classification, reason_ar, forced, rule_code).
3328:     Rules are uniform across every game type:
3329:       - book, checkmate_terminal, forced
3330:       - mate_events (allowed_mate, lost_mate_to_position, missed_mate, delayed_mate)
3331:       - best_match (exact bestMove, tied mate, or Tablebase tie; eligible for brilliant/great)
3332:       - exclusions: routine recaptures, blunder-punish captures (best_punish_capture), quiet king shuffles,
3333:         already overwhelmingly won positions (winProb(#1)>=92% and winProb(#2)>=75%)
3334:       - miss_vs_blunder (unpunished opp error prevWL>=12 or prevCP>=180 with currWL>=10, OR blown winning
3335:         pos winBefore>=60 & pvGapWin12>=18 & winAfter<=52 -> blunder if catastrophic currWL>=30 & winAfter<35, else miss)
3336:       - anti-inflation: NEVER blunder from cpLoss alone when winLoss < 20.0 (except allowed_mate with winBefore>=15)
3337:     """
3338:     cfg = config or DEFAULT_CONFIG
3339:     presets = cfg.get("classificationPresets", {})
3340:     p = presets.get(preset_id) or presets.get("standard") or DEFAULT_CONFIG["classificationPresets"]["standard"]
3341:     cs = cfg.get("confidenceAndSharpness", {})
3342:     brilliant_max_cp = int(cs.get("brilliantMaxCpLoss", 10))
3343:     great_gap_win = float(p.get("greatPvGapWinPercent", cs.get("greatPvGapWinPercent", 10.0)))
3344:     allowed_mate_mistake_max_win = float(p.get("allowedMateMistakeWinBeforeMax", 15.0))
3345:     miss_min_wl = float(p.get("missMinWinLoss", 14.0))
3346:     miss_opp_min_wl = float(p.get("missOppMistakeMinWinLoss", 12.0))
3347:     miss_opp_min_cp = int(p.get("missOppMistakeMinCpLoss", 180))
3348:     miss_blown_win_before = float(p.get("missBlownWinBefore", 60.0))
3349:     miss_blown_pv_gap = float(p.get("missBlownPvGapWin", 18.0))
3350:     miss_blown_win_after_max = float(p.get("missBlownWinAfterMax", 52.0))
3351:     miss_cat_blunder_wl = float(p.get("missCatastrophicBlunderWinLoss", 30.0))
3352:     miss_cat_blunder_wa = float(p.get("missCatastrophicBlunderWinAfterMax", 35.0))
... (223 أسطر وسيطة داخل `classify_move_v4_with_rule` محذوفة للاختصار) ...
3576:     mistake_min_wl = float(p.get("mistakeMinWinLoss", 13.0))
3577:     mistake_min_cp = int(p.get("mistakeMinCpLoss", 150))
3578:     if win_loss >= mistake_min_wl or ((not is_decided_pos) and cp_loss >= mistake_min_cp and win_loss >= 7.0):
3579:         return "mistake", f"خطأ تكتيكي/وضعي بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "mistake_winloss"
3580: 
3581:     inaccuracy_min_wl = float(p.get("inaccuracyMinWinLoss", 5.0))
3582:     inaccuracy_min_cp = int(p.get("inaccuracyMinCpLoss", 75))
3583:     # Require >= 100cp (not 75cp) when winLoss < inaccuracy_min_wl (5.0%) to avoid shallow-search noise (e.g. Kg2 4.36%/77cp)
3584:     sub_wl_cp_thresh = max(100, inaccuracy_min_cp)
3585:     clear_cp_inaccuracy = (win_loss >= 4.0) and (((not is_decided_pos) and cp_loss >= sub_wl_cp_thresh) or cp_loss >= 200)
3586:     if win_loss >= inaccuracy_min_wl or clear_cp_inaccuracy:
3587:         return "inaccuracy", f"نقلة غير دقيقة بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "inaccuracy_winloss"
3588: 
3589:     # 13. Non-best minor losses -> excellent or good (aligned with Oracle Win% bands)
3590:     exc_max_wl = float(p.get("excellentMaxWinLoss", 3.5))
3591:     exc_max_cp = int(p.get("excellentMaxCpLoss", 95))
3592:     if win_loss <= exc_max_wl and (cp_loss <= exc_max_cp or is_decided_pos):
3593:         return "excellent", f"نقلة ممتازة قريبة من الأدق بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "excellent_winloss"
3594: 
3595:     return "good", f"نقلة جيدة بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "good_winloss"
```

### `src/review/classifier.ts` (الأسطر 228–670)
```typescript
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
... (364 أسطر وسيطة محذوفة للاختصار) ...
609:     mateAfterMover <= mateBeforeMover;
610: 
611:   const matchedTablebaseOptimal = Boolean(
612:     evalBefore.tablebase?.bestMove &&
613:       evalBefore.tablebase.bestMove === playedUci,
614:   );
615:   const equalTablebaseOptimalOutcome = Boolean(
616:     evalBefore.tablebase?.category &&
617:       evalAfter.tablebase?.category &&
618:       evalBefore.tablebase.category === evalAfter.tablebase.category &&
619:       evalBefore.tablebase.dtm !== null &&
620:       evalAfter.tablebase.dtm !== null &&
621:       Math.abs(evalAfter.tablebase.dtm) <= Math.abs(evalBefore.tablebase.dtm),
622:   );
623: 
624:   if (
625:     isTopEngineMove ||
626:     tiedShortestForcedMate ||
627:     matchedTablebaseOptimal ||
628:     equalTablebaseOptimalOutcome
629:   ) {
630:     const reason = isTopEngineMove
631:       ? 'تطابقت تماماً مع الخيار الأول لمحرك Stockfish.'
632:       : tiedShortestForcedMate
633:         ? 'نقلة مساوية لأقصر كش مات إجباري في الموقف.'
634:         : 'نقلة مثلى مطابقة لجدول النهايات النظري (Tablebase).';
635:     return {
636:       classification: 'best',
637:       forced: false,
638:       reasonAr: reason,
639:       materialDeltaAfter,
640:       explanationAr: buildExplanation('best', reason),
641:     };
642:   }
643: 
644:   // 11. Excellent (✓): aligned with Oracle Win% band (decided endgames exempt from cpLoss drift)
645:   if (
646:     (winLoss <= 1.5 && (cpLoss <= 120 || isDecidedPos)) ||
647:     (winLoss <= thresholds.excellentMaxWinLoss && (cpLoss <= 95 || isDecidedPos))
648:   ) {
649:     const reason = `نقلة ممتازة قريبة جداً من خيار المحرك الأول (فقد ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
650:     return {
651:       classification: 'excellent',
652:       forced: false,
653:       reasonAr: reason,
654:       materialDeltaAfter,
655:       explanationAr: buildExplanation('excellent', reason),
656:     };
657:   }
658: 
659:   // 12. Good (•)
660:   const reason = `نقلة جيدة ضمن الهامش المقبول (فقد ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
661:   void compareNormalizedScores;
662:   void input.playedCpMover;
663:   return {
664:     classification: 'good',
665:     forced: false,
666:     reasonAr: reason,
667:     materialDeltaAfter,
668:     explanationAr: buildExplanation('good', reason),
669:   };
670: }
```

### `lab/core/oracle_verifier.py` (الأسطر 493–633)
```python
493: def compare_analyzer_with_oracle(
494:     analyzer_moves: Sequence[Dict[str, Any]],
495:     oracle_moves: Sequence[Dict[str, Any]],
496:     game_id: str,
497:     game_meta: Optional[Dict[str, Any]] = None,
498: ) -> List[Dict[str, Any]]:
499:     """Compare real analyzer move classifications/best moves against deterministic Oracle."""
500:     defects: List[Dict[str, Any]] = []
501:     oracle_by_ply = {int(m["ply"]): m for m in oracle_moves if m.get("ply") is not None}
502:     meta_fields = _extract_meta_fields(game_meta)
503: 
504:     for mv in analyzer_moves:
505:         ply = mv.get("ply")
506:         if ply is None or int(ply) not in oracle_by_ply:
507:             continue
508:         om = oracle_by_ply[int(ply)]
509:         a_cls = str(mv.get("classification") or "")
510:         o_cls = str(om.get("classification") or "")
511:         san = str(om.get("san") or mv.get("san") or "").strip()
512:         best_san = str(om.get("bestSan") or "").strip()
513:         a_best_san = mv.get("bestMoveSan")
514:         a_wl = _to_float_or_none(mv.get("winLoss"))
... (62 أسطر وسيطة داخل `compare_analyzer_with_oracle` محذوفة للاختصار) ...
577:                 "oracleCpLossCapped": om.get("cpLossCapped"),
578:                 "oracleEvalBefore": o_eval_before,
579:                 "oracleEvalAfter": o_eval_after,
580:                 "oracleDepth": o_depth,
581:                 "oracleMateEvent": om.get("mateEvent"),
582:                 "oracleMateIn": o_mate_in,
583:                 "oracleHorizonProtected": bool(om.get("horizonProtected")),
584:                 "oracleBestSan": om.get("bestSan"),
585:                 "oraclePv": om.get("pvSan", [])[:5],
586:                 "analyzerEvalBefore": a_eval_before,
587:                 "analyzerEvalAfter": a_eval_after,
588:                 "analyzerDepth": a_depth,
589:                 "analyzerDepthAfter": a_depth_after,
590:                 "analyzerBestSan": a_best_san,
591:                 "analyzerWinLoss": mv.get("winLoss"),
592:                 "analyzerCpLoss": mv.get("cpLoss"),
593:                 "analyzerMateEvent": mv.get("mateEvent"),
594:                 "analyzerMateIn": a_mate_in,
595:                 "ruleCode": _first_present(mv, "ruleCode", "classificationRuleCode"),
596:                 "analyzerReasonAr": _first_present(mv, "analyzerReasonAr", "classificationReasonAr"),
597:             }
598:             defects.append({
599:                 "fingerprint": fp,
600:                 "severity": sev,
601:                 "category": "classification_mismatch",
602:                 "affectedFiles": ["scripts/analyze_pgn.py", "src/review/classifier.ts"],
603:                 "evidence": evidence,
604:                 "rootCauseHypothesis": hyp,
605:             })
606: 
607:         # Missed mate vs no mateEvent reported
608:         if om.get("mateEvent") == "allowed_mate" and mv.get("mateEvent") is None and a_cls not in ("blunder", "miss"):
609:             defects.append({
610:                 "fingerprint": "oracle_missed_allowed_mate",
611:                 "severity": "significant",
612:                 "category": "tactical_mate_error",
613:                 "affectedFiles": ["scripts/analyze_pgn.py"],
614:                 "evidence": {
615:                     "gameId": game_id,
616:                     **meta_fields,
617:                     "ply": int(ply),
618:                     "fen": om.get("fenBefore"),
619:                     "san": san or om.get("san"),
620:                     "field": "mateEvent",
621:                     "actual": None,
622:                     "expected": "allowed_mate",
623:                     "oracleDepth": o_depth,
624:                     "oracleMateIn": o_mate_in,
625:                     "analyzerDepth": a_depth,
626:                     "analyzerMateIn": a_mate_in,
627:                     "ruleCode": _first_present(mv, "ruleCode", "classificationRuleCode"),
628:                     "analyzerReasonAr": _first_present(mv, "analyzerReasonAr", "classificationReasonAr"),
629:                 },
630:                 "rootCauseHypothesis": f"المحلل لم يرصد السماح بكش مات قسري للنقلة {san or om.get('san')} عند ply {ply} رصده Oracle العميق.",
631:             })
632: 
633:     return defects
```

### `scripts/analyze_pgn.py` (الأسطر 3395–3400)
```python
3287: def classify_move_v4_with_rule(
... (الفرع الحاكم داخل `classify_move_v4_with_rule` فقط: أسطر 3395–3400) ...
3395: 
3396:     # 6. Delayed mate -> ALWAYS inaccuracy
3397:     if (not is_exact_best) and mate_event == "delayed_mate":
3398:         return "inaccuracy", "إطالة غير ضرورية لمسافة كش مات الإجباري.", False, "mate_events"
3399: 
3400:     # 6b. Slower mate conversion (1..delayed_min_delta-1 moves slower) -> NEVER "best" when a strictly shorter mate exists
```

## الأدلة الخام المحمية برمجياً (10)

### 1. [BLOCKER] `D-50F0E3F8` — `numeric_unbounded_delta:evalDiffCp` — **⚠️ `legacy_incomplete` (non_canonical_expected)**
- **الحالة:** `sent_in_prompt` | **التصنيف:** `numeric_integrity` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `li_43a46d0a7aa0` (التكرار: `3` | على `analyzerHash` الحالي: `0`)
- **تفاصيل المباراة / التصنيف:** المصدر: `غير متوفر في اللقطة` | التصنيف: `غير متوفر في اللقطة` | التحكم بالوقت: `غير متوفر في اللقطة`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/math.ts`
- **الفرضية الجذرية:** حقل evalDiffCp يحتوي قفزة رقمية غير مفصولة عن المات (مثل Δ كبير جداً).
- **أمثلة متنوعة عبر النطاقات (3):** li_43a46d0a7aa0/ply 91 `None` (n/a) • li_43a46d0a7aa0/ply 44 `None` (n/a) • li_43a46d0a7aa0/ply 41 `None` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `9735` | `bounded within [-2000, 2000] with Win% separated` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "li_43a46d0a7aa0",
  "ply": 41,
  "fen": "4k1n1/1b2pp2/p2p2p1/qp6/4PN1P/2rQ1P2/nKP5/3R1BNR w - - 2 21",
  "field": "evalDiffCp",
  "actual": 9735,
  "expected": "bounded within [-2000, 2000] with Win% separated"
}
```

### 2. [SIGNIFICANT] `D-4CA7EDDA` — `oracle_cls_gap:inaccuracy_vs_best`
- **الحالة:** `reopened` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, li_8e014a8d69a7, cc_188296699275, sf_2600v2600_71319925bd` (التكرار: `9` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Rxg5 عند ply 95: المحلل أعطى inaccuracy بينما Oracle العميق أعطى best (أفضل نقلة: Rgf7).
- **أول رصد (سابق):** `cc_188296699275` | `ply 53` | `Kg2` (`inaccuracy` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** li_43a46d0a7aa0/ply 92 `e6` (n/a) • sf_2600v2600_71319925bd/ply 95 `Rxg5` (sf_strong) • li_43a46d0a7aa0/ply 96 `Ke7` (n/a) • sf_500v2200_04b0bc03a4/ply 39 `Qg3` (n/a) • cc_188296699275/ply 53 `Kg2` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `best` |
| التقييم قبل/بعد | `9993` / `9989` | `1000.0` / `1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=47` / `mateEvent=delayed_mate` / `mateIn=11` | `depth=20` / `oracleBestSan=Rgf7` / `oracleMateIn=23` / `oraclePv=Rgf7, Rge5, Ra8+, Rc8, Rxc8+` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_2600v2600_71319925bd",
  "source": "stockfish",
  "rating": 2600,
  "whiteRating": 2600,
  "blackRating": 2600,
  "timeControl": "local_engine",
  "category": "sparring_2600v2600",
  "ratingBand": "sf_strong",
  "ply": 95,
  "fen": "3k4/R5R1/P6p/1Pr3r1/2Bp4/1P1P3P/8/7K w - - 1 48",
  "san": "Rxg5",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": 1000.0,
  "oracleEvalAfter": 1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": "delayed_mate",
  "oracleMateIn": 23,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rgf7",
  "oraclePv": [
    "Rgf7",
    "Rge5",
    "Ra8+",
    "Rc8",
    "Rxc8+"
  ],
  "analyzerEvalBefore": 9993,
  "analyzerEvalAfter": 9989,
  "analyzerDepth": 47,
  "analyzerDepthAfter": 36,
  "analyzerBestSan": "Rgd7+",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "delayed_mate",
  "analyzerMateIn": 11,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "إطالة غير ضرورية لمسافة كش مات الإجباري."
}
```

### 3. [SIGNIFICANT] `D-AB65FC87` — `oracle_cls_gap:inaccuracy_vs_excellent`
- **الحالة:** `reopened` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_700v700_e52a379e02` (التكرار: `7` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `700 vs 700` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Ne5 عند ply 71: المحلل أعطى inaccuracy بينما Oracle العميق أعطى excellent (أفضل نقلة: Qh6).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 57` | `Bc2` (`inaccuracy` مقابل `excellent`)
- **أمثلة متنوعة عبر النطاقات (5):** li_43a46d0a7aa0/ply 60 `Qxe5` (n/a) • sf_700v700_e52a379e02/ply 71 `Ne5` (sf_mid) • li_43a46d0a7aa0/ply 70 `Qb4+` (n/a) • sf_500v2200_04b0bc03a4/ply 38 `Qd7` (n/a) • sf_500v2200_04b0bc03a4/ply 66 `Rxe3+` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `excellent` |
| التقييم قبل/بعد | `912` / `742` | `825.0` / `665.0` |
| winLoss (%) | `4.12%` | `3.38%` |
| cpLossCapped | `229` | `160.0` |
| العمق / المات | `depth=16` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=14` / `oracleBestSan=Qh6` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Qh6, e5, Qg6+, Kh8, Ne7` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_700v700_e52a379e02",
  "source": "stockfish",
  "rating": 700,
  "whiteRating": 700,
  "blackRating": 700,
  "timeControl": "local_engine",
  "category": "sparring_700v700",
  "ratingBand": "sf_mid",
  "ply": 71,
  "fen": "4rrk1/pp1b4/2NPp3/2q4p/7p/3R1P2/PB1Q2PK/8 w - - 2 36",
  "san": "Ne5",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0338,
  "oracleCpLossCapped": 160.0,
  "oracleEvalBefore": 825.0,
  "oracleEvalAfter": 665.0,
  "oracleDepth": 14,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qh6",
  "oraclePv": [
    "Qh6",
    "e5",
    "Qg6+",
    "Kh8",
    "Ne7"
  ],
  "analyzerEvalBefore": 912,
  "analyzerEvalAfter": 742,
  "analyzerDepth": 16,
  "analyzerDepthAfter": 15,
  "analyzerBestSan": "Qh6",
  "analyzerWinLoss": 4.12,
  "analyzerCpLoss": 229,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "inaccuracy_winloss",
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 4.1% (229cp)."
}
```

### 4. [SIGNIFICANT] `D-D01AE79C` — `oracle_cls_gap:blunder_vs_best`
- **الحالة:** `reopened` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1000v1800_8fd765c215, li_8e014a8d69a7, sf_2600v2600_71319925bd` (التكرار: `12` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Kh7 عند ply 114: المحلل أعطى blunder بينما Oracle العميق أعطى best (أفضل نقلة: g2+).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 95` | `Bxd5` (`blunder` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_500v2200_04b0bc03a4/ply 75 `f3` (n/a) • sf_2600v2600_71319925bd/ply 114 `Kh7` (sf_strong) • sf_500v2200_04b0bc03a4/ply 81 `Kf2` (n/a) • sf_500v2200_04b0bc03a4/ply 83 `Nb2` (n/a) • sf_1000v1800_8fd765c215/ply 110 `Kc7` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `blunder` | `best` |
| التقييم قبل/بعد | `9997` / `9998` | `-1000.0` / `-1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=7` / `mateEvent=allowed_mate` / `mateIn=2` | `depth=20` / `oracleBestSan=g2+` / `oracleMateIn=-2` / `oraclePv=g2+, Kxg2, Kh6, Qf8+, Kg6` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_2600v2600_71319925bd",
  "source": "stockfish",
  "rating": 2600,
  "whiteRating": 2600,
  "blackRating": 2600,
  "timeControl": "local_engine",
  "category": "sparring_2600v2600",
  "ratingBand": "sf_strong",
  "ply": 114,
  "fen": "1Q6/8/6k1/4Q3/3p4/1P1P2pP/8/7K b - - 3 57",
  "san": "Kh7",
  "field": "classification",
  "actual": "blunder",
  "expected": "best",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": -2,
  "oracleHorizonProtected": false,
  "oracleBestSan": "g2+",
  "oraclePv": [
    "g2+",
    "Kxg2",
    "Kh6",
    "Qf8+",
    "Kg6"
  ],
  "analyzerEvalBefore": 9997,
  "analyzerEvalAfter": 9998,
  "analyzerDepth": 7,
  "analyzerDepthAfter": 4,
  "analyzerBestSan": "g2+",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "allowed_mate",
  "analyzerMateIn": 2,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "خطأ فادح: سمحت النقلة بمات إجباري قريب للخصم (M2)."
}
```

### 5. [SIGNIFICANT] `D-577BA165` — `oracle_cls_gap:mistake_vs_best`
- **الحالة:** `reopened` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_1000v1800_8fd765c215, li_8e014a8d69a7, cc_187133389280, edge_en_passant_pin_illegal, sf_2600v2600_71319925bd` (التكرار: `10` | على `analyzerHash` الحالي: `2`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Kd8 عند ply 94: المحلل أعطى mistake بينما Oracle العميق أعطى best (أفضل نقلة: Rxg7).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 97` | `Kb1` (`mistake` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** cc_187133389280/ply 106 `Kd6` (high) • edge_en_passant_pin_illegal/ply 3 `Kb3` (edgeCase) • li_43a46d0a7aa0/ply 97 `Kb1` (n/a) • sf_2600v2600_71319925bd/ply 94 `Kd8` (sf_strong) • cc_187133389280/ply 108 `Ke7` (high)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `best` |
| التقييم قبل/بعد | `9989` / `9993` | `-1000.0` / `-1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=33` / `mateEvent=allowed_mate` / `mateIn=7` | `depth=20` / `oracleBestSan=Rxg7` / `oracleMateIn=-10` / `oraclePv=Rxg7, Rxg7, Kf8, Rf7+, Ke8` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_2600v2600_71319925bd",
  "source": "stockfish",
  "rating": 2600,
  "whiteRating": 2600,
  "blackRating": 2600,
  "timeControl": "local_engine",
  "category": "sparring_2600v2600",
  "ratingBand": "sf_strong",
  "ply": 94,
  "fen": "4k3/R5R1/P6p/1Pr3r1/2Bp4/1P1P3P/8/7K b - - 0 47",
  "san": "Kd8",
  "field": "classification",
  "actual": "mistake",
  "expected": "best",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": -10,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rxg7",
  "oraclePv": [
    "Rxg7",
    "Rxg7",
    "Kf8",
    "Rf7+",
    "Ke8"
  ],
  "analyzerEvalBefore": 9989,
  "analyzerEvalAfter": 9993,
  "analyzerDepth": 33,
  "analyzerDepthAfter": 47,
  "analyzerBestSan": "Rxg7",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "allowed_mate",
  "analyzerMateIn": 7,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "الوضعية كانت خاسرة لكن النقلة سمحت بمات إجباري للخصم."
}
```

### 6. [SIGNIFICANT] `D-12177701` — `oracle_missed_allowed_mate`
- **الحالة:** `reopened` | **التصنيف:** `tactical_mate_error` | **عائلة السبب:** تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)
- **المباريات المختلفة:** `sf_500v2200_04b0bc03a4, li_8e014a8d69a7, cc_187133389280` (التكرار: `7` | على `analyzerHash` الحالي: `0`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2997 / 2935` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** فشل المحلل في رصد المات الإجباري الذي كشفه Oracle عند النقلة 96.
- **أول رصد (سابق):** `sf_500v2200_04b0bc03a4` | `ply 67` | `Kf1` (`None` مقابل `allowed_mate`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_500v2200_04b0bc03a4/ply 69 `Rg3` (n/a) • cc_187133389280/ply 94 `Kd5` (high) • cc_187133389280/ply 96 `Rxc6+` (high) • sf_500v2200_04b0bc03a4/ply 67 `Kf1` (n/a) • cc_187133389280/ply 96 `None` (high)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `غير متوفر في اللقطة` | `allowed_mate` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 96,
  "fen": "8/2r4p/2R3pP/1B1k1pP1/1P3P2/2K5/8/8 b - - 0 48",
  "field": "mateEvent",
  "actual": null,
  "expected": "allowed_mate",
  "gameId": "cc_187133389280",
  "source": "chesscom",
  "rating": 2966,
  "whiteRating": 2997,
  "blackRating": 2935,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high"
}
```

### 7. [MINOR] `D-3EA82361` — `arabic_note:ply1_cls_mismatch`
- **الحالة:** `open` | **التصنيف:** `arabic_semantic_note` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `edge_en_passant_pin_illegal` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `edgeCase` | الفئة: `en_passant_pin_illegal` | halfmoveClock: `0` | ply: `1` | النطاق: `edgeCase`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** المحلل صنف النقلة كـ mistake بينما Oracle صنفها blunder مع وجود فرق تقييم حاد.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `blunder` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 1,
  "fen": "8/8/8/K2pP2r/8/8/8/4k3 w - - 0 1",
  "field": "classificationReasonAr",
  "actual": "mistake",
  "numericField": "winLoss",
  "numericValue": 0.0,
  "expected": "blunder",
  "gameId": "edge_en_passant_pin_illegal",
  "source": "edgeCase",
  "timeControl": "synthetic",
  "category": "en_passant_pin_illegal",
  "halfmoveClock": 0,
  "ratingBand": "edgeCase"
}
```

### 8. [MINOR] `D-28612EFC` — `arabic_note:ply3_cls_mismatch`
- **الحالة:** `open` | **التصنيف:** `arabic_semantic_note` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `edge_en_passant_pin_illegal` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `edgeCase` | الفئة: `en_passant_pin_illegal` | halfmoveClock: `0` | ply: `3` | النطاق: `edgeCase`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** المحلل صنف النقلة كـ mistake بينما Oracle صنفها best.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `best` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 3,
  "fen": "8/8/8/3pP2r/K7/8/3k4/8 w - - 2 2",
  "field": "classificationReasonAr",
  "actual": "mistake",
  "numericField": "winLoss",
  "numericValue": 0.0,
  "expected": "best",
  "gameId": "edge_en_passant_pin_illegal",
  "source": "edgeCase",
  "timeControl": "synthetic",
  "category": "en_passant_pin_illegal",
  "halfmoveClock": 0,
  "ratingBand": "edgeCase"
}
```

### 9. [SIGNIFICANT] `D-EEF50C52` — `oracle_best_move_penalized:mistake_vs_best`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** معاقبة أفضل نقلة محرك (bestMove == san penalized)
- **المباريات المختلفة:** `sf_2600v2600_71319925bd` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** النقلة Rcc5 عند ply 92 مطابقة لأفضل نقلة محرك (oracleBestSan=Rcc5، oracleWinLoss=0.0%) لكن المحلل أعطاها mistake (2.1% / 0.0cp، bestMoveSan=Rxg7).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `best` |
| التقييم قبل/بعد | `1043` / `9992` | `-1000.0` / `-1000.0` |
| winLoss (%) | `2.10%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=21` / `mateEvent=allowed_mate` / `mateIn=8` | `depth=20` / `oracleBestSan=Rcc5` / `oracleMateIn=-17` / `oraclePv=Rcc5, Rxa7, Rc8, Rh7, Rg8` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_2600v2600_71319925bd",
  "source": "stockfish",
  "rating": 2600,
  "whiteRating": 2600,
  "blackRating": 2600,
  "timeControl": "local_engine",
  "category": "sparring_2600v2600",
  "ratingBand": "sf_strong",
  "ply": 92,
  "fen": "2r1k3/p4RR1/P6p/1P4r1/2Bp4/1P1P3P/8/7K b - - 0 46",
  "san": "Rcc5",
  "field": "classification",
  "actual": "mistake",
  "expected": "best",
  "divergenceType": "best_move_penalized",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": -17,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rcc5",
  "oraclePv": [
    "Rcc5",
    "Rxa7",
    "Rc8",
    "Rh7",
    "Rg8"
  ],
  "analyzerEvalBefore": 1043,
  "analyzerEvalAfter": 9992,
  "analyzerDepth": 21,
  "analyzerDepthAfter": 24,
  "analyzerBestSan": "Rxg7",
  "analyzerWinLoss": 2.1,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "allowed_mate",
  "analyzerMateIn": 8,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "الوضعية كانت خاسرة لكن النقلة سمحت بمات إجباري للخصم."
}
```

### 10. [SIGNIFICANT] `D-F4610EBA` — `oracle_best_move_penalized:inaccuracy_vs_best`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** معاقبة أفضل نقلة محرك (bestMove == san penalized)
- **المباريات المختلفة:** `sf_2600v2600_71319925bd` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** النقلة Rxa7 عند ply 93 مطابقة لأفضل نقلة محرك (oracleBestSan=Rxa7، oracleWinLoss=0.0%) لكن المحلل أعطاها inaccuracy (0.0% / 0.0cp، bestMoveSan=Rh7).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `best` |
| التقييم قبل/بعد | `9992` / `9986` | `1000.0` / `1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=24` / `mateEvent=delayed_mate` / `mateIn=14` | `depth=20` / `oracleBestSan=Rxa7` / `oracleMateIn=16` / `oraclePv=Rxa7, Rxg7, Rxg7, Rf5, Rh7` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_2600v2600_71319925bd",
  "source": "stockfish",
  "rating": 2600,
  "whiteRating": 2600,
  "blackRating": 2600,
  "timeControl": "local_engine",
  "category": "sparring_2600v2600",
  "ratingBand": "sf_strong",
  "ply": 93,
  "fen": "4k3/p4RR1/P6p/1Pr3r1/2Bp4/1P1P3P/8/7K w - - 1 47",
  "san": "Rxa7",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "divergenceType": "best_move_penalized",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": 1000.0,
  "oracleEvalAfter": 1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": 16,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rxa7",
  "oraclePv": [
    "Rxa7",
    "Rxg7",
    "Rxg7",
    "Rf5",
    "Rh7"
  ],
  "analyzerEvalBefore": 9992,
  "analyzerEvalAfter": 9986,
  "analyzerDepth": 24,
  "analyzerDepthAfter": 33,
  "analyzerBestSan": "Rh7",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "delayed_mate",
  "analyzerMateIn": 14,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "إطالة غير ضرورية لمسافة كش مات الإجباري."
}
```

## تذكير إلزامي قبل التسليم (ممنوع استخدام `|| true`)
1. شغّل `python3 scripts/golden_test.py` و`python3 scripts/benchmark_runner.py` (بدون `|| true`) ووثّق النتيجة الصريحة.
2. زامن الحزمة `src/components/lab/labBundle.ts` و`src/components/lab/workflowTemplates.ts` (و`src/review/backendBundle.ts` عند تعديل أي من ملفات الخلفية السبعة) تطابقاً بايت ببايت.
3. تحقّق من بقاء `lab/state/{control,state,defects,seen_hashes}.json` و`lab/data/anchor83.sha256` و`tuned_params.json` محمية دون لمس.

---

## المرجع الدستوري الثابت
> **ملاحظة تسمية:** الملفات الصادرة للمستخدم تُحفظ وتُرسل بترقيم تسلسلي رقمي (`lab/prompts/1.md`, `2.md`, ...) ويُستخدم `latest_prompt.md` كمرآة داخلية صامتة فقط.

# دستور المراجعة والتشخيص وصناعة البرومبت — ChessLab v6.0 (rev 600)

## 1. القاعدة الذهبية: إلغاء صلاحية التعديل التلقائي نهائياً وترتيب المزوّدين الفعلي
- يُمنع منعاً باتاً على أي نموذج ذكاء اصطناعي (Gemini أو Groq أو OpenRouter) تعديل الكود أو ضبط المعاملات أو كتابة رقعة (patch) أو فتح Pull Request أو تنفيذ دمج تلقائي.
- **الترتيب الفعلي لمزوّدي الذكاء الاصطناعي في كل المهام:**
  1. **Gemini أساسياً:** تدوير جميع مفاتيحه (`GEMINI_API_KEYS` / `GEMINI_API_KEY` / `GEMINI_API_KEY_1..12`) مع تهدئة مؤقتة على مستوى النموذج عند HTTP `503` و`429` و`timeout` و`404`.
  2. **Groq احتياطياً أولاً:** يُستدعى فقط عند تعذّر أو استنزاف جميع مفاتيح Gemini.
  3. **OpenRouter احتياطياً أخيراً:** يُستدعى فقط عند تعذّر Gemini وGroq، ومقيّد بالنماذج المجانية (`:free`) عندما يكون الرصيد المقيس صفراً أو سالباً.
- **تسمية الملفات الفعلية:** تُحفظ وتُرسل ملفات البرومبت للمستخدم بترقيم رقمي متسلسل (`lab/prompts/1.md`، `2.md`، `3.md`...) مع عدّاد `promptSeq` الدائم في `state.json`، ويبقى `latest_prompt.md` مرآة داخلية صامتة فقط.

## 2. الصلاحية الفعلية الحصرية للذكاء الاصطناعي (قراءة وتدقيق دلالي فقط)
تقتصر صلاحية الذكاء الاصطناعي بالكامل على:
1. فحص مطابقة الشرح العربي (`reasonAr` و`explanationAr`) لأرقام JSON الحرفية (`winLoss` و`cpLoss` و`bestSan` و`PV` وحالة المات).
2. كتابة تعليق استشاري اختياري مقتضب فوق قسم الأدلة الخام بعد مروره على مدقق حقائق برمجي (`Fact-Check Gate`) يحذف تلقائياً أي جملة تخالف JSON الخام أو تدّعي قيماً غير موجودة.

## 3. المحظورات القطعية على الذكاء الاصطناعي
يُمنع منعاً باتاً على أي نموذج ذكاء اصطناعي:
- فتح أو ترقية أي عيب من نوع `classification_mismatch` أو `tactical_mate_error` أو `logic_error` أو أي عيب `blocker`.
- اختراع قيم `expected` نصية حرة أو أكواد غير قياسية (مثل `ERR_*` أو أوصاف مطوّلة).
- اتخاذ قرار التصعيد أو تعطيل بوابة المرجع أو بوابة الاكتمال.
- إلقاء اللوم على ملفات أو عتبات أو معادلات `CAPS` دون حقل رقمي صريح ومباشر من JSON.
- تعديل أي كود أو معاملات أو حالة.

*(يقتصر إنشاء العيوب الرقمية والتصنيفية والتكتيكية والمنطقية و`blocker` على الكود الحتمي وStockfish داخل `lab/core/oracle_verifier.py` و`lab/core/analyzer_runner.py` فقط. يُسمح بتسجيل ملاحظة ذكاء اصطناعي فقط كـ `minor` منفصل وموثّق إذا أثبتت تناقضاً نصياً في `reasonAr` مرتبطاً بحقل رقمي موجود فعلياً في JSON.)*

## 4. قفل مخطط الأدلة (Evidence-First Schema Lock)
- لا يُقبل أي عيب تصنيف إلا بقيمة `expected` من القائمة القياسية المعتمدة فقط:
  - التصنيفات القياسية: `best`, `excellent`, `good`, `inaccuracy`, `mistake`, `blunder`, `miss`, `forced`, `book`.
  - أحداث المات المعتمدة: `allowed_mate`, `missed_mate`, `lost_mate_to_position`, `delayed_mate`, `slower_mate`.
  - أو نطاق عددي مقصوص صريح لحقل `evalDiffCp`.
- يُرفض برمجياً أي نص حر أو معرّف مخترع أو عيب ناقص الأرقام الأساسية أو `san` (وتُوسَم العيوب القديمة الناقصة كـ `legacy_incomplete` دون حذفها من السجل).

## 5. قواعد الخطورة والتصعيد
- **`blocker`** (تصعيد فوري من الكود الحتمي فقط، `>= 1` مباراة):
  - انهيار المحلل، مهلة منتهية، JSON ناقص أو غير صالح، `NaN`/`Infinity`، عدم قانونية نقلة، عكس الفائز/الخاسر، إفساد حسابات `Win%`/`CP`، أو فساد فادح في الحفظ.
  - يُدرَج كل عيب `blocker` مفتوح دائماً في أعلى كل برومبت صادر مع بيان أصله وحالته.
- **`significant`** (تصعيد عند تكراره في `distinctGameIds >= 5` من المباريات الجديدة المحلّلة تحت `analyzerHash` الحالي فقط):
  - اختلاف تصنيف حتمي موثّق بالأرقام الكاملة مقابل `oracle_verifier.py` العميق، تفويت كش مات مؤكد، أو خطأ في حالات التعادل/الخنق/قاعدة 50 نقلة/الترقية/التبييت.
- **`minor`** (يُجمَّع حتى `6` عيوب مميزة مفتوحة):
  - تناقض نصي موثّق في `reasonAr` مرتبط بحقل رقمي موجود، أو ملاحظة صياغة غير مؤثرة رقمياً.

## 6. عقيدة الإصلاح الدائمة داخل كل برومبت صادر لـ Google AI Studio
عندما يجهّز `prompt_builder` ملف البرومبت الرقمي التالي (`lab/prompts/N.md`)، يجب إلزام المصلح بما يلي:
1. **إصلاح جذري شامل للملف المتأثر فقط:** لا تكتفِ بترقيع الحالة الفردية المذكورة؛ أصلح السبب الجذري وجميع الحالات المماثلة داخل الملف المتأثر.
2. **حماية الملفات السليمة:** يُمنع لمس أي ملف سليم غير مرتبط بالعيب أو تعديل `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. **قفل العقود المشتركة:** حافظ على أسماء الحقول والدوال والعقود المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. **اختبار انحدار إلزامي لكل عيب:** أضف اختباراً حتمياً يعيد إنتاج كل عيب ويثبت إصلاحه دون كسر الاختبارات السابقة.
5. **عدم خداع الفحص:** ممنوع استخدام `|| true` لإخفاء فشل الاختبارات أو Git، وممنوع تصفير القيم غير المقاسة أو اختراع أرقام حصة API.
6. **تحديث الحزمة الموحدة:** يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل عند رفع التحديث إلى GitHub؛ تغيير `lab/state/*` وحده لا يُعتبر تحديثاً ولا يسمح باستئناف الحلقة.

## 7. قواعد الدقة الرقمية واللغوية العربية
- يُفصل `Win% / Expected Points` تماماً عن `CP` المقصوص (capped CP)، ويُعرض `winLoss` داخل جداول المقارنة بوحدة `%` مع بقاء القيم الخام حرفياً داخل JSON.
- عند ذكر أفضل نقلة أو تفريع `PV` أو العمق أو عدد نقلات للمات، يجب أن يطابق حقول JSON الخام حرفياً.
- يجب توضيح ما إذا كان رقم الحصة/الرصيد مقيساً من ترويسة API أم أنه `(تتبع محلي — لا يعرض API رصيداً مباشراً)`، وما لم يُقَس يُعرض `لم يُقَس بعد`.
