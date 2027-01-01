/**
 * ChessLab V9 — Phase 4: Calibration Laboratory Contract Types
 * Strictly separates code completion from scientific calibration validation.
 */
import type { SideToMove } from '../engine/types';

export type CalibrationTaskType = 'wdl_outcome' | 'move_quality' | 'move_accuracy';
export type SplitName = 'train' | 'validation' | 'external_locked_holdout';

export type ImplementationStatus = 'IMPLEMENTATION_COMPLETE';
export type CalibrationOutcomeStatus =
  | 'CALIBRATION_VALIDATED'
  | 'CALIBRATION_BLOCKED'
  | 'APPROVAL_PENDING';

export type CalibrationBlockReason =
  | 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET'
  | 'CALIBRATION_BLOCKED_PROVENANCE_INCOMPLETE'
  | 'CALIBRATION_BLOCKED_LEAKAGE_DETECTED'
  | 'CALIBRATION_BLOCKED_INSUFFICIENT_SAMPLES'
  | 'CALIBRATION_BLOCKED_NO_INDEPENDENT_REFERENCE'
  | 'CALIBRATION_BLOCKED_HOLDOUT_NOT_LOCKED'
  | 'CALIBRATION_BLOCKED_VALIDATION_FAILED'
  | 'CALIBRATION_BLOCKED_QUALITY_THRESHOLD_FAILED'
  | 'CALIBRATION_BLOCKED_TASK_MISMATCH';

export interface CalibrationLabels {
  /** 0 = black win, 1 = draw, 2 = white win (for wdl_outcome task). */
  wdlOutcome?: 0 | 1 | 2 | null;
  /** Predicted [pBlackWin, pDraw, pWhiteWin] summing to 1. */
  predictedWdlProbs?: [number, number, number] | null;
  /** Actual observed expected score in 0..100 (White perspective). */
  expectedScoreActualWhite?: number | null;
  /** Predicted expected score in 0..100 (White perspective). */
  expectedScorePredictedWhite?: number | null;
  /** Independent human/reference move-quality class label. */
  moveQualityClass?: string | null;
  /** Independent human/reference accuracy score in 0..100. */
  humanAccuracyPct?: number | null;
}

export interface CalibrationRecordV9 {
  recordId: string;
  gameId: string;
  gameLineage: string;
  sourceGameRef: string;
  fen: string;
  normalizedPositionFingerprint: string;
  symmetryFingerprint: string;
  normalizedPgnFingerprint: string | null;
  evaluatorIdentity: string;
  evaluatorSettings: Record<string, unknown>;
  evaluationTimestamp: string;
  taskType: CalibrationTaskType;
  labels: CalibrationLabels;
  labelProvenance: string;
  confidence: number;
  splitGroup: string;
  stockfishEvaluated: boolean;
  sideToMove: SideToMove;
  expectedScoreLossPct: number | null;
  cpLoss: number | null;
}

export interface CalibrationDatasetV9 {
  datasetVersion: string;
  taskType: CalibrationTaskType;
  source: string;
  license: string;
  collectionMethod: string;
  collectedAtUtc: string;
  evaluatorIdentity: string;
  evaluatorSettings: Record<string, unknown>;
  referenceIsIndependent: boolean;
  externalHoldoutLocked: boolean;
  records: CalibrationRecordV9[];
}

export interface ProvenanceValidationResult {
  ok: boolean;
  errors: Array<{ recordId: string | null; code: string; message: string }>;
}

export interface EligibilityAuditResult {
  eligible: boolean;
  blockReason: CalibrationBlockReason | null;
  totalRecords: number;
  eligibleRecords: number;
  rejectedCountsByReason: Record<string, number>;
  /** Restricted source counts ONLY (zero identifiers or paths ever exposed). */
  restrictedSourceMatchCount: number;
  summaryNotes: string[];
}

export type LeakageDimension =
  | 'game_id'
  | 'normalized_pgn'
  | 'canonical_fen_transposition'
  | 'symmetry_fingerprint'
  | 'source_game_ref'
  | 'game_lineage'
  | 'split_group'
  | 'cross_source_shared_position';

export interface LeakageViolation {
  dimension: LeakageDimension;
  leftSplit: SplitName;
  rightSplit: SplitName;
  fingerprintHash: string;
}

export interface LeakageGuardResult {
  ok: boolean;
  leakCount: number;
  violationsByDimension: Record<LeakageDimension, number>;
  sampleViolations: LeakageViolation[];
}

export interface SplitAssignment {
  seed: string;
  strategyVersion: string;
  groupToSplit: Record<string, SplitName>;
  countsBySplit: Record<SplitName, { groups: number; records: number }>;
  externalHoldoutLocked: boolean;
  /** Always empty/redacted in public reports. */
  holdoutIdentifiersExposed: false;
}

export interface ConfidenceInterval {
  mean: number;
  lower95: number;
  upper95: number;
  bootstrapSamples: number;
  groupCount: number;
}

export interface InsufficientDataResult {
  insufficientData: true;
  reason: string;
  sampleCount: number;
  requiredMin: number;
}

export interface ReliabilityBin {
  binIndex: number;
  rangeMin: number;
  rangeMax: number;
  count: number;
  meanPredicted: number | null;
  meanObserved: number | null;
  absGap: number | null;
}

export interface ClassificationClassMetrics {
  className: string;
  support: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  fpr: number | null;
}

export interface ClassificationEvaluation {
  insufficientData: false;
  sampleCount: number;
  classes: string[];
  confusionMatrix: number[][];
  perClass: Record<string, ClassificationClassMetrics>;
  balancedAccuracy: number;
  macroF1: number;
  overallAccuracy: number;
}

export interface AccuracyFormulaCandidate {
  formulaId: string;
  description: string;
  computeMoveAccuracy: (params: {
    expectedScoreLossPct: number | null;
    cpLoss: number | null;
    transitionKind: string;
  }) => number | null;
}

export interface ClassificationThresholdsCandidate {
  candidateId: string;
  /** Sorted ascending thresholds over expectedScoreLossPct for ordered quality tiers. */
  orderedClasses: string[];
  maxLossPctByClass: number[];
}

export interface FrozenCandidateProfile {
  profileVersion: string;
  profileSha256: string;
  createdAtUtc: string;
  taskType: CalibrationTaskType;
  searchSeed: string;
  trainingGroupCount: number;
  validationGroupCount: number;
  validationScore: number;
  thresholds: ClassificationThresholdsCandidate | null;
  accuracyFormulaId: string | null;
  status: 'CANDIDATE_FROZEN' | 'APPROVED' | 'REJECTED';
}

export interface ApprovalGateCriterion {
  criterionId: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface CalibrationPipelineResult {
  implementationStatus: ImplementationStatus;
  calibrationStatus: CalibrationOutcomeStatus;
  blockReason: CalibrationBlockReason | null;
  accuracyStatus: 'PENDING_SPEC_AND_VALIDATION' | 'APPROVED';
  activeProfile: FrozenCandidateProfile | null;
  approvedAccuracyFormulaId: string | null;
  approvedClassificationThresholds: ClassificationThresholdsCandidate | null;
  criteria: ApprovalGateCriterion[];
  eligibility: EligibilityAuditResult;
  provenance: ProvenanceValidationResult | null;
  leakage: LeakageGuardResult | null;
  splitSummary: {
    seed: string;
    strategyVersion: string;
    countsBySplit: Record<SplitName, { groups: number; records: number }>;
    externalHoldoutLocked: boolean;
    holdoutIdentifiersExposed: false;
  } | null;
  limitations: string[];
}
