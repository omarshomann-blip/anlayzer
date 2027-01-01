/**
 * ChessLab V9 — Phase 3: Unified Scoring Engine Facade
 * Converts raw/normalized position evaluations and validated moves into strict
 * schema-compliant MoveRecordV9 entries without any V8 carryover.
 */
import { assertValidScore, computeExpectedScoreFromPosition } from './expectedScore';
import { scoreMoveTransition } from './moveLoss';
import { normalizeWdlToWhite, validateWdlPermille } from './wdlNormalization';
import {
  assertValidSideToMove,
  type MoveRecordInput,
  type MoveRecordV9,
  type PositionEvaluationV9,
  type PositionScoreV9,
  type SideToMove,
  type WdlPermille,
} from './types';

export interface RawPositionEvalInput {
  score: PositionScoreV9;
  rawWdlSideToMove?: WdlPermille | null;
  wdlWhite?: WdlPermille | null;
  sideToMove: SideToMove;
  depth: number;
  nodes: number | null;
  pv: string[];
  stockfishEvaluated: boolean;
}

export function buildPositionEvaluationV9(input: RawPositionEvalInput): PositionEvaluationV9 {
  assertValidSideToMove(input.sideToMove);
  const score = assertValidScore(input.score);

  let normalizedWdl: WdlPermille | null = null;
  if (input.wdlWhite !== undefined && input.wdlWhite !== null) {
    normalizedWdl = validateWdlPermille(input.wdlWhite);
  } else if (input.rawWdlSideToMove !== undefined && input.rawWdlSideToMove !== null) {
    normalizedWdl = normalizeWdlToWhite(input.rawWdlSideToMove, input.sideToMove);
  }

  const expected = computeExpectedScoreFromPosition({
    score,
    wdlWhite: normalizedWdl,
    stockfishEvaluated: input.stockfishEvaluated,
  });

  if (!Number.isInteger(input.depth) || input.depth < 0) {
    throw new Error(`INVALID_DEPTH: expected integer >= 0, received ${String(input.depth)}`);
  }
  if (input.nodes !== null && (!Number.isInteger(input.nodes) || input.nodes < 0)) {
    throw new Error(`INVALID_NODES: expected null or integer >= 0, received ${String(input.nodes)}`);
  }

  return {
    score,
    wdlWhite: expected.wdlWhite,
    expectedScorePctWhite: expected.expectedScorePctWhite,
    expectedScoreSource: expected.expectedScoreSource,
    depth: input.depth,
    nodes: input.nodes,
    pv: [...input.pv],
    stockfishEvaluated: input.stockfishEvaluated,
  };
}

export function buildMoveRecordV9(input: MoveRecordInput): MoveRecordV9 {
  assertValidSideToMove(input.sideToMove);
  const scored = scoreMoveTransition({
    sideToMove: input.sideToMove,
    evalBefore: input.evalBefore,
    evalAfter: input.evalAfter,
  });

  return {
    ply: input.ply,
    sideToMove: input.sideToMove,
    uci: input.uci,
    san: input.san,
    fenBefore: input.fenBefore,
    fenAfter: input.fenAfter,
    evalBefore: input.evalBefore,
    evalAfter: input.evalAfter,
    lossTransitionKind: scored.lossTransitionKind,
    rawMoverExpectedScoreDeltaPct: scored.rawMoverExpectedScoreDeltaPct,
    expectedScoreLossPct: scored.expectedScoreLossPct,
    cpLoss: scored.cpLoss,
    classification: null,
    isPromotion: input.isPromotion,
  };
}

export function scoreMovesBatch(inputs: MoveRecordInput[]): {
  moves: MoveRecordV9[];
  failedPlies: number[];
} {
  const moves: MoveRecordV9[] = [];
  const failedPlies: number[] = [];

  for (const item of inputs) {
    const rec = buildMoveRecordV9(item);
    moves.push(rec);
    if (rec.evalBefore === null || rec.evalAfter === null) {
      failedPlies.push(rec.ply);
    }
  }

  return { moves, failedPlies };
}
