import type { GamePhase, PieceColor } from '../types/chess';
import type {
  NormalizedPositionEval,
  PhaseStatsBreakdown,
  PlayerAccuracyComparison,
  ReviewAccuracyPreferences,
  ReviewMoveRecord,
} from './types';

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Standard Chess.com win probability curve from White's perspective in centipawns:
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
 * v2.1 single-tree & fallback centipawn + win-probability loss calculator.
 * Uses `bestScoreCpWhite` vs `playedMoveScoreCpWhite` from the EXACT SAME search tree & depth
 * whenever available, eliminating cross-ply horizon bias.
 */
export function computeMoveWinAndCpLoss(params: {
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  mover: PieceColor;
  playedUci: string;
}): {
  winBefore: number;
  winAfter: number;
  rawWinDelta: number;
  winLoss: number;
  bestScoreCpWhite: number | null;
  playedMoveScoreCpWhite: number | null;
  cpLoss: number;
  usedRootMoveTree: boolean;
  horizonProtected: boolean;
} {
  const { evalBefore, evalAfter, mover, playedUci } = params;
  const winBefore = winWhiteForMover(evalBefore.winWhite ?? 50, mover);
  const winAfter = winWhiteForMover(evalAfter.winWhite ?? 50, mover);
  const rawWinDelta = winBefore - winAfter;

  const matchedBest = evalBefore.bestMoveUci !== null && evalBefore.bestMoveUci === playedUci;
  const bestScoreCpWhite = evalBefore.bestScoreCpWhite ?? evalBefore.cpWhite;

  const hasMatchingRootPlayed =
    evalBefore.playedMoveScoreCpWhite !== null &&
    (evalBefore.playedMoveUci === null || evalBefore.playedMoveUci === playedUci);

  const usedRootMoveTree = bestScoreCpWhite !== null && (hasMatchingRootPlayed || matchedBest);

  const playedScoreFromTree = matchedBest
    ? bestScoreCpWhite
    : hasMatchingRootPlayed
      ? evalBefore.playedMoveScoreCpWhite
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

  const effectivePlayedCpWhite = playedScoreFromTree ?? cpAfterFallback;

  let cpLoss = 0;
  if (!matchedBest && bestScoreCpWhite !== null && effectivePlayedCpWhite !== null) {
    cpLoss =
      mover === 'w'
        ? Math.max(0, bestScoreCpWhite - effectivePlayedCpWhite)
        : Math.max(0, effectivePlayedCpWhite - bestScoreCpWhite);
  }

  // Horizon protection: only zero out loss when the played move ACTUALLY matched bestMoveUci
  // (never silently mask errors when playedUci !== bestMoveUci across differing depths).
  const sameDepth =
    evalBefore.depth !== null &&
    evalAfter.depth !== null &&
    evalBefore.depth === evalAfter.depth;
  const horizonProtected = matchedBest && rawWinDelta > 0 && (!sameDepth || rawWinDelta >= 4);

  let winLoss: number;
  if (matchedBest) {
    winLoss = 0;
    cpLoss = 0;
  } else if (usedRootMoveTree && playedScoreFromTree !== null && !evalAfter.isTerminal) {
    const inferredMate =
      Math.abs(playedScoreFromTree) >= 9000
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

  return {
    winBefore,
    winAfter,
    rawWinDelta,
    winLoss,
    bestScoreCpWhite,
    playedMoveScoreCpWhite: effectivePlayedCpWhite,
    cpLoss,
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
 * Calibrated CAPS-like move accuracy formula:
 * Combines Win% loss with explicit capped centipawn loss (cap 600cp) so blunders/misses
 * in already-winning positions (+4..+12) do NOT get inflated ~96% scores.
 */
export function computeCalibratedMoveAccuracy(winLoss: number, cpLoss: number): number {
  const safeWinLoss = Math.max(0, winLoss);
  const cappedCpLoss = Math.min(600, Math.max(0, cpLoss));
  const cpEquivalentLoss = cappedCpLoss / 18.0;
  const effectiveLoss = Math.max(safeWinLoss, 0.45 * safeWinLoss + 0.55 * cpEquivalentLoss);
  const raw = 103.1668 * Math.exp(-0.04354 * effectiveLoss) - 3.1669;
  return clamp(raw, 0, 100);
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
    const volatilityWeight = clamp(stdDev(slice), 0.5, 12);

    weightedSum += acc * volatilityWeight;
    weightTotal += volatilityWeight;
    harmonicReciprocalSum += 1 / Math.max(0.5, acc);

    if (m.cpLoss !== null) {
      cpLossSum += Math.min(1000, Math.max(0, m.cpLoss));
      cpLossCount++;
    }
  }

  const rawMean = Math.round((rawSum / moves.length) * 10) / 10;
  const weightedMean = Math.round((weightTotal > 0 ? weightedSum / weightTotal : 0) * 10) / 10;
  const harmonicMean = Math.round((harmonicReciprocalSum > 0 ? moves.length / harmonicReciprocalSum : 0) * 10) / 10;
  const combined = Math.round(clamp(0.5 * (weightedMean + harmonicMean), 0, 100) * 10) / 10;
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
      (m) =>
        preferences.accuracyFormula === 'lichess'
          ? (m as ReviewMoveRecord).lichessMoveAccuracy
          : (m as ReviewMoveRecord).calibratedMoveAccuracy,
      allWinWhiteSeries,
    );
    const licSlice = aggregateAccuracySlice(
      phaseCandidates,
      (m) => (m as ReviewMoveRecord).lichessMoveAccuracy,
      allWinWhiteSeries,
    );

    return {
      accuracy: calSlice.combined,
      lichessAccuracy: licSlice.combined,
      acpl: calSlice.acpl,
      moveCount: phaseAll.length,
      startPly,
      endPly,
      insufficientSample: false,
    };
  };

  if (accuracyBlocked || playerMoves.length === 0) {
    return {
      calibratedAccuracy: null,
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
  const licActive = aggregateAccuracySlice(
    activeMoves,
    (m) => (m as ReviewMoveRecord).lichessMoveAccuracy,
    allWinWhiteSeries,
  );

  const selectedCal = preferences.excludeBookFromAccuracy ? calExclBook : calWithBook;
  const activeFormulaAgg =
    preferences.accuracyFormula === 'lichess' ? licActive : selectedCal;

  return {
    calibratedAccuracy: selectedCal.combined,
    lichessAccuracy: licActive.combined,
    acpl: selectedCal.acpl ?? licActive.acpl,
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
