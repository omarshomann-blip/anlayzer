# برومبت إصلاح جذري — ChessLab v6.0 (`2.md`)

- **رقم البرومبت المتسلسل:** `2` (ملف: `lab/prompts/2.md`)
- **التاريخ (UTC):** `2026-12-27T18:33:44Z`
- **سبب التصعيد:** تصعيد لتكرار 1 عيب significant في 5 مباريات مختلفة أو أكثر
- **Commit SHA المقفل:** `f29991c9b870f8db8ae08623781645076b9fc63d`
- **Analyzer SHA-256 المقفل:** `f615099601ca62ec30fa3bcfa15416a31b6f555df81629502d2b8498b9c4e3fd`
- **مباريات منذ آخر برومبت:** `3` (Chess.com: `0`, Lichess: `1`, Stockfish: `1`, EdgeCase: `1`)
- **ملخص آخر مباراة مرصودة:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).

## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `gemini`)

بصفتي مستشار التشخيص لمختبر ChessLab v6.0، إليك التقرير الفني بناءً على البيانات المقدمة:

### 1) محاكمة المرجع (Oracle Trial)
بناءً على الأرقام المرفقة، يقع العيب في **`scripts/analyze_pgn.py`**؛ حيث أن هذا الملف هو المسؤول عن معادلات CAPS والدقة والترتيب النسبي (المتأثرة بالمعرفات D-AB65FC87 و D-5AE379F5). أما المعرف D-E738AB13 المتعلق بـ `ERR_MATE_EVAL_MISMATCH_001` فيشير إلى خلل في منطق تقييم المات، وهو يقع ضمن نطاق معالجة البيانات في `scripts/analyze_pgn.py` أيضاً. أما `lab/core/oracle_verifier.py` فهو سليم لعدم وجود تحذيرات (OracleWarnings) مرتبطة به. عمق البحث غير متوفر في اللقطة.

### 2) التشخيص الجذري المجمّع (Root-Cause Plan)
تتم معالجة الأسباب الجذرية وفق الترتيب التالي:

*   **عائلة معادلات الدقة وCAPS والترتيب النسبي (D-AB65FC87, D-5AE379F5):** مراجعة خوارزمية حساب الـ CP Loss في `scripts/analyze_pgn.py` لضمان توافق تصنيف النقلات (Inaccuracy vs Excellent/Best) مع معايير المرجع.
*   **عائلة تصنيف المات وانتقالات التقييم (D-E738AB13):** تصحيح منطق تحويل قيم المات (M1) إلى قيم رقمية معيارية داخل `scripts/analyze_pgn.py` لمنع التباين في التقييم (1000.0 مقابل M1).
*   **عائلة تباين تصنيف النقلة المثلى/الممتازة (D-D01AE79C):** إعادة معايرة عتبات التصنيف (Thresholds) في `scripts/analyze_pgn.py` لتقليل الفجوة بين تصنيف "Blunder" و"Best".
*   **عائلة تباين عام في التصنيف أو التحقق (D-176DA47E):** مراجعة منطق القياس (Scaling) الخاص بـ WinLoss في `scripts/analyze_pgn.py` لضمان اتساق التصنيف عند النقلات 18 و19.

## تجميع العيوب حسب عائلة السبب الجذري
- **تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع** (1): `D-D01AE79C`
- **معادلات الدقة وCAPS والترتيب النسبي** (2): `D-AB65FC87`, `D-5AE379F5`
- **تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)** (1): `D-E738AB13`
- **تباين عام في التصنيف أو التحقق** (1): `D-176DA47E`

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

### `lab/core/oracle_verifier.py` (الأسطر 56–104)
```python
56: def compute_safe_delta(
57:     before_cp: Optional[float],
58:     before_mate: Optional[int],
59:     after_cp: Optional[float],
60:     after_mate: Optional[int],
61:     mate_cap: int = DEFAULT_MATE_CAP_CP,
62:     scale: float = DEFAULT_WIN_SCALE,
63: ) -> Dict[str, Any]:
64:     """Compute strictly separated capped CP loss and Win%/EP loss (never unbounded mate jumps)."""
65:     wb = win_prob_from_score(before_cp, before_mate, scale=scale)
66:     wa = win_prob_from_score(after_cp, after_mate, scale=scale)
67:     win_loss = max(0.0, min(1.0, wb - wa))
68: 
69:     eff_before = float(mate_cap) if (before_mate is not None and before_mate > 0) else (
70:         -float(mate_cap) if (before_mate is not None and before_mate < 0) else cap_cp(before_cp, mate_cap)
71:     )
72:     eff_after = float(mate_cap) if (after_mate is not None and after_mate > 0) else (
73:         -float(mate_cap) if (after_mate is not None and after_mate < 0) else cap_cp(after_cp, mate_cap)
74:     )
75:     cp_loss = max(0.0, min(2.0 * float(mate_cap), eff_before - eff_after))
76: 
77:     mate_event: Optional[str] = None
78:     if before_mate is not None and before_mate > 0:
79:         if after_mate is not None and after_mate < 0:
80:             mate_event = "allowed_mate"
81:         elif after_mate is None:
82:             if wa <= 0.65:
83:                 mate_event = "missed_mate"
84:             elif win_loss >= 0.07 or cp_loss >= 150.0 or wa < 0.90:
85:                 mate_event = "lost_mate_to_position"
86:             else:
87:                 # Horizon-shifted forced mate in a still-crushing winning position (e.g. D-7A5D4AB2)
88:                 mate_event = "slower_mate"
89:         elif after_mate == 0:
90:             mate_event = None
91:         elif after_mate > before_mate:
92:             mate_event = "delayed_mate"
93:     elif (before_mate is None or before_mate >= 0) and after_mate is not None and after_mate < 0:
94:         mate_event = "allowed_mate"
95: 
96:     return {
97:         "winBefore": round(wb, 4),
98:         "winAfter": round(wa, 4),
99:         "winLoss": round(win_loss, 4),
100:         "cpBeforeCapped": round(eff_before, 1),
101:         "cpAfterCapped": round(eff_after, 1),
102:         "cpLossCapped": round(cp_loss, 1),
103:         "mateEvent": mate_event,
104:     }
```

## الأدلة الخام المحمية برمجياً (5)

### 1. [SIGNIFICANT] `D-D01AE79C` — `oracle_cls_gap:blunder_vs_best`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1000v1800_8fd765c215, li_8e014a8d69a7, sf_1500v1500_e21d40e6ce` (التكرار: `11`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** فشل المحلل في التعرف على النقلة الأفضل (Best) في وضعيات المات الإجباري، مما أدى لتصنيفها كخطأ فادح (Blunder) رغم تطابقها مع PV الخاص بـ Oracle.
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 95` | `Bxd5` (`blunder` مقابل `best`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_1000v1800_8fd765c215/ply 110 `Kc7` (n/a) • sf_1500v1500_e21d40e6ce/ply 84 `None` (sf_mid) • sf_500v2200_04b0bc03a4/ply 83 `Nb2` (n/a) • sf_500v2200_04b0bc03a4/ply 81 `Kf2` (n/a) • sf_500v2200_04b0bc03a4/ply 75 `f3` (n/a)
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
  "ply": 84,
  "fen": "R5k1/1ppR4/3b2p1/8/1P2Nr2/3PK3/2P5/8 b - - 2 42",
  "field": "classification",
  "actual": "blunder",
  "expected": "best",
  "gameId": "sf_1500v1500_e21d40e6ce",
  "source": "stockfish",
  "rating": 1500,
  "whiteRating": 1500,
  "blackRating": 1500,
  "timeControl": "local_engine",
  "category": "sparring_1500v1500",
  "ratingBand": "sf_mid"
}
```

### 2. [SIGNIFICANT] `D-AB65FC87` — `oracle_cls_gap:inaccuracy_vs_excellent`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** معادلات الدقة وCAPS والترتيب النسبي
- **المباريات المختلفة:** `li_43a46d0a7aa0, sf_500v2200_04b0bc03a4, sf_1500v1500_e21d40e6ce` (التكرار: `8`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1500 vs 1500` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف في عتبات التصنيف (Thresholds) بين المحلل وOracle يؤدي إلى تباين في تقييم النقلات الممتازة مقابل غير الدقيقة.
- **أول رصد (سابق):** `li_43a46d0a7aa0` | `ply 57` | `Bc2` (`inaccuracy` مقابل `excellent`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_500v2200_04b0bc03a4/ply 66 `Rxe3+` (n/a) • sf_1500v1500_e21d40e6ce/ply 80 `None` (sf_mid) • sf_500v2200_04b0bc03a4/ply 38 `Qd7` (n/a) • li_43a46d0a7aa0/ply 70 `Qb4+` (n/a) • li_43a46d0a7aa0/ply 60 `Qxe5` (n/a)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `excellent` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 80,
  "fen": "6k1/1ppR4/3b1rp1/4p1N1/1P6/3PK3/2P5/R7 b - - 1 40",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "gameId": "sf_1500v1500_e21d40e6ce",
  "source": "stockfish",
  "rating": 1500,
  "whiteRating": 1500,
  "blackRating": 1500,
  "timeControl": "local_engine",
  "category": "sparring_1500v1500",
  "ratingBand": "sf_mid"
}
```

### 3. [SIGNIFICANT] `D-E738AB13` — `ERR_MATE_EVAL_MISMATCH_001`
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

### 4. [SIGNIFICANT] `D-5AE379F5` — `oracle_eval_gap:inaccuracy_vs_best`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** معادلات الدقة وCAPS والترتيب النسبي
- **المباريات المختلفة:** `li_9d891c6aa0c2` (التكرار: `2`)
- **تفاصيل المباراة / التصنيف:** المصدر: `lichess` | التصنيف (أبيض/أسود): `3278 / 3210` | التحكم بالوقت: `bullet` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين تقييم/عمق بين المحلل والمرجع للنقلة Qe4؛ المحلل يعتمد عمقاً غير كافٍ (17) مقابل المرجع (14) مما يؤدي لتصنيف خاطئ للنقلة الأفضل.
- **أمثلة متنوعة عبر النطاقات (2):** li_9d891c6aa0c2/ply 59 `Qe4` (high) • li_9d891c6aa0c2/ply 59 `None` (high)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `best` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 59,
  "fen": "4rk2/q3p1b1/3pQpp1/3P3p/7P/8/P4PP1/4R1K1 w - - 6 30",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "gameId": "li_9d891c6aa0c2",
  "source": "lichess",
  "rating": 3244,
  "whiteRating": 3278,
  "blackRating": 3210,
  "timeControl": "bullet",
  "category": "online_real",
  "ratingBand": "high"
}
```

### 5. [SIGNIFICANT] `D-176DA47E` — `mismatch_classification_ply18_19`
- **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عام في التصنيف أو التحقق
- **المباريات المختلفة:** `li_9d891c6aa0c2` (التكرار: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `lichess` | التصنيف (أبيض/أسود): `3278 / 3210` | التحكم بالوقت: `bullet` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** عدم اتساق في حساب winLoss عند النقلات 18 و19؛ المحلل يبالغ في تقدير الخسارة المئوية مقارنة بالتقييم الفعلي للمحرك (Oracle).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `blunder` | `blunder_with_correct_winLoss_scaling` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "ply": 18,
  "fen": "r2qk2r/pppnppb1/2np2p1/3P2Bp/4P1bP/2N2N2/PPPQBPP1/R3K2R b KQkq - 0 9",
  "field": "classification",
  "actual": "blunder",
  "expected": "blunder_with_correct_winLoss_scaling",
  "gameId": "li_9d891c6aa0c2",
  "source": "lichess",
  "rating": 3244,
  "whiteRating": 3278,
  "blackRating": 3210,
  "timeControl": "bullet",
  "category": "online_real",
  "ratingBand": "high"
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
