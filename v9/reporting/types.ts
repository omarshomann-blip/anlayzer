/**
 * ChessLab V9 — Phase 3: Reporting Layer Contract Types
 * Exact 1:1 structural match to v9/schemas/analysis_v9.schema.json (Phase 1 — read-only).
 */
import type { EngineRecordV9, PositionEvaluationV9 } from '../engine/types';
import type { MoveRecordV9 } from '../scoring/types';

export type AnalysisStatusV9 = 'complete' | 'partial_failed' | 'invalid_input';
export type AccuracyStatusV9 = 'PENDING_SPEC_AND_VALIDATION' | 'APPROVED';

export interface ErrorRecordV9 {
  code: string;
  message: string;
  ply: number | null;
}

export interface InputRecordV9 {
  validated: boolean;
  pgnSha256: string | null;
  initialFen: string | null;
  expectedPlyCount: number | null;
}

export interface CompletenessRecordV9 {
  analyzedPlyCount: number;
  expectedPlyCount: number | null;
  failedPlies: number[];
}

export interface SummaryRecordV9 {
  analysisComplete: boolean;
  accuracyStatus: AccuracyStatusV9;
  whiteAccuracyPct: number | null;
  blackAccuracyPct: number | null;
  moveCountByStatus: {
    analyzed: number;
    failed: number;
  };
}

export interface ProvenanceRecordV9 {
  paramsVersion: '9.0.0';
  paramsSha256: string | null;
  analyzedAtUtc: string;
  source: string;
}

export interface AnalysisReportV9 {
  contractVersion: '9.0.0';
  status: AnalysisStatusV9;
  engine: EngineRecordV9;
  input: InputRecordV9;
  completeness: CompletenessRecordV9;
  moves: MoveRecordV9[];
  summary: SummaryRecordV9;
  errors: ErrorRecordV9[];
  provenance: ProvenanceRecordV9;
}

export interface IntegrityViolation {
  ruleId: string;
  path: string;
  message: string;
}

export interface IntegrityGateResult {
  ok: boolean;
  violations: IntegrityViolation[];
  report: AnalysisReportV9 | null;
}

export type { EngineRecordV9, MoveRecordV9, PositionEvaluationV9 };
