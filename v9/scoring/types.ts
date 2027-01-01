/**
 * ChessLab V9 — Phase 3: Scoring Engine Contract Types
 * Strictly aligned with v9/schemas/analysis_v9.schema.json (Phase 1 — read-only).
 * Reuses Phase 2 types without modifying Phase 1 or Phase 2 files.
 */
import type {
  CpScoreV9,
  ExpectedScoreSourceV9,
  MateScoreV9,
  PositionEvaluationV9,
  PositionScoreV9,
  SideToMove,
  TerminalScoreV9,
  WdlPermille,
} from '../engine/types';

export type {
  CpScoreV9,
  ExpectedScoreSourceV9,
  MateScoreV9,
  PositionEvaluationV9,
  PositionScoreV9,
  SideToMove,
  TerminalScoreV9,
  WdlPermille,
};

/** All 12 transition kinds declared in analysis_v9.schema.json ($defs/moveRecord/lossTransitionKind). */
export type LossTransitionKind =
  | 'cp_to_cp'
  | 'cp_to_mate_for'
  | 'cp_to_mate_against'
  | 'mate_for_to_cp'
  | 'mate_against_to_cp'
  | 'mate_for_to_mate_for'
  | 'mate_for_to_mate_against'
  | 'mate_against_to_mate_against'
  | 'mate_against_to_mate_for'
  | 'to_terminal'
  | 'from_terminal'
  | 'unavailable';

export interface ExpectedScoreComputation {
  expectedScorePctWhite: number | null;
  expectedScoreSource: ExpectedScoreSourceV9;
  wdlWhite: WdlPermille | null;
}

export interface MoveExpectedScoreLossResult {
  moverExpectedScoreBeforePct: number | null;
  moverExpectedScoreAfterPct: number | null;
  rawMoverExpectedScoreDeltaPct: number | null;
  expectedScoreLossPct: number | null;
}

export interface MoveScoringInput {
  sideToMove: SideToMove;
  evalBefore: PositionEvaluationV9 | null;
  evalAfter: PositionEvaluationV9 | null;
}

export interface MoveScoringResult {
  lossTransitionKind: LossTransitionKind;
  rawMoverExpectedScoreDeltaPct: number | null;
  expectedScoreLossPct: number | null;
  cpLoss: number | null;
  /** Always null during Phase 3 (pending independent Phase 4 calibration approval). */
  classification: null;
}

export interface MoveRecordInput {
  ply: number;
  sideToMove: SideToMove;
  uci: string;
  san: string;
  fenBefore: string;
  fenAfter: string;
  isPromotion: boolean;
  evalBefore: PositionEvaluationV9 | null;
  evalAfter: PositionEvaluationV9 | null;
}

export interface MoveRecordV9 {
  ply: number;
  sideToMove: SideToMove;
  uci: string;
  san: string;
  fenBefore: string;
  fenAfter: string;
  evalBefore: PositionEvaluationV9 | null;
  evalAfter: PositionEvaluationV9 | null;
  lossTransitionKind: LossTransitionKind;
  rawMoverExpectedScoreDeltaPct: number | null;
  expectedScoreLossPct: number | null;
  cpLoss: number | null;
  classification: string | null;
  isPromotion: boolean;
}

export type ScoringErrorCode =
  | 'INVALID_SIDE_TO_MOVE'
  | 'INVALID_WDL_NOT_OBJECT'
  | 'INVALID_WDL_VALUE'
  | 'INVALID_WDL_SUM'
  | 'INVALID_EXPECTED_SCORE_PCT'
  | 'INVALID_CP_VALUE'
  | 'INVALID_MATE_ZERO'
  | 'INVALID_MATE_VALUE'
  | 'INVALID_TERMINAL_OUTCOME'
  | 'INVALID_SCORE_KIND';

export class ScoringValidationError extends Error {
  public readonly code: ScoringErrorCode;

  constructor(code: ScoringErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ScoringValidationError';
    this.code = code;
  }
}

export function assertValidSideToMove(side: unknown): asserts side is SideToMove {
  if (side !== 'w' && side !== 'b') {
    throw new ScoringValidationError(
      'INVALID_SIDE_TO_MOVE',
      `Expected 'w' or 'b', received ${String(side)}`,
    );
  }
}
