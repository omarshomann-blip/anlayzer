# برومبت إصلاح جذري — ChessLab v8.0 (`4.md`)

- **رقم البرومبت المتسلسل:** `4` (ملف: `lab/prompts/4.md`)
- **التاريخ (UTC):** `2026-12-29T22:53:12Z`
- **سبب التصعيد:** اكتمال حملة الضغط الميداني (50 / 50 مباراة) — جاهز لإصدار الدفعة
- **Commit SHA المقفل:** `3dc4425b6e577970d1b017de90df4a9621b78bb2`
- **Analyzer SHA-256 المقفل:** `f24aba864808e4c21abb1ba1f93dfa6fb37e2a7f25452ad8e167dd82bd0af202`
- **مباريات منذ آخر برومبت:** `50` (Chess.com: `11`, Lichess: `9`, Stockfish: `12`, EdgeCase: `18`)
- **ملخص آخر مباراة مرصودة:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`

## محاسبة العيوب المفتوحة (مطابقة لـ `defects.json` و`state.json`)
- **إجمالي العيوب المفتوحة:** `16` (`blocker=1`, `significant=15`, `minor=0`)
- **المدرجة في هذا البرومبت:** `16` (`blocker=1`, `significant=15`, `minor=0`)
- **المؤجلة / المستبعدة مع السبب:** `0`

## إلزاميات الإصلاح الدائمة
1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.
2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/archive/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.
3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`scripts/analyzer_core/*` و`src/review/*` و`lab/core/*`.
4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.
5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يبدأ النظام دورة (Epoch) جديدة تلقائياً (تغيير `lab/state/*` أو `lab/archive/*` وحده لا يكفي).

## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `gemini`)

بصفتي مستشار التشخيص لمختبر ChessLab v8.0، أقدم التقرير التالي بناءً على البيانات المرفقة:

### 1) محاكمة المرجع (Oracle Trial)
تتوزع العيوب المرصودة على ثلاثة مصادر رئيسية:
*   **`scripts/analyze_pgn.py`:** هو المسؤول المباشر عن العيوب من فئة `bestMove == san penalized` (المعرفات: `D-EEF50C52`, `D-2E22DE31`, `D-F4610EBA`)، حيث يتم معاقبة النقلات التي يقر المرجع بأنها الأفضل. كما يتحمل مسؤولية عيوب `analyzer_exit_nonzero` (المعرف: `D-95282811`).
*   **`lab/core/oracle_verifier.py`:** هو المسؤول عن عيوب `oracle_cls_gap` (المعرفات: `D-05C44AE4`, `D-262C8B80`, `D-AB65FC87`, `D-4CA7EDDA`, `D-A017BFC8`, `D-99C47F8B`)، حيث تظهر فجوات في منطق تصنيف النقلات مقارنة بالخسارة الصفرية.
*   **عمق البحث (Search Depth):** هو المسبب الرئيسي لعيوب `eval_depth_gap` (المعرفات: `D-3F7153C5`, `D-5702CC51`, `D-473D3315`)، حيث يؤدي تباين عمق البحث بين المحلل والمرجع إلى تضارب في تقييم النقلات.
*   **غير متوفر في اللقطة:** المعرف `D-12177701` (تصنيف المات) لا يحدد بوضوح المسؤولية البرمجية في اللقطة الحالية.

### 2) التشخيص الجذري المجمّع (Root-Cause Plan)
تتطلب المعالجة اتباع الخطة التالية حسب عائلة السبب الجذري:

1.  **معاقبة أفضل نقلة محرك:** مراجعة منطق اختيار `bestMove` في `scripts/analyze_pgn.py` لضمان عدم تصنيف النقلات ذات الخسارة الصفرية (`0.00%`) كأخطاء.
2.  **تباين عتبات تصنيف النقلات:** إعادة معايرة منطق `oracle_cls_gap` في `lab/core/oracle_verifier.py` ليتوافق مع قيم `oracleWinLossPct` الفعلية، خاصة عند تطابق النقلة مع المرجع.
3.  **تباين عمق البحث والتقييم:** توحيد معايير عمق البحث (Search Depth) بين المحلل والمرجع لتقليل الفجوة في تقييم النقلات (`eval_depth_gap`).
4.  **تضخم الخسارة الصفرية:** فحص استقرار عملية التحليل في `scripts/analyze_pgn.py` لمعالجة أخطاء الخروج غير الصفري (`analyzer_exit_nonzero`).
5.  **تصنيف المات:** التحقق من منطق `oracle_missed_allowed_mate` في `lab/core/oracle_verifier.py` لضمان رصد حالات المات بشكل صحيح.

## بوابة المرجع أولاً (Oracle-First Gate Warnings)
- ⚠️ `D-05C44AE4`: تحذير بوابة المرجع: الطلب يصنّف النقلة `blunder/mistake` لكن الخسارة صفرية (`0.0 / 0.0`) — افحص أفق البحث و`oracle_verifier.py` أولاً.
- ⚠️ `D-EEF50C52`: تنبيه المحلل: النقلة `Bc1` مطابقة لـ `oracleBestSan=Bc1` (`oracleWinLoss=0.00%`) لكن المحلل عاقبها بتصنيف `mistake` — افحص اختيار `bestMove` وعمق البحث في `scripts/analyze_pgn.py`.
- ⚠️ `D-2E22DE31`: تنبيه المحلل: النقلة `d8=N` مطابقة لـ `oracleBestSan=d8=N` (`oracleWinLoss=0.00%`) لكن المحلل عاقبها بتصنيف `blunder` — افحص اختيار `bestMove` وعمق البحث في `scripts/analyze_pgn.py`.
- ⚠️ `D-F4610EBA`: تنبيه المحلل: النقلة `Rc5` مطابقة لـ `oracleBestSan=Rc5` (`oracleWinLoss=0.00%`) لكن المحلل عاقبها بتصنيف `inaccuracy` — افحص اختيار `bestMove` وعمق البحث في `scripts/analyze_pgn.py`.

## تجميع العيوب حسب عائلة السبب الجذري
- **تضخم الخسارة الصفرية (zero-loss vs best)** (2): `D-95282811`, `D-4CA7EDDA`
- **تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)** (4): `D-3F7153C5`, `D-5702CC51`, `D-473D3315`, `D-763A6928`
- **تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)** (5): `D-05C44AE4`, `D-262C8B80`, `D-AB65FC87`, `D-A017BFC8`, `D-99C47F8B`
- **تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)** (1): `D-12177701`
- **معاقبة أفضل نقلة محرك (bestMove == san penalized)** (3): `D-EEF50C52`, `D-2E22DE31`, `D-F4610EBA`
- **عتبات تصنيف الفرص الضائعة (miss vs inaccuracy/mistake)** (1): `D-E41A0CC4`

## مقتطفات الكود المشتبه بها تلقائياً (بأرقام الأسطر)
### `scripts/analyzer_core/classifier.py` (الأسطر 138–257)
```python
138: def classify_move_v4_with_rule(
139:     is_book: bool,
140:     legal_moves_count: int,
141:     mover_white: bool,
142:     played_uci: str,
143:     played_san: str,
144:     best_move_uci: Optional[str],
145:     win_before: float,
146:     win_loss: float,
147:     cp_loss: int,
148:     mate_event: Optional[str],
149:     pv_gap_win12: Optional[float],
150:     is_real_sacrifice: bool,
151:     played_cp_mover: Optional[int],
152:     tb_before: Optional[Dict[str, Any]] = None,
153:     tb_after: Optional[Dict[str, Any]] = None,
154:     preset_id: str = "standard",
155:     config: Optional[Dict[str, Any]] = None,
156:     prev_opp_win_loss: float = 0.0,
157:     prev_opp_cp_loss: int = 0,
158:     win_after: Optional[float] = None,
159:     prev_move_to_square: Optional[str] = None,
160:     prev_move_captured: Optional[str] = None,
161:     piece_moved: Optional[str] = None,
162:     is_capture: bool = False,
163:     played_to_square: Optional[str] = None,
164:     pv_gap_cp: Optional[int] = None,
165:     prev_opp_classification: Optional[str] = None,
166:     runner_up_san: Optional[str] = None,
167:     sac_piece_symbol: Optional[str] = None,
168:     sac_net_points: Optional[int] = None,
169:     sac_tag: Optional[str] = None,
170:     already_counted_hanging_sac: bool = False,
171:     mate_before_white: Optional[int] = None,
172:     mate_after_white: Optional[int] = None,
173:     canonical_mate_tag: Optional[str] = None,
174:     prev_move_is_capture: Optional[bool] = None,
175:     best_cp_mover: Optional[int] = None,
176: ) -> Tuple[str, str, bool, str]:
177:     """
178:     v4.4 rev 409 Flat Universal Classification Matrix returning (classification, reason_ar, forced, rule_code).
179:     Rules are uniform across every game type:
180:       - book, checkmate_terminal, forced
181:       - mate_events (allowed_mate, lost_mate_to_position, missed_mate, delayed_mate)
182:       - best_match (exact bestMove, tied mate, or Tablebase tie; eligible for brilliant/great)
183:       - exclusions: routine recaptures, blunder-punish captures (best_punish_capture), quiet king shuffles,
184:         already overwhelmingly won positions (winProb(#1)>=92% and winProb(#2)>=75%)
185:       - miss_vs_blunder (unpunished opp error prevWL>=12 or prevCP>=180 with currWL>=10, OR blown winning
186:         pos winBefore>=60 & pvGapWin12>=18 & winAfter<=52 -> blunder if catastrophic currWL>=30 & winAfter<35, else miss)
187:       - anti-inflation: NEVER blunder from cpLoss alone when winLoss < 20.0 (except allowed_mate with winBefore>=15)
188:     """
189:     cfg = config or DEFAULT_CONFIG
190:     presets = cfg.get("classificationPresets", {})
191:     p = presets.get(preset_id) or presets.get("standard") or DEFAULT_CONFIG["classificationPresets"]["standard"]
192:     cs = cfg.get("confidenceAndSharpness", {})
193:     brilliant_max_cp = int(cs.get("brilliantMaxCpLoss", 10))
194:     great_gap_win = float(p.get("greatPvGapWinPercent", cs.get("greatPvGapWinPercent", 10.0)))
195:     allowed_mate_mistake_max_win = float(p.get("allowedMateMistakeWinBeforeMax", 15.0))
196:     miss_min_wl = float(p.get("missMinWinLoss", 14.0))
197:     miss_opp_min_wl = float(p.get("missOppMistakeMinWinLoss", 12.0))
198:     miss_opp_min_cp = int(p.get("missOppMistakeMinCpLoss", 180))
199:     miss_blown_win_before = float(p.get("missBlownWinBefore", 60.0))
200:     miss_blown_pv_gap = float(p.get("missBlownPvGapWin", 18.0))
201:     miss_blown_win_after_max = float(p.get("missBlownWinAfterMax", 52.0))
202:     miss_cat_blunder_wl = float(p.get("missCatastrophicBlunderWinLoss", 30.0))
203:     miss_cat_blunder_wa = float(p.get("missCatastrophicBlunderWinAfterMax", 35.0))
204:     blunder_min_wl = float(p.get("blunderMinWinLoss", 20.0))
205:     blunder_min_cp = int(p.get("blunderMinCpLoss", 250))
206:     blunder_strict_wl = bool(p.get("blunderStrictRequiresWinLoss", True))
207: 
208:     eff_win_after = float(win_after) if win_after is not None else max(0.0, float(win_before) - float(win_loss))
209: 
210:     if is_book:
211:         return "book", "نقلة افتتاحية نظرية ضمن قاعدة الكتاب.", False, "book"
212: 
213:     # 1. Direct checkmate (#) is ALWAYS best with 0 loss
214:     if played_san.endswith("#"):
215:         return "best", "كش مات مباشر ينهي المباراة بأفضل نتيجة ممكنة.", (legal_moves_count == 1), "checkmate_terminal"
216: 
217:     # 2. Forced single legal move -> best with separate forced flag (never brilliant/great/blunder)
218:     if legal_moves_count == 1:
219:         return "best", "نقلة قانونية وحيدة إجبارية (Forced).", True, "forced"
220: 
221:     norm_played_uci = str(played_uci or "").strip().lower()
222:     norm_best_uci = str(best_move_uci or "").strip().lower()
223:     is_exact_best = bool(norm_best_uci and norm_played_uci and norm_played_uci == norm_best_uci)
224: 
225:     # 3. Allowed forced mate from a non-mated position (NEVER fires when playedMove == bestMove)
226:     # Defect (b) fix: short forced mate (<= allowedMateShortThreshold, default 6) is ALWAYS blunder even at low win_before.
227:     allowed_mate_short = int(p.get("allowedMateShortThreshold", 6))
228:     if (not is_exact_best) and mate_event == "allowed_mate":
229:         short_mate_allowed = (
230:             mate_after_white is not None
231:             and 0 < abs(int(mate_after_white)) <= allowed_mate_short
232:         )
233:         if short_mate_allowed:
234:             return "blunder", f"خطأ فادح: سمحت النقلة بمات إجباري قريب للخصم (M{abs(int(mate_after_white))}).", False, "mate_events"
235:         if win_before < allowed_mate_mistake_max_win:
236:             return "mistake", "الوضعية كانت خاسرة لكن النقلة سمحت بمات إجباري للخصم.", False, "mate_events"
237:         return "blunder", "خطأ فادح: سمحت النقلة بكش مات إجباري للخصم.", False, "mate_events"
238: 
239:     # 4. Lost mate to numeric winning position -> ALWAYS miss + CAPS penalty
240:     if (not is_exact_best) and mate_event == "lost_mate_to_position":
241:         return "miss", "فرصة ضائعة: أضعت ماتاً إجبارياً وتراجعت لأفضلية رقمية.", False, "mate_events"
242: 
243:     # 5. Missed mate entirely -> blunder (v4.3 flat rule)
244:     if (not is_exact_best) and mate_event == "missed_mate":
245:         return "blunder", "خطأ فادح: فُقِدَ مات إجباري كان متاحاً.", False, "mate_events"
246: 
247:     # 6. Delayed mate -> ALWAYS inaccuracy
248:     if (not is_exact_best) and mate_event == "delayed_mate":
249:         return "inaccuracy", "إطالة غير ضرورية لمسافة كش مات الإجباري.", False, "mate_events"
250: 
251:     # 6b. Slower mate conversion (1..delayed_min_delta-1 moves slower) -> NEVER "best" when a strictly shorter mate exists
252:     if (not is_exact_best) and mate_event == "slower_mate":
253:         s_tag = canonical_mate_tag if (isinstance(canonical_mate_tag, str) and canonical_mate_tag.startswith("slower_mate")) else "slower_mate"
254:         return "excellent", "نقلة تحافظ على كش مات إجباري بمسافة أبطأ من المسار الأقصر.", False, s_tag
255: 
256:     # 7. Exact best-move / zero-loss eval tie / mate / tablebase tie check
257:     is_zero_loss_tie = bool(int(cp_loss) == 0 and float(win_loss) == 0.0)
```

### `src/review/classifier.ts` (الأسطر 228–347)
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
247:     opponentPrevWinLoss,
248:     thresholds,
249:   } = input;
250: 
251:   const cpLoss = Math.max(0, input.cpLoss ?? 0);
252:   const matBefore = computeMaterialBalance(fenBefore);
253:   const matAfter = computeMaterialBalance(fenAfter);
254:   const materialDeltaAfter = mover === 'w' ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;
255: 
256:   const buildExplanation = (cls: MoveClassification, reason: string): string => {
257:     const scoreBeforeStr = formatScoreShortAr(evalBefore.cpWhite, evalBefore.mateWhite);
258:     const scoreAfterStr = formatScoreShortAr(evalAfter.cpWhite, evalAfter.mateWhite);
259:     const pv1Str = evalBefore.pvSan.slice(0, 4).join(' ');
260:     const pv2Str = evalBefore.pv2San.slice(0, 4).join(' ');
261:     const pv3Str = evalBefore.pv3San.slice(0, 4).join(' ');
262:     const matNote =
263:       materialDeltaAfter !== 0
264:         ? ` (تغير المادة الفوري: ${materialDeltaAfter > 0 ? '+' : ''}${materialDeltaAfter})`
265:         : '';
266: 
267:     if (cls === 'book') {
268:       return `نقلة كتابية (${playedSan}) ضمن «${openingNameAr ?? 'الخط النظري'}»؛ التقييم ${scoreAfterStr}${matNote}.`;
269:     }
270:     const bestAlt =
271:       evalBefore.bestMoveSan && evalBefore.bestMoveSan !== playedSan
272:         ? ` أفضل خط من المحرك كان ${evalBefore.bestMoveSan}${pv1Str ? ` (${pv1Str})` : ''}`
273:         : pv1Str
274:           ? ` التفريع المقترح: ${pv1Str}`
275:           : '';
276:     const pv2Compare =
277:       pv2Str && evalBefore.secondBestScoreCpWhite !== null
278:         ? ` مقارنة بالبديل الثاني (${pv2Str} عند ${formatScoreShortAr(evalBefore.secondBestScoreCpWhite, null)})`
279:         : '';
280:     const pv3Note =
281:       pv3Str && evalBefore.thirdBestScoreCpWhite !== null
282:         ? ` والبديل الثالث (${pv3Str} عند ${formatScoreShortAr(evalBefore.thirdBestScoreCpWhite, null)})`
283:         : '';
284:     const cpNote = cpLoss > 0 ? ` و${Math.round(cpLoss)} سنتي بون` : '';
285: 
286:     return `${reason} الانتقال من ${scoreBeforeStr} إلى ${scoreAfterStr} بخسارة ${winLoss.toFixed(1)}%${cpNote}${matNote}.${bestAlt}${pv2Compare}${pv3Note}.`;
287:   };
288: 
289:   // 1. Book move
290:   if (isBook) {
291:     const reason = 'مطابقة لقاموس الافتتاحيات المحلي قبل الخروج من الكتاب.';
292:     return {
293:       classification: 'book',
294:       forced: false,
295:       reasonAr: reason,
296:       materialDeltaAfter,
297:       explanationAr: buildExplanation('book', reason),
298:     };
299:   }
300: 
301:   // 1b. Direct Checkmate (#): ALWAYS 'best' with cpLoss=0 and winLoss=0 (never miss/blunder)
302:   let deliveredCheckmate =
303:     (evalAfter.isTerminal && (evalAfter.terminalType === 'checkmate' || evalAfter.terminalReason === 'checkmate')) ||
304:     playedSan.endsWith('#');
305:   if (!deliveredCheckmate) {
306:     try {
307:       deliveredCheckmate = new Chess(fenAfter).isCheckmate();
308:     } catch {
309:       // ignore invalid fen
310:     }
311:   }
312:   if (deliveredCheckmate) {
313:     const reason = 'نقلة كش مات حاسمة (#) تُنهي المباراة لصالح اللاعب مباشرة.';
314:     return {
315:       classification: 'best',
316:       forced: legalMovesCount === 1,
317:       reasonAr: reason,
318:       materialDeltaAfter,
319:       explanationAr: `نقلة كش مات حاسمة (${playedSan}) تُصنّف الأفضل فوراً (cpLoss=0, winLoss=0).`,
320:     };
321:   }
322: 
323:   // 2. Forced move check (only 1 legal move)
324:   const forced = legalMovesCount === 1;
325:   if (forced) {
326:     const reason = 'نقلة وحيدة إجبارية (legalMoves = 1) تُصنّف الأفضل ولا تُرقّى لمدهشة أو رائعة.';
327:     return {
328:       classification: 'best',
329:       forced: true,
330:       reasonAr: reason,
331:       materialDeltaAfter,
332:       explanationAr: buildExplanation('best', reason),
333:     };
334:   }
335: 
336:   const depthBefore = evalBefore.depth ?? 0;
337:   const isTopEngineMove = evalBefore.bestMoveUci !== null && evalBefore.bestMoveUci === playedUci;
338:   const sign = mover === 'w' ? 1 : -1;
339:   const mateBeforeMover = evalBefore.mateWhite !== null ? evalBefore.mateWhite * sign : null;
340:   const mateAfterMover = evalAfter.mateWhite !== null ? evalAfter.mateWhite * sign : null;
341: 
342:   const hadForcedMate = mateBeforeMover !== null && mateBeforeMover > 0;
343:   const stillHasForcedMate = mateAfterMover !== null && mateAfterMover > 0;
344:   const allowedMateAgainst =
345:     input.mateEvent === 'allowed_mate' ||
346:     ((mateBeforeMover === null || mateBeforeMover >= 0) && mateAfterMover !== null && mateAfterMover < 0);
347: 
```

### `lab/core/oracle_verifier.py` (الأسطر 582–701)
```python
582: def compare_analyzer_with_oracle(
583:     analyzer_moves: Sequence[Dict[str, Any]],
584:     oracle_moves: Sequence[Dict[str, Any]],
585:     game_id: str,
586:     game_meta: Optional[Dict[str, Any]] = None,
587:     inconclusive_out: Optional[List[Dict[str, Any]]] = None,
588: ) -> List[Dict[str, Any]]:
589:     """Compare real analyzer move classifications/best moves against deterministic Oracle."""
590:     defects: List[Dict[str, Any]] = []
591:     oracle_by_ply = {int(m["ply"]): m for m in oracle_moves if m.get("ply") is not None}
592:     meta_fields = _extract_meta_fields(game_meta)
593: 
594:     for mv in analyzer_moves:
595:         ply = mv.get("ply")
596:         if ply is None or int(ply) not in oracle_by_ply:
597:             continue
598:         om = oracle_by_ply[int(ply)]
599:         a_cls = str(mv.get("classification") or "")
600:         o_cls = str(om.get("classification") or "")
601:         san = str(om.get("san") or mv.get("san") or "").strip()
602:         best_san = str(om.get("bestSan") or "").strip()
603:         a_best_san = mv.get("bestMoveSan")
604:         a_wl = _to_float_or_none(mv.get("winLoss"))
605:         o_wl = _to_float_or_none(om.get("winLoss"))
606:         a_cp = _to_float_or_none(mv.get("cpLoss"))
607:         o_cp = _to_float_or_none(om.get("cpLossCapped"))
608:         a_wl_pct = a_wl if a_wl is not None else 0.0
609:         o_wl_pct = (o_wl * 100.0) if (o_wl is not None and o_wl <= 1.0) else (o_wl if o_wl is not None else 0.0)
610: 
611:         # D-262C8B80 fix: strictly align evalBefore/evalAfter sign perspective to White-POV
612:         # matching scripts/analyze_pgn.py (`evalPerspective: "white"`). Never mix bestCpMover/playedCpMover.
613:         a_eval_before = _first_present(mv, "cpBeforeWhite", "evalBefore", "bestScoreCpWhite")
614:         a_eval_after = _first_present(mv, "cpAfterWhite", "evalAfter", "playedMoveScoreCpWhite")
615:         a_depth = _first_present(mv, "depth", "depthBefore", "pass2Depth", "pass1Depth")
616:         a_depth_after = _first_present(mv, "depthAfter")
617:         a_mate_in = _first_present(mv, "mateMoves", "mateIn", "mateBeforeWhite")
618:         o_eval_before = _first_present(om, "evalBeforeWhite", "evalBefore", "cpBeforeCapped")
619:         o_eval_after = _first_present(om, "evalAfterWhite", "evalAfter", "cpAfterCapped")
620:         o_depth = _first_present(om, "depth")
621:         o_mate_in = _first_present(om, "mateIn")
622: 
623:         # Never record classification_mismatch or tactical_mate_error when oracleDepth < analyzerDepth
624:         # or oracle node budget < analyzer node budget. Tag outside defects as `inconclusive_depth`.
625:         a_depth_num = _to_float_or_none(a_depth)
626:         o_depth_num = _to_float_or_none(o_depth)
627:         a_nodes_num = _to_float_or_none(_first_present(mv, "nodes", "pass2Nodes", "pass1Nodes"))
628:         o_nodes_num = _to_float_or_none(_first_present(om, "nodes", "nodeBudget"))
629:         if (a_depth_num is not None and o_depth_num is not None and int(o_depth_num) < int(a_depth_num)) or (
630:             a_nodes_num is not None and o_nodes_num is not None and float(o_nodes_num) < float(a_nodes_num)
631:         ):
632:             if inconclusive_out is not None:
633:                 inconclusive_out.append({
634:                     "gameId": game_id,
635:                     "ply": int(ply),
636:                     "san": san or om.get("san"),
637:                     "status": "inconclusive_depth",
638:                     "analyzerDepth": a_depth_num,
639:                     "oracleDepth": o_depth_num,
640:                     "analyzerNodes": a_nodes_num,
641:                     "oracleNodes": o_nodes_num,
642:                 })
643:             continue
644: 
645:         if _is_severity_gap(a_cls, o_cls) and not om.get("horizonProtected"):
646:             sev = "significant"
647:             # Separate fingerprints so fundamentally different root causes never collide
648:             if san and best_san and san == best_san and o_cls in ("best", "excellent", "brilliant", "great"):
649:                 fp = f"oracle_best_move_penalized:{a_cls}_vs_{o_cls}"
650:                 divergence_type = "best_move_penalized"
651:                 hyp = (
652:                     f"النقلة {san} عند ply {ply} مطابقة لأفضل نقلة محرك (oracleBestSan={best_san}، "
653:                     f"oracleWinLoss={round(o_wl_pct, 2)}%) لكن المحلل أعطاها {a_cls} "
654:                     f"({round(a_wl_pct, 2)}% / {a_cp if a_cp is not None else 'n/a'}cp، bestMoveSan={a_best_san or 'n/a'})."
655:                 )
656:             elif san and best_san and san == best_san and o_cls in ("blunder", "mistake", "inaccuracy"):
657:                 fp = f"oracle_best_move_flagged:{a_cls}_vs_{o_cls}"
658:                 divergence_type = "oracle_best_move_flagged"
659:                 hyp = (
660:                     f"النقلة {san} عند ply {ply} مطابقة لـ oracleBestSan={best_san} لكن المرجع أعطاها {o_cls} "
661:                     f"مقابل {a_cls} من المحلل — راجع أولوية is_best في oracle_verifier.py أولاً."
662:                 )
663:             elif abs(a_wl_pct - o_wl_pct) >= 7.0 or (a_cp is not None and o_cp is not None and abs(a_cp - o_cp) >= 90.0):
664:                 fp = f"oracle_eval_gap:{a_cls}_vs_{o_cls}"
665:                 divergence_type = "eval_depth_gap"
666:                 hyp = (
667:                     f"تباين تقييم/عمق بين المحلل والمرجع للنقلة {san} عند ply {ply}: "
668:                     f"المحلل ({a_cls}, {round(a_wl_pct, 2)}% / {a_cp if a_cp is not None else 'n/a'}cp, depth={a_depth}) "
669:                     f"مقابل المرجع ({o_cls}, {round(o_wl_pct, 2)}% / {o_cp if o_cp is not None else 'n/a'}cp, "
670:                     f"depth={o_depth}, أفضل نقلة: {best_san})."
671:                 )
672:             else:
673:                 fp = f"oracle_cls_gap:{a_cls}_vs_{o_cls}"
674:                 divergence_type = "classification_threshold_gap"
675:                 hyp = (
676:                     f"اختلاف تصنيف النقلة {san} عند ply {ply}: المحلل أعطى {a_cls} "
677:                     f"بينما Oracle العميق أعطى {o_cls} (أفضل نقلة: {best_san})."
678:                 )
679: 
680:             evidence: Dict[str, Any] = {
681:                 "gameId": game_id,
682:                 **meta_fields,
683:                 "ply": int(ply),
684:                 "fen": om.get("fenBefore"),
685:                 "san": san or om.get("san"),
686:                 "field": "classification",
687:                 "actual": a_cls,
688:                 "expected": o_cls,
689:                 "divergenceType": divergence_type,
690:                 "evalPerspective": "white",
691:                 "oracleWinLoss": om.get("winLoss"),
692:                 "oracleCpLossCapped": om.get("cpLossCapped"),
693:                 "oracleEvalBefore": o_eval_before,
694:                 "oracleEvalAfter": o_eval_after,
695:                 "oracleDepth": o_depth,
696:                 "oracleMateEvent": om.get("mateEvent"),
697:                 "oracleMateIn": o_mate_in,
698:                 "oracleHorizonProtected": bool(om.get("horizonProtected")),
699:                 "oracleBestSan": om.get("bestSan"),
700:                 "oraclePv": om.get("pvSan", [])[:5],
701:                 "analyzerEvalBefore": a_eval_before,
```

### `lab/core/oracle_verifier.py` (الأسطر 645–681)
```python
582: def compare_analyzer_with_oracle(
... (الفرع الحاكم داخل `compare_analyzer_with_oracle` أسطر 645–681) ...
645:         if _is_severity_gap(a_cls, o_cls) and not om.get("horizonProtected"):
646:             sev = "significant"
647:             # Separate fingerprints so fundamentally different root causes never collide
648:             if san and best_san and san == best_san and o_cls in ("best", "excellent", "brilliant", "great"):
649:                 fp = f"oracle_best_move_penalized:{a_cls}_vs_{o_cls}"
650:                 divergence_type = "best_move_penalized"
651:                 hyp = (
652:                     f"النقلة {san} عند ply {ply} مطابقة لأفضل نقلة محرك (oracleBestSan={best_san}، "
653:                     f"oracleWinLoss={round(o_wl_pct, 2)}%) لكن المحلل أعطاها {a_cls} "
654:                     f"({round(a_wl_pct, 2)}% / {a_cp if a_cp is not None else 'n/a'}cp، bestMoveSan={a_best_san or 'n/a'})."
655:                 )
656:             elif san and best_san and san == best_san and o_cls in ("blunder", "mistake", "inaccuracy"):
657:                 fp = f"oracle_best_move_flagged:{a_cls}_vs_{o_cls}"
658:                 divergence_type = "oracle_best_move_flagged"
659:                 hyp = (
660:                     f"النقلة {san} عند ply {ply} مطابقة لـ oracleBestSan={best_san} لكن المرجع أعطاها {o_cls} "
661:                     f"مقابل {a_cls} من المحلل — راجع أولوية is_best في oracle_verifier.py أولاً."
662:                 )
663:             elif abs(a_wl_pct - o_wl_pct) >= 7.0 or (a_cp is not None and o_cp is not None and abs(a_cp - o_cp) >= 90.0):
664:                 fp = f"oracle_eval_gap:{a_cls}_vs_{o_cls}"
665:                 divergence_type = "eval_depth_gap"
666:                 hyp = (
667:                     f"تباين تقييم/عمق بين المحلل والمرجع للنقلة {san} عند ply {ply}: "
668:                     f"المحلل ({a_cls}, {round(a_wl_pct, 2)}% / {a_cp if a_cp is not None else 'n/a'}cp, depth={a_depth}) "
669:                     f"مقابل المرجع ({o_cls}, {round(o_wl_pct, 2)}% / {o_cp if o_cp is not None else 'n/a'}cp, "
670:                     f"depth={o_depth}, أفضل نقلة: {best_san})."
671:                 )
672:             else:
673:                 fp = f"oracle_cls_gap:{a_cls}_vs_{o_cls}"
674:                 divergence_type = "classification_threshold_gap"
675:                 hyp = (
676:                     f"اختلاف تصنيف النقلة {san} عند ply {ply}: المحلل أعطى {a_cls} "
677:                     f"بينما Oracle العميق أعطى {o_cls} (أفضل نقلة: {best_san})."
678:                 )
679: 
680:             evidence: Dict[str, Any] = {
681:                 "gameId": game_id,
```

## الأدلة الخام المحمية برمجياً (16)

### 1. [BLOCKER] `D-95282811` — `analyzer_exit_nonzero:1` — **⚠️ `legacy_incomplete` (non_canonical_expected)**
- **الحالة:** `open` | **التصنيف:** `analyzer_crash` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `cc_190176720996` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `1406 / 2759` | التحكم بالوقت: `rapid` | النطاق: `advanced`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** انهار المحلل أثناء معالجة المباراة وأعاد رمز خروج غير صفري.
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `1` | `0` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=غير متوفر في اللقطة` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=غير متوفر في اللقطة` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_190176720996",
  "field": "returncode",
  "actual": 1,
  "expected": 0,
  "error": "k/anlayzer/anlayzer/scripts/analyze_pgn.py\", line 187, in <module>\n    main()\n  File \"/home/runner/work/anlayzer/anlayzer/scripts/analyze_pgn.py\", line 165, in main\n    result = run_analysis(\n             ^^^^^^^^^^^^^\n  File \"/home/runner/work/anlayzer/anlayzer/scripts/analyzer_core/reporting.py\", line 1496, in run_analysis\n    raise ValueError(\"PGN has zero moves\")\nValueError: PGN has zero moves",
  "source": "chesscom",
  "rating": 2082,
  "whiteRating": 1406,
  "blackRating": 2759,
  "timeControl": "rapid",
  "category": "online_real",
  "ratingBand": "advanced"
}
```

### 2. [SIGNIFICANT] `D-3F7153C5` — `oracle_eval_gap:inaccuracy_vs_excellent`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)
- **المباريات المختلفة:** `li_bccbd04a44f2` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `lichess` | التصنيف (أبيض/أسود): `2902 / 3213` | التحكم بالوقت: `bullet` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين تقييم/عمق بين المحلل والمرجع للنقلة Rd1 عند ply 51: المحلل (inaccuracy, 4.87% / 114.0cp, depth=18) مقابل المرجع (excellent, 0.24% / 5.0cp, depth=19, أفضل نقلة: Rc1).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `excellent` |
| التقييم قبل/بعد | `-451` / `-571` | `-459.0` / `-464.0` |
| winLoss (%) | `4.87%` | `0.24%` |
| cpLossCapped | `114` | `5.0` |
| العمق / المات | `depth=18` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=19` / `oracleBestSan=Rc1` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Rc1, Rc5, Nc3, Rc6, Nd1` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "li_bccbd04a44f2",
  "source": "lichess",
  "rating": 3057,
  "whiteRating": 2902,
  "blackRating": 3213,
  "timeControl": "bullet",
  "category": "online_real",
  "ratingBand": "high",
  "ply": 51,
  "fen": "1k6/1p3p2/8/1N2r2p/P1p3p1/4P1K1/1r3PP1/7R w - - 0 26",
  "san": "Rd1",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "divergenceType": "eval_depth_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0024,
  "oracleCpLossCapped": 5.0,
  "oracleEvalBefore": -459.0,
  "oracleEvalAfter": -464.0,
  "oracleDepth": 19,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rc1",
  "oraclePv": [
    "Rc1",
    "Rc5",
    "Nc3",
    "Rc6",
    "Nd1"
  ],
  "analyzerEvalBefore": -451,
  "analyzerEvalAfter": -571,
  "analyzerDepth": 18,
  "analyzerDepthAfter": 18,
  "analyzerBestSan": "Rc1",
  "analyzerWinLoss": 4.87,
  "analyzerCpLoss": 114,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "inaccuracy_winloss",
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 4.9% (114cp)."
}
```

### 3. [SIGNIFICANT] `D-05C44AE4` — `oracle_cls_gap:best_vs_blunder`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `cc_191056036752, sf_2200v600_3363a94257, sf_1100v1100_3763ba043f, sf_1900v1900_bf44e38454, sf_1900v1900_7ce428e24c` (التكرار: `12` | على `analyzerHash` الحالي: `5`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Kg1 عند ply 133: المحلل أعطى best بينما Oracle العميق أعطى blunder (أفضل نقلة: b4).
- **أول رصد (سابق):** `cc_191056036752` | `ply 88` | `Kb4` (`best` مقابل `blunder`)
- **أمثلة متنوعة عبر النطاقات (5):** sf_2200v600_3363a94257/ply 76 `a5` (sf_unequal) • cc_191056036752/ply 88 `Kb4` (advanced) • sf_1900v1900_7ce428e24c/ply 133 `Kg1` (sf_mid) • sf_2200v600_3363a94257/ply 70 `Rf8` (sf_unequal) • sf_2200v600_3363a94257/ply 78 `b5` (sf_unequal)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `best` | `blunder` |
| التقييم قبل/بعد | `-9999` / `-9999` | `-1000.0` / `-1000.0` |
| winLoss (%) | `0.00%` | `0.00%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=3` / `mateEvent=غير متوفر في اللقطة` / `mateIn=1` | `depth=20` / `oracleBestSan=b4` / `oracleMateIn=-1` / `oraclePv=b4, Rc1#` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1900v1900_7ce428e24c",
  "source": "stockfish",
  "rating": 1900,
  "whiteRating": 1900,
  "blackRating": 1900,
  "timeControl": "local_engine",
  "category": "sparring_1900v1900",
  "ratingBand": "sf_mid",
  "ply": 133,
  "fen": "8/8/7k/1pr5/8/1P6/1r6/7K w - - 6 67",
  "san": "Kg1",
  "field": "classification",
  "actual": "best",
  "expected": "blunder",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": "allowed_mate",
  "oracleMateIn": -1,
  "oracleHorizonProtected": false,
  "oracleBestSan": "b4",
  "oraclePv": [
    "b4",
    "Rc1#"
  ],
  "analyzerEvalBefore": -9999,
  "analyzerEvalAfter": -9999,
  "analyzerDepth": 3,
  "analyzerDepthAfter": 2,
  "analyzerBestSan": "b4",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": null,
  "analyzerMateIn": 1,
  "ruleCode": "best_equal_eval",
  "analyzerReasonAr": "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w)."
}
```

### 4. [SIGNIFICANT] `D-12177701` — `oracle_missed_allowed_mate`
- **الحالة:** `open` | **التصنيف:** `tactical_mate_error` | **عائلة السبب:** تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)
- **المباريات المختلفة:** `cc_191056036752, sf_500v2200_85f55e6960, sf_2200v600_3363a94257, sf_1100v1100_3763ba043f, sf_1900v1900_bf44e38454, sf_1900v1900_7ce428e24c` (التكرار: `14` | على `analyzerHash` الحالي: `6`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py`
- **الفرضية الجذرية:** المحلل لم يرصد السماح بكش مات قسري للنقلة Kg1 عند ply 133 رصده Oracle العميق.
- **أول رصد (سابق):** `cc_191056036752` | `ply 88` | `Kb4` (`None` مقابل `allowed_mate`)
- **أمثلة متنوعة عبر النطاقات (5):** cc_191056036752/ply 88 `Kb4` (advanced) • sf_500v2200_85f55e6960/ply 53 `Rd1` (sf_unequal) • sf_1900v1900_7ce428e24c/ply 133 `Kg1` (sf_mid) • sf_2200v600_3363a94257/ply 70 `Rf8` (sf_unequal) • cc_191056036752/ply 90 `Kc4` (advanced)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `غير متوفر في اللقطة` | `allowed_mate` |
| التقييم قبل/بعد | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` | `غير متوفر في اللقطة` / `غير متوفر في اللقطة` |
| winLoss (%) | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| cpLossCapped | `غير متوفر في اللقطة` | `غير متوفر في اللقطة` |
| العمق / المات | `depth=3` / `mateEvent=غير متوفر في اللقطة` / `mateIn=1` | `depth=20` / `oracleBestSan=غير متوفر في اللقطة` / `oracleMateIn=-1` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1900v1900_7ce428e24c",
  "source": "stockfish",
  "rating": 1900,
  "whiteRating": 1900,
  "blackRating": 1900,
  "timeControl": "local_engine",
  "category": "sparring_1900v1900",
  "ratingBand": "sf_mid",
  "ply": 133,
  "fen": "8/8/7k/1pr5/8/1P6/1r6/7K w - - 6 67",
  "san": "Kg1",
  "field": "mateEvent",
  "actual": null,
  "expected": "allowed_mate",
  "oracleDepth": 20,
  "oracleMateIn": -1,
  "analyzerDepth": 3,
  "analyzerMateIn": 1,
  "ruleCode": "best_equal_eval",
  "analyzerReasonAr": "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w)."
}
```

### 5. [SIGNIFICANT] `D-262C8B80` — `oracle_cls_gap:excellent_vs_inaccuracy`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `li_a1158413051e, cc_1031874642, sf_1900v1900_bf44e38454, sf_1900v1900_7ce428e24c` (التكرار: `4` | على `analyzerHash` الحالي: `4`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Rfh5 عند ply 116: المحلل أعطى excellent بينما Oracle العميق أعطى inaccuracy (أفضل نقلة: Rhh5).
- **أول رصد (سابق):** `li_a1158413051e` | `ply 12` | `Bh5` (`excellent` مقابل `inaccuracy`)
- **أمثلة متنوعة عبر النطاقات (4):** sf_1900v1900_bf44e38454/ply 92 `Qh4` (sf_mid) • li_a1158413051e/ply 12 `Bh5` (intermediate) • cc_1031874642/ply 2 `g6` (advanced) • sf_1900v1900_7ce428e24c/ply 116 `Rfh5` (sf_mid)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `inaccuracy` |
| التقييم قبل/بعد | `-168` / `-130` | `-181.0` / `-122.0` |
| winLoss (%) | `3.16%` | `5.03%` |
| cpLossCapped | `37` | `59.0` |
| العمق / المات | `depth=16` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=18` / `oracleBestSan=Rhh5` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Rhh5, Rb8, Rhg5+, Kh3, Rg1` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1900v1900_7ce428e24c",
  "source": "stockfish",
  "rating": 1900,
  "whiteRating": 1900,
  "blackRating": 1900,
  "timeControl": "local_engine",
  "category": "sparring_1900v1900",
  "ratingBand": "sf_mid",
  "ply": 116,
  "fen": "8/7k/1R4p1/1p3r2/8/1P5r/1R4K1/8 b - - 1 58",
  "san": "Rfh5",
  "field": "classification",
  "actual": "excellent",
  "expected": "inaccuracy",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0503,
  "oracleCpLossCapped": 59.0,
  "oracleEvalBefore": -181.0,
  "oracleEvalAfter": -122.0,
  "oracleDepth": 18,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rhh5",
  "oraclePv": [
    "Rhh5",
    "Rb8",
    "Rhg5+",
    "Kh3",
    "Rg1"
  ],
  "analyzerEvalBefore": -168,
  "analyzerEvalAfter": -130,
  "analyzerDepth": 16,
  "analyzerDepthAfter": 15,
  "analyzerBestSan": "Rhh5",
  "analyzerWinLoss": 3.16,
  "analyzerCpLoss": 37,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "excellent_winloss",
  "analyzerReasonAr": "نقلة ممتازة قريبة من الأدق بفارق 37cp (3.2%)."
}
```

### 6. [SIGNIFICANT] `D-EEF50C52` — `oracle_best_move_penalized:mistake_vs_best`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** معاقبة أفضل نقلة محرك (bestMove == san penalized)
- **المباريات المختلفة:** `sf_1900v1900_6aac744df2` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** النقلة Bc1 عند ply 91 مطابقة لأفضل نقلة محرك (oracleBestSan=Bc1، oracleWinLoss=0.0%) لكن المحلل أعطاها mistake (4.26% / 155.0cp، bestMoveSan=Ka2).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `best` |
| التقييم قبل/بعد | `-845` / `-9987` | `-1000.0` / `-1000.0` |
| winLoss (%) | `4.26%` | `0.00%` |
| cpLossCapped | `155` | `0.0` |
| العمق / المات | `depth=16` / `mateEvent=allowed_mate` / `mateIn=13` | `depth=20` / `oracleBestSan=Bc1` / `oracleMateIn=-10` / `oraclePv=Bc1, d3, Qb2, d2, Qxd2` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1900v1900_6aac744df2",
  "source": "stockfish",
  "rating": 1900,
  "whiteRating": 1900,
  "blackRating": 1900,
  "timeControl": "local_engine",
  "category": "sparring_1900v1900",
  "ratingBand": "sf_mid",
  "ply": 91,
  "fen": "5r1k/pQ4p1/5p1p/P1b5/3p1P2/6P1/1B5P/1K1q4 w - - 16 46",
  "san": "Bc1",
  "field": "classification",
  "actual": "mistake",
  "expected": "best",
  "divergenceType": "best_move_penalized",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1000.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": -10,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Bc1",
  "oraclePv": [
    "Bc1",
    "d3",
    "Qb2",
    "d2",
    "Qxd2"
  ],
  "analyzerEvalBefore": -845,
  "analyzerEvalAfter": -9987,
  "analyzerDepth": 16,
  "analyzerDepthAfter": 20,
  "analyzerBestSan": "Ka2",
  "analyzerWinLoss": 4.26,
  "analyzerCpLoss": 155,
  "analyzerMateEvent": "allowed_mate",
  "analyzerMateIn": 13,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "الوضعية كانت خاسرة لكن النقلة سمحت بمات إجباري للخصم."
}
```

### 7. [SIGNIFICANT] `D-AB65FC87` — `oracle_cls_gap:inaccuracy_vs_excellent`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `cc_187607295311, li_f17814549f63, sf_700v700_a7c5ca18b9, cc_190498183238, sf_1900v1900_bf44e38454, li_e910be10351a` (التكرار: `7` | على `analyzerHash` الحالي: `6`)
- **تفاصيل المباراة / التصنيف:** المصدر: `lichess` | التصنيف (أبيض/أسود): `3203 / 3092` | التحكم بالوقت: `bullet` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة b6 عند ply 58: المحلل أعطى inaccuracy بينما Oracle العميق أعطى excellent (أفضل نقلة: Qe7).
- **أول رصد (سابق):** `cc_187607295311` | `ply 76` | `Kh6` (`inaccuracy` مقابل `excellent`)
- **أمثلة متنوعة عبر النطاقات (5):** cc_190498183238/ply 37 `Bg5` (high) • li_f17814549f63/ply 64 `Qf5` (advanced) • sf_700v700_a7c5ca18b9/ply 6 `Be7` (sf_mid) • li_e910be10351a/ply 58 `b6` (high) • cc_187607295311/ply 76 `Kh6` (high)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `excellent` |
| التقييم قبل/بعد | `32` / `90` | `48.0` / `81.0` |
| winLoss (%) | `5.98%` | `2.99%` |
| cpLossCapped | `66` | `33.0` |
| العمق / المات | `depth=15` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=18` / `oracleBestSan=Qe7` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Qe7, a3, a5, Rb1, Qh4` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "li_e910be10351a",
  "source": "lichess",
  "rating": 3147,
  "whiteRating": 3203,
  "blackRating": 3092,
  "timeControl": "bullet",
  "category": "online_real",
  "ratingBand": "high",
  "ply": 58,
  "fen": "3rrk2/1p3qp1/p1n1p2p/4Pp2/2Pp1P2/3B2RP/PP1Q2P1/4R1K1 b - - 0 29",
  "san": "b6",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "excellent",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0299,
  "oracleCpLossCapped": 33.0,
  "oracleEvalBefore": 48.0,
  "oracleEvalAfter": 81.0,
  "oracleDepth": 18,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qe7",
  "oraclePv": [
    "Qe7",
    "a3",
    "a5",
    "Rb1",
    "Qh4"
  ],
  "analyzerEvalBefore": 32,
  "analyzerEvalAfter": 90,
  "analyzerDepth": 15,
  "analyzerDepthAfter": 16,
  "analyzerBestSan": "Qe7",
  "analyzerWinLoss": 5.98,
  "analyzerCpLoss": 66,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "inaccuracy_winloss",
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 6.0% (66cp)."
}
```

### 8. [SIGNIFICANT] `D-4CA7EDDA` — `oracle_cls_gap:inaccuracy_vs_best`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تضخم الخسارة الصفرية (zero-loss vs best)
- **المباريات المختلفة:** `cc_184745823232` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `1595 / 1549` | التحكم بالوقت: `blitz` | النطاق: `intermediate`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة dxc4 عند ply 60: المحلل أعطى inaccuracy بينما Oracle العميق أعطى best (أفضل نقلة: Rf3).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `best` |
| التقييم قبل/بعد | `-200` / `-160` | `-197.0` / `-212.0` |
| winLoss (%) | `5.53%` | `0.00%` |
| cpLossCapped | `66` | `0.0` |
| العمق / المات | `depth=16` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=18` / `oracleBestSan=Rf3` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Rf3, Qc1, Qxg3+, Kh1, dxc4` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_184745823232",
  "source": "chesscom",
  "rating": 1572,
  "whiteRating": 1595,
  "blackRating": 1549,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "intermediate",
  "ply": 60,
  "fen": "5r1k/p7/1pp3p1/3p3p/2PPp3/1P1bN1PP/P4qPK/3QR3 b - - 0 30",
  "san": "dxc4",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -197.0,
  "oracleEvalAfter": -212.0,
  "oracleDepth": 18,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rf3",
  "oraclePv": [
    "Rf3",
    "Qc1",
    "Qxg3+",
    "Kh1",
    "dxc4"
  ],
  "analyzerEvalBefore": -200,
  "analyzerEvalAfter": -160,
  "analyzerDepth": 16,
  "analyzerDepthAfter": 16,
  "analyzerBestSan": "Rf3",
  "analyzerWinLoss": 5.53,
  "analyzerCpLoss": 66,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "inaccuracy_winloss",
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 5.5% (66cp)."
}
```

### 9. [SIGNIFICANT] `D-A017BFC8` — `oracle_cls_gap:best_vs_inaccuracy`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `cc_1031874642` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `1651 / 2316` | التحكم بالوقت: `daily` | النطاق: `advanced`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة Ra8 عند ply 40: المحلل أعطى best بينما Oracle العميق أعطى inaccuracy (أفضل نقلة: c5).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `best` | `inaccuracy` |
| التقييم قبل/بعد | `-240` / `-236` | `-280.0` / `-202.0` |
| winLoss (%) | `0.00%` | `5.93%` |
| cpLossCapped | `0` | `78.0` |
| العمق / المات | `depth=17` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=19` / `oracleBestSan=c5` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=c5, hxg6, fxg6, Qe2, Kh8` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_1031874642",
  "source": "chesscom",
  "rating": 1983,
  "whiteRating": 1651,
  "blackRating": 2316,
  "timeControl": "daily",
  "category": "online_real",
  "ratingBand": "advanced",
  "ply": 40,
  "fen": "1r3rk1/2p1npbp/3p2p1/4q2P/1p2P3/3RPB2/1PP2QP1/2KN1R2 b - - 1 20",
  "san": "Ra8",
  "field": "classification",
  "actual": "best",
  "expected": "inaccuracy",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0593,
  "oracleCpLossCapped": 78.0,
  "oracleEvalBefore": -280.0,
  "oracleEvalAfter": -202.0,
  "oracleDepth": 19,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "c5",
  "oraclePv": [
    "c5",
    "hxg6",
    "fxg6",
    "Qe2",
    "Kh8"
  ],
  "analyzerEvalBefore": -240,
  "analyzerEvalAfter": -236,
  "analyzerDepth": 17,
  "analyzerDepthAfter": 17,
  "analyzerBestSan": "Nc8",
  "analyzerWinLoss": 0.0,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "best_equal_eval",
  "analyzerReasonAr": "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w)."
}
```

### 10. [SIGNIFICANT] `D-5702CC51` — `oracle_eval_gap:excellent_vs_inaccuracy`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)
- **المباريات المختلفة:** `sf_1100v1100_3763ba043f, sf_2600v2600_1cdea77b47` (التكرار: `2` | على `analyzerHash` الحالي: `2`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `2600 vs 2600` | النطاق: `sf_strong`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين تقييم/عمق بين المحلل والمرجع للنقلة Re1+ عند ply 105: المحلل (excellent, 1.07% / 31.0cp, depth=16) مقابل المرجع (inaccuracy, 4.74% / 149.0cp, depth=17, أفضل نقلة: Kxg5).
- **أول رصد (سابق):** `sf_1100v1100_3763ba043f` | `ply 70` | `Qd5` (`excellent` مقابل `inaccuracy`)
- **أمثلة متنوعة عبر النطاقات (2):** sf_1100v1100_3763ba043f/ply 70 `Qd5` (sf_mid) • sf_2600v2600_1cdea77b47/ply 105 `Re1+` (sf_strong)
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `inaccuracy` |
| التقييم قبل/بعد | `-569` / `-661` | `-538.0` / `-687.0` |
| winLoss (%) | `1.07%` | `4.74%` |
| cpLossCapped | `31` | `149.0` |
| العمق / المات | `depth=16` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=17` / `oracleBestSan=Kxg5` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Kxg5, b3, Kf5, Rb5+, Kg6` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_2600v2600_1cdea77b47",
  "source": "stockfish",
  "rating": 2600,
  "whiteRating": 2600,
  "blackRating": 2600,
  "timeControl": "local_engine",
  "category": "sparring_2600v2600",
  "ratingBand": "sf_strong",
  "ply": 105,
  "fen": "8/8/1r6/5Kp1/1p2p1Pp/4k2P/8/1R6 w - - 0 53",
  "san": "Re1+",
  "field": "classification",
  "actual": "excellent",
  "expected": "inaccuracy",
  "divergenceType": "eval_depth_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0474,
  "oracleCpLossCapped": 149.0,
  "oracleEvalBefore": -538.0,
  "oracleEvalAfter": -687.0,
  "oracleDepth": 17,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Kxg5",
  "oraclePv": [
    "Kxg5",
    "b3",
    "Kf5",
    "Rb5+",
    "Kg6"
  ],
  "analyzerEvalBefore": -569,
  "analyzerEvalAfter": -661,
  "analyzerDepth": 16,
  "analyzerDepthAfter": 17,
  "analyzerBestSan": "Kxg5",
  "analyzerWinLoss": 1.07,
  "analyzerCpLoss": 31,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "excellent_winloss",
  "analyzerReasonAr": "نقلة ممتازة تحافظ على الفرص دون تأثير جوهري (31cp / 1.1%)."
}
```

### 11. [SIGNIFICANT] `D-473D3315` — `oracle_eval_gap:excellent_vs_mistake`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)
- **المباريات المختلفة:** `cc_184804309552` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2940 / 3001` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين تقييم/عمق بين المحلل والمرجع للنقلة Bc5 عند ply 83: المحلل (excellent, 0.66% / 11.0cp, depth=17) مقابل المرجع (mistake, 7.18% / 154.0cp, depth=20, أفضل نقلة: Kc5).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `excellent` | `mistake` |
| التقييم قبل/بعد | `376` / `341` | `552.0` / `398.0` |
| winLoss (%) | `0.66%` | `7.18%` |
| cpLossCapped | `11` | `154.0` |
| العمق / المات | `depth=17` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=20` / `oracleBestSan=Kc5` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Kc5, e4, fxe4, fxe4, Kxc6` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_184804309552",
  "source": "chesscom",
  "rating": 2970,
  "whiteRating": 2940,
  "blackRating": 3001,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high",
  "ply": 83,
  "fen": "1b6/7p/P1p1k1p1/4pp2/1BK5/5P1P/6P1/8 w - - 1 42",
  "san": "Bc5",
  "field": "classification",
  "actual": "excellent",
  "expected": "mistake",
  "divergenceType": "eval_depth_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0718,
  "oracleCpLossCapped": 154.0,
  "oracleEvalBefore": 552.0,
  "oracleEvalAfter": 398.0,
  "oracleDepth": 20,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Kc5",
  "oraclePv": [
    "Kc5",
    "e4",
    "fxe4",
    "fxe4",
    "Kxc6"
  ],
  "analyzerEvalBefore": 376,
  "analyzerEvalAfter": 341,
  "analyzerDepth": 17,
  "analyzerDepthAfter": 17,
  "analyzerBestSan": "Kc5",
  "analyzerWinLoss": 0.66,
  "analyzerCpLoss": 11,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "excellent_winloss",
  "analyzerReasonAr": "نقلة ممتازة تحافظ على الفرص دون تأثير جوهري (11cp / 0.7%)."
}
```

### 12. [SIGNIFICANT] `D-99C47F8B` — `oracle_cls_gap:mistake_vs_good`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)
- **المباريات المختلفة:** `cc_184804309552` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `2940 / 3001` | التحكم بالوقت: `blitz` | النطاق: `high`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة e4 عند ply 84: المحلل أعطى mistake بينما Oracle العميق أعطى good (أفضل نقلة: Kd7).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `good` |
| التقييم قبل/بعد | `341` / `476` | `425.0` / `511.0` |
| winLoss (%) | `8.13%` | `4.07%` |
| cpLossCapped | `151` | `86.0` |
| العمق / المات | `depth=17` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=17` / `oracleBestSan=Kd7` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Kd7, a7, Bxa7, Bxa7, Ke6` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_184804309552",
  "source": "chesscom",
  "rating": 2970,
  "whiteRating": 2940,
  "blackRating": 3001,
  "timeControl": "blitz",
  "category": "online_real",
  "ratingBand": "high",
  "ply": 84,
  "fen": "1b6/7p/P1p1k1p1/2B1pp2/2K5/5P1P/6P1/8 b - - 2 42",
  "san": "e4",
  "field": "classification",
  "actual": "mistake",
  "expected": "good",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0407,
  "oracleCpLossCapped": 86.0,
  "oracleEvalBefore": 425.0,
  "oracleEvalAfter": 511.0,
  "oracleDepth": 17,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Kd7",
  "oraclePv": [
    "Kd7",
    "a7",
    "Bxa7",
    "Bxa7",
    "Ke6"
  ],
  "analyzerEvalBefore": 341,
  "analyzerEvalAfter": 476,
  "analyzerDepth": 17,
  "analyzerDepthAfter": 19,
  "analyzerBestSan": "h6",
  "analyzerWinLoss": 8.13,
  "analyzerCpLoss": 151,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "mistake_winloss",
  "analyzerReasonAr": "خطأ تكتيكي/وضعي بفقدان 8.1% (151cp)."
}
```

### 13. [SIGNIFICANT] `D-2E22DE31` — `oracle_best_move_penalized:blunder_vs_best`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** معاقبة أفضل نقلة محرك (bestMove == san penalized)
- **المباريات المختلفة:** `edge_underpromotion_knight_check` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `edgeCase` | الفئة: `underpromotion_knight_check` | halfmoveClock: `0` | ply: `1` | النطاق: `edgeCase`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** النقلة d8=N عند ply 1 مطابقة لأفضل نقلة محرك (oracleBestSan=d8=N، oracleWinLoss=0.0%) لكن المحلل أعطاها blunder (33.33% / 437.0cp، bestMoveSan=n/a).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `blunder` | `best` |
| التقييم قبل/بعد | `0` / `-437` | `0.0` / `0.0` |
| winLoss (%) | `33.33%` | `0.00%` |
| cpLossCapped | `437` | `0.0` |
| العمق / المات | `depth=0` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=14` / `oracleBestSan=d8=N` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=غير متوفر في اللقطة` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "edge_underpromotion_knight_check",
  "source": "edgeCase",
  "timeControl": "synthetic",
  "category": "underpromotion_knight_check",
  "halfmoveClock": 0,
  "ratingBand": "edgeCase",
  "ply": 1,
  "fen": "r3k3/3P4/8/8/8/8/8/4K3 w - - 0 1",
  "san": "d8=N",
  "field": "classification",
  "actual": "blunder",
  "expected": "best",
  "divergenceType": "best_move_penalized",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": 0.0,
  "oracleEvalAfter": 0.0,
  "oracleDepth": 14,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "d8=N",
  "oraclePv": [],
  "analyzerEvalBefore": 0,
  "analyzerEvalAfter": -437,
  "analyzerDepth": 0,
  "analyzerDepthAfter": 18,
  "analyzerBestSan": null,
  "analyzerWinLoss": 33.33,
  "analyzerCpLoss": 437,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "blunder_winloss",
  "analyzerReasonAr": "خطأ فادح تسبب بخسارة 33.3% من فرص الفوز (437cp)."
}
```

### 14. [SIGNIFICANT] `D-763A6928` — `oracle_eval_gap:mistake_vs_excellent`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)
- **المباريات المختلفة:** `sf_1900v1900_bf44e38454` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** تباين تقييم/عمق بين المحلل والمرجع للنقلة Qb8 عند ply 91: المحلل (mistake, 11.21% / 163.0cp, depth=17) مقابل المرجع (excellent, 2.64% / 43.0cp, depth=18, أفضل نقلة: Bxe6).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `mistake` | `excellent` |
| التقييم قبل/بعد | `381` / `294` | `379.0` / `336.0` |
| winLoss (%) | `11.21%` | `2.64%` |
| cpLossCapped | `163` | `43.0` |
| العمق / المات | `depth=17` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=18` / `oracleBestSan=Bxe6` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Bxe6, Rxe6, Qd8, f4, Qxf6` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1900v1900_bf44e38454",
  "source": "stockfish",
  "rating": 1900,
  "whiteRating": 1900,
  "blackRating": 1900,
  "timeControl": "local_engine",
  "category": "sparring_1900v1900",
  "ratingBand": "sf_mid",
  "ply": 91,
  "fen": "4r3/Pp4rk/1PpQpq2/5p1P/2B1p1p1/4P3/4P1K1/3R4 w - - 5 46",
  "san": "Qb8",
  "field": "classification",
  "actual": "mistake",
  "expected": "excellent",
  "divergenceType": "eval_depth_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0264,
  "oracleCpLossCapped": 43.0,
  "oracleEvalBefore": 379.0,
  "oracleEvalAfter": 336.0,
  "oracleDepth": 18,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Bxe6",
  "oraclePv": [
    "Bxe6",
    "Rxe6",
    "Qd8",
    "f4",
    "Qxf6"
  ],
  "analyzerEvalBefore": 381,
  "analyzerEvalAfter": 294,
  "analyzerDepth": 17,
  "analyzerDepthAfter": 14,
  "analyzerBestSan": "Bxe6",
  "analyzerWinLoss": 11.21,
  "analyzerCpLoss": 163,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "mistake_winloss",
  "analyzerReasonAr": "خطأ تكتيكي/وضعي بفقدان 11.2% (163cp)."
}
```

### 15. [SIGNIFICANT] `D-F4610EBA` — `oracle_best_move_penalized:inaccuracy_vs_best`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** معاقبة أفضل نقلة محرك (bestMove == san penalized)
- **المباريات المختلفة:** `sf_1900v1900_bf44e38454` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `stockfish` | مستويات المواجهة: `1900 vs 1900` | النطاق: `sf_mid`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** النقلة Rc5 عند ply 112 مطابقة لأفضل نقلة محرك (oracleBestSan=Rc5، oracleWinLoss=0.0%) لكن المحلل أعطاها inaccuracy (5.42% / 81.0cp، bestMoveSan=Rh1).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `inaccuracy` | `best` |
| التقييم قبل/بعد | `274` / `314` | `268.0` / `303.0` |
| winLoss (%) | `5.42%` | `0.00%` |
| cpLossCapped | `81` | `0.0` |
| العمق / المات | `depth=14` / `mateEvent=غير متوفر في اللقطة` / `mateIn=غير متوفر في اللقطة` | `depth=14` / `oracleBestSan=Rc5` / `oracleMateIn=غير متوفر في اللقطة` / `oraclePv=Rc5, Rd7+, Kg6, Bd5, c3` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "sf_1900v1900_bf44e38454",
  "source": "stockfish",
  "rating": 1900,
  "whiteRating": 1900,
  "blackRating": 1900,
  "timeControl": "local_engine",
  "category": "sparring_1900v1900",
  "ratingBand": "sf_mid",
  "ply": 112,
  "fen": "r7/Pp4k1/1P1RB3/7r/2p1p1K1/4P3/4P3/8 b - - 0 56",
  "san": "Rc5",
  "field": "classification",
  "actual": "inaccuracy",
  "expected": "best",
  "divergenceType": "best_move_penalized",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": 268.0,
  "oracleEvalAfter": 303.0,
  "oracleDepth": 14,
  "oracleMateEvent": null,
  "oracleMateIn": null,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Rc5",
  "oraclePv": [
    "Rc5",
    "Rd7+",
    "Kg6",
    "Bd5",
    "c3"
  ],
  "analyzerEvalBefore": 274,
  "analyzerEvalAfter": 314,
  "analyzerDepth": 14,
  "analyzerDepthAfter": 15,
  "analyzerBestSan": "Rh1",
  "analyzerWinLoss": 5.42,
  "analyzerCpLoss": 81,
  "analyzerMateEvent": null,
  "analyzerMateIn": null,
  "ruleCode": "inaccuracy_winloss",
  "analyzerReasonAr": "نقلة غير دقيقة بفقدان 5.4% (81cp)."
}
```

### 16. [SIGNIFICANT] `D-E41A0CC4` — `oracle_cls_gap:miss_vs_excellent`
- **الحالة:** `open` | **التصنيف:** `classification_mismatch` | **عائلة السبب:** عتبات تصنيف الفرص الضائعة (miss vs inaccuracy/mistake)
- **المباريات المختلفة:** `cc_185785144286` (التكرار: `1` | على `analyzerHash` الحالي: `1`)
- **تفاصيل المباراة / التصنيف:** المصدر: `chesscom` | التصنيف (أبيض/أسود): `100 / 2000` | التحكم بالوقت: `rapid` | النطاق: `intermediate`
- **الملفات المتأثرة:** `scripts/analyze_pgn.py, src/review/classifier.ts`
- **الفرضية الجذرية:** اختلاف تصنيف النقلة f2+ عند ply 28: المحلل أعطى miss بينما Oracle العميق أعطى excellent (أفضل نقلة: Qd4).
- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**
| الحقل | المحلل (Analyzer) | المرجع (Oracle) |
| --- | --- | --- |
| التصنيف | `miss` | `excellent` |
| التقييم قبل/بعد | `-9997` / `-1379` | `-1000.0` / `-1168.0` |
| winLoss (%) | `0.86%` | `1.34%` |
| cpLossCapped | `0` | `0.0` |
| العمق / المات | `depth=18` / `mateEvent=lost_mate_to_position` / `mateIn=3` | `depth=20` / `oracleBestSan=Qd4` / `oracleMateIn=2` / `oraclePv=Qd4, gxf3, Qf2#` |
- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**
```json
{
  "gameId": "cc_185785144286",
  "source": "chesscom",
  "rating": 1050,
  "whiteRating": 100,
  "blackRating": 2000,
  "timeControl": "rapid",
  "category": "online_real",
  "ratingBand": "intermediate",
  "ply": 28,
  "fen": "r1b1k1nr/pppp1p1p/5q2/2b5/2n1P3/2N2p2/P2P2PP/R2RK3 b kq - 1 14",
  "san": "f2+",
  "field": "classification",
  "actual": "miss",
  "expected": "excellent",
  "divergenceType": "classification_threshold_gap",
  "evalPerspective": "white",
  "oracleWinLoss": 0.0134,
  "oracleCpLossCapped": 0.0,
  "oracleEvalBefore": -1000.0,
  "oracleEvalAfter": -1168.0,
  "oracleDepth": 20,
  "oracleMateEvent": "slower_mate",
  "oracleMateIn": 2,
  "oracleHorizonProtected": false,
  "oracleBestSan": "Qd4",
  "oraclePv": [
    "Qd4",
    "gxf3",
    "Qf2#"
  ],
  "analyzerEvalBefore": -9997,
  "analyzerEvalAfter": -1379,
  "analyzerDepth": 18,
  "analyzerDepthAfter": 14,
  "analyzerBestSan": "Qh4+",
  "analyzerWinLoss": 0.86,
  "analyzerCpLoss": 0,
  "analyzerMateEvent": "lost_mate_to_position",
  "analyzerMateIn": 3,
  "ruleCode": "mate_events",
  "analyzerReasonAr": "فرصة ضائعة: أضعت ماتاً إجبارياً وتراجعت لأفضلية رقمية."
}
```

## تذكير إلزامي قبل التسليم (ممنوع استخدام `|| true`)
1. شغّل `python3 scripts/golden_test.py` و`python3 scripts/benchmark_runner.py` (بدون `|| true`) ووثّق النتيجة الصريحة.
2. زامن الحزمة `src/components/lab/labBundle.ts` و`src/components/lab/workflowTemplates.ts` و`src/review/backendBundle.ts` تلقائياً عبر `python3 scripts/build_bundles.py`.
3. تحقّق من بقاء `lab/state/*` و`lab/archive/*` و`lab/data/anchor83.sha256` و`tuned_params.json` محمية دون لمس.

---

## المرجع الدستوري الثابت
> **ملاحظة تسمية:** الملفات الصادرة للمستخدم تُحفظ وتُرسل بترقيم تسلسلي رقمي (`lab/prompts/1.md`, `2.md`, ...) ويُستخدم `latest_prompt.md` كمرآة داخلية صامتة فقط.

# دستور المراجعة والتشخيص وصناعة البرومبت — ChessLab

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
