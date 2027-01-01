import { computeMaterialBalance } from '../engine/chessLogic';
import { getFenKey4, inspectTerminalPosition, isMoveLegalInFen } from './normalizer';
import type {
  AuditCheckResult,
  AuditReport,
  AuditStatus,
  CompactMoveDiagnostic,
  ComprehensiveReviewReport,
  EngineMetadata,
  FaultLayerVerdict,
  NormalizedPositionEval,
  PlayerReviewSummary,
  ReviewMoveRecord,
  DiagnosticExportPayload,
  WorstMoveDiagnostic,
} from './types';

function stdDevNum(arr: number[]): number {
  if (arr.length <= 1) return 0;
  const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
  return Math.sqrt(arr.reduce((s, v) => s + (v - mean) ** 2, 0) / arr.length);
}

export function runSixteenAuditChecks(params: {
  expectedFens: string[];
  positions: NormalizedPositionEval[];
  moves: ReviewMoveRecord[];
  whiteSummary: PlayerReviewSummary;
  blackSummary: PlayerReviewSummary;
  engineMeta: EngineMetadata;
  criticalPlies: number[];
  pgnValid: boolean;
}): AuditReport {
  const { expectedFens, positions, moves, whiteSummary, blackSummary, criticalPlies, pgnValid } = params;
  const checks: AuditCheckResult[] = [];
  const flaggedSet = new Set<number>();

  // 1. Schema & NaN Check
  const invalidPos = positions.filter(
    (p) =>
      !p.valid ||
      (p.cpWhite === null && p.mateWhite === null) ||
      (p.cpWhite !== null && !Number.isFinite(p.cpWhite)) ||
      (p.winWhite === null || !Number.isFinite(p.winWhite)),
  );
  for (const p of invalidPos) flaggedSet.add(p.index);
  const schemaStatus: AuditStatus = invalidPos.length > 0 ? 'fail' : 'pass';
  const sampleKeys = positions[0]?.presentJsonKeys?.join(', ') || '—';
  checks.push({
    id: 'schema_nan',
    number: 1,
    titleAr: 'فحص المخطط والقيم (Schema & NaN Check)',
    status: schemaStatus,
    metricSummary: `${positions.length - invalidPos.length}/${positions.length} سليمة`,
    reasonAr:
      invalidPos.length > 0
        ? `وُجدت ${invalidPos.length} وضعية بقيم تقييم مفقودة أو NaN (تم منع الاستبدال بصفر). المفاتيح الفعلية: [${sampleKeys}]`
        : `جميع الوضعيات تحتوي قيماً رقمية صالحة بإصدار مخطط ${params.engineMeta.schemaVersion}.`,
    affectedPlies: invalidPos.map((p) => p.index),
    details: invalidPos.map(
      (p) => `وضعية #${p.index}: ${p.validationError ?? 'INVALID_VALUE'} (المفاتيح: ${p.presentJsonKeys.join(', ')})`,
    ),
  });

  // 2. Coverage & FEN Alignment
  const countMatches = positions.length === expectedFens.length;
  const mismatchedIndices: number[] = [];
  for (let i = 0; i < Math.min(positions.length, expectedFens.length); i++) {
    if (getFenKey4(positions[i].fen) !== getFenKey4(expectedFens[i])) {
      mismatchedIndices.push(i);
      flaggedSet.add(i);
    }
  }
  const coverageStatus: AuditStatus = !countMatches || mismatchedIndices.length > 0 ? 'fail' : 'pass';
  checks.push({
    id: 'coverage_fen',
    number: 2,
    titleAr: 'فحص التغطية ومطابقة FEN',
    status: coverageStatus,
    metricSummary: `${positions.length}/${expectedFens.length} وضعية · ${mismatchedIndices.length} عدم تطابق`,
    reasonAr:
      coverageStatus === 'fail'
        ? `عدم تطابق التغطية (${positions.length} مقابل ${expectedFens.length}) أو اختلاف FEN في ${mismatchedIndices.length} وضعية.`
        : 'عدد الوضعيات يطابق النقلات + 1 وتطابق 100% لأول 4 حقول FEN عبر chess.js.',
    affectedPlies: mismatchedIndices,
  });

  // 3. Flat / Zero Eval Detector
  const nonTerminalValid = positions.filter((p) => !p.isTerminal && p.valid && p.cpWhite !== null);
  const zeroCpCount = nonTerminalValid.filter((p) => p.cpWhite === 0 && p.mateWhite === null).length;
  const zeroRatio = nonTerminalValid.length > 0 ? zeroCpCount / nonTerminalValid.length : 0;
  const cpStdDev = stdDevNum(nonTerminalValid.map((p) => p.cpWhite ?? 0));
  const hasCapturesOrErrors = moves.some((m) => Boolean(m.captured) || (m.winLoss !== null && m.winLoss >= 10));
  const isFlatSuspicious =
    nonTerminalValid.length >= 6 &&
    (zeroRatio > 0.85 || (cpStdDev < 15 && (moves.length > 15 || hasCapturesOrErrors)));
  if (isFlatSuspicious) {
    for (const p of nonTerminalValid.filter((x) => x.cpWhite === 0)) flaggedSet.add(p.index);
  }
  checks.push({
    id: 'flat_zero_eval',
    number: 3,
    titleAr: 'كاشف التقييمات المسطحة والأصفار',
    status: isFlatSuspicious ? 'fail' : 'pass',
    metricSummary: `أصفار ${(zeroRatio * 100).toFixed(0)}% · انحراف ${cpStdDev.toFixed(1)}cp`,
    reasonAr: isFlatSuspicious
      ? `تقييمات مسطحة أو صفرية بنسبة ${(zeroRatio * 100).toFixed(0)}% وانحراف معياري ${cpStdDev.toFixed(1)}cp فقط!`
      : `توزع التقييمات طبيعي (انحراف ${cpStdDev.toFixed(1)}cp ونسبة أصفار ${(zeroRatio * 100).toFixed(0)}%).`,
    affectedPlies: isFlatSuspicious ? nonTerminalValid.map((p) => p.index).slice(0, 8) : [],
  });

  // 4. Unit Scale Sanity (cp vs eval pawns)
  const unitAnomalies: number[] = [];
  let evalConvertedCount = 0;
  for (const p of positions) {
    if (p.evalPawnsConvertedToCp) evalConvertedCount++;
  }
  for (let i = 0; i < moves.length; i++) {
    const mv = moves[i];
    if (mv.evalBefore.isTerminal || mv.evalAfter.isTerminal) continue;
    const cpBefore = mv.evalBefore.cpWhite;
    const cpAfter = mv.evalAfter.cpWhite;
    if (cpBefore === null || cpAfter === null) continue;

    const matGain = mv.materialDeltaAfter;
    const nextMv = moves[i + 1];
    const recapturedNext = nextMv && nextMv.materialDeltaAfter >= 3;
    const prevMoveBeforeFen = i > 0 ? moves[i - 1].evalBefore.fen : mv.evalBefore.fen;
    const matDiffTwoPliesAgo = computeMaterialBalance(prevMoveBeforeFen).diff;
    const matDiffAfter = computeMaterialBalance(mv.evalAfter.fen).diff;
    const netExchangeSwing = Math.abs(matDiffAfter - matDiffTwoPliesAgo);
    const prevMoveBeforeCp = i > 0 ? moves[i - 1].evalBefore.cpWhite : null;
    const absImmediateDelta = Math.abs(cpAfter - cpBefore);
    const absTwoPlyDelta =
      prevMoveBeforeCp !== null ? Math.abs(cpAfter - prevMoveBeforeCp) : absImmediateDelta;

    if (
      matGain >= 3 &&
      !recapturedNext &&
      netExchangeSwing >= 3 &&
      absImmediateDelta < 200 &&
      absTwoPlyDelta < 200 &&
      mv.evalAfter.mateWhite === null
    ) {
      unitAnomalies.push(mv.ply);
      flaggedSet.add(mv.ply);
    }
  }
  const unitStatus: AuditStatus =
    unitAnomalies.length > 0 ? 'fail' : evalConvertedCount > 0 ? 'warn' : 'pass';
  checks.push({
    id: 'unit_scale',
    number: 4,
    titleAr: 'فحص مقياس الوحدات (cp مقابل eval)',
    status: unitStatus,
    metricSummary: `${unitAnomalies.length} شذوذ وحدة · ${evalConvertedCount} تحويل eval×100`,
    reasonAr:
      unitAnomalies.length > 0
        ? `خطأ وحدة قياس cp مقابل eval أو فشل قراءة في النقلات [${unitAnomalies.join(', ')}] (خسارة قطعة ≥ 3 بيادق بتغير أقل من 200 سنتي بون).`
        : evalConvertedCount > 0
          ? `تم تحويل ${evalConvertedCount} قيمة من صيغة البيادق (eval) إلى سنتي بون (×100) مع توثيق التحويل.`
          : 'وحدة السنتي بون متسقة تماماً مع الفروقات المادية.',
    affectedPlies: unitAnomalies,
  });

  // 5. Sign & Perspective Polarity
  const polarityAnomalies: number[] = [];
  let alternatingSignsCount = 0;
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    if (!p.valid || (p.cpWhite === null && p.mateWhite === null)) continue;
    const mat = computeMaterialBalance(p.fen).diff;
    if (p.isTerminal && p.terminalReason === 'checkmate') {
      const expectedPositive = p.turn === 'b';
      if (expectedPositive && (p.cpWhite ?? 0) < 0) {
        polarityAnomalies.push(i);
        flaggedSet.add(i);
      }
      if (!expectedPositive && (p.cpWhite ?? 0) > 0) {
        polarityAnomalies.push(i);
        flaggedSet.add(i);
      }
    } else if (!p.isTerminal && Math.abs(mat) >= 7 && p.mateWhite === null) {
      if (mat >= 7 && (p.cpWhite ?? 0) < -300) {
        polarityAnomalies.push(i);
        flaggedSet.add(i);
      }
      if (mat <= -7 && (p.cpWhite ?? 0) > 300) {
        polarityAnomalies.push(i);
        flaggedSet.add(i);
      }
    }

    if (i > 0 && positions[i - 1].cpWhite !== null && p.cpWhite !== null) {
      const prevCp = positions[i - 1].cpWhite as number;
      const curCp = p.cpWhite;
      if (Math.abs(prevCp) >= 120 && Math.abs(curCp) >= 120 && Math.sign(prevCp) === -Math.sign(curCp)) {
        const mv = moves[i - 1];
        if (mv && mv.uci === mv.bestMoveUci) {
          alternatingSignsCount++;
        }
      }
    }
  }
  const hasAlternatingBug = alternatingSignsCount >= 3;
  const polarityStatus: AuditStatus =
    polarityAnomalies.length > 0 || hasAlternatingBug ? 'fail' : 'pass';
  checks.push({
    id: 'sign_polarity',
    number: 5,
    titleAr: 'فحص إشارة المنظور (White Polarity)',
    status: polarityStatus,
    metricSummary: `${polarityAnomalies.length} تعارض إشارة · ${alternatingSignsCount} انعكاس دوري`,
    reasonAr:
      polarityStatus === 'fail'
        ? `رُصد انعكاس منظور (side_to_move بدلاً من White) أو تعارض إشارة واضح في [${[...new Set(polarityAnomalies)].join(', ')}].`
        : 'إشارة التقييم ثابتة من منظور الأبيض في كافة النقلات ونهايات المات.',
    affectedPlies: polarityAnomalies,
  });

  // 6. Legal BestMove & PV Validator
  const illegalBestPlies: number[] = [];
  for (const p of positions) {
    if (p.isTerminal) continue;
    if (p.bestMoveUci && (!p.bestMoveLegal || !isMoveLegalInFen(p.fen, p.bestMoveUci))) {
      illegalBestPlies.push(p.index);
      flaggedSet.add(p.index);
    }
    if (p.pv.length > 0 && !isMoveLegalInFen(p.fen, p.pv[0])) {
      if (!illegalBestPlies.includes(p.index)) {
        illegalBestPlies.push(p.index);
        flaggedSet.add(p.index);
      }
    }
  }
  checks.push({
    id: 'legal_moves',
    number: 6,
    titleAr: 'فحص قانونية النقلات المقترحة (BestMove & PV)',
    status: illegalBestPlies.length > 0 ? 'fail' : 'pass',
    metricSummary: `${illegalBestPlies.length} نقلة غير قانونية`,
    reasonAr:
      illegalBestPlies.length > 0
        ? `تحتوي الوضعيات [${illegalBestPlies.join(', ')}] على أفضل نقلة أو PV غير قانوني حسب chess.js.`
        : 'جميع نقلات المحرك وبدايات PV قانونية ومطابقة للوضعيات.',
    affectedPlies: illegalBestPlies,
  });

  // 7. Depth & MultiPV Audit
  const nonBookPos = positions.filter((p) => !p.isTerminal && p.source !== 'opening-book' && p.source !== 'book');
  const depth14Count = nonBookPos.filter((p) => (p.depth ?? 0) >= 14).length;
  const pct14 = nonBookPos.length > 0 ? (depth14Count / nonBookPos.length) * 100 : 100;
  const critPos = criticalPlies
    .map((ply) => positions[Math.max(0, ply - 1)])
    .filter((p): p is NormalizedPositionEval => Boolean(p && !p.isTerminal));
  const critDeepMulti = critPos.filter((p) => (p.depth ?? 0) >= 16 && p.multiPV >= 2).length;
  const pctCritDeep = critPos.length > 0 ? (critDeepMulti / critPos.length) * 100 : 100;
  const usedEmergencyWeak = positions.some((p) => p.source === 'stockfish-online');
  const depthStatus: AuditStatus =
    pct14 < 50 ? 'fail' : pct14 < 90 || pctCritDeep < 60 || usedEmergencyWeak ? 'warn' : 'pass';
  checks.push({
    id: 'depth_multipv',
    number: 7,
    titleAr: 'تدقيق العمق وتعدد الخطوط (Depth & MultiPV)',
    status: depthStatus,
    metricSummary: `عمق≥14: ${pct14.toFixed(0)}% · حرج MultiPV≥2: ${pctCritDeep.toFixed(0)}%`,
    reasonAr:
      depthStatus === 'pass'
        ? 'عمق التحليل (≥14) وتعدد الخطوط (MultiPV ≥ 2) كافيان في الوضعيات العادية والحرجة.'
        : usedEmergencyWeak
          ? 'تم الاعتماد على مصدر احتياطي طارئ (Stockfish Online) بعمق محدود.'
          : 'بعض الوضعيات العادية أو الحرجة لم تصل لعمق 14–18 مع MultiPV ≥ 2.',
    affectedPlies: [],
  });

  // 8. Calibration Anomaly Check
  const wTotal = Object.values(whiteSummary.counts).reduce((s, n) => s + n, 0);
  const bTotal = Object.values(blackSummary.counts).reduce((s, n) => s + n, 0);
  const countsMatchTotal = wTotal + bTotal === moves.length;
  const nonBookMoves = moves.filter((m) => !m.isBook);
  const bestPct =
    nonBookMoves.length > 0
      ? (nonBookMoves.filter((m) => m.classification === 'best').length / nonBookMoves.length) * 100
      : 0;
  const brilliantPct =
    nonBookMoves.length > 0
      ? (nonBookMoves.filter((m) => m.classification === 'brilliant').length / nonBookMoves.length) * 100
      : 0;
  const both100Long =
    moves.length >= 20 && whiteSummary.accuracy === 100 && blackSummary.accuracy === 100;
  const calFail =
    !countsMatchTotal ||
    both100Long ||
    (nonBookMoves.length >= 16 && bestPct > 90) ||
    (nonBookMoves.length >= 10 && brilliantPct > 35);
  checks.push({
    id: 'calibration_anomaly',
    number: 8,
    titleAr: 'فحص شذوذ الدقة وتوزيع التصنيفات',
    status: calFail ? 'fail' : 'pass',
    metricSummary: `الأفضل: ${bestPct.toFixed(0)}% · المجموع: ${wTotal + bTotal}/${moves.length}`,
    reasonAr: !countsMatchTotal
      ? `مجموع تصنيفات اللاعبين (${wTotal + bTotal}) لا يساوي عدد النقلات (${moves.length}).`
      : both100Long
        ? 'دقة 100.0% لكلا اللاعبين في مباراة طويلة مؤشر تسطيح أو بيانات مسطحة.'
        : calFail
          ? `نسبة غير طبيعية (${bestPct.toFixed(0)}% أفضل / ${brilliantPct.toFixed(0)}% مدهشة) تشير لخلل في الدخل أو الحدود.`
          : 'توزيع التصنيفات ومنحنيات الدقة متزنة ومنطقية.',
    affectedPlies: [],
  });

  // 9. Horizon & Cache Consistency
  const horizonPlies = moves.filter((mv) => mv.horizonProtected).map((mv) => mv.ply);
  for (const ply of horizonPlies) flaggedSet.add(ply);
  checks.push({
    id: 'horizon_cache',
    number: 9,
    titleAr: 'فحص أثر الأفق واتساق الذاكرة',
    status: horizonPlies.length > 0 ? 'warn' : 'pass',
    metricSummary: `${horizonPlies.length} حالة أثر أفق محمية`,
    reasonAr:
      horizonPlies.length > 0
        ? `رُصد فارق عكسي رغم لعب bestMove في النقلات [${horizonPlies.join(', ')}] نتيجة اختلاف العمق وتم تثبيت winLoss=0 للحماية.`
        : 'لا توجد تعارضات أفق أو تلوث ذاكرة بين الوضعيات المتتالية.',
    affectedPlies: horizonPlies,
  });

  // 10. Terminal Position Agreement
  const lastIdx = expectedFens.length - 1;
  const lastFen = expectedFens[lastIdx];
  const lastPos = positions[lastIdx];
  const term = lastFen ? inspectTerminalPosition(lastFen) : { isTerminal: false, reason: null, cpWhite: null, mateWhite: null };
  let terminalFail = false;
  if (term.isTerminal && lastPos) {
    if (term.reason === 'checkmate') {
      const whiteWon = term.cpWhite !== null && term.cpWhite > 0;
      const evalWhitePositive =
        (lastPos.mateWhite !== null && (lastPos.mateWhite > 0 || (lastPos.mateWhite === 0 && (lastPos.cpWhite ?? 0) > 0))) ||
        (lastPos.cpWhite !== null && lastPos.cpWhite >= 5000);
      const evalBlackPositive =
        (lastPos.mateWhite !== null && (lastPos.mateWhite < 0 || (lastPos.mateWhite === 0 && (lastPos.cpWhite ?? 0) < 0))) ||
        (lastPos.cpWhite !== null && lastPos.cpWhite <= -5000);
      if ((whiteWon && !evalWhitePositive) || (!whiteWon && !evalBlackPositive)) {
        terminalFail = true;
        flaggedSet.add(lastIdx);
      }
    } else if (lastPos.cpWhite !== null && Math.abs(lastPos.cpWhite) > 50) {
      terminalFail = true;
      flaggedSet.add(lastIdx);
    }
  }
  checks.push({
    id: 'terminal_agreement',
    number: 10,
    titleAr: 'فحص تطابق الوضعيات النهائية (Terminal Check)',
    status: terminalFail ? 'fail' : 'pass',
    metricSummary: term.isTerminal ? `نهاية: ${term.reason}` : 'مباراة غير منتهية على الرقعة',
    reasonAr: terminalFail
      ? 'تقييم الوضعية النهائية يتعارض مع النتيجة القانونية في chess.js.'
      : 'الوضعية النهائية متوافقة تماماً مع قواعد نهاية المباراة.',
    affectedPlies: terminalFail ? [lastIdx] : [],
  });

  // 11. Depth Pair Symmetry Audit
  const nonBookNonTerminalMoves = moves.filter(
    (m) =>
      !m.isBook &&
      !m.evalBefore.isTerminal &&
      !m.evalAfter.isTerminal &&
      m.evalBefore.depth !== null &&
      m.evalAfter.depth !== null,
  );
  const asymmetricPlies: number[] = [];
  let symmetricOrRootCount = 0;
  for (const m of nonBookNonTerminalMoves) {
    const d1 = m.evalBefore.depth ?? 0;
    const d2 = m.evalAfter.depth ?? 0;
    if (d1 === d2 || m.usedRootMoveTree) {
      symmetricOrRootCount++;
    } else {
      asymmetricPlies.push(m.ply);
    }
  }
  const symmetryPct =
    nonBookNonTerminalMoves.length > 0
      ? (symmetricOrRootCount / nonBookNonTerminalMoves.length) * 100
      : 100;
  const symmetryStatus: AuditStatus =
    symmetryPct < 60 ? 'fail' : symmetryPct < 90 ? 'warn' : 'pass';
  checks.push({
    id: 'depth_pair_symmetry',
    number: 11,
    titleAr: 'فحص تماثل العمق بين النقلة وتاليتها (Depth Pair Symmetry)',
    status: symmetryStatus,
    metricSummary: `${symmetryPct.toFixed(0)}% متماثلة (${asymmetricPlies.length} غير متماثلة)`,
    reasonAr:
      symmetryStatus === 'pass'
        ? 'أزواج الوضعيات متماثلة العمق أو مقيمة داخل شجرة الجذر نفسها لمنع أثر الأفق.'
        : `رُصد اختلاف عمق بين evalBefore وevalAfter في ${asymmetricPlies.length} نقلة [${asymmetricPlies.slice(0, 8).join(', ')}].`,
    affectedPlies: asymmetricPlies,
  });

  // 12. Phase Sample Sanity Audit
  const phaseAnomalies: string[] = [];
  const phaseTriples: Array<[string, PlayerReviewSummary['accuracyComparison']['opening']]> = [
    ['W-افتتاح', whiteSummary.accuracyComparison.opening],
    ['W-وسط', whiteSummary.accuracyComparison.middlegame],
    ['W-نهاية', whiteSummary.accuracyComparison.endgame],
    ['B-افتتاح', blackSummary.accuracyComparison.opening],
    ['B-وسط', blackSummary.accuracyComparison.middlegame],
    ['B-نهاية', blackSummary.accuracyComparison.endgame],
  ];
  for (const [label, ph] of phaseTriples) {
    if (ph.insufficientSample && ph.accuracy !== null) {
      phaseAnomalies.push(`${label}: حُسبت دقة رغم نقص العينة`);
    }
  }
  checks.push({
    id: 'phase_sample_sanity',
    number: 12,
    titleAr: 'فحص صحة عينات المراحل (Phase Sample Sanity)',
    status: phaseAnomalies.length > 0 ? 'fail' : 'pass',
    metricSummary: `W(${whiteSummary.openingMoves}/${whiteSummary.middlegameMoves}/${whiteSummary.endgameMoves}) · B(${blackSummary.openingMoves}/${blackSummary.middlegameMoves}/${blackSummary.endgameMoves})`,
    reasonAr:
      phaseAnomalies.length > 0
        ? `تعارض في عزل المراحل: ${phaseAnomalies.join('، ')}.`
        : 'كل مرحلة معزولة بعدد نقلاتها الحقيقي وتُظهر «—» عند أقل من 3 نقلات مقيّمة.',
    affectedPlies: [],
    details: phaseAnomalies,
  });

  // 13. Winning Position Inflation Detector
  const winningInflationCases = moves.filter(
    (m) => !m.isBook && (m.cpLoss ?? 0) >= 100 && (m.winLoss ?? 0) < 4.0,
  );
  const unpenalizedInflation = winningInflationCases.filter(
    (m) =>
      m.classification === 'best' ||
      m.classification === 'excellent' ||
      (m.calibratedMoveAccuracy !== null && m.calibratedMoveAccuracy >= 85),
  );
  const inflationStatus: AuditStatus =
    unpenalizedInflation.length > 0
      ? 'fail'
      : winningInflationCases.length > 0
        ? 'pass'
        : 'pass';
  checks.push({
    id: 'winning_inflation',
    number: 13,
    titleAr: 'كاشف تضخم الدقة في الوضعيات الرابحة',
    status: inflationStatus,
    metricSummary: `${winningInflationCases.length} حالة خضعت لكبح التضخم (${unpenalizedInflation.length} متسربة)`,
    reasonAr:
      unpenalizedInflation.length > 0
        ? `تسربت ${unpenalizedInflation.length} نقلة بخسارة ≥100cp ودقة ≥85% في وضعيات رابحة في النقلات [${unpenalizedInflation.map((m) => m.ply).join(', ')}].`
        : winningInflationCases.length > 0
          ? `تم رصد وكبح ${winningInflationCases.length} نقلة بخسارة ≥100cp في وضعيات رابحة بنجاح عبر المعايرة.`
          : 'لا توجد حالات تضخم رقمي في الوضعيات ذات الأفضلية الساحقة.',
    affectedPlies: unpenalizedInflation.map((m) => m.ply),
  });

  // 14. MultiPV & Root-Move Coverage Audit
  const engineEvalPositions = positions.filter(
    (p) =>
      !p.isTerminal &&
      p.source !== 'opening-book' &&
      p.source !== 'book' &&
      p.source !== 'local-terminal',
  );
  const pv2Covered = engineEvalPositions.filter(
    (p) => p.secondBestScoreCpWhite !== null || p.secondBestMateWhite !== null,
  ).length;
  const pv2Pct = engineEvalPositions.length > 0 ? (pv2Covered / engineEvalPositions.length) * 100 : 100;

  const isSameTreeMethod = (m: ReviewMoveRecord) =>
    m.playedMoveEvalMethod === 'multipv2' ||
    m.playedMoveEvalMethod === 'multipv3' ||
    m.playedMoveEvalMethod === 'root_moves' ||
    m.playedMoveEvalMethod === 'checkmate' ||
    m.playedMoveEvalMethod === 'terminal_draw' ||
    m.playedMoveEvalMethod === 'forced' ||
    m.usedRootMoveTree;

  const nonBestCritical = moves.filter(
    (m) =>
      !m.isBook &&
      !m.evalBefore.isTerminal &&
      m.evalBefore.bestMoveUci !== null &&
      m.uci !== m.evalBefore.bestMoveUci &&
      ((m.winLoss ?? 0) >= 2.5 || (m.cpLoss ?? 0) >= 60),
  );
  const rootTreeCovered = nonBestCritical.filter(isSameTreeMethod).length;
  const rootTreePct =
    nonBestCritical.length > 0 ? (rootTreeCovered / nonBestCritical.length) * 100 : 100;
  const multiRootStatus: AuditStatus =
    pv2Pct < 50 ||
    (nonBestCritical.length >= 2 &&
      rootTreePct < 50 &&
      (params.engineMeta.schemaVersion === '3.0' ||
        params.engineMeta.schemaVersion === '2.2' ||
        params.engineMeta.schemaVersion === '2.1'))
      ? 'warn'
      : 'pass';
  checks.push({
    id: 'multipv_root_coverage',
    number: 14,
    titleAr: 'فحص تغطية MultiPV وتقييم النقلة الملعوبة بنفس الشجرة',
    status: multiRootStatus,
    metricSummary: `MultiPV≥2: ${pv2Pct.toFixed(0)}% · RootTree حرج: ${rootTreePct.toFixed(0)}%`,
    reasonAr:
      multiRootStatus === 'pass'
        ? 'تغطية تعدد الخطوط وشجرة الجذر الموحدة متوافقة مع معايير المراجعة الدقيقة.'
        : 'بعض الوضعيات تفتقر لبديل MultiPV2 أو تقييم root_moves المباشر (ربما من مصدر احتياطي أو نسخة قديمة).',
    affectedPlies: [],
  });

  // 15. Single-Tree Search Comparison Match
  const nonBestTreeCandidates = moves.filter(
    (m) =>
      !m.isBook &&
      !m.evalBefore.isTerminal &&
      m.evalBefore.bestMoveUci !== null &&
      m.uci !== m.evalBefore.bestMoveUci,
  );
  const singleTreeMatched = nonBestTreeCandidates.filter(isSameTreeMethod);
  const singleTreePct =
    nonBestTreeCandidates.length > 0
      ? (singleTreeMatched.length / nonBestTreeCandidates.length) * 100
      : 100;
  const singleTreeStatus: AuditStatus =
    nonBestTreeCandidates.length >= 2 &&
    singleTreePct < 50 &&
    (params.engineMeta.schemaVersion === '3.0' ||
      params.engineMeta.schemaVersion === '2.2' ||
      params.engineMeta.schemaVersion === '2.1')
      ? 'warn'
      : 'pass';
  checks.push({
    id: 'single_tree_match',
    number: 15,
    titleAr: 'تطابق مقارنة شجرة البحث الواحدة (Single-Tree Match)',
    status: singleTreeStatus,
    metricSummary: `${singleTreeMatched.length}/${nonBestTreeCandidates.length} (${singleTreePct.toFixed(0)}%)`,
    reasonAr:
      singleTreeStatus === 'pass'
        ? 'مقارنة النقلة الملعوبة بأفضل نقلة تمت داخل شجرة البحث نفسها لتقليل أثر الأفق.'
        : `نسبة المقارنة داخل شجرة البحث الواحدة (${singleTreePct.toFixed(0)}%) أقل من 50% للنقلات غير المثلى.`,
    affectedPlies: [],
  });

  // 16. Mate Clamping & Tablebase Integrity
  const unclampedPlies = moves
    .filter((m) => m.cpLoss !== null && m.cpLoss > 1000)
    .map((m) => m.ply);
  for (const ply of unclampedPlies) flaggedSet.add(ply);

  const lostMateMisclassified = moves.filter(
    (m) =>
      m.mateEvent === 'lost_mate_to_position' &&
      (m.classification === 'best' ||
        m.classification === 'excellent' ||
        m.classification === 'good' ||
        m.classification === 'inaccuracy'),
  );
  for (const m of lostMateMisclassified) flaggedSet.add(m.ply);

  const tbPositionsCount = positions.filter((p) => p.tablebase !== null).length;
  const tbBlunderMoves = moves.filter((m) =>
    m.tacticTags.some((t) => t.id === 'tablebaseBlunder' || t.id === 'tablebase_blunder'),
  );
  const tbMisclassified = tbBlunderMoves.filter(
    (m) =>
      m.classification === 'best' ||
      m.classification === 'excellent' ||
      m.classification === 'good',
  );
  const tbStats = params.engineMeta.tablebaseStats;
  const tbMetricLabel = tbStats
    ? tbStats.eligiblePositions === 0
      ? `TB: 0/0 (أدنى قطعة: ${tbStats.minPieceCountInGame ?? '—'})`
      : `TB: ${tbStats.hits}/${tbStats.eligiblePositions}`
    : `Tablebase: ${tbPositionsCount}`;

  const mateClampTbStatus: AuditStatus =
    unclampedPlies.length > 0 || lostMateMisclassified.length > 0
      ? 'fail'
      : tbMisclassified.length > 0
        ? 'warn'
        : 'pass';
  checks.push({
    id: 'mate_clamp_tablebase',
    number: 16,
    titleAr: 'سلامة عزل المات والتغطية الجدولية (Mate Clamp & Tablebase)',
    status: mateClampTbStatus,
    metricSummary: `حد≤1000cp: ${unclampedPlies.length === 0 ? 'سليم' : `${unclampedPlies.length} شاذ`} · ${tbMetricLabel}`,
    reasonAr:
      unclampedPlies.length > 0
        ? `رُصد تسرب قيمة مات غير مقيدة (>1000cp) في النقلات [${unclampedPlies.join(', ')}].`
        : lostMateMisclassified.length > 0
          ? `فشلت مراجعة فقدان المات إلى وضعية رقمية في النقلات [${lostMateMisclassified.map((m) => m.ply).join(', ')}] (يجب أن تُصنّف miss).`
          : tbMisclassified.length > 0
            ? `تمت تغطية ${tbPositionsCount} وضعية بجدول النهايات لكن ${tbMisclassified.length} خطأ جدولي صُنّف كجيد.`
            : tbStats
              ? `فقدان السنتي بون مقيد داخل [-1000,+1000] · ${tbStats.reasonAr}.`
              : `فقدان السنتي بون مقيد بنجاح داخل [-1000,+1000] مع تغطية ${tbPositionsCount} وضعية بجدول النهايات (${tbBlunderMoves.length} خطأ جدولي مرصود).`,
    affectedPlies:
      unclampedPlies.length > 0
        ? unclampedPlies
        : lostMateMisclassified.length > 0
          ? lostMateMisclassified.map((m) => m.ply)
          : tbMisclassified.map((m) => m.ply),
  });

  // Compute verdict & strict fault layer localization
  const passCount = checks.filter((c) => c.status === 'pass').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const failCount = checks.filter((c) => c.status === 'fail').length;
  const warnChecks = checks.filter((c) => c.status === 'warn');
  const onlySmallHorizonWarn =
    params.engineMeta.schemaVersion !== '1.0' &&
    warnChecks.length === 1 &&
    warnChecks[0].id === 'horizon_cache' &&
    horizonPlies.length <= 5 &&
    pct14 >= 100;

  let verdict: FaultLayerVerdict = 'VALID_TRUSTWORTHY';
  let verdictLabelAr = 'سليم تماماً';
  let verdictBadgeColor: 'emerald' | 'amber' | 'rose' = 'emerald';

  if (!pgnValid) {
    verdict = 'FAULT_PGN_INPUT';
    verdictLabelAr = 'عيب في مدخل PGN أو ترتيب النقلات';
    verdictBadgeColor = 'rose';
  } else if (
    checks.find((c) => c.id === 'sign_polarity')?.status === 'fail' ||
    checks.find((c) => c.id === 'unit_scale')?.status === 'fail'
  ) {
    verdict = 'FAULT_PERSPECTIVE_OR_UNITS';
    verdictLabelAr = 'عيب في تحويل المنظور أو وحدة القياس (Perspective / Units)';
    verdictBadgeColor = 'rose';
  } else if (checks.find((c) => c.id === 'schema_nan')?.status === 'fail') {
    verdict = 'FAULT_JSON_PARSER';
    verdictLabelAr = 'عيب في قراءة JSON أو عدم تطابق أسماء الحقول (Parser)';
    verdictBadgeColor = 'rose';
  } else if (
    checks.find((c) => c.id === 'flat_zero_eval')?.status === 'fail' ||
    checks.find((c) => c.id === 'legal_moves')?.status === 'fail' ||
    checks.find((c) => c.id === 'coverage_fen')?.status === 'fail' ||
    checks.find((c) => c.id === 'terminal_agreement')?.status === 'fail'
  ) {
    verdict = 'FAULT_ENGINE_OR_SERVER';
    verdictLabelAr = 'عيب في تشغيل محرك Stockfish أو مخرجات الخادم';
    verdictBadgeColor = 'rose';
  } else if (
    checks.find((c) => c.id === 'calibration_anomaly')?.status === 'fail' ||
    checks.find((c) => c.id === 'phase_sample_sanity')?.status === 'fail' ||
    checks.find((c) => c.id === 'winning_inflation')?.status === 'fail' ||
    checks.find((c) => c.id === 'mate_clamp_tablebase')?.status === 'fail'
  ) {
    verdict = 'FAULT_CLASSIFICATION_MATH';
    verdictLabelAr = 'عيب في معادلة الدقة أو حدود التصنيف أو عزل المراحل';
    verdictBadgeColor = 'rose';
  } else if (onlySmallHorizonWarn) {
    verdict = 'VALID_TRUSTWORTHY';
    verdictLabelAr = 'سليم مع حماية أفق';
    verdictBadgeColor = 'emerald';
  } else if (
    checks.find((c) => c.id === 'depth_pair_symmetry')?.status === 'fail' ||
    warnCount > 0 ||
    params.engineMeta.schemaVersion === '1.0'
  ) {
    verdict = 'WARN_PARTIAL_FALLBACK';
    const warnNames = warnChecks
      .map((c) => c.titleAr.replace(/\s*\(.*?\)/g, '').trim())
      .join('، ');
    verdictLabelAr =
      params.engineMeta.schemaVersion === '1.0'
        ? 'مخطط قديم 1.0 بدون بيانات عمق وشجرة جذر كاملة'
        : warnNames
          ? `تحليل سليم مع تنبيه في ${warnNames}`
          : 'تحليل سليم مع تنبيه جزئي في تماثل العمق';
    verdictBadgeColor = 'amber';
  }

  const accuracyBlocked = invalidPos.length > 0;
  const accuracyBlockedReasonAr = accuracyBlocked
    ? `تم إيقاف حساب الدقة بسبب وجود ${invalidPos.length} وضعية بتقييم مفقود أو غير صالح (ممنوع الاستبدال بصفر).`
    : null;

  return {
    verdict,
    verdictLabelAr,
    verdictBadgeColor,
    checks,
    passCount,
    warnCount,
    failCount,
    flaggedPositionIndices: Array.from(flaggedSet).sort((a, b) => a - b),
    accuracyBlocked,
    accuracyBlockedReasonAr,
    horizonProtectedCount: horizonPlies.length,
  };
}

export const runFourteenAuditChecks = runSixteenAuditChecks;
export const runTenAuditChecks = runSixteenAuditChecks;

function clampCpForDiagnostic(cp: number): number {
  return Math.max(-1000, Math.min(1000, cp));
}

function toWorstMoveDiagnostic(m: ReviewMoveRecord, includeDetails = false): WorstMoveDiagnostic {
  const clampedCpLoss =
    m.cpLoss !== null ? Math.min(1000, Math.max(0, Math.round(m.cpLoss))) : null;
  const clampedWinLoss = m.winLoss !== null ? Math.round(m.winLoss * 10) / 10 : null;
  const bestCp = m.evalBefore.bestScoreCpWhite ?? m.evalBefore.cpWhite;
  const secondCp = m.evalBefore.secondBestScoreCpWhite;
  const pvGapCp =
    bestCp !== null && secondCp !== null
      ? Math.abs(clampCpForDiagnostic(bestCp) - clampCpForDiagnostic(secondCp))
      : null;

  const base: WorstMoveDiagnostic = {
    ply: m.ply,
    moveNumber: m.moveNumber,
    san: m.san,
    color: m.color,
    bestMove: m.bestMoveSan ?? m.bestMoveUci,
    cpLoss: clampedCpLoss,
    winLoss: clampedWinLoss,
    classification: m.classification,
    phase: m.phase,
    mateEvent: m.mateEvent,
  };

  const netLossAfterReply = m.materialTrace?.netAfterReply ?? null;
  const tacticTagIds = m.tacticTags.map((t) => t.id);

  if (includeDetails) {
    const parts = [
      `d=${m.evalBefore.depth ?? '-'}`,
      `winL=${clampedWinLoss !== null ? `${clampedWinLoss}%` : '-'}`,
      `cpL=${clampedCpLoss !== null ? `${clampedCpLoss}cp` : '-'}`,
      `mat=${m.materialDeltaAfter > 0 ? `+${m.materialDeltaAfter}` : m.materialDeltaAfter}`,
    ];
    if (netLossAfterReply !== null) parts.push(`net=${netLossAfterReply}`);
    if (pvGapCp !== null) parts.push(`pvGap=${pvGapCp}cp`);
    if (m.mateEvent) parts.push(`mate=${m.mateEvent}`);
    if (tacticTagIds.length > 0) parts.push(`tags=${tacticTagIds.join(',')}`);
    base.materialSwing = m.materialDeltaAfter;
    base.netLossAfterReply = netLossAfterReply;
    base.pvGapCp = pvGapCp;
    base.tacticTags = tacticTagIds;
    base.reasonShort = parts.join(' ');
  }

  return base;
}

function sanitizeSecretText(value: string): string {
  return value
    .replace(/\/\/[^@]+@/g, '//')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED_TOKEN]');
}

/**
 * Generates sanitized Schema 3.0 diagnostics JSON strictly excluding any tokens or credentials.
 * Pass `{ compactOnly: true }` to omit `allMovesCompact` for lightweight summary sharing.
 */
export function buildSanitizedDiagnosticExport(
  report: ComprehensiveReviewReport,
  options?: { compactOnly?: boolean },
): DiagnosticExportPayload {
  const interestingIndices = new Set<number>([0, 1, 2, 3, 4, ...report.audit.flaggedPositionIndices]);
  const sampleRawPositions = report.positions
    .filter((p) => interestingIndices.has(p.index))
    .slice(0, 15)
    .map((p) => ({
      index: p.index,
      fen: p.fen,
      fenKey4: p.fenKey4,
      valid: p.valid,
      validationError: p.validationError,
      rawScore: p.rawScore,
      rawScoreType: p.rawScoreType,
      rawPerspective: p.rawPerspective,
      evalPawnsConvertedToCp: p.evalPawnsConvertedToCp,
      cpWhite: p.cpWhite,
      cpWhiteClamped: p.cpWhiteClamped,
      mateWhite: p.mateWhite,
      winWhite: p.winWhite,
      bestScoreCpWhite: p.bestScoreCpWhite,
      secondBestScoreCpWhite: p.secondBestScoreCpWhite,
      thirdBestScoreCpWhite: p.thirdBestScoreCpWhite,
      playedMoveUci: p.playedMoveUci,
      playedMoveScoreCpWhite: p.playedMoveScoreCpWhite,
      playedMoveMateWhite: p.playedMoveMateWhite,
      playedMoveEvalMethod: p.playedMoveEvalMethod,
      tablebase: p.tablebase,
      threatMoveUci: p.threatMoveUci,
      bestMoveUci: p.bestMoveUci,
      bestMoveLegal: p.bestMoveLegal,
      moveTactics: p.moveTactics,
      refutationTactics: p.refutationTactics,
      endgameType: p.endgameType,
      isBook: p.isBook,
      depth: p.depth,
      seldepth: p.seldepth,
      nodes: p.nodes,
      nps: p.nps,
      multiPV: p.multiPV,
      source: p.source,
      engineName: p.engineName,
    }));

  const safeMeta: EngineMetadata = {
    schemaVersion: report.engineMeta.schemaVersion,
    scriptRev: report.engineMeta.scriptRev ?? report.scriptRev ?? null,
    provider: report.engineMeta.provider,
    engineName: sanitizeSecretText(report.engineMeta.engineName),
    engineDeclared: report.engineMeta.engineDeclared,
    engineAuthor: report.engineMeta.engineAuthor ? sanitizeSecretText(report.engineMeta.engineAuthor) : null,
    enginePathOrUrl: sanitizeSecretText(report.engineMeta.enginePathOrUrl),
    architecture: report.engineMeta.architecture ?? null,
    threads: report.engineMeta.threads,
    hashMB: report.engineMeta.hashMB,
    pass1Depth: report.engineMeta.pass1Depth ?? null,
    pass2Depth: report.engineMeta.pass2Depth ?? null,
    pass1AvgDepth: report.engineMeta.pass1AvgDepth ?? null,
    pass2AvgDepth: report.engineMeta.pass2AvgDepth ?? null,
    multiPVPass1: report.engineMeta.multiPVPass1 ?? null,
    multiPVPass2: report.engineMeta.multiPVPass2 ?? null,
    backwardPass: report.engineMeta.backwardPass,
    timeLimitedCount: report.engineMeta.timeLimitedCount ?? null,
    confidenceBreakdown: report.engineMeta.confidenceBreakdown ?? null,
    targetDepth: report.engineMeta.targetDepth,
    multiPVRequested: report.engineMeta.multiPVRequested,
    tablebaseLookups: report.engineMeta.tablebaseLookups ?? null,
    tablebaseStats: report.engineMeta.tablebaseStats ?? null,
    rootMoveChecks: report.engineMeta.rootMoveChecks ?? null,
    threatChecks: report.engineMeta.threatChecks ?? null,
    jobId: report.engineMeta.jobId,
    runId: report.engineMeta.runId,
    commitSha: report.engineMeta.commitSha,
    analyzedAt: report.engineMeta.analyzedAt,
    durationMs: report.engineMeta.durationMs,
    pass2SkippedDecidedCount: report.engineMeta.pass2SkippedDecidedCount ?? null,
    adaptiveThrottleUsed: report.engineMeta.adaptiveThrottleUsed,
    adaptiveThrottleReason: report.engineMeta.adaptiveThrottleReason ?? null,
    adaptiveThrottleCount: report.engineMeta.adaptiveThrottleCount ?? null,
    nodeMode: report.engineMeta.nodeMode,
    pass1Nodes: report.engineMeta.pass1Nodes ?? null,
    pass2Nodes: report.engineMeta.pass2Nodes ?? null,
    nodesMin: report.engineMeta.nodesMin ?? null,
    nodesMedian: report.engineMeta.nodesMedian ?? null,
    nodesMax: report.engineMeta.nodesMax ?? null,
    nodesCoefficientOfVariation: report.engineMeta.nodesCoefficientOfVariation ?? null,
    cloudEvalStats: report.engineMeta.cloudEvalStats ?? null,
    legacyWarningAr: report.engineMeta.legacyWarningAr,
  };

  const wSum = Object.values(report.white.counts).reduce((s, n) => s + n, 0);
  const bSum = Object.values(report.black.counts).reduce((s, n) => s + n, 0);

  const sortWorst = (list: ReviewMoveRecord[]) =>
    [...list]
      .filter((m) => !m.isBook)
      .sort((a, b) => {
        const winDiff = (b.winLoss ?? 0) - (a.winLoss ?? 0);
        if (Math.abs(winDiff) >= 0.05) return winDiff;
        const cpA = Math.min(1000, Math.max(0, a.cpLoss ?? 0));
        const cpB = Math.min(1000, Math.max(0, b.cpLoss ?? 0));
        return cpB - cpA;
      })
      .slice(0, 10)
      .map((m) => toWorstMoveDiagnostic(m, false));

  const getAllInacc = (list: ReviewMoveRecord[]) =>
    [...list]
      .filter(
        (m) =>
          m.classification === 'inaccuracy' ||
          m.classification === 'mistake' ||
          m.classification === 'miss' ||
          m.classification === 'blunder',
      )
      .map((m) => toWorstMoveDiagnostic(m, true));

  const criticalMoments = report.moves
    .filter(
      (m) =>
        m.classification === 'brilliant' ||
        m.classification === 'great' ||
        m.classification === 'miss' ||
        m.classification === 'mistake' ||
        m.classification === 'blunder',
    )
    .map((m) => toWorstMoveDiagnostic(m, true));

  const allMovesCompact: CompactMoveDiagnostic[] = report.moves.map((m) => [
    m.ply,
    m.san,
    m.bestMoveSan ?? m.bestMoveUci,
    m.evalBefore.cpWhite,
    m.evalAfter.cpWhite,
    m.bestScoreCpWhite,
    m.playedMoveScoreCpWhite,
    m.cpLoss !== null ? Math.round(m.cpLoss) : null,
    m.winBefore !== null ? Math.round(m.winBefore * 10) / 10 : null,
    m.winAfter !== null ? Math.round(m.winAfter * 10) / 10 : null,
    m.winLoss !== null ? Math.round(m.winLoss * 10) / 10 : null,
    m.evalBefore.depth,
    m.evalAfter.depth,
    m.evalBefore.multiPV,
    m.phase,
    m.classification,
    m.evalBefore.source,
  ]);

  const allInaccW =
    report.allInaccuraciesAndWorseWhite ??
    getAllInacc(report.moves.filter((m) => m.color === 'w'));
  const allInaccB =
    report.allInaccuraciesAndWorseBlack ??
    getAllInacc(report.moves.filter((m) => m.color === 'b'));

  const payload: DiagnosticExportPayload = {
    exportedAt: new Date().toISOString(),
    schemaVersion: '4.4',
    scriptRev: safeMeta.scriptRev ?? null,
    sourceSchemaVersion: report.schemaVersion,
    durationMs: safeMeta.durationMs,
    nodeMode: safeMeta.nodeMode ?? (report.schemaVersion === '4.4' || report.schemaVersion === '4.3'),
    nodesMin: safeMeta.nodesMin ?? null,
    nodesMedian: safeMeta.nodesMedian ?? null,
    nodesMax: safeMeta.nodesMax ?? null,
    nodesCoefficientOfVariation: safeMeta.nodesCoefficientOfVariation ?? null,
    cloudEvalStats: safeMeta.cloudEvalStats ?? null,
    adaptiveThrottleUsed: safeMeta.adaptiveThrottleUsed ?? false,
    adaptiveThrottleReason: safeMeta.adaptiveThrottleReason ?? null,
    matchPerformanceRating: {
      white: report.white.matchPerformanceRating ?? report.white.estimatedRating ?? null,
      black: report.black.matchPerformanceRating ?? report.black.estimatedRating ?? null,
    },
    matchSummaryVerdictAr: report.matchSummaryVerdictAr,
    engineMeta: safeMeta,
    confidenceBreakdown: safeMeta.confidenceBreakdown ?? null,
    sourceDistribution: report.sourceDistribution,
    computeStats: report.computeStats,
    accuracyPreferences: report.accuracyPreferences,
    accuracyComparison: {
      white: report.white.accuracyComparison,
      black: report.black.accuracyComparison,
    },
    classificationCounts: {
      white: { ...report.white.counts },
      black: { ...report.black.counts },
      totalMoves: report.moves.length,
      sumMatches: wSum + bSum === report.moves.length,
    },
    openingAudit: {
      eco: report.opening.eco,
      nameAr: report.opening.nameAr,
      nameEn: report.opening.nameEn,
      exitPly: report.opening.exitPly,
      exitMoveSan: report.opening.exitMoveSan,
      source: report.opening.source,
      matchedPlies: report.opening.matchedPlies,
      loadedEntriesCount: report.opening.loadedEntriesCount,
      firstSixMoves: report.moves.slice(0, 6).map((m) => ({
        ply: m.ply,
        san: m.san,
        isBook: m.isBook,
        eco: m.openingEco,
        phase: m.phase,
      })),
    },
    tablebaseStats: safeMeta.tablebaseStats ?? null,
    tacticsSummary: report.tacticsSummary,
    proMetrics: report.proMetrics,
    strictComparisonCounts: report.strictComparisonCounts,
    audit: report.audit,
    topWorstMovesWhite: sortWorst(report.moves.filter((m) => m.color === 'w')),
    topWorstMovesBlack: sortWorst(report.moves.filter((m) => m.color === 'b')),
    allInaccuraciesAndWorseWhite: allInaccW,
    allInaccuraciesAndWorseBlack: allInaccB,
    criticalMoments,
    ...(options?.compactOnly ? {} : { allMovesCompact }),
    sampleRawPositions,
  };

  return payload;
}

/**
 * Returns sanitized compact JSON details for a single move (ideal for mobile auditing).
 */
export function buildSingleMoveAuditJson(
  report: ComprehensiveReviewReport,
  ply: number,
): Record<string, unknown> | null {
  const move = report.moves.find((m) => m.ply === ply);
  if (!move) return null;
  return {
    schemaVersion: report.schemaVersion,
    scriptRev: report.scriptRev ?? report.engineMeta.scriptRev ?? null,
    engineName: sanitizeSecretText(report.engineMeta.engineName),
    ply: move.ply,
    moveNumber: move.moveNumber,
    color: move.color,
    san: move.san,
    uci: move.uci,
    phase: move.phase,
    isBook: move.isBook,
    forced: move.forced,
    classification: move.classification,
    classificationReasonAr: move.classificationReasonAr,
    confidence: move.confidence ?? null,
    engineChoiceRank: move.engineChoiceRank ?? null,
    sharpness: move.sharpness ?? null,
    goodAlternativesCount: move.goodAlternativesCount ?? null,
    evalDriftCp: move.evalDriftCp ?? null,
    timeLimitedHit: move.timeLimitedHit ?? false,
    pvGapWin12: move.pvGapWin12 ?? null,
    pvGapCp12: move.pvGapCp12 ?? null,
    winBefore: move.winBefore,
    winAfter: move.winAfter,
    winLoss: move.winLoss,
    cpLoss: move.cpLoss,
    mateEvent: move.mateEvent,
    practicalErrorCost: move.practicalErrorCost ?? null,
    mateDelayPlies: move.mateDelayPlies ?? null,
    moveAccuracy: move.moveAccuracy,
    lichessMoveAccuracy: move.lichessMoveAccuracy,
    calibratedMoveAccuracy: move.calibratedMoveAccuracy,
    balancedMoveAccuracy: move.balancedMoveAccuracy,
    bestMoveSan: move.bestMoveSan,
    bestMoveUci: move.bestMoveUci,
    threatMoveSan: move.threatMoveSan,
    threatMoveUci: move.threatMoveUci,
    evalBefore: {
      cpWhite: move.evalBefore.cpWhite,
      mateWhite: move.evalBefore.mateWhite,
      depth: move.evalBefore.depth,
      multiPV: move.evalBefore.multiPV,
      source: move.evalBefore.source,
    },
    evalAfter: {
      cpWhite: move.evalAfter.cpWhite,
      mateWhite: move.evalAfter.mateWhite,
      depth: move.evalAfter.depth,
      multiPV: move.evalAfter.multiPV,
      source: move.evalAfter.source,
    },
    moveTactics: move.moveTactics ?? [],
    refutationTactics: move.refutationTactics ?? [],
    explanationLines: move.explanationLines ?? [
      move.coachCard.line1Ar,
      move.coachCard.line2Ar,
      move.coachCard.line3Ar,
    ],
    classificationRuleCode: move.classificationRuleCode ?? move.rawEngineProof?.classificationRuleCode ?? null,
    rawEngineProof: move.rawEngineProof ?? null,
  };
}
