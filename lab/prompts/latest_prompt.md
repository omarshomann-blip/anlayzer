# برومبت إصلاح جذري — ChessLab v6.0 (`2.md`)

- **رقم البرومبت المتسلسل:** `2` (ملف: `lab/prompts/2.md`)
- **التاريخ (UTC):** `2026-12-27T19:01:37Z`
- **سبب التصعيد:** تصعيد لتكرار 1 عيب significant في 5 مباريات مختلفة أو أكثر
- **Commit SHA المقفل:** `d8d00be5677a4ce70e460b009f0454cf57a13ea3`
- **Analyzer SHA-256 المقفل:** `af45b63112345708c782eed648de0fc03b33604a3104e0d3e0eb1c183527e3e3`
- **مباريات منذ آخر برومبت:** `5` (Chess.com: `1`, Lichess: `1`, Stockfish: `2`, EdgeCase: `1`)
- **ملخص آخر مباراة مرصودة:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `gemini`)

بصفتي مستشار التشخيص لمختبر ChessLab v6.0، أقدم التقرير التالي بناءً على البيانات المرفقة:

### 1) محاكمة المرجع (Oracle Trial)
تتوزع العيوب المرصودة على النحو التالي:
*   **`scripts/analyze_pgn.py`:** هو المسؤول المباشر عن العيوب المرتبطة بـ "معادلات الدقة وCAPS" و"عتبات تصنيف الفرص الضائعة"، حيث تظهر فجوات واضحة في قيم `analyzerCpLoss` مقابل `oracleCpLossCapped` (مثل العيب D-AB65FC87 وD-99C47F8B).
*   **`lab/core/oracle_verifier.py`:** هو المسؤول عن العيوب المتعلقة بـ "تصنيف المات وانتقالات التقييم" (مثل D-E738AB13 وD-12177701)، حيث يوجد تضارب في منطق التحقق من حالات المات (M1 مقابل 1000.0).
*   **عمق البحث:** يظهر بوضوح في العيب D-5702CC51 (تحت تصنيف `eval_depth_gap`)، حيث أدى تباين عمق البحث إلى تصنيف النقلة كـ "excellent" من قبل المحلل بينما هي "inaccuracy" وفق المرجع، مما يؤكد وجود فجوة في معالجة عمق البحث والتقييم.

### 2) التشخيص الجذري المجمّع (Root-Cause Plan)
تتطلب المعالجة خطة مرتبة حسب عائلات الأسباب الجذرية:

1.  **معادلات الدقة وCAPS والترتيب النسبي (D-AB65FC87, D-5702CC51):** مراجعة خوارزمية حساب `CpLoss` في `scripts/analyze_pgn.py` لضمان تطابقها مع معايير المرجع وتوحيد عتبات التصنيف.
2.  **تصنيف المات وانتقالات التقييم (D-12177701, D-E738AB13):** تحديث منطق التحقق في `lab/core/oracle_verifier.py` لتوحيد تمثيل قيم المات (Mate values) ومنع تضارب التقييم الرقمي مع حالات المات.
3.  **تباين تصنيف النقلة المثلى/الممتازة (D-D01AE79C, D-577BA165, D-6F0F2C52):** إعادة معايرة منطق المقارنة بين المحلل والمرجع لتقليل الفجوات في تصنيف النقلات (blunder/mistake vs best/excellent).
4.  **تباين عمق البحث والتقييم (D-2FFDC8BC):** ضبط معايير عمق البحث لضمان استقرار التقييم (Eval) قبل اتخاذ قرار التصنيف، لتقليل التباين الناتج عن اختلاف العمق بين المحلل والمرجع.
5.  **عتبات تصنيف الفرص الضائعة (D-25E5B3AD):** مراجعة منطق `miss_vs_best` في `scripts/analyze_pgn.py` لضمان دقة التصنيف عند وجود أحداث مرتبطة بالمات (mateEvent).
6.  **تباين عام في التصنيف أو التحقق (D-99C47F8B):** مراجعة شاملة لمدخلات البيانات لضمان اتساق النتائج بين المحلل والمرجع.

## تجميع العيوب حسب عائلة السبب الجذري
- **تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع** (2): `D-D01AE79C`, `D-577BA165`
- **معادلات الدقة وCAPS والترتيب النسبي** (2): `D-AB65FC87`, `D-5702CC51`
- **تباين عام في التصنيف أو التحقق** (2): `D-99C47F8B`, `D-6F0F2C52`
- **تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)** (2): `D-12177701`, `D-E738AB13`
- **عتبات تصنيف الفرص الضائعة (miss vs inaccuracy/mistake)** (1): `D-25E5B3AD`
- **تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)** (1): `D-2FFDC8BC`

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
3353:     blunder_min_wl = float(p.get("blunderMinWinLoss", 20.0))
3354:     blunder_min_cp = int(p.get("blunderMinCpLoss", 250))
... (215 أسطر وسيطة داخل `classify_move_v4_with_rule` محذوفة للاختصار) ...
3570:     if win_loss >= blunder_min_wl:
3571:         return "blunder", f"خطأ فادح تسبب بخسارة {win_loss:.1f}% من فرص الفوز ({cp_loss}cp).", False, "blunder_winloss"
3572: 
3573:     if (not blunder_strict_wl) and (not is_decided_pos) and cp_loss >= blunder_min_cp and win_loss >= 10.0:
3574:         return "blunder", f"خطأ فادح بفقدان {cp_loss}cp ({win_loss:.1f}%).", False, "blunder_winloss"
3575: 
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
245:     winAfter,
246:     winLoss,
... (359 أسطر وسيطة محذوفة للاختصار) ...
606:     stillHasForcedMate &&
607:     mateBeforeMover !== null &&
608:     mateAfterMover !== null &&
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

### `scripts/analyze_pgn.py` (الأسطر 2775–2817)
```python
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
2793:     max_cp = float(cfg.get("maxCpLoss", 600))
2794:     cp_slope = float(cfg.get("cpPenaltySlope", 0.012))
2795:     cp_cap = float(cfg.get("cpPenaltyCap", 8.0))
2796:     delay_min = int(cfg.get("delayedMateMinDelayForPenalty", 4))
2797:     mate_pens = cfg.get("matePenalties", {})
2798: 
2799:     base_wl = clamp(0.0, 100.0, float(win_loss))
2800:     clamped_cp = clamp(0.0, max_cp, float(cp_loss))
2801:     cp_penalty = min(cp_cap, cp_slope * clamped_cp)
2802: 
2803:     mate_penalty = 0.0
2804:     if mate_event == "delayed_mate":
2805:         if mate_delay_plies is None or mate_delay_plies > delay_min:
2806:             mate_penalty = float(mate_pens.get("delayed_mate", 3.5))
2807:     elif mate_event == "lost_mate_to_position":
2808:         mate_penalty = float(mate_pens.get("lost_mate_to_position", 10.0))
2809:     elif mate_event == "missed_mate":
2810:         mate_penalty = float(mate_pens.get("missed_mate", 20.0))
2811:     elif mate_event == "allowed_mate":
2812:         mate_penalty = float(mate_pens.get("allowed_mate", 22.0))
2813: 
2814:     eff_win_loss = base_wl + cp_penalty + mate_penalty
2815:     lic = move_acc_lichess(base_wl, config)
2816:     caps_raw = move_acc_lichess(eff_win_loss, config)
2817:     return round(min(lic, caps_raw), 2)
```

### `lab/core/oracle_verifier.py` (الأسطر 390–526)
```python
390: def compare_analyzer_with_oracle(
391:     analyzer_moves: Sequence[Dict[str, Any]],
392:     oracle_moves: Sequence[Dict[str, Any]],
393:     game_id: str,
394:     game_meta: Optional[Dict[str, Any]] = None,
395: ) -> List[Dict[str, Any]]:
396:     """Compare real analyzer move classifications/best moves against deterministic Oracle."""
397:     defects: List[Dict[str, Any]] = []
398:     oracle_by_ply = {int(m["ply"]): m for m in oracle_moves if m.get("ply") is not None}
399:     meta_fields = _extract_meta_fields(game_meta)
400: 
401:     for mv in analyzer_moves:
402:         ply = mv.get("ply")
403:         if ply is None or int(ply) not in oracle_by_ply:
404:             continue
405:         om = oracle_by_ply[int(ply)]
406:         a_cls = str(mv.get("classification") or "")
407:         o_cls = str(om.get("classification") or "")
408:         san = str(om.get("san") or mv.get("san") or "").strip()
409:         best_san = str(om.get("bestSan") or "").strip()
410:         a_best_san = mv.get("bestMoveSan")
411:         a_wl = _to_float_or_none(mv.get("winLoss"))
412:         o_wl = _to_float_or_none(om.get("winLoss"))
413:         a_cp = _to_float_or_none(mv.get("cpLoss"))
... (43 أسطر وسيطة داخل `compare_analyzer_with_oracle` محذوفة للاختصار) ...
457:                 divergence_type = "classification_threshold_gap"
458:                 hyp = (
459:                     f"اختلاف تصنيف النقلة {san} عند ply {ply}: المحلل أعطى {a_cls} "
460:                     f"بينما Oracle العميق أعطى {o_cls} (أفضل نقلة: {best_san})."
461:                 )
462: 
463:             evidence: Dict[str, Any] = {
464:                 "gameId": game_id,
465:                 **meta_fields,
466:                 "ply": int(ply),
467:                 "fen": om.get("fenBefore"),
468:                 "san": san or om.get("san"),
469:                 "field": "classification",
470:                 "actual": a_cls,
471:                 "expected": o_cls,
472:                 "divergenceType": divergence_type,
473:                 "oracleWinLoss": om.get("winLoss"),
474:                 "oracleCpLossCapped": om.get("cpLossCapped"),
475:                 "oracleEvalBefore": o_eval_before,
476:                 "oracleEvalAfter": o_eval_after,
477:                 "oracleDepth": o_depth,
478:                 "oracleMateEvent": om.get("mateEvent"),
479:                 "oracleMateIn": o_mate_in,
480:                 "oracleHorizonProtected": bool(om.get("horizonProtected")),
481:                 "oracleBestSan": om.get("bestSan"),
482:                 "oraclePv": om.get("pvSan", [])[:5],
483:                 "analyzerEvalBefore": a_eval_before,
484:                 "analyzerEvalAfter": a_eval_after,
485:                 "analyzerDepth": a_depth,
486:                 "analyzerDepthAfter": a_depth_after,
487:                 "analyzerBestSan": a_best_san,
488:                 "analyzerWinLoss": mv.get("winLoss"),
489:                 "analyzerCpLoss": mv.get("cpLoss"),
490:                 "analyzerMateEvent": mv.get("mateEvent"),
491:                 "analyzerMateIn": a_mate_in,
492:                 "analyzerReasonAr": mv.get("classificationReasonAr"),
493:             }
494:             defects.append({
495:                 "fingerprint": fp,
496:                 "severity": sev,
497:                 "category": "classification_mismatch",
498:                 "affectedFiles": ["scripts/analyze_pgn.py", "src/review/classifier.ts"],
499:                 "evidence": evidence,
500:                 "rootCauseHypothesis": hyp,
501:             })
502: 
503:         # Missed mate vs no mateEvent reported
504:         if om.get("mateEvent") == "allowed_mate" and mv.get("mateEvent") is None and a_cls not in ("blunder", "miss"):
505:             defects.append({
506:                 "fingerprint": "oracle_missed_allowed_mate",
507:                 "severity": "significant",
508:                 "category": "tactical_mate_error",
509:                 "affectedFiles": ["scripts/analyze_pgn.py"],
510:                 "evidence": {
511:                     "gameId": game_id,
512:                     **meta_fields,
513:                     "ply": int(ply),
514:                     "fen": om.get("fenBefore"),
515:                     "san": san or om.get("san"),
516:                     "field": "mateEvent",
517:                     "actual": None,
518:                     "expected": "allowed_mate",
519:                     "oracleDepth": o_depth,
520:                     "oracleMateIn": o_mate_in,
521:                     "analyzerDepth": a_depth,
522:                 },
523:                 "rootCauseHypothesis": f"المحلل لم يرصد السماح بكش مات قسري للنقلة {san or om.get('san')} عند ply {ply} رصده Oracle العميق.",
524:             })
525: 
526:     return defects
```

## الأدلة الخام المحمية برمجياً (10)

### 1. [SIGNIFICANT] `D-D01AE79C` — `oracle_cls_gap:blunder_vs_best`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1000v1800_8fd765c215, li_8e014a8d69a7, sf_1100v1100_d52c58d285` (التكرار: `13`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** فشل المحلل في التعرف على النقلة الأفضل في وضعية المات الإجباري (M1)، حيث صنفها كخطأ فادح رغم تطابقها مع توصية Oracle.
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 95` | `Bxd5` (`blunder` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_1000v1800_8fd765c215/ply 110 `Kc7` (n/a) • sf_1100v1100_d52c58d285/ply 104 `None` (sf_mid) • sf_500v2200_04b0bc03a4/ply 83 `Nb2` (n/a) • sf_500v2200_04b0bc03a4/ply 81 `Kf2` (n/a) • sf_500v2200_04b0bc03a4/ply 75 `f3` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `blunder` | `best` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 104,
  "fen": "4k3/2Q4P/8/p7/P2prPP1/P7/5R2/3K4 b - - 1 52",
  "field": "classification",
  "actual": "blunder",
  "expected": "best",
  "gameId": "sf_1100v1100_d52c58d285",
  "source": "stockfish",
  "rating": 1100,
  "whiteRating": 1100,
  "blackRating": 1100,
  "timeControl": "local_engine",
  "category": "sparring_1100v1100",
  "ratingBand": "sf_mid"
}
```

### 2. [SIGNIFICANT] `D-AB65FC87` — `oracle_cls_gap:inaccuracy_vs_excellent`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** معادلات الدقة وCAPS والترتيب النسبي
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1100v1100_d52c58d285` (التكرار: `7`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Bb4 عند ply 72: المحلل أعطى inaccuracy بينما Oracle العميق أعطى excellent (أفضل نقلة: Bd4).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 57` | `Bc2` (`inaccuracy` مقابل `excellent`)
- **أمثلة متنوعة عبر النطاقات (5):** li_43a46d0a7aa0/ply 60 `Qxe5` (n/a) • sf_1100v1100_d52c58d285/ply 72 `Bb4` (sf_mid) • li_43a46d0a7aa0/ply 70 `Qb4+` (n/a) • sf_500v2200_04b0bc03a4/ply 38 `Qd7` (n/a) • sf_500v2200_04b0bc03a4/ply 66 `Rxe3+` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `excellent` |
| التقييم قبل/بعد | `520` / `691` | `-671.0` / `-837.0` |
| winLoss (%) | `5.51%` | `3.41%` |
| cpLossCapped | `169` | `166.0` |
| العمق / المات | `depth=17` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=20` / `oracleBestSan=Bd4` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Bd4, Qxc6, Bxf2, Qd6+, Kb7` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1100v1100_d52c58d285",
  "source": "stockfish",
  "rating": 1100,
  "whiteRating": 1100,
  "blackRating": 1100,
  "timeControl": "local_engine",
  "category": "sparring_1100v1100",
  "ratingBand": "sf_mid",
  "ply": 72,
  "fen": "1k2rr2/8/2p5/p2p4/P5PP/2b2P2/1PQ1BR2/3K4 b - - 0 36",
  "san": "Bb4",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0341,
  "oracleCpLossCapped": 166.0,
  "oracleEvalBefore": -671.0,
  "oracleEvalAfter": -837.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Bd4",
  "oraclePv": [
    "Bd4",
    "Qxc6",
    "Bxf2",
    "Qd6+",
    "Kb7"
  ],
  "analyzerEvalBefore": 520,
  "analyzerEvalAfter": 691,
  "analyzerDepth": 17,
  "analyzerDepthAfter": 16,
  "analyzerBestSan": "Bd4",
  "analyzerWinLoss": 5.51,
  "analyzerCpLoss": 169,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 5.5% (169cp)."
}
```

### 3. [SIGNIFICANT] `D-99C47F8B` — `oracle_cls_gap:mistake_vs_good`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1100v1100_d52c58d285` (التكرار: `5`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Bxc3 عند ply 68: المحلل أعطى mistake بينما Oracle العميق أعطى good (أفضل نقلة: Qxh4).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 83` | `Rxc3` (`mistake` مقابل `good`)
- **أمثلة متنوعة عبر النطاقات (5):** li_43a46d0a7aa0/ply 83 `Rxc3` (n/a) • sf_1100v1100_d52c58d285/ply 68 `Bxc3` (sf_mid) • li_43a46d0a7aa0/ply 86 `Qxh4` (n/a) • li_43a46d0a7aa0/ply 87 `Kb2` (n/a) • sf_500v2200_04b0bc03a4/ply 30 `Rb8` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `good` |
| التقييم قبل/بعد | `328` / `550` | `-395.0` / `-536.0` |
| winLoss (%) | `10.97%` | `6.73%` |
| cpLossCapped | `212` | `141.0` |
| العمق / المات | `depth=16` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=20` / `oracleBestSan=Qxh4` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Qxh4, Qxd2, Qg3, Bd3, Rh8` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1100v1100_d52c58d285",
  "source": "stockfish",
  "rating": 1100,
  "whiteRating": 1100,
  "blackRating": 1100,
  "timeControl": "local_engine",
  "category": "sparring_1100v1100",
  "ratingBand": "sf_mid",
  "ply": 68,
  "fen": "1k2rr2/1p6/2p5/p2p4/P2N2PP/2P2P2/1PQbBq2/3K1R2 b - - 5 34",
  "san": "Bxc3",
  "field": "classification",
  "actual": "mistake",
  "expected": "good",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0673,
  "oracleCpLossCapped": 141.0,
  "oracleEvalBefore": -395.0,
  "oracleEvalAfter": -536.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qxh4",
  "oraclePv": [
    "Qxh4",
    "Qxd2",
    "Qg3",
    "Bd3",
    "Rh8"
  ],
  "analyzerEvalBefore": 328,
  "analyzerEvalAfter": 550,
  "analyzerDepth": 16,
  "analyzerDepthAfter": 17,
  "analyzerBestSan": "Qxh4",
  "analyzerWinLoss": 10.97,
  "analyzerCpLoss": 212,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "analyzerReasonAr": "خطأ تكتيكي/وضعي بفقدان 11.0% (212cp)."
}
```

### 4. [SIGNIFICANT] `D-577BA165` — `oracle_cls_gap:mistake_vs_best`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_1000v1800_8fd765c215, li_8e014a8d69a7, cc_187133389280` (التكرار: `8`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2997 / 2935` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** المحلل يصنف النقلة كخطأ بينما هي الأفضل وفقاً لـ Oracle.
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 97` | `Kb1` (`mistake` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_1000v1800_8fd765c215/ply 108 `axb5` (n/a) • cc_187133389280/ply 106 `Kd6` (high) • cc_187133389280/ply 108 `Ke7` (high) • li_43a46d0a7aa0/ply 97 `Kb1` (n/a) • cc_187133389280/ply 108 `None` (high)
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
  "ply": 108,
  "fen": "8/7K/3k2pP/5pP1/5P2/8/8/8 b - - 0 54",
  "field": "classification",
  "actual": "mistake",
  "expected": "best",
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

### 5. [SIGNIFICANT] `D-12177701` — `oracle_missed_allowed_mate`
- **التصنيف:** `tactical_mate_error` | **عائلة السبب:** تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)
- **المباريات المختلفة:** `sf_500v2200_04b0bc03a4, li_8e014a8d69a7, cc_187133389280` (التكرار: `7`)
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

### 6. [SIGNIFICANT] `D-E738AB13` — `ERR_MATE_EVAL_MISMATCH_001`
- **التصنيف:** `logic_error` | **عائلة السبب:** تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)
- **المباريات المختلفة:** `edge_stalemate` (التكرار: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `edgeCase` | الفئة: `stalemate` | halfmoveClock: `0` | ply: `1` | النطاق: `edgeCase`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** المحلل يقوم بحقن قيمة ثابتة (1000.0) بدلاً من قراءة حالة المات من محرك Stockfish، مما يؤدي إلى تضارب مع منطق winLoss الذي يعتمد على احتمالية الفوز.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `1000.0` | `M1 (أو قيمة تقييم المات المعتمدة)` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 1,
  "fen": "7k/5Q2/6K1/8/8/8/8/8 w - - 0 1",
  "field": "evalAfter",
  "actual": "1000.0",
  "expected": "M1 (أو قيمة تقييم المات المعتمدة)",
  "gameId": "edge_stalemate",
  "source": "edgeCase",
  "timeControl": "synthetic",
  "category": "stalemate",
  "halfmoveClock": 0,
  "ratingBand": "edgeCase"
}
```

### 7. [SIGNIFICANT] `D-25E5B3AD` — `oracle_cls_gap:miss_vs_best`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** عتبات تصنيف الفرص الضائعة (miss vs inaccuracy/mistake)
- **المباريات المختلفة:** `sf_2200v600_2ae2fec4fc, sf_1100v1100_d52c58d285` (التكرار: `3`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Bxe8 عند ply 97: المحلل أعطى miss بينما Oracle العميق أعطى best (أفضل نقلة: Qc7+).
- **أول رصد (سابق):** `sf_2200v600_2ae2fec4fc` | `ply 51` | `Rcg1+` (`miss` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (3):** sf_2200v600_2ae2fec4fc/ply 51 `None` (sf_unequal) • sf_1100v1100_d52c58d285/ply 97 `Bxe8` (sf_mid) • sf_2200v600_2ae2fec4fc/ply 51 `Rcg1+` (sf_unequal)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `miss` | `best` |
| التقييم قبل/بعد | `1000` / `965` | `1000.0` / `1000.0` |
| winLoss (%) | `2.06%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=39` / `mateEvent=lost_mate_to_position` / `mateIn=11` | `depth=20` / `oracleBestSan=Qc7+` / `oracleMateIn=18` / `oraclePv=Qc7+, Kf6, Qg7+, Ke6, Qg6+` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1100v1100_d52c58d285",
  "source": "stockfish",
  "rating": 1100,
  "whiteRating": 1100,
  "blackRating": 1100,
  "timeControl": "local_engine",
  "category": "sparring_1100v1100",
  "ratingBand": "sf_mid",
  "ply": 97,
  "fen": "4r3/4k3/1Q5P/pB1p4/Pb2rPP1/8/1P3R2/3K4 w - - 9 49",
  "san": "Bxe8",
  "field": "classification",
  "actual": "miss",
  "expected": "best",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": 1000.0,
  "oracleEvalAfter": 1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": "delayed_mate",
  "oracleMateIn": 18,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qc7+",
  "oraclePv": [
    "Qc7+",
    "Kf6",
    "Qg7+",
    "Ke6",
    "Qg6+"
  ],
  "analyzerEvalBefore": 1000,
  "analyzerEvalAfter": 965,
  "analyzerDepth": 39,
  "analyzerDepthAfter": 17,
  "analyzerBestSan": "Qc7+",
  "analyzerWinLoss": 2.06,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "lost_mate_to_position",
  "analyzerMateIn": 11,
  "analyzerReasonAr": "فرصة ضائعة: أضعت ماتاً إجبارياً وتراجعت لأفضلية رقمية."
}
```

### 8. [SIGNIFICANT] `D-6F0F2C52` — `oracle_cls_gap:mistake_vs_excellent`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `cc_187133389280` (التكرار: `2`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2997 / 2935` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** المحلل يصنف النقلة كخطأ بينما هي ممتازة وفقاً لـ Oracle، مع تضارب في تقييم المات.
- **أمثلة متنوعة عبر النطاقات (2):** cc_187133389280/ply 102 `Kxb4` (high) • cc_187133389280/ply 102 `None` (high)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `excellent` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 102,
  "fen": "8/7p/6pP/1k2KpP1/1P3P2/8/8/8 b - - 3 51",
  "field": "classification",
  "actual": "mistake",
  "expected": "excellent",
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

### 9. [SIGNIFICANT] `D-5702CC51` — `oracle_eval_gap:excellent_vs_inaccuracy`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** معادلات الدقة وCAPS والترتيب النسبي
- **المباريات المختلفة:** `sf_1100v1100_d52c58d285` (التكرار: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين تقييم/عمق بين المحلل والمرجع للنقلة Kd1 عند ply 63: المحلل (excellent, 1.84% / 22.0cp, depth=15) مقابل المرجع (inaccuracy, 12.63% / 158.0cp, depth=20, أفضل نقلة: Qxd2).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `inaccuracy` |
| التقييم قبل/بعد | `-157` / `-229` | `-124.0` / `-282.0` |
| winLoss (%) | `1.84%` | `12.63%` |
| cpLossCapped | `22` | `158.0` |
| العمق / المات | `depth=15` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=20` / `oracleBestSan=Qxd2` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Qxd2, Rxe6, Kf1, Rfe8, Bd3` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1100v1100_d52c58d285",
  "source": "stockfish",
  "rating": 1100,
  "whiteRating": 1100,
  "blackRating": 1100,
  "timeControl": "local_engine",
  "category": "sparring_1100v1100",
  "ratingBand": "sf_mid",
  "ply": 63,
  "fen": "1k2rr2/1p6/1qp1N3/p2p4/P5PP/2P2P2/1PQbB3/4K2R w K - 0 32",
  "san": "Kd1",
  "field": "classification",
  "actual": "excellent",
  "expected": "inaccuracy",
  "divergenceType": "eval_depth_gap",
  "oracleWinLoss": 0.1263,
  "oracleCpLossCapped": 158.0,
  "oracleEvalBefore": -124.0,
  "oracleEvalAfter": -282.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qxd2",
  "oraclePv": [
    "Qxd2",
    "Rxe6",
    "Kf1",
    "Rfe8",
    "Bd3"
  ],
  "analyzerEvalBefore": -157,
  "analyzerEvalAfter": -229,
  "analyzerDepth": 15,
  "analyzerDepthAfter": 16,
  "analyzerBestSan": "Qxd2",
  "analyzerWinLoss": 1.84,
  "analyzerCpLoss": 22,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "analyzerReasonAr": "نقلة ممتازة قريبة من الأدق بفارق 22cp (1.8%)."
}
```

### 10. [SIGNIFICANT] `D-2FFDC8BC` — `oracle_eval_gap:excellent_vs_miss`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)
- **المباريات المختلفة:** `sf_1100v1100_d52c58d285` (التكرار: `2`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1100 vs 1100` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين في تقييم العمق (Depth 14 vs 20) أدى إلى تصنيف نقلة 'miss' (فقدان 313cp) كـ 'excellent' (فقدان 11cp فقط).
- **أمثلة متنوعة عبر النطاقات (2):** sf_1100v1100_d52c58d285/ply 87 `f4` (sf_mid) • sf_1100v1100_d52c58d285/ply 87 `None` (sf_mid)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `miss` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 87,
  "fen": "k3r3/8/1Q5P/p2pr3/Pb4P1/5P2/1P2BR2/3K4 w - - 3 44",
  "field": "classification",
  "actual": "excellent",
  "expected": "miss",
  "gameId": "sf_1100v1100_d52c58d285",
  "source": "stockfish",
  "rating": 1100,
  "whiteRating": 1100,
  "blackRating": 1100,
  "timeControl": "local_engine",
  "category": "sparring_1100v1100",
  "ratingBand": "sf_mid"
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
