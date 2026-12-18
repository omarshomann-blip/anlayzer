import { Chess } from 'chess.js';
import type {
  AnalyzedMove,
  ClassificationCounts,
  MoveClassification,
  PhaseAccuracy,
  PieceColor,
  PlayerSummary,
  PVLine,
  ScoreValue,
} from '../types/chess';
import { computeMaterialBalance, PIECE_VALUES } from './chessLogic';

export function clamp(min: number, max: number, value: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Normalizes Stockfish UCI score (which is ALWAYS from the side-to-move's perspective)
 * into White's perspective (positive = good for White, negative = good for Black).
 */
export function normalizeScoreToWhite(
  rawScore: { cp?: number | null; mate?: number | null },
  turn: PieceColor,
): ScoreValue {
  const sign = turn === 'w' ? 1 : -1;
  if (rawScore.mate !== null && rawScore.mate !== undefined) {
    return {
      cp: null,
      mate: rawScore.mate * sign,
    };
  }
  return {
    cp: (rawScore.cp ?? 0) * sign,
    mate: null,
  };
}

/**
 * Converts a White-perspective ScoreValue into the specified player's perspective.
 */
export function scoreForPlayer(scoreWhite: ScoreValue, player: PieceColor): ScoreValue {
  if (player === 'w') return scoreWhite;
  return {
    cp: scoreWhite.cp !== null ? -scoreWhite.cp : null,
    mate: scoreWhite.mate !== null ? -scoreWhite.mate : null,
  };
}

/**
 * Converts centipawns (from a given player's perspective) to win percentage [0..100]
 * using the standard logistic curve:
 * winPercent = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * centipawns)) - 1)
 */
export function centipawnsToWinPercent(centipawns: number): number {
  const clampedCp = clamp(-4000, 4000, centipawns);
  const raw = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clampedCp)) - 1);
  return clamp(0, 100, raw);
}

/**
 * Converts a ScoreValue (in White's perspective) to win% for the target player.
 * Forced mates map to 100% (winning) or 0% (losing).
 */
export function scoreToWinPercent(scoreWhite: ScoreValue, perspective: PieceColor = 'w'): number {
  const s = scoreForPlayer(scoreWhite, perspective);
  if (s.mate !== null) {
    if (s.mate === 0) {
      return (s.cp ?? 0) >= 0 ? 100 : 0;
    }
    if (s.mate > 0) return 100;
    if (s.mate < 0) return 0;
    return 50;
  }
  return centipawnsToWinPercent(s.cp ?? 0);
}

/**
 * Compares two scores from the perspective of `player`.
 * Positive return value means `a` is better than `b` for `player`.
 * Shorter forced mates beat longer forced mates; avoiding mate beats getting mated in fewer moves.
 */
export function compareScoresForPlayer(aWhite: ScoreValue, bWhite: ScoreValue, player: PieceColor): number {
  const a = scoreForPlayer(aWhite, player);
  const b = scoreForPlayer(bWhite, player);

  const rankValue = (s: ScoreValue): number => {
    if (s.mate !== null) {
      if (s.mate === 0) return (s.cp ?? 0) >= 0 ? 2_000_000 : -2_000_000;
      if (s.mate > 0) return 1_000_000 - s.mate; // mate in 1 > mate in 5
      if (s.mate < 0) return -1_000_000 - s.mate; // mated in 5 (-1000000 - (-5)) > mated in 1 (-1000000 - (-1))
      return 0;
    }
    return s.cp ?? 0;
  };

  return rankValue(a) - rankValue(b);
}

/**
 * Formats a White-perspective score for display (always from White's perspective, LTR).
 */
export function formatEvalDisplay(scoreWhite: ScoreValue): string {
  if (scoreWhite.mate !== null) {
    if (scoreWhite.mate === 0) {
      return (scoreWhite.cp ?? 0) >= 0 ? '+#' : '-#';
    }
    const absM = Math.abs(scoreWhite.mate);
    return scoreWhite.mate > 0 ? `+M${absM}` : `-M${absM}`;
  }
  const pawns = (scoreWhite.cp ?? 0) / 100;
  if (Math.abs(pawns) < 0.05) return '0.0';
  return pawns > 0 ? `+${pawns.toFixed(1)}` : pawns.toFixed(1);
}

/**
 * Computes move accuracy [0..100] from winLoss using the exact Chess.com-style exponential formula:
 * moveAccuracy = clamp(0, 100, 103.1668 * Math.exp(-0.04354 * winLoss) - 3.1669)
 */
export function calculateMoveAccuracy(winLoss: number): number {
  const safeLoss = Math.max(0, winLoss);
  const raw = 103.1668 * Math.exp(-0.04354 * safeLoss) - 3.1669;
  return clamp(0, 100, raw);
}

/**
 * Detects whether a move represents a real material sacrifice:
 * 1. The move captures with a higher-value piece on a defended square, OR places a higher-value piece
 *    on an attacked square where it can be taken for a net material loss,
 * 2. Without immediate equivalent material compensation on the next ply (or captures a piece of lesser value).
 */
export function isRealSacrifice(
  fenBefore: string,
  fenAfter: string,
  from: string,
  to: string,
  piece: string,
  captured?: string,
  afterPvUci?: string[],
): boolean {
  const movedValue = PIECE_VALUES[piece.toLowerCase()] ?? 0;
  if (movedValue < 3) return false; // Pawn moves are not counted as piece sacrifices for Brilliant

  const matBefore = computeMaterialBalance(fenBefore);
  const matAfter = computeMaterialBalance(fenAfter);
  const chessAfter = new Chess(fenAfter);
  const mover: PieceColor = chessAfter.turn() === 'w' ? 'b' : 'w';

  const moverDeltaImmediate = mover === 'w' ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

  // Check if opponent's best response (or a legal capture on `to`) captures the moved piece or leaves mover down material
  const legalResponses = chessAfter.moves({ verbose: true });
  const capturesOnDestination = legalResponses.filter((m) => m.to === to && m.captured);
  const bestCaptureGain = capturesOnDestination.reduce((max, m) => {
    const val = PIECE_VALUES[m.captured ?? ''] ?? 0;
    return Math.max(max, val);
  }, 0);

  // Case A: Captured a piece of strictly lesser value on a square where our piece can be recaptured
  const capturedVal = captured ? (PIECE_VALUES[captured] ?? 0) : 0;
  if (captured && movedValue > capturedVal && bestCaptureGain >= movedValue) {
    return true;
  }

  // Case B: Non-capture or equal-capture where the moved piece is left hanging on `to` or another higher-value piece is left en prise
  if (capturesOnDestination.length > 0 && bestCaptureGain >= 3 && movedValue - capturedVal >= 2) {
    return true;
  }

  // Case C: Check if the best PV after the move actually captures material from the mover
  if (afterPvUci && afterPvUci.length > 0) {
    const firstReply = legalResponses.find((m) => `${m.from}${m.to}${m.promotion ?? ''}` === afterPvUci[0]);
    if (firstReply && firstReply.captured) {
      const lostVal = PIECE_VALUES[firstReply.captured] ?? 0;
      if (lostVal >= 3 && moverDeltaImmediate - lostVal <= -2) {
        return true;
      }
    }
  }

  // Ignore simple promotions or non-sacrificial checks
  void from;
  return false;
}

export interface ClassifyMoveInput {
  isBook: boolean;
  depth: number;
  color: PieceColor;
  playedUci: string;
  fenBefore: string;
  fenAfter: string;
  from: string;
  to: string;
  piece: string;
  captured?: string;
  scoreBefore: ScoreValue; // White's perspective
  scoreAfter: ScoreValue; // White's perspective
  linesBefore: PVLine[]; // sorted MultiPV 1, 2, ...
  afterPvUci: string[];
  prevMoveClassification?: MoveClassification;
  prevMoveWinLoss?: number;
}

export interface ClassifyMoveOutput {
  classification: MoveClassification;
  winBefore: number;
  winAfter: number;
  winLoss: number;
  moveAccuracy: number;
}

/**
 * Classifies a move into one of the 10 standard categories using exact Chess.com-style math.
 */
export function classifyMove(input: ClassifyMoveInput): ClassifyMoveOutput {
  const {
    isBook,
    depth,
    color,
    playedUci,
    fenBefore,
    fenAfter,
    from,
    to,
    piece,
    captured,
    scoreBefore,
    scoreAfter,
    linesBefore,
    afterPvUci,
    prevMoveClassification,
    prevMoveWinLoss = 0,
  } = input;

  const pv1 = linesBefore[0];
  const pv2 = linesBefore[1];
  const bestMoveUci = pv1?.movesUci[0] ?? null;
  const bestScoreBefore = pv1?.score ?? scoreBefore;

  const winBefore = scoreToWinPercent(bestScoreBefore, color);
  const rawWinAfter = scoreToWinPercent(scoreAfter, color);

  // If the played move matches the engine's #1 choice, winLoss is 0 directly.
  const isEngineTopMove = bestMoveUci !== null && playedUci === bestMoveUci;
  const winAfter = isEngineTopMove ? winBefore : rawWinAfter;
  const winLoss = isEngineTopMove ? 0 : Math.max(0, winBefore - winAfter);
  const moveAccuracy = isBook ? 100 : calculateMoveAccuracy(winLoss);

  // 1. Book move
  if (isBook) {
    return {
      classification: 'book',
      winBefore,
      winAfter: winBefore,
      winLoss: 0,
      moveAccuracy: 100,
    };
  }

  // Evaluate mate swings
  const beforeForMover = scoreForPlayer(bestScoreBefore, color);
  const afterForMover = scoreForPlayer(scoreAfter, color);
  const hadForcedMate = beforeForMover.mate !== null && beforeForMover.mate > 0;
  const stillHasForcedMate = afterForMover.mate !== null && afterForMover.mate > 0;
  const allowedNewForcedMate =
    (beforeForMover.mate === null || beforeForMover.mate > 0) &&
    afterForMover.mate !== null &&
    afterForMover.mate < 0;

  // Missed mate turning into draw/loss
  const missedForcedMateToNonWin =
    hadForcedMate &&
    !stillHasForcedMate &&
    ((afterForMover.mate !== null && afterForMover.mate < 0) || (afterForMover.cp ?? 0) < 350);

  // 2. Brilliant (!!):
  // - Real material sacrifice
  // - Maintains advantage or equality (winLoss <= 2)
  // - Wasn't already completely lost (< 15% win) or crushing (> +10 pawns)
  // - Close to engine top choice (winLoss <= 2) and depth >= 14 (or depth >= 12 when fast preset is chosen)
  const moverCpBefore = beforeForMover.cp ?? (beforeForMover.mate && beforeForMover.mate > 0 ? 1500 : -1500);
  const notCompletelyLostOrCrushing = winBefore >= 20 && moverCpBefore <= 1000 && !hadForcedMate;
  const sac = isRealSacrifice(fenBefore, fenAfter, from, to, piece, captured, afterPvUci);
  if (
    sac &&
    winLoss <= 2 &&
    winAfter >= 45 &&
    notCompletelyLostOrCrushing &&
    (depth >= 14 || isEngineTopMove)
  ) {
    return { classification: 'brilliant', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 3. Great (!):
  // Only move that saves or wins the position: #1 engine move AND gap between pv1 and pv2 >= 15% win%
  if (isEngineTopMove && pv2) {
    const pv1Win = scoreToWinPercent(pv1.score, color);
    const pv2Win = scoreToWinPercent(pv2.score, color);
    if (pv1Win - pv2Win >= 15 && winBefore >= 35) {
      return { classification: 'great', winBefore, winAfter, winLoss, moveAccuracy };
    }
  }

  // 4. Best: matches #1 engine choice or winLoss <= 0.5
  if (isEngineTopMove || winLoss <= 0.5) {
    return { classification: 'best', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 5. Miss (Checking before Mistake/Blunder when opponent just erred):
  // Opponent just made a Mistake/Blunder/Miss giving a clear advantage or mate,
  // and player failed to punish it, losing >= 15% of available win%.
  const opponentJustErred =
    prevMoveClassification === 'mistake' ||
    prevMoveClassification === 'blunder' ||
    prevMoveClassification === 'miss' ||
    prevMoveWinLoss >= 10;

  if (opponentJustErred && winBefore >= 60 && winLoss >= 15 && !allowedNewForcedMate) {
    return { classification: 'miss', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 10. Blunder (??): winLoss > 20 OR allowed new forced mate OR threw away forced mate to draw/loss
  if (winLoss > 20 || allowedNewForcedMate || missedForcedMateToNonWin) {
    return { classification: 'blunder', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 6. Excellent: 0.5 < winLoss <= 2
  if (winLoss <= 2) {
    return { classification: 'excellent', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 7. Good: 2 < winLoss <= 5
  if (winLoss <= 5) {
    return { classification: 'good', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 8. Inaccuracy (?!): 5 < winLoss <= 10
  if (winLoss <= 10) {
    return { classification: 'inaccuracy', winBefore, winAfter, winLoss, moveAccuracy };
  }

  // 9. Mistake (?): 10 < winLoss <= 20
  return { classification: 'mistake', winBefore, winAfter, winLoss, moveAccuracy };
}

export function emptyCounts(): ClassificationCounts {
  return {
    book: 0,
    brilliant: 0,
    great: 0,
    best: 0,
    excellent: 0,
    good: 0,
    inaccuracy: 0,
    mistake: 0,
    miss: 0,
    blunder: 0,
  };
}

/**
 * Aggregates player accuracy outside Book moves using a blend of volatility-weighted
 * arithmetic mean and harmonic mean (guarding safely against division by zero).
 */
export function computeAggregateAccuracy(moves: AnalyzedMove[]): number {
  const nonBook = moves.filter((m) => m.classification !== 'book');
  if (nonBook.length === 0) return moves.length > 0 ? 100 : 0;

  // Volatility-weighted arithmetic mean: sharper positions carry slightly higher weight
  let weightedSum = 0;
  let totalWeight = 0;
  let harmonicReciprocalSum = 0;

  for (let i = 0; i < nonBook.length; i++) {
    const m = nonBook[i];
    const prevWin = i > 0 ? nonBook[i - 1].winAfter : m.winBefore;
    const volatility = Math.abs(m.winBefore - prevWin) / 100;
    const weight = 1 + clamp(0, 1.5, volatility * 2);

    weightedSum += m.moveAccuracy * weight;
    totalWeight += weight;

    // Floor each accuracy at 1 for harmonic mean stability (avoid 1/0 = Infinity)
    const safeAcc = Math.max(1, m.moveAccuracy);
    harmonicReciprocalSum += 1 / safeAcc;
  }

  const weightedMean = totalWeight > 0 ? weightedSum / totalWeight : 0;
  const harmonicMean = harmonicReciprocalSum > 0 ? nonBook.length / harmonicReciprocalSum : 0;

  // Classic Chess.com style 50/50 blend of weighted arithmetic & harmonic mean
  const combined = (weightedMean + harmonicMean) / 2;
  return Math.round(clamp(0, 100, combined) * 10) / 10;
}

export function buildPlayerSummary(
  name: string,
  allMoves: AnalyzedMove[],
  color: PieceColor,
): PlayerSummary {
  const playerMoves = allMoves.filter((m) => m.color === color);
  const counts = emptyCounts();
  let winLossSum = 0;

  for (const m of playerMoves) {
    counts[m.classification]++;
    winLossSum += m.winLoss;
  }

  const openingMoves = playerMoves.filter((m) => m.phase === 'opening');
  const middlegameMoves = playerMoves.filter((m) => m.phase === 'middlegame');
  const endgameMoves = playerMoves.filter((m) => m.phase === 'endgame');

  const phaseAccuracy: PhaseAccuracy = {
    opening: openingMoves.length > 0 ? computeAggregateAccuracy(openingMoves) : null,
    middlegame: middlegameMoves.length > 0 ? computeAggregateAccuracy(middlegameMoves) : null,
    endgame: endgameMoves.length > 0 ? computeAggregateAccuracy(endgameMoves) : null,
  };

  return {
    name,
    accuracy: computeAggregateAccuracy(playerMoves),
    phaseAccuracy,
    counts,
    avgWinLoss: playerMoves.length > 0 ? Math.round((winLossSum / playerMoves.length) * 10) / 10 : 0,
  };
}
