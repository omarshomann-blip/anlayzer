/**
 * ChessLab V9 — Phase 3: Expected Score Computation (0..100, White Perspective)
 *
 * Mandatory definition:
 *   expectedScorePctWhite = (whiteWin + 0.5 * draw) / 10
 *
 * Accepted sources:
 * - 'wdl_exact': real Stockfish WDL permille (stockfishEvaluated === true)
 * - 'mate_exact': forced mate (mateInWhite > 0 -> 100, mateInWhite < 0 -> 0)
 * - 'terminal_exact': terminal board outcome (white_wins -> 100, draw -> 50, black_wins -> 0)
 * - 'unavailable': missing WDL for cp score -> expectedScorePctWhite = null
 *
 * STRICTLY FORBIDDEN:
 * - Any sigmoid / logistic CP-to-win approximation.
 * - Any mate-to-CP conversion or artificial mateScoreCap.
 */
import {
  ScoringValidationError,
  assertValidSideToMove,
  type ExpectedScoreComputation,
  type PositionScoreV9,
  type SideToMove,
  type WdlPermille,
} from './types';
import { validateWdlPermille } from './wdlNormalization';

/** Avoids IEEE-754 negative zero and microscopic binary rounding drift while preserving exact math. */
export function cleanPercentage(value: number): number {
  if (!Number.isFinite(value)) {
    throw new ScoringValidationError('INVALID_EXPECTED_SCORE_PCT', `Non-finite percentage: ${String(value)}`);
  }
  const rounded = Number(value.toFixed(10));
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function assertValidPercentage(value: number, label = 'percentage'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ScoringValidationError('INVALID_EXPECTED_SCORE_PCT', `${label} must be a finite number, received ${String(value)}.`);
  }
  if (value < 0 || value > 100) {
    throw new ScoringValidationError('INVALID_EXPECTED_SCORE_PCT', `${label} must be in [0, 100], received ${value}.`);
  }
  return cleanPercentage(value);
}

export function assertValidScore(score: PositionScoreV9): PositionScoreV9 {
  if (!score || typeof score !== 'object') {
    throw new ScoringValidationError('INVALID_SCORE_KIND', 'Score must be a non-null object.');
  }
  if (score.kind === 'cp') {
    if (typeof score.cpWhite !== 'number' || !Number.isFinite(score.cpWhite) || !Number.isInteger(score.cpWhite)) {
      throw new ScoringValidationError('INVALID_CP_VALUE', `cpWhite must be a finite integer, received ${String(score.cpWhite)}.`);
    }
    return { kind: 'cp', cpWhite: score.cpWhite };
  }
  if (score.kind === 'mate') {
    if (typeof score.mateInWhite !== 'number' || !Number.isFinite(score.mateInWhite) || !Number.isInteger(score.mateInWhite)) {
      throw new ScoringValidationError('INVALID_MATE_VALUE', `mateInWhite must be a finite integer, received ${String(score.mateInWhite)}.`);
    }
    if (score.mateInWhite === 0) {
      throw new ScoringValidationError('INVALID_MATE_ZERO', 'mateInWhite cannot be 0; checkmate must use kind="terminal".');
    }
    return { kind: 'mate', mateInWhite: score.mateInWhite };
  }
  if (score.kind === 'terminal') {
    if (score.outcome !== 'white_wins' && score.outcome !== 'black_wins' && score.outcome !== 'draw') {
      throw new ScoringValidationError('INVALID_TERMINAL_OUTCOME', `Invalid terminal outcome: ${String(score.outcome)}.`);
    }
    return score;
  }
  throw new ScoringValidationError('INVALID_SCORE_KIND', `Unknown score kind: ${String((score as { kind?: unknown }).kind)}.`);
}

export function computeExpectedScorePctWhiteFromWdl(wdlWhite: WdlPermille): number {
  const valid = validateWdlPermille(wdlWhite);
  return cleanPercentage((valid.win + 0.5 * valid.draw) / 10);
}

export function computeExpectedScoreFromPosition(params: {
  score: PositionScoreV9 | null;
  wdlWhite: WdlPermille | null;
  stockfishEvaluated: boolean;
}): ExpectedScoreComputation {
  if (params.score === null) {
    return {
      expectedScorePctWhite: null,
      expectedScoreSource: 'unavailable',
      wdlWhite: null,
    };
  }

  const score = assertValidScore(params.score);

  if (score.kind === 'terminal') {
    const validatedWdl = params.wdlWhite !== null ? validateWdlPermille(params.wdlWhite) : null;
    const expected =
      score.outcome === 'white_wins' ? 100 : score.outcome === 'black_wins' ? 0 : 50;
    return {
      expectedScorePctWhite: expected,
      expectedScoreSource: 'terminal_exact',
      wdlWhite: validatedWdl,
    };
  }

  if (score.kind === 'mate') {
    const validatedWdl = params.wdlWhite !== null ? validateWdlPermille(params.wdlWhite) : null;
    return {
      expectedScorePctWhite: score.mateInWhite > 0 ? 100 : 0,
      expectedScoreSource: 'mate_exact',
      wdlWhite: validatedWdl,
    };
  }

  // score.kind === 'cp': strictly requires real Stockfish WDL permille.
  if (params.wdlWhite !== null && params.stockfishEvaluated) {
    const validatedWdl = validateWdlPermille(params.wdlWhite);
    return {
      expectedScorePctWhite: computeExpectedScorePctWhiteFromWdl(validatedWdl),
      expectedScoreSource: 'wdl_exact',
      wdlWhite: validatedWdl,
    };
  }

  return {
    expectedScorePctWhite: null,
    expectedScoreSource: 'unavailable',
    wdlWhite: null,
  };
}

export function toMoverExpectedScorePct(
  expectedScorePctWhite: number | null,
  sideToMove: SideToMove,
): number | null {
  assertValidSideToMove(sideToMove);
  if (expectedScorePctWhite === null) return null;
  const whitePct = assertValidPercentage(expectedScorePctWhite, 'expectedScorePctWhite');
  return sideToMove === 'w' ? whitePct : cleanPercentage(100 - whitePct);
}
