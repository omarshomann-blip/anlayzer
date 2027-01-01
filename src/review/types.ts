import type { GameHeaders, GamePhase, MoveClassification, PieceColor } from '../types/chess';

export type ReviewSchemaVersion = '4.4' | '4.3' | '4.2' | '4.1' | '4.0' | '3.0' | '2.2' | '2.1' | '2.0' | '1.0' | 'unknown';

export type MoveConfidence = 'high' | 'medium' | 'volatile';

export interface ConfidenceBreakdown {
  high: number;
  medium: number;
  volatile: number;
}

export type EngineProviderId =
  | 'github-actions'
  | 'leapcell'
  | 'chess-api-wss'
  | 'chess-api-rest'
  | 'lichess-cloud'
  | 'lichess-cloud-eval'
  | 'lichess-tablebase'
  | 'stockfish-online'
  | 'indexeddb-cache'
  | 'opening-book'
  | 'pv-reuse'
  | 'local-terminal';

export type RawScoreType = 'cp' | 'mate';
export type RawPerspective = 'white' | 'side_to_move';
export type AccuracyFormulaMode = 'calibrated' | 'balanced' | 'lichess';
export type MateEvent =
  | 'found_mate'
  | 'lost_mate_to_position'
  | 'delayed_mate'
  | 'missed_mate'
  | 'allowed_mate'
  | null;

export type PlayedMoveEvalMethod =
  | 'best_move'
  | 'multipv2'
  | 'multipv3'
  | 'root_moves'
  | 'cloud_eval_pv'
  | 'checkmate'
  | 'terminal_draw'
  | 'forced'
  | 'fallback_next_pos'
  | 'next_position'
  | string
  | null;

export interface MaterialTraceData {
  immediateDelta?: number | null;
  netAfterReply?: number | null;
  netAfterTwoPlies?: number | null;
  riskedMaterialPoints?: number | null;
  isRealSacrificeCandidate?: boolean;
  capturedValue?: number | null;
  movedPieceValue?: number | null;
  replyMoveUci?: string | null;
  recaptureMoveUci?: string | null;
}

export type TablebaseCategory =
  | 'win'
  | 'loss'
  | 'draw'
  | 'cursed-win'
  | 'blessed-loss'
  | 'unknown'
  | string;

export interface TablebaseEvalData {
  category: TablebaseCategory | null;
  categoryWhite: TablebaseCategory | null;
  dtm: number | null;
  dtmWhite: number | null;
  dtz: number | null;
  bestMove: string | null;
}

export interface TablebaseStatsSummary {
  eligiblePositions: number;
  hits: number;
  misses: number;
  errors: number;
  minPieceCountInGame: number | null;
  reasonAr: string;
}

export type TacticalTagId =
  | 'fork'
  | 'pin'
  | 'skewer'
  | 'discoveredAttack'
  | 'discoveredCheck'
  | 'hangingPiece'
  | 'trappedPiece'
  | 'backRankMate'
  | 'deflection'
  | 'attraction'
  | 'overloaded'
  | 'sacrifice'
  | 'promotion'
  | 'advancedPawn'
  | 'mateThreat'
  | 'checkmatePattern'
  | 'tablebaseBlunder'
  // Legacy aliases retained for backwards compatibility
  | 'hanging'
  | 'discovered'
  | 'back_rank'
  | 'mate_threat'
  | 'tablebase_blunder';

export interface DeterministicTacticTag {
  id: TacticalTagId;
  labelAr: string;
  detailAr?: string;
  severity: 'positive' | 'info' | 'warning' | 'critical';
  squares?: string[];
  origin?: 'move' | 'refutation' | 'local';
}

export interface CoachCardThreeLines {
  line1Ar: string;
  line2Ar: string;
  line3Ar: string;
}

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
  scriptRev?: number | null;
  threads: number | null;
  hashMB: number | null;
  pass1Depth?: number | null;
  pass2Depth?: number | null;
  pass1AvgDepth?: number | null;
  pass2AvgDepth?: number | null;
  multiPVPass1?: number | null;
  multiPVPass2?: number | null;
  backwardPass?: boolean;
  timeLimitedCount?: number | null;
  confidenceBreakdown?: ConfidenceBreakdown | null;
  targetDepth: number | null;
  multiPVRequested: number | null;
  tablebaseLookups?: number | null;
  tablebaseStats?: TablebaseStatsSummary | null;
  rootMoveChecks?: number | null;
  threatChecks?: number | null;
  jobId: string | null;
  runId: string | null;
  commitSha: string | null;
  analyzedAt: number;
  durationMs: number | null;
  pass2SkippedDecidedCount?: number | null;
  adaptiveThrottleUsed?: boolean;
  adaptiveThrottleReason?: string | null;
  adaptiveThrottleCount?: number | null;
  nodeMode?: boolean;
  pass1Nodes?: number | null;
  pass2Nodes?: number | null;
  nodesMin?: number | null;
  nodesMedian?: number | null;
  nodesMax?: number | null;
  nodesCoefficientOfVariation?: number | null;
  cloudEvalStats?: CloudEvalStats | null;
  mode?: string | null;
  noCloudEval?: boolean;
  noTablebase?: boolean;
  hashClearedBetweenGames?: boolean;
  legacyWarningAr?: string;
}

export interface CloudEvalStats {
  queries: number;
  hits: number;
  misses: number;
  rejectedLowDepthOrIllegal: number;
  rateLimited: number;
  errors: number;
}

export interface RawEngineProofTopPV {
  multipv: number;
  depth: number | null;
  cpWhite: number | null;
  mateWhite: number | null;
  pvSan: string[];
  pvUci?: string[];
}

export interface RawEngineProof {
  source: string;
  engineName?: string | null;
  evalBeforeWhiteCp: number | null;
  evalBeforeWhiteMate: number | null;
  evalAfterWhiteCp: number | null;
  evalAfterWhiteMate: number | null;
  playedMoveScoreWhiteCp?: number | null;
  playedMoveScoreWhiteMate?: number | null;
  playedMoveEvalMethod?: PlayedMoveEvalMethod;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  top3PVs: RawEngineProofTopPV[];
  nodesUsed: number | null;
  targetNodes?: number | null;
  nodeLimitedHit?: boolean;
  depthReached: number | null;
  timeMs: number | null;
  classificationRuleCode?: string | null;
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
  cpWhiteClamped: number | null;
  mateWhite: number | null;
  winWhite: number | null;
  bestScoreCpWhite: number | null;
  secondBestScoreCpWhite: number | null;
  secondBestMateWhite: number | null;
  thirdBestScoreCpWhite: number | null;
  thirdBestMateWhite: number | null;
  playedMoveUci: string | null;
  playedMoveScoreCpWhite: number | null;
  playedMoveMateWhite: number | null;
  playedMovePv: string[];
  playedMovePvSan: string[];
  playedMoveEvalMethod: PlayedMoveEvalMethod;
  materialTrace: MaterialTraceData | null;
  tablebase: TablebaseEvalData | null;
  threatMoveUci: string | null;
  threatMoveSan: string | null;
  threatRefutationPv: string[];
  threatRefutationPvSan: string[];
  threatCpWhite: number | null;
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
  legalMovesCount: number | null;
  isBook?: boolean;
  moveTactics?: string[];
  refutationTactics?: string[];
  endgameType?: string | null;
  isTerminal: boolean;
  terminalType:
    | 'checkmate'
    | 'stalemate'
    | 'insufficient_material'
    | 'threefold_repetition'
    | 'fifty_move_rule'
    | null;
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
  playedMoveMateWhite: number | null;
  playedMoveEvalMethod: PlayedMoveEvalMethod;
  playedMovePv: string[];
  playedMovePvSan: string[];
  threatMoveUci: string | null;
  threatMoveSan: string | null;
  threatRefutationPv: string[];
  threatRefutationPvSan: string[];
  threatCpWhite: number | null;
  materialTrace: MaterialTraceData | null;
  tablebase: TablebaseEvalData | null;
  tablebaseVerdictAr: string | null;
  cpLoss: number | null;
  mateEvent: MateEvent;
  usedRootMoveTree: boolean;
  horizonProtected: boolean;
  calibratedMoveAccuracy: number | null;
  balancedMoveAccuracy: number | null;
  lichessMoveAccuracy: number | null;
  moveAccuracy: number | null;
  materialDeltaAfter: number;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  pv1San: string[];
  pv2San: string[];
  pv3San: string[];
  moveTactics?: string[];
  refutationTactics?: string[];
  endgameType?: string | null;
  confidence?: MoveConfidence;
  engineChoiceRank?: number | null;
  pvGapWin12?: number | null;
  pvGapCp12?: number | null;
  goodAlternativesCount?: number | null;
  sharpness?: number | null;
  timeLimitedHit?: boolean;
  evalDriftCp?: number | null;
  pass1Depth?: number | null;
  pass2Depth?: number | null;
  explanationLines?: string[];
  practicalErrorCost?: number;
  mateDelayPlies?: number | null;
  classificationRuleCode?: string | null;
  rawEngineProof?: RawEngineProof | null;
  tacticTags: DeterministicTacticTag[];
  coachCard: CoachCardThreeLines;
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
  | 'multipv_root_coverage'
  | 'single_tree_match'
  | 'mate_clamp_tablebase'
  | 'confidence_ratio'
  | 'mate_threat_polarity'
  | 'accuracy_ordering'
  | 'tactical_tag_hygiene'
  | 'runtime_budget_sanity'
  | 'rating_calibration_sanity'
  | 'determinism_budget_sanity'
  | 'classification_invariants';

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
  calibratedAccuracy?: number | null;
  balancedAccuracy?: number | null;
  lichessAccuracy: number | null;
  weightedMean?: number | null;
  harmonicMean?: number | null;
  acpl: number | null;
  moveCount: number;
  startPly: number | null;
  endPly: number | null;
  insufficientSample: boolean;
}

export interface PlayerAccuracyComparison {
  calibratedAccuracy: number | null;
  balancedAccuracy: number | null;
  lichessAccuracy: number | null;
  acpl: number | null;
  rawMean: number | null;
  weightedMean: number | null;
  harmonicMean: number | null;
  calibratedWithBook: number | null;
  calibratedExcludingBook: number | null;
  lichessWithBook?: number | null;
  lichessExcludingBook?: number | null;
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
  calibratedAccuracy?: number | null;
  balancedAccuracy: number | null;
  lichessAccuracy: number | null;
  matchPerformanceRating?: number | null;
  estimatedRating: number | null;
  estimatedRatingNoteAr: string;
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

export interface TrainableMoveItem {
  ply: number;
  moveNumber: number;
  color: PieceColor;
  san: string;
  bestMoveSan: string | null;
  classification: MoveClassification;
  phase: GamePhase;
  winLoss: number;
  cpLoss: number;
  practicalErrorCost?: number;
  line1Ar: string;
  tacticLabelAr: string | null;
}

export interface GameImprovementPoints {
  weakestPhase: GamePhase | null;
  weakestPhaseLabelAr: string | null;
  weakestPhaseAccuracy: number | null;
  mostFrequentErrorClass: MoveClassification | null;
  mostFrequentErrorLabelAr: string | null;
  mostFrequentErrorCount: number;
  topTrainableMoves: TrainableMoveItem[];
}

export type ImprovementPlayerFilter = 'white' | 'black' | 'all';

export interface TacticsSummary {
  white: Record<string, number>;
  black: Record<string, number>;
  moveTacticsCount?: number;
  refutationTacticsCount?: number;
}

export interface ProMetricsMistakeItem {
  ply: number;
  moveNumber: number;
  color: PieceColor;
  san: string;
  bestMoveSan: string | null;
  classification: MoveClassification;
  winLoss: number;
  cpLoss: number;
  practicalErrorCost: number;
}

export interface ProMetricsPlayer {
  criticalAccuracy: {
    accuracy: number | null;
    weightedMean: number | null;
    harmonicMean: number | null;
    moveCount: number;
    insufficientSample: boolean;
  };
  conversionEfficiency: {
    moveCount: number;
    avgCpLossClamped: number | null;
    dropsBelow300: number;
    delayedMateCount: number;
    lostMateCount: number;
    conversionRate: number | null;
    insufficientSample: boolean;
  };
  punishRate: {
    opportunities: number;
    punishedCount: number;
    rate: number | null;
    insufficientSample: boolean;
  };
  defensiveResilience: {
    moveCount: number;
    avgWinLoss: number | null;
    top2Rate: number | null;
    insufficientSample: boolean;
  };
  practicalErrorCost: {
    total: number;
    average: number;
    topMistakes: ProMetricsMistakeItem[];
  };
}

export interface ProMetricsReport {
  white: ProMetricsPlayer;
  black: ProMetricsPlayer;
}

export interface StrictComparisonSideCounts {
  inaccuracy: number;
  mistake: number;
  miss: number;
  blunder: number;
}

export interface StrictComparisonCounts {
  white: StrictComparisonSideCounts;
  black: StrictComparisonSideCounts;
  blunderThresholdPct?: number;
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
    source?: 'lichess-chess-openings' | 'local-fallback';
    matchedPlies?: number;
    loadedEntriesCount?: number;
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
  improvementPoints: GameImprovementPoints;
  improvementPointsByPlayer: {
    white: GameImprovementPoints;
    black: GameImprovementPoints;
    all: GameImprovementPoints;
  };
  tacticsSummary?: TacticsSummary;
  proMetrics?: ProMetricsReport;
  strictComparisonCounts?: StrictComparisonCounts;
  allInaccuraciesAndWorseWhite?: WorstMoveDiagnostic[];
  allInaccuraciesAndWorseBlack?: WorstMoveDiagnostic[];
  scriptRev?: number | null;
  isServerReportV4?: boolean;
  matchSummaryVerdictAr?: string;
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
  mateEvent?: MateEvent;
  materialSwing?: number;
  netLossAfterReply?: number | null;
  pvGapCp?: number | null;
  tacticTags?: TacticalTagId[];
  reasonShort?: string;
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
  schemaVersion: '4.4' | '4.3' | '4.2' | '4.1' | '4.0' | '3.0';
  scriptRev?: number | null;
  sourceSchemaVersion: ReviewSchemaVersion;
  durationMs?: number | null;
  nodeMode?: boolean;
  nodesMin?: number | null;
  nodesMedian?: number | null;
  nodesMax?: number | null;
  nodesCoefficientOfVariation?: number | null;
  cloudEvalStats?: CloudEvalStats | null;
  adaptiveThrottleUsed?: boolean;
  adaptiveThrottleReason?: string | null;
  matchPerformanceRating?: {
    white: number | null;
    black: number | null;
  };
  matchSummaryVerdictAr?: string;
  engineMeta: EngineMetadata;
  confidenceBreakdown?: ConfidenceBreakdown | null;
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
    source?: 'lichess-chess-openings' | 'local-fallback';
    matchedPlies?: number;
    loadedEntriesCount?: number;
    firstSixMoves: Array<{
      ply: number;
      san: string;
      isBook: boolean;
      eco?: string;
      phase: GamePhase;
    }>;
  };
  tablebaseStats?: TablebaseStatsSummary | null;
  tacticsSummary?: TacticsSummary;
  proMetrics?: ProMetricsReport;
  strictComparisonCounts?: StrictComparisonCounts;
  audit: AuditReport;
  topWorstMovesWhite: WorstMoveDiagnostic[];
  topWorstMovesBlack: WorstMoveDiagnostic[];
  allInaccuraciesAndWorseWhite?: WorstMoveDiagnostic[];
  allInaccuraciesAndWorseBlack?: WorstMoveDiagnostic[];
  criticalMoments: WorstMoveDiagnostic[];
  allMovesCompact?: CompactMoveDiagnostic[];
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
      | 'cpWhiteClamped'
      | 'mateWhite'
      | 'winWhite'
      | 'bestScoreCpWhite'
      | 'secondBestScoreCpWhite'
      | 'thirdBestScoreCpWhite'
      | 'playedMoveUci'
      | 'playedMoveScoreCpWhite'
      | 'playedMoveMateWhite'
      | 'playedMoveEvalMethod'
      | 'tablebase'
      | 'threatMoveUci'
      | 'bestMoveUci'
      | 'bestMoveLegal'
      | 'moveTactics'
      | 'refutationTactics'
      | 'endgameType'
      | 'isBook'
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

