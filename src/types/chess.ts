import type {
  CoachCardThreeLines,
  ComprehensiveReviewReport,
  DeterministicTacticTag,
  MoveConfidence,
  RawEngineProof,
} from '../review/types';

export type PieceColor = 'w' | 'b';

export type MoveClassification =
  | 'book'
  | 'brilliant'
  | 'great'
  | 'best'
  | 'excellent'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'miss'
  | 'blunder';

export type GamePhase = 'opening' | 'middlegame' | 'endgame';

export type EvalSource =
  | 'book'
  | 'cache'
  | 'pv-reuse'
  | 'leapcell'
  | 'github-actions'
  | 'tablebase'
  | 'lichess'
  | 'chess-api'
  | 'stockfish-online';

export type AnalysisRouteMode = 'auto' | 'leapcell' | 'github' | 'direct';

export type ChessApiTransport = 'ws' | 'rest';

export interface SourceBreakdown {
  book: number;
  cache: number;
  pvReuse: number;
  leapcell: number;
  githubActions: number;
  tablebase: number;
  lichess: number;
  chessApi: number;
  stockfishOnline: number;
}

export interface DiagnosticEntry {
  source: string;
  labelAr: string;
  statusCode: number | string | null;
  latencyMs: number | null;
  ok: boolean;
  lastError: string | null;
  checkedAt?: number;
}

export interface HybridSettings {
  leapcellUrl: string;
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  githubWorkflow: string;
  githubToken: string;
  chessComUsername: string;
}

export type BackgroundJobStatus = 'queued' | 'in_progress' | 'completed' | 'failed';

export interface PendingBackgroundJob {
  jobId: string;
  owner: string;
  repo: string;
  branch: string;
  workflow: string;
  pgn: string;
  initialFen: string;
  headers: GameHeaders;
  depth: number;
  createdAt: number;
  status: BackgroundJobStatus;
  runUrl?: string;
  error?: string;
}

export interface ScoreValue {
  /** Centipawns from White's perspective (positive = White better, negative = Black better) */
  cp: number | null;
  /** Mate in N moves from White's perspective (positive = White mates in N, negative = Black mates in N, 0 = already mate) */
  mate: number | null;
}

export interface PVLine {
  multipv: number;
  depth: number;
  score: ScoreValue; // normalized to White's perspective
  movesUci: string[];
  movesSan?: string[];
}

export interface PositionEval {
  fen: string;
  depth: number;
  source: EvalSource;
  lines: PVLine[]; // sorted by multipv 1, 2, 3
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  /** Normalized score from White's perspective */
  score: ScoreValue;
  /** Win% from White's perspective [0..100] */
  whiteWinPercent: number;
}

export interface TacticalTag {
  id: string;
  label: string;
  severity: 'info' | 'warning' | 'critical' | 'positive';
}

export interface AnalyzedMove {
  ply: number; // 1-indexed ply (half-move)
  moveNumber: number; // 1, 2, 3...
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
  classification: MoveClassification;
  openingName?: string;
  openingEco?: string;
  /** Score BEFORE move (White's perspective) */
  scoreBefore: ScoreValue;
  /** Score AFTER move (White's perspective) */
  scoreAfter: ScoreValue;
  /** Mover's win% before the move [0..100] */
  winBefore: number;
  /** Mover's win% after the move [0..100] */
  winAfter: number;
  /** Math.max(0, winBefore - winAfter) */
  winLoss: number;
  /** Clamped centipawn loss [0..1000] */
  cpLoss?: number;
  /** [0..100] */
  moveAccuracy: number;
  /** Best move in the position before this move was played */
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  /** Best PV line from the position before this move */
  bestPvUci: string[];
  bestPvSan: string[];
  /** Opponent's strongest threat after the played move */
  threatUci: string | null;
  threatSan: string | null;
  /** PV after the played move (opponent's best response line) */
  afterPvUci: string[];
  afterPvSan: string[];
  tacticalTags: TacticalTag[];
  tacticTags22?: DeterministicTacticTag[];
  coachCard?: CoachCardThreeLines;
  tablebaseVerdictAr?: string | null;
  confidence?: MoveConfidence;
  engineChoiceRank?: number | null;
  sharpness?: number | null;
  goodAlternativesCount?: number | null;
  evalDriftCp?: number | null;
  timeLimitedHit?: boolean;
  pvGapCp12?: number | null;
  explanationLines?: string[];
  classificationRuleCode?: string | null;
  rawEngineProof?: RawEngineProof | null;
}

export type ClassificationCounts = Record<MoveClassification, number>;

export interface PhaseAccuracy {
  opening: number | null;
  middlegame: number | null;
  endgame: number | null;
}

export interface PlayerSummary {
  name: string;
  accuracy: number;
  phaseAccuracy: PhaseAccuracy;
  counts: ClassificationCounts;
  avgWinLoss: number;
  estimatedRating?: number | null;
}

export interface GameHeaders {
  White: string;
  Black: string;
  Result: string;
  Event?: string;
  Date?: string;
  ECO?: string;
  Opening?: string;
  WhiteElo?: number;
  BlackElo?: number;
}

export interface GameAnalysisResult {
  id: string;
  createdAt: number;
  depth: number;
  initialFen: string;
  pgn: string;
  headers: GameHeaders;
  openingName: string;
  openingEco: string;
  moves: AnalyzedMove[];
  startEval: PositionEval;
  white: PlayerSummary;
  black: PlayerSummary;
  criticalPlies: number[];
  sources?: SourceBreakdown;
  routeUsed?: AnalysisRouteMode;
  elapsedMs?: number;
  reviewReport?: ComprehensiveReviewReport;
}

export interface MoveCoachPayload {
  fen: string;
  moveSan: string;
  bestMoveSan: string | null;
  classification: MoveClassification;
  evalBeforeText: string;
  evalAfterText: string;
  winLoss: number;
  pvSan: string[];
  tacticalTags: string[];
  color: PieceColor;
}

export interface CoachExplanation {
  text: string;
  source: 'gemini' | 'local';
}

export type CloudAnalysisPhase =
  | 'idle'
  | 'leapcell'
  | 'github-dispatch'
  | 'stage1'
  | 'stage2'
  | 'done'
  | 'error';

export interface CloudAnalysisProgress {
  phase: CloudAnalysisPhase;
  completedPositions: number;
  totalPositions: number;
  percent: number;
  sources: SourceBreakdown;
  lichessPaused: boolean;
  lichessDisabledAfter404?: boolean;
  chessApiCircuitOpen?: boolean;
  stockfishSlowWarning?: boolean;
  elapsedMs: number;
  avgMsPerPos: number;
  activeRouteLabel?: string;
  diagnostics?: Record<string, DiagnosticEntry>;
}
