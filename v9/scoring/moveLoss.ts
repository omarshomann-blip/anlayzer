/**
 * ChessLab V9 — Phase 3: Move Loss Calculations (CP Loss & Expected Score Loss)
 *
 * Rules:
 * - Mover perspective always.
 * - rawMoverExpectedScoreDeltaPct = afterMoverExpectedScore - beforeMoverExpectedScore (signed [-100, 100]).
 * - expectedScoreLossPct = max(0, beforeMoverExpectedScore - afterMoverExpectedScore) ([0, 100]).
 * - cpLoss is strictly defined ONLY for 'cp_to_cp' as a non-negative integer; otherwise null.
 */
import { assertValidScore, cleanPercentage, toMoverExpectedScorePct } from './expectedScore';
import { classifyLossTransition } from './scoreTransitions';
import {
  assertValidSideToMove,
  type MoveExpectedScoreLossResult,
  type MoveScoringInput,
  type MoveScoringResult,
  type PositionScoreV9,
  type SideToMove,
} from './types';

export function computeCpLoss(
  beforeScore: PositionScoreV9 | null | undefined,
  afterScore: PositionScoreV9 | null | undefined,
  sideToMove: SideToMove,
): number | null {
  assertValidSideToMove(sideToMove);
  if (!beforeScore || !afterScore) return null;

  const before = assertValidScore(beforeScore);
  const after = assertValidScore(afterScore);

  if (before.kind !== 'cp' || after.kind !== 'cp') {
    return null;
  }

  const rawDrop =
    sideToMove === 'w'
      ? before.cpWhite - after.cpWhite
      : after.cpWhite - before.cpWhite;

  return rawDrop <= 0 ? 0 : rawDrop;
}

export function computeExpectedScoreLoss(
  beforeExpectedScorePctWhite: number | null,
  afterExpectedScorePctWhite: number | null,
  sideToMove: SideToMove,
): MoveExpectedScoreLossResult {
  assertValidSideToMove(sideToMove);
  const beforeMover = toMoverExpectedScorePct(beforeExpectedScorePctWhite, sideToMove);
  const afterMover = toMoverExpectedScorePct(afterExpectedScorePctWhite, sideToMove);

  if (beforeMover === null || afterMover === null) {
    return {
      moverExpectedScoreBeforePct: beforeMover,
      moverExpectedScoreAfterPct: afterMover,
      rawMoverExpectedScoreDeltaPct: null,
      expectedScoreLossPct: null,
    };
  }

  const rawDelta = cleanPercentage(afterMover - beforeMover);
  const drop = cleanPercentage(beforeMover - afterMover);
  const loss = drop <= 0 ? 0 : drop;

  return {
    moverExpectedScoreBeforePct: beforeMover,
    moverExpectedScoreAfterPct: afterMover,
    rawMoverExpectedScoreDeltaPct: rawDelta,
    expectedScoreLossPct: loss,
  };
}

export function scoreMoveTransition(input: MoveScoringInput): MoveScoringResult {
  assertValidSideToMove(input.sideToMove);
  const beforeScore = input.evalBefore ? input.evalBefore.score : null;
  const afterScore = input.evalAfter ? input.evalAfter.score : null;

  const lossTransitionKind = classifyLossTransition(beforeScore, afterScore, input.sideToMove);
  const cpLoss =
    lossTransitionKind === 'cp_to_cp'
      ? computeCpLoss(beforeScore, afterScore, input.sideToMove)
      : null;

  const expectedLoss = computeExpectedScoreLoss(
    input.evalBefore ? input.evalBefore.expectedScorePctWhite : null,
    input.evalAfter ? input.evalAfter.expectedScorePctWhite : null,
    input.sideToMove,
  );

  return {
    lossTransitionKind,
    rawMoverExpectedScoreDeltaPct: expectedLoss.rawMoverExpectedScoreDeltaPct,
    expectedScoreLossPct: expectedLoss.expectedScoreLossPct,
    cpLoss,
    // Phase 3 invariant: classification remains null until Phase 4 approves calibrated thresholds.
    classification: null,
  };
}
