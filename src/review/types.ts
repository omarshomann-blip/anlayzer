import type { GameHeaders, GamePhase, MoveClassification, PieceColor } from '../types/chess';

export type ReviewSchemaVersion = '2.1' | '2.0' | '1.0' | 'unknown';

export type EngineProviderId =
  | 'github-actions'
  | 'leapcell'
  | 'chess-api-wss'
  | 'chess-api-rest'
  | 'lichess-cloud'
  | 'lichess-tablebase'
  | 'stockfish-online'
  | 'indexeddb-cache'
  | 'opening-book'
  | 'pv-reuse'
  | 'local-terminal';

export type RawScoreType = 'cp' | 'mate';
export type RawPerspective = 'white' | 'side_to_move';
export type AccuracyFormulaMode = 'calibrated' | 'lichess';

export interface ReviewAccuracyPreferences {
  excludeBookFromAccuracy: boolean;
  accuracyFormula: AccuracyFormulaMode;
}

export interface EngineMetadata {
  schemaVersion: ReviewSchemaVersion;
  provider: EngineProviderId | string;
  /** Exact UCI engine.id["name"], or "غير مُصرّح به من المصدر" when undeclared (never guessed) */
  engineName: string;
  engineDeclared: boolean;
  engineAuthor: string | null;
  enginePathOrUrl: string;
  architecture?: string | null;
  threads: number | null;
  hashMB: number | null;
  pass1Depth?: number | null;
  pass2Depth?: number | null;
  multiPVPass1?: number | null;
  multiPVPass2?: number | null;
  targetDepth: number | null;
  multiPVRequested: number | null;
  jobId: string | null;
  runId: string | null;
  commitSha: string | null;
  analyzedAt: number;
  durationMs: number | null;
  legacyWarningAr?: string;
}

export interface NormalizedPVLine {
  multipv: number;
  depth: number;
  seldepth: number | null;
  cpWhite: number | null;
  mateWhite: number | null;
  winWhite: number;
  movesUci: string[];
  movesSan: string[];
}

export interface NormalizedPositionEval {
  index: number;
  fen: string;
  fenKey4: string;
  turn: PieceColor;
  valid: boolean;
  validationError: string | null;
  schemaVersion: ReviewSchemaVersion;
  source: EngineProviderId | string;
  engineName: string;
  rawScore: number | null;
  rawScoreType: RawScoreType | null;
  rawPerspective: RawPerspective;
  evalPawnsConvertedToCp: boolean;
  auditNotes: string[];
  presentJsonKeys: string[];
  missingJsonKeys: string[];
  cpWhite: number | null;
  mateWhite: number | null;
  winWhite: number | null;
  bestScoreCpWhite: number | null;
  secondBestScoreCpWhite: number | null;
  thirdBestScoreCpWhite: number | null;
  playedMoveUci: string | null;
  playedMoveScoreCpWhite: number | null;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  bestMoveLegal: boolean;
  pv: string[];
  pvSan: string[];
  pv2: string[];
  pv2San: string[];
  pv3: string[];
  pv3San: string[];
  lines: NormalizedPVLine[];
  depth: number | null;
  seldepth: number | null;
  nodes: number | null;
  nps: number | null;
  timeMs: number | null;
  multiPV: number;
  isTerminal: boolean;
  terminalReason:
    | 'checkmate'
    | 'stalemate'
    | 'insufficient_material'
    | 'threefold_repetition'
    | 'fifty_move_rule'
    | null;
}

export type ClassificationPresetId = 'standard' | 'strict' | 'lenient';

export interface ClassificationThresholds {
  id: ClassificationPresetId;
  labelAr: string;
  bestMaxWinLoss: number;
  excellentMaxWinLoss: number;
  inaccuracyMinWinLoss: number;
  mistakeMinWinLoss: number;
  blunderMinWinLoss: number;
  brilliantMaxWinLoss: number;
  greatMaxWinLoss: number;
  greatGapMinWinDelta: number;
  missMinWinLoss: number;
}

export interface ReviewMoveRecord {
  ply: number;
  moveNumber: number;
  color: PieceColor;
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  piece: string;
  captured?: string;
  flags: string;
  fenBefore: string;
  fenAfter: string;
  phase: GamePhase;
  legalMovesCount: number;
  forced: boolean;
  isBook: boolean;
  openingEco?: string;
  openingNameAr?: string;
  openingNameEn?: string;
  classification: MoveClassification;
  classificationReasonAr: string;
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  winBefore: number | null;
  winAfter: number | null;
  rawWinDelta: number | null;
  winLoss: number | null;
  bestScoreCpWhite: number | null;
  playedMoveScoreCpWhite: number | null;
  cpLoss: number | null;
  usedRootMoveTree: boolean;
  horizonProtected: boolean;
  calibratedMoveAccuracy: number | null;
  lichessMoveAccuracy: number | null;
  moveAccuracy: number | null;
  materialDeltaAfter: number;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  pv1San: string[];
  pv2San: string[];
  pv3San: string[];
  explanationAr: string;
}

export type AuditStatus = 'pass' | 'warn' | 'fail';

export type AuditCheckId =
  | 'schema_nan'
  | 'coverage_fen'
  | 'flat_zero_eval'
  | 'unit_scale'
  | 'sign_polarity'
  | 'legal_moves'
  | 'depth_multipv'
  | 'calibration_anomaly'
  | 'horizon_cache'
  | 'terminal_agreement'
  | 'depth_pair_symmetry'
  | 'phase_sample_sanity'
  | 'winning_inflation'
  | 'multipv_root_coverage';

export interface AuditCheckResult {
  id: AuditCheckId;
  number: number;
  titleAr: string;
  status: AuditStatus;
  metricSummary: string;
  reasonAr: string;
  affectedPlies: number[];
  details?: string[];
}

export type FaultLayerVerdict =
  | 'VALID_TRUSTWORTHY'
  | 'WARN_PARTIAL_FALLBACK'
  | 'FAULT_PGN_INPUT'
  | 'FAULT_ENGINE_OR_SERVER'
  | 'FAULT_JSON_PARSER'
  | 'FAULT_PERSPECTIVE_OR_UNITS'
  | 'FAULT_CLASSIFICATION_MATH';

export interface AuditReport {
  verdict: FaultLayerVerdict;
  verdictLabelAr: string;
  verdictBadgeColor: 'emerald' | 'amber' | 'rose';
  checks: AuditCheckResult[];
  passCount: number;
  warnCount: number;
  failCount: number;
  flaggedPositionIndices: number[];
  accuracyBlocked: boolean;
  accuracyBlockedReasonAr: string | null;
  horizonProtectedCount: number;
}

export interface SourceDistributionItem {
  source: string;
  labelAr: string;
  count: number;
  percent: number;
}

export interface ComputeStatsSummary {
  minDepth: number | null;
  avgDepth: number | null;
  maxDepth: number | null;
  avgNodes: number | null;
  avgNps: number | null;
  avgTimeMs: number | null;
}

export interface PhaseStatsBreakdown {
  accuracy: number | null;
  lichessAccuracy: number | null;
  acpl: number | null;
  moveCount: number;
  startPly: number | null;
  endPly: number | null;
  insufficientSample: boolean;
}

export interface PlayerAccuracyComparison {
  calibratedAccuracy: number | null;
  lichessAccuracy: number | null;
  acpl: number | null;
  rawMean: number | null;
  weightedMean: number | null;
  harmonicMean: number | null;
  calibratedWithBook: number | null;
  calibratedExcludingBook: number | null;
  evaluatedMovesCount: number;
  bookMovesCount: number;
  forcedMovesCount: number;
  opening: PhaseStatsBreakdown;
  middlegame: PhaseStatsBreakdown;
  endgame: PhaseStatsBreakdown;
}

export interface PlayerReviewSummary {
  name: string;
  color: PieceColor;
  accuracy: number | null;
  lichessAccuracy: number | null;
  acpl: number | null;
  openingAccuracy: number | null;
  middlegameAccuracy: number | null;
  endgameAccuracy: number | null;
  openingMoves: number;
  middlegameMoves: number;
  endgameMoves: number;
  counts: Record<MoveClassification, number>;
  forcedCount: number;
  avgWinLoss: number | null;
  accuracyComparison: PlayerAccuracyComparison;
}

export interface ComprehensiveReviewReport {
  schemaVersion: ReviewSchemaVersion;
  id: string;
  createdAt: number;
  pgn: string;
  initialFen: string;
  headers: GameHeaders;
  opening: {
    eco: string;
    nameAr: string;
    nameEn: string;
    exitPly: number;
    exitMoveSan: string | null;
  };
  presetId: ClassificationPresetId;
  accuracyPreferences: ReviewAccuracyPreferences;
  engineMeta: EngineMetadata;
  sourceDistribution: SourceDistributionItem[];
  computeStats: ComputeStatsSummary;
  positions: NormalizedPositionEval[];
  moves: ReviewMoveRecord[];
  white: PlayerReviewSummary;
  black: PlayerReviewSummary;
  criticalPlies: number[];
  audit: AuditReport;
}

export interface WorstMoveDiagnostic {
  ply: number;
  moveNumber: number;
  san: string;
  color: PieceColor;
  bestMove: string | null;
  cpLoss: number | null;
  winLoss: number | null;
  classification: MoveClassification;
  phase: GamePhase;
}

/**
 * Compact move row:
 * [ply, san, bestMove, cpBefore, cpAfter, bestCp, playedCp, cpLoss, winBefore, winAfter, winLoss, depthBefore, depthAfter, multiPV, phase, class, source]
 */
export type CompactMoveDiagnostic = [
  number,
  string,
  string | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
  number,
  GamePhase,
  MoveClassification,
  string,
];

export interface DiagnosticExportPayload {
  exportedAt: string;
  schemaVersion: '2.1';
  sourceSchemaVersion: ReviewSchemaVersion;
  engineMeta: EngineMetadata;
  sourceDistribution: SourceDistributionItem[];
  computeStats: ComputeStatsSummary;
  accuracyPreferences: ReviewAccuracyPreferences;
  accuracyComparison: {
    white: PlayerAccuracyComparison;
    black: PlayerAccuracyComparison;
  };
  classificationCounts: {
    white: Record<MoveClassification, number>;
    black: Record<MoveClassification, number>;
    totalMoves: number;
    sumMatches: boolean;
  };
  openingAudit: {
    eco: string;
    nameAr: string;
    nameEn: string;
    exitPly: number;
    exitMoveSan: string | null;
    firstSixMoves: Array<{
      ply: number;
      san: string;
      isBook: boolean;
      eco?: string;
      phase: GamePhase;
    }>;
  };
  audit: AuditReport;
  topWorstMovesWhite: WorstMoveDiagnostic[];
  topWorstMovesBlack: WorstMoveDiagnostic[];
  criticalMoments: WorstMoveDiagnostic[];
  allMovesCompact: CompactMoveDiagnostic[];
  sampleRawPositions: Array<
    Pick<
      NormalizedPositionEval,
      | 'index'
      | 'fen'
      | 'fenKey4'
      | 'valid'
      | 'validationError'
      | 'rawScore'
      | 'rawScoreType'
      | 'rawPerspective'
      | 'evalPawnsConvertedToCp'
      | 'cpWhite'
      | 'mateWhite'
      | 'winWhite'
      | 'bestScoreCpWhite'
      | 'secondBestScoreCpWhite'
      | 'thirdBestScoreCpWhite'
      | 'playedMoveUci'
      | 'playedMoveScoreCpWhite'
      | 'bestMoveUci'
      | 'bestMoveLegal'
      | 'depth'
      | 'seldepth'
      | 'nodes'
      | 'nps'
      | 'multiPV'
      | 'source'
      | 'engineName'
    >
  >;
}
