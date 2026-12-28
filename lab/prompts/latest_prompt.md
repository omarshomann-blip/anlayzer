# برومبت إصلاح جذري — ChessLab v6.0 (`3.md`)

- **رقم البرومبت المتسلسل:** `3` (ملف: `lab/prompts/3.md`)
- **التاريخ (UTC):** `2026-12-28T12:20:59Z`
- **سبب التصعيد:** اكتمال دفعة 7 عيوب مميزة مفتوحة
- **Commit SHA المقفل:** `e872847f73929d8c0cc660ce01ee19931bb3be6e`
- **Analyzer SHA-256 المقفل:** `dda7e5c18c8af3817bda941fbc61d8378d9fcdaf25255c745eef3b044ade2c97`
- **مباريات منذ آخر برومبت:** `2` (Chess.com: `1`, Lichess: `0`, Stockfish: `1`, EdgeCase: `0`)
- **ملخص آخر مباراة مرصودة:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`

## محاسبة العيوب المفتوحة (مطابقة لـ `defects.json` و`state.json`)
- **إجمالي العيوب المفتوحة:** `25` (`blocker=1`, `significant=18`, `minor=6`)
- **المدرجة في هذا البرومبت:** `8` (`blocker=1`, `significant=3`, `minor=4`)
- **المؤجلة / المستبعدة مع السبب:** `17`
  - `D-8AE2149D` [SIGNIFICANT] (`oracle_cls_gap:miss_vs_inaccuracy`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-4CA7EDDA` [SIGNIFICANT] (`oracle_cls_gap:inaccuracy_vs_best`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)
  - `D-99C47F8B` [SIGNIFICANT] (`oracle_cls_gap:mistake_vs_good`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-577BA165` [SIGNIFICANT] (`oracle_cls_gap:mistake_vs_best`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)
  - `D-12177701` [SIGNIFICANT] (`oracle_missed_allowed_mate`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)
  - `D-77688871` [SIGNIFICANT] (`oracle_cls_gap:inaccuracy_vs_miss`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-69852FFD` [SIGNIFICANT] (`oracle_cls_gap:best_vs_miss`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-971D546A` [SIGNIFICANT] (`oracle_cls_gap:miss_vs_good`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-45E46FBC` [SIGNIFICANT] (`oracle_cls_gap:excellent_vs_blunder`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-A298FD6A` [SIGNIFICANT] (`oracle_cls_gap:excellent_vs_mistake`): legacy_incomplete (missing_core_comparison_numbers)
  - `D-E738AB13` [SIGNIFICANT] (`ERR_MATE_EVAL_MISMATCH_001`): legacy_incomplete (non_deterministic_ai_legacy_defect, non_canonical_expected)
  - `D-25E5B3AD` [SIGNIFICANT] (`oracle_cls_gap:miss_vs_best`): legacy_incomplete (missing_san, missing_core_comparison_numbers)
  - `D-6F0F2C52` [SIGNIFICANT] (`oracle_cls_gap:mistake_vs_excellent`): legacy_incomplete (missing_san, missing_core_comparison_numbers)
  - `D-3EA82361` [MINOR] (`arabic_note:ply1_cls_mismatch`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)
  - `D-28612EFC` [MINOR] (`arabic_note:ply3_cls_mismatch`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)
  - `D-EEF50C52` [SIGNIFICANT] (`oracle_best_move_penalized:mistake_vs_best`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)
  - `D-F4610EBA` [SIGNIFICANT] (`oracle_best_move_penalized:inaccuracy_vs_best`): sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `gemini`)

بصفتي مستشار التشخيص لمختبر ChessLab v6.0، إليك التقرير الفني بناءً على البيانات المقدمة:

### 1) محاكمة المرجع (Oracle Trial)
*   **المسؤولية:** يقع العيب في `lab/core/oracle_verifier.py` بشكل أساسي، حيث تظهر فجوات في منطق تصنيف النقلات (Classification Thresholds) كما في المعرفات (D-AB65FC87, D-262C8B80, D-D01AE79C). أما `scripts/analyze_pgn.py` فهو المسؤول عن عدم اتساق وصف النقلات (D-A1C245A3, D-CD2DD5AD) وتجاوز الحدود الرقمية (D-50F0E3F8).
*   **عمق البحث:** غير متوفر في اللقطة.

### 2) التشخيص الجذري المجمّع (Root-Cause Plan)
ترتيب خطة المعالجة حسب عائلات الأسباب:

1.  **تباين عتبات تصنيف النقلات (oracle_cls_gap):**
*   مراجعة منطق المقارنة في `lab/core/oracle_verifier.py` لمعالجة التضارب في تصنيف النقلات (مثل D-AB65FC87 وD-262C8B80) وضمان توافق عتبات الـ WinLossPct وCpLoss بين المحلل والمرجع.
2.  **تضخم الخسارة الصفرية (zero-loss vs best):**
*   تصحيح معالجة حالات الـ Mate في `lab/core/oracle_verifier.py` لمنع تصنيف النقلات كـ "blunder" عند تساوي قيم الخسارة (D-D01AE79C).
3.  **تباين عام في التصنيف أو التحقق:**
*   ضبط قيود المدخلات الرقمية في `scripts/analyze_pgn.py` لمنع تجاوز النطاق المسموح [-2000, 2000] (D-50F0E3F8).
*   توحيد نصوص الوصف التوضيحي للنقلات في `scripts/analyze_pgn.py` لتطابق المعايير الفنية (D-A595D156, D-44C76F10).
4.  **معادلات الدقة وCAPS والترتيب النسبي:**
*   مراجعة معادلات حساب النسب المئوية في `scripts/analyze_pgn.py` لضمان دقة الوصف النصي مع القيم الرقمية الفعلية (D-A1C245A3, D-CD2DD5AD).

## تجميع العيوب حسب عائلة السبب الجذري
- **تباين عام في التصنيف أو التحقق** (4): `D-50F0E3F8`, `D-A595D156`, `D-44C76F10`, `D-CD2DD5AD`
- **تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)** (2): `D-AB65FC87`, `D-262C8B80`
- **تضخم الخسارة الصفرية (zero-loss vs best)** (1): `D-D01AE79C`
- **معادلات الدقة وCAPS والترتيب النسبي** (1): `D-A1C245A3`

## مقتطفات الكود المشتبه بها تلقائياً (بأرقام الأسطر)
### `scripts/analyze_pgn.py` (الأسطر 3350–3658)
```python
3350: def classify_move_v4_with_rule(
3351:     is_book: bool,
3352:     legal_moves_count: int,
3353:     mover_white: bool,
3354:     played_uci: str,
3355:     played_san: str,
3356:     best_move_uci: Optional[str],
3357:     win_before: float,
3358:     win_loss: float,
3359:     cp_loss: int,
3360:     mate_event: Optional[str],
3361:     pv_gap_win12: Optional[float],
3362:     is_real_sacrifice: bool,
3363:     played_cp_mover: Optional[int],
3364:     tb_before: Optional[Dict[str, Any]] = None,
3365:     tb_after: Optional[Dict[str, Any]] = None,
3366:     preset_id: str = "standard",
3367:     config: Optional[Dict[str, Any]] = None,
3368:     prev_opp_win_loss: float = 0.0,
3369:     prev_opp_cp_loss: int = 0,
3370:     win_after: Optional[float] = None,
3371:     prev_move_to_square: Optional[str] = None,
3372:     prev_move_captured: Optional[str] = None,
3373:     piece_moved: Optional[str] = None,
3374:     is_capture: bool = False,
3375:     played_to_square: Optional[str] = None,
3376:     pv_gap_cp: Optional[int] = None,
3377:     prev_opp_classification: Optional[str] = None,
3378:     runner_up_san: Optional[str] = None,
3379:     sac_piece_symbol: Optional[str] = None,
3380:     sac_net_points: Optional[int] = None,
3381:     sac_tag: Optional[str] = None,
3382:     already_counted_hanging_sac: bool = False,
3383:     mate_before_white: Optional[int] = None,
3384:     mate_after_white: Optional[int] = None,
3385:     canonical_mate_tag: Optional[str] = None,
3386:     prev_move_is_capture: Optional[bool] = None,
3387:     best_cp_mover: Optional[int] = None,
3388: ) -> Tuple[str, str, bool, str]:
3389:     """
3390:     v4.4 rev 409 Flat Universal Classification Matrix returning (classification, reason_ar, forced, rule_code).
3391:     Rules are uniform across every game type:
3392:       - book, checkmate_terminal, forced
3393:       - mate_events (allowed_mate, lost_mate_to_position, missed_mate, delayed_mate)
3394:       - best_match (exact bestMove, tied mate, or Tablebase tie; eligible for brilliant/great)
3395:       - exclusions: routine recaptures, blunder-punish captures (best_punish_capture), quiet king shuffles,
3396:         already overwhelmingly won positions (winProb(#1)>=92% and winProb(#2)>=75%)
3397:       - miss_vs_blunder (unpunished opp error prevWL>=12 or prevCP>=180 with currWL>=10, OR blown winning
3398:         pos winBefore>=60 & pvGapWin12>=18 & winAfter<=52 -> blunder if catastrophic currWL>=30 & winAfter<35, else miss)
3399:       - anti-inflation: NEVER blunder from cpLoss alone when winLoss < 20.0 (except allowed_mate with winBefore>=15)
3400:     """
3401:     cfg = config or DEFAULT_CONFIG
3402:     presets = cfg.get("classificationPresets", {})
3403:     p = presets.get(preset_id) or presets.get("standard") or DEFAULT_CONFIG["classificationPresets"]["standard"]
3404:     cs = cfg.get("confidenceAndSharpness", {})
3405:     brilliant_max_cp = int(cs.get("brilliantMaxCpLoss", 10))
3406:     great_gap_win = float(p.get("greatPvGapWinPercent", cs.get("greatPvGapWinPercent", 10.0)))
3407:     allowed_mate_mistake_max_win = float(p.get("allowedMateMistakeWinBeforeMax", 15.0))
3408:     miss_min_wl = float(p.get("missMinWinLoss", 14.0))
3409:     miss_opp_min_wl = float(p.get("missOppMistakeMinWinLoss", 12.0))
3410:     miss_opp_min_cp = int(p.get("missOppMistakeMinCpLoss", 180))
3411:     miss_blown_win_before = float(p.get("missBlownWinBefore", 60.0))
3412:     miss_blown_pv_gap = float(p.get("missBlownPvGapWin", 18.0))
3413:     miss_blown_win_after_max = float(p.get("missBlownWinAfterMax", 52.0))
3414:     miss_cat_blunder_wl = float(p.get("missCatastrophicBlunderWinLoss", 30.0))
3415:     miss_cat_blunder_wa = float(p.get("missCatastrophicBlunderWinAfterMax", 35.0))
... (223 أسطر وسيطة داخل `classify_move_v4_with_rule` محذوفة للاختصار) ...
3639:     mistake_min_wl = float(p.get("mistakeMinWinLoss", 13.0))
3640:     mistake_min_cp = int(p.get("mistakeMinCpLoss", 150))
3641:     if win_loss >= mistake_min_wl or ((not is_decided_pos) and cp_loss >= mistake_min_cp and win_loss >= 7.0):
3642:         return "mistake", f"خطأ تكتيكي/وضعي بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "mistake_winloss"
3643: 
3644:     inaccuracy_min_wl = float(p.get("inaccuracyMinWinLoss", 5.0))
3645:     inaccuracy_min_cp = int(p.get("inaccuracyMinCpLoss", 75))
3646:     # Require >= 100cp (not 75cp) when winLoss < inaccuracy_min_wl (5.0%) to avoid shallow-search noise (e.g. Kg2 4.36%/77cp)
3647:     sub_wl_cp_thresh = max(100, inaccuracy_min_cp)
3648:     clear_cp_inaccuracy = (win_loss >= 4.0) and (((not is_decided_pos) and cp_loss >= sub_wl_cp_thresh) or cp_loss >= 200)
3649:     if win_loss >= inaccuracy_min_wl or clear_cp_inaccuracy:
3650:         return "inaccuracy", f"نقلة غير دقيقة بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "inaccuracy_winloss"
3651: 
3652:     # 13. Non-best minor losses -> excellent or good (aligned with Oracle Win% bands)
3653:     exc_max_wl = float(p.get("excellentMaxWinLoss", 3.5))
3654:     exc_max_cp = int(p.get("excellentMaxCpLoss", 95))
3655:     if win_loss <= exc_max_wl and (cp_loss <= exc_max_cp or is_decided_pos):
3656:         return "excellent", f"نقلة ممتازة قريبة من الأدق بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "excellent_winloss"
3657: 
3658:     return "good", f"نقلة جيدة بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "good_winloss"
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

### `lab/core/oracle_verifier.py` (الأسطر 536–676)
```python
536: def compare_analyzer_with_oracle(
537:     analyzer_moves: Sequence[Dict[str, Any]],
538:     oracle_moves: Sequence[Dict[str, Any]],
539:     game_id: str,
540:     game_meta: Optional[Dict[str, Any]] = None,
541: ) -> List[Dict[str, Any]]:
542:     """Compare real analyzer move classifications/best moves against deterministic Oracle."""
543:     defects: List[Dict[str, Any]] = []
544:     oracle_by_ply = {int(m["ply"]): m for m in oracle_moves if m.get("ply") is not None}
545:     meta_fields = _extract_meta_fields(game_meta)
546: 
547:     for mv in analyzer_moves:
548:         ply = mv.get("ply")
549:         if ply is None or int(ply) not in oracle_by_ply:
550:             continue
551:         om = oracle_by_ply[int(ply)]
552:         a_cls = str(mv.get("classification") or "")
553:         o_cls = str(om.get("classification") or "")
554:         san = str(om.get("san") or mv.get("san") or "").strip()
555:         best_san = str(om.get("bestSan") or "").strip()
556:         a_best_san = mv.get("bestMoveSan")
557:         a_wl = _to_float_or_none(mv.get("winLoss"))
... (62 أسطر وسيطة داخل `compare_analyzer_with_oracle` محذوفة للاختصار) ...
620:                 "oracleCpLossCapped": om.get("cpLossCapped"),
621:                 "oracleEvalBefore": o_eval_before,
622:                 "oracleEvalAfter": o_eval_after,
623:                 "oracleDepth": o_depth,
624:                 "oracleMateEvent": om.get("mateEvent"),
625:                 "oracleMateIn": o_mate_in,
626:                 "oracleHorizonProtected": bool(om.get("horizonProtected")),
627:                 "oracleBestSan": om.get("bestSan"),
628:                 "oraclePv": om.get("pvSan", [])[:5],
629:                 "analyzerEvalBefore": a_eval_before,
630:                 "analyzerEvalAfter": a_eval_after,
631:                 "analyzerDepth": a_depth,
632:                 "analyzerDepthAfter": a_depth_after,
633:                 "analyzerBestSan": a_best_san,
634:                 "analyzerWinLoss": mv.get("winLoss"),
635:                 "analyzerCpLoss": mv.get("cpLoss"),
636:                 "analyzerMateEvent": mv.get("mateEvent"),
637:                 "analyzerMateIn": a_mate_in,
638:                 "ruleCode": _first_present(mv, "ruleCode", "classificationRuleCode"),
639:                 "analyzerReasonAr": _first_present(mv, "analyzerReasonAr", "classificationReasonAr"),
640:             }
641:             defects.append({
642:                 "fingerprint": fp,
643:                 "severity": sev,
644:                 "category": "classification_mismatch",
645:                 "affectedFiles": ["scripts/analyze_pgn.py", "src/review/classifier.ts"],
646:                 "evidence": evidence,
647:                 "rootCauseHypothesis": hyp,
648:             })
649: 
650:         # Missed mate vs no mateEvent reported
651:         if om.get("mateEvent") == "allowed_mate" and mv.get("mateEvent") is None and a_cls not in ("blunder", "miss"):
652:             defects.append({
653:                 "fingerprint": "oracle_missed_allowed_mate",
654:                 "severity": "significant",
655:                 "category": "tactical_mate_error",
656:                 "affectedFiles": ["scripts/analyze_pgn.py"],
657:                 "evidence": {
658:                     "gameId": game_id,
659:                     **meta_fields,
660:                     "ply": int(ply),
661:                     "fen": om.get("fenBefore"),
662:                     "san": san or om.get("san"),
663:                     "field": "mateEvent",
664:                     "actual": None,
665:                     "expected": "allowed_mate",
666:                     "oracleDepth": o_depth,
667:                     "oracleMateIn": o_mate_in,
668:                     "analyzerDepth": a_depth,
669:                     "analyzerMateIn": a_mate_in,
670:                     "ruleCode": _first_present(mv, "ruleCode", "classificationRuleCode"),
671:                     "analyzerReasonAr": _first_present(mv, "analyzerReasonAr", "classificationReasonAr"),
672:                 },
673:                 "rootCauseHypothesis": f"المحلل لم يرصد السماح بكش مات قسري للنقلة {san or om.get('san')} عند ply {ply} رصده Oracle العميق.",
674:             })
675: 
676:     return defects
```

### `scripts/analyze_pgn.py` (الأسطر 3647–3652)
```python
3350: def classify_move_v4_with_rule(
... (الفرع الحاكم داخل `classify_move_v4_with_rule` فقط: أسطر 3647–3652) ...
3647:     sub_wl_cp_thresh = max(100, inaccuracy_min_cp)
3648:     clear_cp_inaccuracy = (win_loss >= 4.0) and (((not is_decided_pos) and cp_loss >= sub_wl_cp_thresh) or cp_loss >= 200)
3649:     if win_loss >= inaccuracy_min_wl or clear_cp_inaccuracy:
3650:         return "inaccuracy", f"نقلة غير دقيقة بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "inaccuracy_winloss"
3651: 
3652:     # 13. Non-best minor losses -> excellent or good (aligned with Oracle Win% bands)
```

## الأدلة الخام المحمية برمجياً (8)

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

### 2. [SIGNIFICANT] `D-AB65FC87` — `oracle_cls_gap:inaccuracy_vs_excellent`
- **الحالة:** `reopened` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_700v700_e52a379e02, cc_189250699805` (التكرار: `8` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2771 / 2521` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Rd1 عند ply 99: المحلل أعطى inaccuracy بينما Oracle العميق أعطى excellent (أفضل نقلة: Bc4).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 57` | `Bc2` (`inaccuracy` مقابل `excellent`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_500v2200_04b0bc03a4/ply 38 `Qd7` (n/a) • sf_700v700_e52a379e02/ply 71 `Ne5` (sf_mid) • cc_189250699805/ply 99 `Rd1` (high) • li_43a46d0a7aa0/ply 70 `Qb4+` (n/a) • li_43a46d0a7aa0/ply 60 `Qxe5` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `excellent` |
| التقييم قبل/بعد | `-599` / `-860` | `-628.0` / `-703.0` |
| winLoss (%) | `4.08%` | `2.02%` |
| cpLossCapped | `156` | `75.0` |
| العمق / المات | `depth=18` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=14` / `oracleBestSan=Bc4` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Bc4, Qg4+, Kh2, Nxg5, Bd5` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_189250699805",
  "source": "chesscom",
  "rating": 2646,
  "whiteRating": 2771,
  "blackRating": 2521,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high",
  "ply": 99,
  "fen": "8/p5k1/6p1/5pP1/4n3/1B5q/P4P2/5RK1 w - - 0 50",
  "san": "Rd1",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0202,
  "oracleCpLossCapped": 75.0,
  "oracleEvalBefore": -628.0,
  "oracleEvalAfter": -703.0,
  "oracleDepth": 14,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Bc4",
  "oraclePv": [
    "Bc4",
    "Qg4+",
    "Kh2",
    "Nxg5",
    "Bd5"
  ],
  "analyzerEvalBefore": -599,
  "analyzerEvalAfter": -860,
  "analyzerDepth": 18,
  "analyzerDepthAfter": 15,
  "analyzerBestSan": "Rc1",
  "analyzerWinLoss": 4.08,
  "analyzerCpLoss": 156,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "inaccuracy_winloss",
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 4.1% (156cp)."
}
```

### 3. [SIGNIFICANT] `D-D01AE79C` — `oracle_cls_gap:blunder_vs_best`
- **الحالة:** `reopened` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1000v1800_8fd765c215, li_8e014a8d69a7, sf_2600v2600_71319925bd, cc_189250699805, sf_1500v1500_2fae4950ee` (التكرار: `14` | على `analyzerHash` الحالي: `2`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Kh1 عند ply 125: المحلل أعطى blunder بينما Oracle العميق أعطى best (أفضل نقلة: Kg2).
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 95` | `Bxd5` (`blunder` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_500v2200_04b0bc03a4/ply 81 `Kf2` (n/a) • cc_189250699805/ply 115 `Kc1` (high) • sf_2600v2600_71319925bd/ply 114 `Kh7` (sf_strong) • sf_1500v1500_2fae4950ee/ply 125 `Kh1` (sf_mid) • sf_500v2200_04b0bc03a4/ply 83 `Nb2` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `blunder` | `best` |
| التقييم قبل/بعد | `-9993` / `-9997` | `-1000.0` / `-1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=33` / `mateEvent=allowed_mate` / `mateIn=3` | `depth=14` / `oracleBestSan=Kg2` / `oracleMateIn=-3` / `oraclePv=Kg2, Rxf8, hxg7+, Kxg7, Nxd2` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1500v1500_2fae4950ee",
  "source": "stockfish",
  "rating": 1500,
  "whiteRating": 1500,
  "blackRating": 1500,
  "timeControl": "local_engine",
  "category": "sparring_1500v1500",
  "ratingBand": "sf_mid",
  "ply": 125,
  "fen": "3r1Qnk/6p1/1q5P/8/5P1P/8/3p4/3b1NK1 w - - 2 63",
  "san": "Kh1",
  "field": "classification",
  "actual": "blunder",
  "expected": "best",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1000.0,
  "oracleDepth": 14,
  "oracleMateEvent": null,
  "oracleMateIn": -3,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Kg2",
  "oraclePv": [
    "Kg2",
    "Rxf8",
    "hxg7+",
    "Kxg7",
    "Nxd2"
  ],
  "analyzerEvalBefore": -9993,
  "analyzerEvalAfter": -9997,
  "analyzerDepth": 33,
  "analyzerDepthAfter": 18,
  "analyzerBestSan": "Kg2",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "allowed_mate",
  "analyzerMateIn": 3,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "خطأ فادح: سمحت النقلة بمات إجباري قريب للخصم (M3)."
}
```

### 4. [SIGNIFICANT] `D-262C8B80` — `oracle_cls_gap:excellent_vs_inaccuracy`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `cc_189250699805` (التكرار: `2` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2771 / 2521` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Qxf2+ عند ply 112: المحلل أعطى excellent بينما Oracle العميق أعطى inaccuracy (أفضل نقلة: Kxd7).
- **أول رصد (سابق):** `cc_189250699805` | `ply 49` | `h3` (`excellent` مقابل `inaccuracy`)
- **أمثلة متنوعة عبر النطاقات (2):** cc_189250699805/ply 49 `h3` (high) • cc_189250699805/ply 112 `Qxf2+` (high)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `inaccuracy` |
| التقييم قبل/بعد | `-9996` / `-9994` | `1000.0` / `1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=84` / `mateEvent=slower_mate` / `mateIn=6` | `depth=14` / `oracleBestSan=Kxd7` / `oracleMateIn=5` / `oraclePv=Kxd7, Be6+, Kd8, a3, Qxf2+` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_189250699805",
  "source": "chesscom",
  "rating": 2646,
  "whiteRating": 2771,
  "blackRating": 2521,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high",
  "ply": 112,
  "fen": "4k3/p2R4/6p1/5pP1/4n3/1B3q2/P4P2/4K3 b - - 13 56",
  "san": "Qxf2+",
  "field": "classification",
  "actual": "excellent",
  "expected": "inaccuracy",
  "divergenceType": "classification_threshold_gap",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": 1000.0,
  "oracleEvalAfter": 1000.0,
  "oracleDepth": 14,
  "oracleMateEvent": "delayed_mate",
  "oracleMateIn": 5,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Kxd7",
  "oraclePv": [
    "Kxd7",
    "Be6+",
    "Kd8",
    "a3",
    "Qxf2+"
  ],
  "analyzerEvalBefore": -9996,
  "analyzerEvalAfter": -9994,
  "analyzerDepth": 84,
  "analyzerDepthAfter": 44,
  "analyzerBestSan": "Kxd7",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "slower_mate",
  "analyzerMateIn": 6,
  "ruleCode": "slower_mate(M4->M6)",
  "analyzerReasonAr": "نقلة تحافظ على كش مات إجباري بمسافة أبطأ من المسار الأقصر."
}
```

### 5. [MINOR] `D-A595D156` — `arabic_note:ply16_cp_description`
- **الحالة:** `open` | **التصنيف:** `arabic_semantic_note` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `cc_189250699805` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2771 / 2521` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** الوصف النصي يكرر القيمة الرقمية دون تحليل دلالي إضافي للنقلة.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `نقلة ممتازة قريبة من الأدق بفارق 26cp (2.4%).` | `excellent` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 16,
  "fen": "",
  "field": "classificationReasonAr",
  "actual": "نقلة ممتازة قريبة من الأدق بفارق 26cp (2.4%).",
  "numericField": "cpLoss",
  "numericValue": 26,
  "expected": "excellent",
  "gameId": "cc_189250699805",
  "source": "chesscom",
  "rating": 2646,
  "whiteRating": 2771,
  "blackRating": 2521,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high"
}
```

### 6. [MINOR] `D-44C76F10` — `arabic_note:ply18_cp_description`
- **الحالة:** `open` | **التصنيف:** `arabic_semantic_note` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `cc_189250699805` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2771 / 2521` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** الوصف النصي يكرر القيمة الرقمية دون تحليل دلالي إضافي للنقلة.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `نقلة ممتازة قريبة من الأدق بفارق 29cp (2.6%).` | `excellent` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 18,
  "fen": "",
  "field": "classificationReasonAr",
  "actual": "نقلة ممتازة قريبة من الأدق بفارق 29cp (2.6%).",
  "numericField": "cpLoss",
  "numericValue": 29,
  "expected": "excellent",
  "gameId": "cc_189250699805",
  "source": "chesscom",
  "rating": 2646,
  "whiteRating": 2771,
  "blackRating": 2521,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high"
}
```

### 7. [MINOR] `D-A1C245A3` — `arabic_note:inaccuracy_description_mismatch`
- **الحالة:** `open` | **التصنيف:** `arabic_semantic_note` | **عائلة السبب:** معادلات الدقة وCAPS والترتيب النسبي
- **المباريات المختلفة:** `sf_1500v1500_2fae4950ee` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** الوصف النصي يخلط بين النسبة المئوية والقيمة المطلقة للتقييم (cpLoss).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `نقلة غير دقيقة بفقدان 11.5% (135cp)` | `inaccuracy` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 13,
  "fen": "",
  "field": "classificationReasonAr",
  "actual": "نقلة غير دقيقة بفقدان 11.5% (135cp)",
  "numericField": "cpLoss",
  "numericValue": 135.0,
  "expected": "inaccuracy",
  "gameId": "sf_1500v1500_2fae4950ee",
  "source": "stockfish",
  "rating": 1500,
  "whiteRating": 1500,
  "blackRating": 1500,
  "timeControl": "local_engine",
  "category": "sparring_1500v1500",
  "ratingBand": "sf_mid"
}
```

### 8. [MINOR] `D-CD2DD5AD` — `arabic_note:mistake_description_mismatch`
- **الحالة:** `open` | **التصنيف:** `arabic_semantic_note` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `sf_1500v1500_2fae4950ee` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** تكرار نمط الوصف غير الدقيق الذي يربط النسبة المئوية بـ cpLoss بشكل غير متسق.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `خطأ تكتيكي/وضعي بفقدان 14.3% (172cp)` | `mistake` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 14,
  "fen": "",
  "field": "classificationReasonAr",
  "actual": "خطأ تكتيكي/وضعي بفقدان 14.3% (172cp)",
  "numericField": "cpLoss",
  "numericValue": 172.0,
  "expected": "mistake",
  "gameId": "sf_1500v1500_2fae4950ee",
  "source": "stockfish",
  "rating": 1500,
  "whiteRating": 1500,
  "blackRating": 1500,
  "timeControl": "local_engine",
  "category": "sparring_1500v1500",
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

# دستور المراجعة والتشخيص وصناعة البرومبت — ChessLab v7.0 (rev 700)

## 1. القاعدة الذهبية: إلغاء صلاحية التعديل التلقائي نهائياً وترتيب المزوّدين الفعلي
- يُمنع منعاً باتاً على أي نموذج ذكاء اصطناعي (Gemini أو Groq أو OpenRouter) تعديل الكود أو ضبط المعاملات أو كتابة رقعة (patch) أو فتح Pull Request أو تنفيذ دمج تلقائي.
- تعديل `tuned_params.json` محصور حصراً بالمُحسِّن الرياضي المعزول (`lab/tuner/`) عبر Pull Request مستقل وموافقة بشرية صريحة من أزرار تليجرام (مع عدم لمس `lab/data/anchor83.sha256`).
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
