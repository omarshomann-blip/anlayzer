/**
 * ChessLab V9 — Phase 3: Score Transition Classifier (Mover Perspective)
 *
 * Exhaustively classifies all 12 contract transitions declared in
 * v9/schemas/analysis_v9.schema.json ($defs/moveRecord/lossTransitionKind).
 */
import { assertValidScore } from './expectedScore';
import {
  assertValidSideToMove,
  type LossTransitionKind,
  type PositionScoreV9,
  type SideToMove,
} from './types';

export interface TransitionDefinition {
  kind: LossTransitionKind;
  allowsCpLoss: boolean;
  description: string;
}

export const TRANSITION_DEFINITIONS: Readonly<Record<LossTransitionKind, TransitionDefinition>> = {
  cp_to_cp: {
    kind: 'cp_to_cp',
    allowsCpLoss: true,
    description: 'Centipawn evaluation before and after the move; only transition where cpLoss is defined.',
  },
  cp_to_mate_for: {
    kind: 'cp_to_mate_for',
    allowsCpLoss: false,
    description: 'Mover transitioned from a centipawn evaluation to a forced mate favoring the mover.',
  },
  cp_to_mate_against: {
    kind: 'cp_to_mate_against',
    allowsCpLoss: false,
    description: 'Mover transitioned from a centipawn evaluation to getting forcibly mated.',
  },
  mate_for_to_cp: {
    kind: 'mate_for_to_cp',
    allowsCpLoss: false,
    description: 'Mover lost a forced mate advantage and reverted to a centipawn evaluation.',
  },
  mate_against_to_cp: {
    kind: 'mate_against_to_cp',
    allowsCpLoss: false,
    description: 'Mover escaped being forcibly mated into a centipawn evaluation (opponent blunder / defense).',
  },
  mate_for_to_mate_for: {
    kind: 'mate_for_to_mate_for',
    allowsCpLoss: false,
    description: 'Mover maintained a forced mate favoring the mover (distance may shorten or lengthen).',
  },
  mate_for_to_mate_against: {
    kind: 'mate_for_to_mate_against',
    allowsCpLoss: false,
    description: 'Mover flipped from delivering a forced mate to getting forcibly mated.',
  },
  mate_against_to_mate_against: {
    kind: 'mate_against_to_mate_against',
    allowsCpLoss: false,
    description: 'Mover remained under a forced mate against the mover.',
  },
  mate_against_to_mate_for: {
    kind: 'mate_against_to_mate_for',
    allowsCpLoss: false,
    description: 'Mover reversed a forced mate against into a forced mate favoring the mover.',
  },
  to_terminal: {
    kind: 'to_terminal',
    allowsCpLoss: false,
    description: 'Move ended the game on the board (checkmate, stalemate, or draw rule).',
  },
  from_terminal: {
    kind: 'from_terminal',
    allowsCpLoss: false,
    description: 'Starting evaluation was already terminal (no further legal move expected).',
  },
  unavailable: {
    kind: 'unavailable',
    allowsCpLoss: false,
    description: 'Either evalBefore or evalAfter is missing/unavailable.',
  },
};

export function isMateForMover(mateInWhite: number, sideToMove: SideToMove): boolean {
  assertValidSideToMove(sideToMove);
  return sideToMove === 'w' ? mateInWhite > 0 : mateInWhite < 0;
}

export function classifyLossTransition(
  beforeScore: PositionScoreV9 | null | undefined,
  afterScore: PositionScoreV9 | null | undefined,
  sideToMove: SideToMove,
): LossTransitionKind {
  assertValidSideToMove(sideToMove);

  if (!beforeScore || !afterScore) {
    return 'unavailable';
  }

  const before = assertValidScore(beforeScore);
  const after = assertValidScore(afterScore);

  if (before.kind === 'terminal') return 'from_terminal';
  if (after.kind === 'terminal') return 'to_terminal';

  if (before.kind === 'cp' && after.kind === 'cp') {
    return 'cp_to_cp';
  }

  if (before.kind === 'cp' && after.kind === 'mate') {
    return isMateForMover(after.mateInWhite, sideToMove)
      ? 'cp_to_mate_for'
      : 'cp_to_mate_against';
  }

  if (before.kind === 'mate' && after.kind === 'cp') {
    return isMateForMover(before.mateInWhite, sideToMove)
      ? 'mate_for_to_cp'
      : 'mate_against_to_cp';
  }

  if (before.kind === 'mate' && after.kind === 'mate') {
    const beforeFor = isMateForMover(before.mateInWhite, sideToMove);
    const afterFor = isMateForMover(after.mateInWhite, sideToMove);
    if (beforeFor && afterFor) return 'mate_for_to_mate_for';
    if (beforeFor && !afterFor) return 'mate_for_to_mate_against';
    if (!beforeFor && !afterFor) return 'mate_against_to_mate_against';
    return 'mate_against_to_mate_for';
  }

  return 'unavailable';
}
