import { Chess } from 'chess.js';
import type { GamePhase, PieceColor } from '../types/chess';
import type {
  AccuracyFormulaMode,
  MateEvent,
  NormalizedPositionEval,
  PhaseStatsBreakdown,
  PlayerAccuracyComparison,
  ReviewAccuracyPreferences,
  ReviewMoveRecord,
  TablebaseEvalData,
} from './types';

export const ESTIMATED_RATING_DISCLAIMER_AR =
  'تقدير تقريبي لأداء هذه المباراة فقط — وليس تصنيف FIDE أو تقييماً رسمياً.';
export const ESTIMATED_RATING_NO_OPP_NOTE_AR =
  'تقدير تقريبي دون تصنيف خصم في PGN — وليس تصنيف FIDE أو تقييماً رسمياً.';

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Standard win probability curve from White's perspective in centipawns:
 * winWhite = 50 + 50 * (2 / (1 + exp(-0.00368208 * cpWhite)) - 1), clamped to [0, 100].
 */
export function centipawnsToWinWhite(cpWhite: number): number {
  const safeCp = clamp(cpWhite, -4000, 4000);
  const raw = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * safeCp)) - 1);
  return clamp(raw, 0, 100);
}

export function scoreToWinWhite(cpWhite: number | null, mateWhite: number | null): number {
  if (mateWhite !== null) {
    if (mateWhite > 0) return 100;
    if (mateWhite < 0) return 0;
    return (cpWhite ?? 0) >= 0 ? 100 : 0;
  }
  return centipawnsToWinWhite(cpWhite ?? 0);
}

export function winWhiteForMover(winWhite: number, mover: PieceColor): number {
  return mover === 'w' ? winWhite : 100 - winWhite;
}

/**
 * Compares two normalized scores for `mover` (positive = `a` stronger for `mover`).
 * Shorter forced mate beats longer forced mate; avoiding mate beats quicker mate against.
 */
export function compareNormalizedScores(
  a: { cpWhite: number | null; mateWhite: number | null },
  b: { cpWhite: number | null; mateWhite: number | null },
  mover: PieceColor,
): number {
  const sign = mover === 'w' ? 1 : -1;
  const rank = (s: { cpWhite: number | null; mateWhite: number | null }) => {
    if (s.mateWhite !== null) {
      const m = s.mateWhite * sign;
      if (m === 0) return (s.cpWhite ?? 0) * sign >= 0 ? 2_000_000 : -2_000_000;
      if (m > 0) return 1_000_000 - m;
      return -1_000_000 - m;
    }
    return (s.cpWhite ?? 0) * sign;
  };
  return rank(a) - rank(b);
}

/**
 * Legacy simple win-loss helper preserved for standalone unit tests & callers.
 */
export function computeMoveWinLoss(params: {
  winWhiteBefore: number;
  winWhiteAfter: number;
  mover: PieceColor;
  playedUci: string;
  bestMoveUci: string | null;
  depthBefore?: number | null;
  depthAfter?: number | null;
}): {
  winBefore: number;
  winAfter: number;
  rawWinDelta: number;
  winLoss: number;
  horizonProtected: boolean;
} {
  const winBefore = winWhiteForMover(params.winWhiteBefore, params.mover);
  const winAfter = winWhiteForMover(params.winWhiteAfter, params.mover);
  const rawWinDelta = winBefore - winAfter;
  const matchedBest = params.bestMoveUci !== null && params.playedUci === params.bestMoveUci;
  const depthsDiffer =
    params.depthBefore !== undefined &&
    params.depthAfter !== undefined &&
    params.depthBefore !== null &&
    params.depthAfter !== null &&
    params.depthBefore !== params.depthAfter;
  const horizonProtected = matchedBest && rawWinDelta > 0 && (depthsDiffer || rawWinDelta >= 4);
  const winLoss = matchedBest ? 0 : Math.max(0, rawWinDelta);
  return { winBefore, winAfter, rawWinDelta, winLoss, horizonProtected };
}

/**
 * Formats Schema 2.2 Tablebase data (<= 7 pieces) into concise Arabic ground-truth verdict.
 */
export function formatTablebaseVerdictAr(
  tb: TablebaseEvalData | null | undefined,
  mover: PieceColor,
): string | null {
  if (!tb) return null;
  const rawCat = tb.categoryWhite ?? tb.category;
  if (!rawCat) return null;
  const normalized = rawCat.toLowerCase();

  let verdictAr = 'تعادل نظري';
  if (normalized === 'win') {
    verdictAr = tb.categoryWhite
      ? mover === 'w'
        ? 'فوز نظري مؤكد'
        : 'خسارة نظرية'
      : 'فوز نظري مؤكد';
  } else if (normalized === 'loss') {
    verdictAr = tb.categoryWhite
      ? mover === 'w'
        ? 'خسارة نظرية'
        : 'فوز نظري مؤكد'
      : 'خسارة نظرية';
  } else if (normalized === 'cursed-win') {
    verdictAr = 'فوز ملعون (قاعدة 50 نقلة)';
  } else if (normalized === 'blessed-loss') {
    verdictAr = 'خسارة محمية (قاعدة 50 نقلة)';
  }

  const metrics: string[] = [];
  if (tb.dtm !== null) metrics.push(`DTM=${Math.abs(tb.dtm)}`);
  else if (tb.dtmWhite !== null) metrics.push(`DTM=${Math.abs(tb.dtmWhite)}`);
  if (tb.dtz !== null) metrics.push(`DTZ=${Math.abs(tb.dtz)}`);

  return metrics.length > 0 ? `جدول النهايات: ${verdictAr} (${metrics.join(' · ')})` : `جدول النهايات: ${verdictAr}`;
}

/**
 * Bounded perspective-aligned CP delta (D-50F0E3F8):
 * Clamps BOTH best and played white-perspective scores to [-1000, +1000] BEFORE subtraction
 * so ±10000 mate scores and extreme non-mate evaluations can NEVER leak outside [-2000, +2000].
 * Win% / winLoss / mateEvent remain completely separated from this metric.
 */
export function computeBoundedEvalDiffCp(
  bestScoreCpWhite: number | null,
  playedScoreCpWhite: number | null,
  mover: 'w' | 'b',
): number {
  if (bestScoreCpWhite === null || playedScoreCpWhite === null) return 0;
  if (!Number.isFinite(bestScoreCpWhite) || !Number.isFinite(playedScoreCpWhite)) return 0;
  const clampedBestCp = clamp(bestScoreCpWhite, -1000, 1000);
  const clampedPlayedCp = clamp(playedScoreCpWhite, -1000, 1000);
  const rawClampedDiff =
    mover === 'w'
      ? Math.max(0, clampedBestCp - clampedPlayedCp)
      : Math.max(0, clampedPlayedCp - clampedBestCp);
  return Math.round(clamp(rawClampedDiff, 0, 2000));
}

/**
 * v2.2 single-tree & fallback centipawn + win-probability loss calculator.
 * Priority 1: compares `bestScoreCpWhite` vs `playedMoveScoreCpWhite` from the EXACT SAME tree (`evalBefore`).
 * Fallback: compares `evalBefore` vs `evalAfter` only when either same-tree score is missing.
 * Always clamps BOTH bestCp and playedCp to [-1000, +1000] BEFORE computing cpLoss.
 */
export function computeMoveWinAndCpLoss(params: {
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  mover: PieceColor;
  playedUci: string;
  playedSan?: string;
}): {
  winBefore: number;
  winAfter: number;
  rawWinDelta: number;
  winLoss: number;
  bestScoreCpWhite: number | null;
  playedMoveScoreCpWhite: number | null;
  cpLoss: number;
  mateEvent: MateEvent;
  deliveredCheckmate: boolean;
  playedCpMover: number | null;
  bestCpMover: number | null;
  usedRootMoveTree: boolean;
  horizonProtected: boolean;
} {
  const { evalBefore, evalAfter, mover, playedUci, playedSan } = params;
  const sign = mover === 'w' ? 1 : -1;

  let deliveredCheckmate =
    (evalAfter.isTerminal && (evalAfter.terminalType === 'checkmate' || evalAfter.terminalReason === 'checkmate')) ||
    Boolean(playedSan && playedSan.endsWith('#'));
  if (!deliveredCheckmate && evalAfter.fen) {
    try {
      deliveredCheckmate = new Chess(evalAfter.fen).isCheckmate();
    } catch {
      // ignore malformed fen
    }
  }

  const winBefore = winWhiteForMover(evalBefore.winWhite ?? 50, mover);
  const winAfter = deliveredCheckmate ? 100 : winWhiteForMover(evalAfter.winWhite ?? 50, mover);
  const rawWinDelta = winBefore - winAfter;

  const matchedBest = evalBefore.bestMoveUci !== null && evalBefore.bestMoveUci === playedUci;
  const bestScoreCpWhite = evalBefore.bestScoreCpWhite ?? evalBefore.cpWhite;
  const bestCpMover = bestScoreCpWhite !== null ? bestScoreCpWhite * sign : null;

  const hasMatchingRootPlayed =
    (evalBefore.playedMoveScoreCpWhite !== null || evalBefore.playedMoveMateWhite !== null) &&
    (evalBefore.playedMoveUci === null || evalBefore.playedMoveUci === playedUci);

  const usedRootMoveTree = bestScoreCpWhite !== null && (hasMatchingRootPlayed || matchedBest);

  const rootPlayedCpEquiv =
    evalBefore.playedMoveScoreCpWhite ??
    (evalBefore.playedMoveMateWhite !== null
      ? evalBefore.playedMoveMateWhite > 0
        ? 10000 - evalBefore.playedMoveMateWhite * 10
        : evalBefore.playedMoveMateWhite < 0
          ? -10000 - evalBefore.playedMoveMateWhite * 10
          : 0
      : null);

  const playedScoreFromTree = matchedBest
    ? bestScoreCpWhite
    : hasMatchingRootPlayed
      ? rootPlayedCpEquiv
      : null;

  const cpAfterFallback =
    evalAfter.cpWhite ??
    (evalAfter.mateWhite !== null
      ? evalAfter.mateWhite > 0
        ? 10000 - evalAfter.mateWhite * 10
        : evalAfter.mateWhite < 0
          ? -10000 - evalAfter.mateWhite * 10
          : winAfter >= 50
            ? (mover === 'w' ? 10000 : -10000)
            : (mover === 'w' ? -10000 : 10000)
      : null);

  const effectivePlayedCpWhite = deliveredCheckmate
    ? (mover === 'w' ? 10000 : -10000)
    : playedScoreFromTree ?? cpAfterFallback;
  const playedCpMover =
    effectivePlayedCpWhite !== null ? effectivePlayedCpWhite * sign : null;

  // Clamp BOTH bestCp and playedCp to [-1000, +1000] BEFORE subtraction so ±10000 mate scores never pollute cpLoss/ACPL.
  let cpLoss = 0;
  if (!deliveredCheckmate && !matchedBest && bestScoreCpWhite !== null && effectivePlayedCpWhite !== null) {
    cpLoss = Math.min(1000, computeBoundedEvalDiffCp(bestScoreCpWhite, effectivePlayedCpWhite, mover));
  }

  // Horizon protection: only zero out loss when the played move ACTUALLY matched bestMoveUci
  const sameDepth =
    evalBefore.depth !== null &&
    evalAfter.depth !== null &&
    evalBefore.depth === evalAfter.depth;
  const horizonProtected =
    !deliveredCheckmate && matchedBest && rawWinDelta > 0 && (!sameDepth || rawWinDelta >= 4);

  let winLoss: number;
  if (deliveredCheckmate || matchedBest) {
    winLoss = 0;
    cpLoss = 0;
  } else if (usedRootMoveTree && playedScoreFromTree !== null && !evalAfter.isTerminal) {
    const inferredMate =
      evalBefore.playedMoveMateWhite !== null
        ? evalBefore.playedMoveMateWhite
        : Math.abs(playedScoreFromTree) >= 9000
          ? playedScoreFromTree > 0
            ? 1
            : -1
          : null;
    const rootWinWhiteAfter = scoreToWinWhite(playedScoreFromTree, inferredMate);
    const rootWinMoverAfter = winWhiteForMover(rootWinWhiteAfter, mover);
    winLoss = Math.max(0, winBefore - rootWinMoverAfter);
  } else {
    winLoss = Math.max(0, rawWinDelta);
  }

  // Separate mate event tracking (independent of cpLoss clamping)
  const mateBeforeMover = evalBefore.mateWhite !== null ? evalBefore.mateWhite * sign : null;
  const effectiveAfterMateWhite =
    hasMatchingRootPlayed && evalBefore.playedMoveMateWhite !== null
      ? evalBefore.playedMoveMateWhite
      : !hasMatchingRootPlayed || evalBefore.playedMoveScoreCpWhite === null
        ? evalAfter.mateWhite
        : null;
  const mateAfterMover = effectiveAfterMateWhite !== null ? effectiveAfterMateWhite * sign : null;
  const hadForcedMate = mateBeforeMover !== null && mateBeforeMover > 0;
  const stillHasForcedMate = mateAfterMover !== null && mateAfterMover > 0;
  const allowedMateAgainst =
    !deliveredCheckmate &&
    (mateBeforeMover === null || mateBeforeMover >= 0) &&
    mateAfterMover !== null &&
    mateAfterMover < 0;

  let mateEvent: MateEvent = null;
  if (deliveredCheckmate) {
    mateEvent = 'found_mate';
  } else if (allowedMateAgainst) {
    mateEvent = 'allowed_mate';
  } else if (hadForcedMate) {
    if (stillHasForcedMate) {
      mateEvent =
        mateAfterMover > mateBeforeMover + 4 ? 'delayed_mate' : 'found_mate';
    } else if (
      (playedCpMover !== null && playedCpMover >= 400) ||
      (playedCpMover === null && winAfter >= 85)
    ) {
      mateEvent = 'lost_mate_to_position';
    } else {
      mateEvent = 'missed_mate';
    }
  } else if (stillHasForcedMate) {
    mateEvent = 'found_mate';
  }

  return {
    winBefore,
    winAfter,
    rawWinDelta,
    winLoss,
    bestScoreCpWhite,
    playedMoveScoreCpWhite: effectivePlayedCpWhite,
    cpLoss,
    mateEvent,
    deliveredCheckmate,
    playedCpMover,
    bestCpMover,
    usedRootMoveTree,
    horizonProtected,
  };
}

/**
 * Pure Lichess Win% move accuracy formula:
 * clamp(103.1668 * exp(-0.04354 * winLoss) - 3.1669, 0, 100)
 */
export function computeLichessMoveAccuracy(winLoss: number): number {
  const safeLoss = Math.max(0, winLoss);
  const raw = 103.1668 * Math.exp(-0.04354 * safeLoss) - 3.1669;
  return clamp(raw, 0, 100);
}

/**
 * Balanced move accuracy formula ("متوازن"):
 * Moderate blend between Win% loss and capped centipawn loss (cap 600cp).
 */
export function computeBalancedMoveAccuracy(winLoss: number, cpLoss: number): number {
  const safeWinLoss = Math.max(0, winLoss);
  const cappedCpLoss = Math.min(600, Math.max(0, cpLoss));
  const cpEquivalentLoss = cappedCpLoss / 22.0;
  const effectiveLoss = Math.max(safeWinLoss, 0.65 * safeWinLoss + 0.35 * cpEquivalentLoss);
  const raw = 103.1668 * Math.exp(-0.04354 * effectiveLoss) - 3.1669;
  return clamp(raw, 0, 100);
}

/**
 * Strict CAPS / Calibrated move accuracy formula ("CAPS المشدد"):
 * Combines Win% loss with progressive centipawn loss penalty in winning (+300cp+)
 * positions AND explicitly penalizes `lost_mate_to_position` (8%-12% win-loss equivalent)
 * so sloppy winning endgames or lost forced mates never receive inflated 99%+ accuracy.
 */
export function computeCalibratedMoveAccuracy(
  winLoss: number,
  cpLoss: number,
  bestCpMover: number | null = null,
  mateEvent: MateEvent = null,
): number {
  const safeWinLoss = clamp(winLoss, 0, 100);
  const cappedCpLoss = clamp(cpLoss, 0, 600);
  const winningExcess = bestCpMover !== null && bestCpMover >= 300 ? Math.min(700, bestCpMover - 300) / 700 : 0;
  const cpDivisor = 18.0 - winningExcess * 3.5; // 18.0 normally, tightened down to 14.5 in +10 positions
  const cpEquivalentLoss = cappedCpLoss / cpDivisor;
  const cpWeight = 0.55 + winningExcess * 0.2;
  const winWeight = 1 - cpWeight;
  let effectiveLoss = Math.max(
    safeWinLoss,
    winWeight * safeWinLoss + cpWeight * cpEquivalentLoss,
  );
  if (mateEvent === 'lost_mate_to_position') {
    const progressiveBoost = 9.5 + Math.min(2.5, cappedCpLoss / 120);
    effectiveLoss = Math.max(effectiveLoss, progressiveBoost);
  } else if (mateEvent === 'delayed_mate') {
    effectiveLoss = Math.max(effectiveLoss, 3.0 + cappedCpLoss / 35.0);
  } else if (mateEvent === 'missed_mate' || mateEvent === 'allowed_mate') {
    effectiveLoss = Math.max(effectiveLoss, 18.0);
  }
  const raw = 103.1668 * Math.exp(-0.04354 * effectiveLoss) - 3.1669;
  return clamp(raw, 0, 100);
}

export function selectMoveAccuracyByFormula(
  formula: AccuracyFormulaMode,
  calibrated: number | null,
  balanced: number | null,
  lichess: number | null,
): number | null {
  if (formula === 'lichess') return lichess;
  if (formula === 'balanced') return balanced;
  return calibrated;
}

export function computeMoveAccuracy(winLoss: number): number {
  return computeLichessMoveAccuracy(winLoss);
}

function stdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function aggregateAccuracySlice(
  moves: Array<Pick<ReviewMoveRecord, 'ply' | 'moveAccuracy' | 'cpLoss' | 'isBook' | 'forced'>>,
  getMoveAcc: (m: Pick<ReviewMoveRecord, 'ply' | 'moveAccuracy' | 'cpLoss' | 'isBook' | 'forced'>) => number | null,
  allWinWhiteSeries: number[],
): {
  combined: number | null;
  rawMean: number | null;
  weightedMean: number | null;
  harmonicMean: number | null;
  acpl: number | null;
} {
  if (moves.length === 0) {
    return { combined: null, rawMean: null, weightedMean: null, harmonicMean: null, acpl: null };
  }

  const accValues: number[] = [];
  for (const m of moves) {
    const val = getMoveAcc(m);
    if (val === null) {
      return { combined: null, rawMean: null, weightedMean: null, harmonicMean: null, acpl: null };
    }
    accValues.push(val);
  }

  let rawSum = 0;
  let weightedSum = 0;
  let weightTotal = 0;
  let harmonicReciprocalSum = 0;
  let cpLossSum = 0;
  let cpLossCount = 0;
  const windowHalf = 2;

  for (let idx = 0; idx < moves.length; idx++) {
    const m = moves[idx];
    const acc = accValues[idx];
    rawSum += acc;

    const centerIdx = clamp(m.ply - 1, 0, Math.max(0, allWinWhiteSeries.length - 1));
    const start = Math.max(0, centerIdx - windowHalf);
    const end = Math.min(allWinWhiteSeries.length, centerIdx + windowHalf + 1);
    const slice = allWinWhiteSeries.slice(start, end);
    const volatilityWeight = clamp(stdDev(slice), 0.5, 8);

    weightedSum += acc * volatilityWeight;
    weightTotal += volatilityWeight;
    harmonicReciprocalSum += 1 / Math.max(10, acc);

    if (m.cpLoss !== null) {
      cpLossSum += Math.min(1000, Math.max(0, m.cpLoss));
      cpLossCount++;
    }
  }

  const rawMean = Math.round((rawSum / moves.length) * 10) / 10;
  const weightedMean = Math.round((weightTotal > 0 ? weightedSum / weightTotal : 0) * 10) / 10;
  const harmonicMean = Math.round((harmonicReciprocalSum > 0 ? moves.length / harmonicReciprocalSum : 0) * 10) / 10;
  const combined = Math.round(clamp(0.65 * weightedMean + 0.35 * rawMean, 0, 100) * 10) / 10;
  const acpl = cpLossCount > 0 ? Math.round((cpLossSum / cpLossCount) * 10) / 10 : null;

  return { combined, rawMean, weightedMean, harmonicMean, acpl };
}

/**
 * Legacy helper preserved for direct calls/tests; aggregates `moveAccuracy`.
 */
export function computePlayerGameAccuracy(
  playerMoves: Array<
    Pick<ReviewMoveRecord, 'ply' | 'moveAccuracy' | 'isBook'> & {
      forced?: boolean;
      cpLoss?: number | null;
    }
  >,
  allWinWhiteSeries: number[],
): number | null {
  return aggregateAccuracySlice(
    playerMoves.map((m) => ({
      ply: m.ply,
      moveAccuracy: m.moveAccuracy,
      cpLoss: m.cpLoss ?? null,
      isBook: m.isBook,
      forced: m.forced ?? false,
    })),
    (m) => m.moveAccuracy,
    allWinWhiteSeries,
  ).combined;
}

export function computeDetailedPlayerAccuracy(params: {
  playerMoves: ReviewMoveRecord[];
  allWinWhiteSeries: number[];
  preferences: ReviewAccuracyPreferences;
  accuracyBlocked: boolean;
}): PlayerAccuracyComparison {
  const { playerMoves, allWinWhiteSeries, preferences, accuracyBlocked } = params;
  const bookMovesCount = playerMoves.filter((m) => m.isBook).length;
  const forcedMovesCount = playerMoves.filter((m) => m.forced).length;

  const nonForcedAll = playerMoves.filter((m) => !m.forced);
  const nonBookNonForced = playerMoves.filter((m) => !m.isBook && !m.forced);
  const activeMoves = preferences.excludeBookFromAccuracy ? nonBookNonForced : nonForcedAll;

  const buildPhaseBreakdown = (phase: GamePhase): PhaseStatsBreakdown => {
    const phaseAll = playerMoves.filter((m) => m.phase === phase);
    const startPly = phaseAll.length > 0 ? phaseAll[0].ply : null;
    const endPly = phaseAll.length > 0 ? phaseAll[phaseAll.length - 1].ply : null;
    const phaseCandidates = phaseAll.filter(
      (m) => !m.forced && (!preferences.excludeBookFromAccuracy || !m.isBook),
    );
    const insufficientSample = phaseCandidates.length < 3;

    if (accuracyBlocked || insufficientSample) {
      return {
        accuracy: null,
        balancedAccuracy: null,
        lichessAccuracy: null,
        acpl: null,
        moveCount: phaseAll.length,
        startPly,
        endPly,
        insufficientSample: true,
      };
    }

    const calSlice = aggregateAccuracySlice(
      phaseCandidates,
      (m) => (m as ReviewMoveRecord).calibratedMoveAccuracy,
      allWinWhiteSeries,
    );
    const balSlice = aggregateAccuracySlice(
      phaseCandidates,
      (m) => (m as ReviewMoveRecord).balancedMoveAccuracy,
      allWinWhiteSeries,
    );
    const licSlice = aggregateAccuracySlice(
      phaseCandidates,
      (m) => (m as ReviewMoveRecord).lichessMoveAccuracy,
      allWinWhiteSeries,
    );

    const activeAccuracy = selectMoveAccuracyByFormula(
      preferences.accuracyFormula,
      calSlice.combined,
      balSlice.combined,
      licSlice.combined,
    );

    return {
      accuracy: activeAccuracy,
      balancedAccuracy: balSlice.combined,
      lichessAccuracy: licSlice.combined,
      acpl: calSlice.acpl ?? balSlice.acpl ?? licSlice.acpl,
      moveCount: phaseAll.length,
      startPly,
      endPly,
      insufficientSample: false,
    };
  };

  if (accuracyBlocked || playerMoves.length === 0) {
    return {
      calibratedAccuracy: null,
      balancedAccuracy: null,
      lichessAccuracy: null,
      acpl: null,
      rawMean: null,
      weightedMean: null,
      harmonicMean: null,
      calibratedWithBook: null,
      calibratedExcludingBook: null,
      evaluatedMovesCount: activeMoves.length,
      bookMovesCount,
      forcedMovesCount,
      opening: buildPhaseBreakdown('opening'),
      middlegame: buildPhaseBreakdown('middlegame'),
      endgame: buildPhaseBreakdown('endgame'),
    };
  }

  const calExclBook = aggregateAccuracySlice(
    nonBookNonForced,
    (m) => (m as ReviewMoveRecord).calibratedMoveAccuracy,
    allWinWhiteSeries,
  );
  const calWithBook = aggregateAccuracySlice(
    nonForcedAll,
    (m) => (m as ReviewMoveRecord).calibratedMoveAccuracy,
    allWinWhiteSeries,
  );
  const balActive = aggregateAccuracySlice(
    activeMoves,
    (m) => (m as ReviewMoveRecord).balancedMoveAccuracy,
    allWinWhiteSeries,
  );
  const licActive = aggregateAccuracySlice(
    activeMoves,
    (m) => (m as ReviewMoveRecord).lichessMoveAccuracy,
    allWinWhiteSeries,
  );

  const selectedCal = preferences.excludeBookFromAccuracy ? calExclBook : calWithBook;
  const activeFormulaAgg =
    preferences.accuracyFormula === 'lichess'
      ? licActive
      : preferences.accuracyFormula === 'balanced'
        ? balActive
        : selectedCal;

  return {
    calibratedAccuracy: selectedCal.combined,
    balancedAccuracy: balActive.combined,
    lichessAccuracy: licActive.combined,
    acpl: selectedCal.acpl ?? balActive.acpl ?? licActive.acpl,
    rawMean: activeFormulaAgg.rawMean,
    weightedMean: activeFormulaAgg.weightedMean,
    harmonicMean: activeFormulaAgg.harmonicMean,
    calibratedWithBook: calWithBook.combined,
    calibratedExcludingBook: calExclBook.combined,
    evaluatedMovesCount: activeMoves.length,
    bookMovesCount,
    forcedMovesCount,
    opening: buildPhaseBreakdown('opening'),
    middlegame: buildPhaseBreakdown('middlegame'),
    endgame: buildPhaseBreakdown('endgame'),
  };
}

/**
 * Computes an approximate per-game Performance Rating ("تقييم الأداء التقديري")
 * incorporating accuracy, ACPL, severe errors/lost mates, and PGN opponent Elo when present.
 * Strictly capped (<= 2350) when opponent Elo is missing from PGN to avoid 2850+ inflation.
 */
export function computeEstimatedPerformanceRatingWithNote(params: {
  overallAccuracy: number | null;
  openingAccuracy: number | null;
  middlegameAccuracy: number | null;
  endgameAccuracy: number | null;
  acpl: number | null;
  evaluatedMovesCount: number;
  accuracyBlocked: boolean;
  opponentElo?: number | null;
  blunderCount?: number;
  mistakeCount?: number;
  missCount?: number;
  lostOrMissedMateCount?: number;
}): { rating: number | null; noteAr: string } {
  const hasOppElo =
    typeof params.opponentElo === 'number' &&
    Number.isFinite(params.opponentElo) &&
    params.opponentElo >= 100;
  const noteAr = hasOppElo ? ESTIMATED_RATING_DISCLAIMER_AR : ESTIMATED_RATING_NO_OPP_NOTE_AR;

  if (
    params.accuracyBlocked ||
    params.overallAccuracy === null ||
    params.evaluatedMovesCount < 4
  ) {
    return { rating: null, noteAr };
  }

  const phaseValues = [
    params.openingAccuracy,
    params.middlegameAccuracy,
    params.endgameAccuracy,
  ].filter((v): v is number => v !== null && Number.isFinite(v));

  const phaseBlend =
    phaseValues.length > 0
      ? phaseValues.reduce((s, v) => s + v, 0) / phaseValues.length
      : params.overallAccuracy;

  const effectiveAcc = clamp(0.72 * params.overallAccuracy + 0.28 * phaseBlend, 0, 100);

  let rating = 450 + Math.pow(effectiveAcc / 100, 2.3) * 2050;
  if (params.acpl !== null) {
    const acplAdj = clamp((28 - params.acpl) * 4.2, -240, 70);
    rating += acplAdj;
  }

  const blunders = params.blunderCount ?? 0;
  const mistakes = params.mistakeCount ?? 0;
  const misses = params.missCount ?? 0;
  const mateLosses = params.lostOrMissedMateCount ?? 0;
  const errorPenalty = blunders * 75 + mistakes * 40 + misses * 35 + mateLosses * 65;
  rating -= errorPenalty;

  if (hasOppElo && params.opponentElo) {
    const perfOffset = clamp((effectiveAcc - 78) * 16 - errorPenalty * 0.35, -450, 450);
    const anchored = params.opponentElo + perfOffset;
    rating = 0.45 * rating + 0.55 * anchored;
    const maxCap = Math.min(2850, params.opponentElo + 500);
    return {
      rating: Math.round(clamp(rating, 400, maxCap) / 10) * 10,
      noteAr,
    };
  }

  return {
    rating: Math.round(clamp(rating, 400, 2350) / 10) * 10,
    noteAr,
  };
}

export function computeEstimatedPerformanceRating(params: {
  overallAccuracy: number | null;
  openingAccuracy: number | null;
  middlegameAccuracy: number | null;
  endgameAccuracy: number | null;
  acpl: number | null;
  evaluatedMovesCount: number;
  accuracyBlocked: boolean;
  opponentElo?: number | null;
  blunderCount?: number;
  mistakeCount?: number;
  missCount?: number;
  lostOrMissedMateCount?: number;
}): number | null {
  return computeEstimatedPerformanceRatingWithNote(params).rating;
}

/**
 * Determines exact game phase (opening / middlegame / endgame):
 * - Endgame: non-pawn material per side <= 13 OR total minor+major pieces <= 4
 * - Opening: while in book OR up to move 10 (ply <= 20) before major piece trades (queens >= 2 and totalNonPawn >= 50)
 * - Middlegame: otherwise
 */
export function detectStrictGamePhase(fen: string, ply: number, isBook: boolean): GamePhase {
  const boardPart = fen.trim().split(/\s+/)[0] ?? '';
  const values: Record<string, number> = { q: 9, r: 5, b: 3, n: 3 };
  let whiteNonPawn = 0;
  let blackNonPawn = 0;
  let minorMajorPieceCount = 0;
  let queens = 0;

  for (const ch of boardPart) {
    const lower = ch.toLowerCase();
    const val = values[lower];
    if (!val) continue;
    minorMajorPieceCount++;
    if (lower === 'q') queens++;
    if (ch >= 'A' && ch <= 'Z') whiteNonPawn += val;
    else blackNonPawn += val;
  }

  if (whiteNonPawn <= 13 || blackNonPawn <= 13 || minorMajorPieceCount <= 4) {
    return 'endgame';
  }

  const totalNonPawn = whiteNonPawn + blackNonPawn;
  if (isBook || (ply <= 20 && queens >= 2 && totalNonPawn >= 50)) {
    return 'opening';
  }

  return 'middlegame';
}

export function formatScoreShortAr(cpWhite: number | null, mateWhite: number | null): string {
  if (mateWhite !== null) {
    if (mateWhite === 0) return (cpWhite ?? 0) >= 0 ? '+#' : '-#';
    return mateWhite > 0 ? `+M${mateWhite}` : `-M${Math.abs(mateWhite)}`;
  }
  if (cpWhite === null) return '—';
  const pawns = cpWhite / 100;
  if (Math.abs(pawns) < 0.05) return '0.0';
  return pawns > 0 ? `+${pawns.toFixed(1)}` : pawns.toFixed(1);
}

