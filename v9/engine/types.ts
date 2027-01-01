/**
 * ChessLab V9 — Phase 2 Stage B: Unified Stockfish 19 Engine Adapter Contract Types
 * Strictly aligned with v9/schemas/analysis_v9.schema.json (Phase 1 — read-only).
 * Contains NO V8 scoring formulas or classification thresholds.
 */

export type SideToMove = 'w' | 'b';
export type RuntimeKind = 'native' | 'wasm' | 'remote_api' | 'unknown';

export interface WdlPermille {
  win: number;
  draw: number;
  loss: number;
}

export interface CpScoreV9 {
  kind: 'cp';
  cpWhite: number;
}

export interface MateScoreV9 {
  kind: 'mate';
  mateInWhite: number; // strictly non-zero
}

export interface TerminalScoreV9 {
  kind: 'terminal';
  outcome: 'white_wins' | 'black_wins' | 'draw';
  reason:
    | 'checkmate'
    | 'stalemate'
    | 'insufficient_material'
    | 'threefold_repetition'
    | 'fifty_move_rule'
    | 'fivefold_repetition'
    | 'seventyfive_move_rule';
}

export type PositionScoreV9 = CpScoreV9 | MateScoreV9 | TerminalScoreV9;

export type ExpectedScoreSourceV9 = 'wdl_exact' | 'mate_exact' | 'terminal_exact' | 'unavailable';

/** Exact match to analysis_v9.schema.json ($defs/positionEvaluation). */
export interface PositionEvaluationV9 {
  score: PositionScoreV9;
  wdlWhite: WdlPermille | null;
  expectedScorePctWhite: number | null;
  expectedScoreSource: ExpectedScoreSourceV9;
  depth: number;
  nodes: number | null;
  pv: string[];
  stockfishEvaluated: boolean;
}

/** Exact match to analysis_v9.schema.json ($defs/engineRecord). */
export interface EngineRecordV9 {
  identity: {
    idName: string | null;
    version: string | null;
    runtimeKind: RuntimeKind;
    uciShowWdlSupported: boolean | null;
  };
  binaryFingerprint: {
    sha256: string | null;
    artifactName: string | null;
    sizeBytes: number | null;
    verified: boolean;
  };
  runtimeSettings: {
    threadsActual: number | null;
    hashMbActual: number | null;
    multiPvActual: number | null;
    uciShowWdlEnabled: boolean | null;
    syzygyEnabled: boolean | null;
    searchLimitType: 'depth' | 'nodes' | 'movetime_ms' | null;
    searchLimitValue: number | null;
    settingsFingerprintSha256: string | null;
  };
}

export interface EngineErrorV9 {
  code: string;
  message: string;
  ply: number | null;
}

export interface AdvertisedUciOption {
  name: string;
  type: 'check' | 'spin' | 'combo' | 'button' | 'string';
  defaultValue: string | null;
  min: number | null;
  max: number | null;
  vars: string[];
}

export interface EngineRequestedOptions {
  threads?: number;
  hashMb?: number;
  multiPv?: number;
  showWdl?: boolean;
  syzygyPath?: string;
}

export interface EngineBudget {
  /** Maximum nodes to search (`go nodes N`). */
  maxNodes?: number;
  /** Engine-side move time budget (`go movetime MS`). */
  moveTimeMs?: number;
  /** Optional depth cap (`go depth D`). */
  maxDepth?: number;
  /** Hard external wall-clock timeout guarding hung processes. */
  wallTimeoutMs: number;
}

export type StopReason =
  | 'bestmove'
  | 'depth_limit'
  | 'nodes_limit'
  | 'time_limit'
  | 'wall_timeout'
  | 'terminal_position'
  | 'engine_crash'
  | 'cancelled';

export interface EngineLineResult {
  multiPv: number;
  evaluation: PositionEvaluationV9;
  bestMoveUci: string | null;
}

export interface EngineAnalysisResult {
  ok: boolean;
  fen: string;
  sideToMove: SideToMove | null;
  evaluation: PositionEvaluationV9 | null;
  lines: EngineLineResult[];
  bestMoveUci: string | null;
  depthReached: number;
  nodes: number | null;
  elapsedMs: number;
  stopReason: StopReason;
  recoveryAttempted: boolean;
  recoverySucceeded: boolean;
  recoveryReason: string | null;
  engine: EngineRecordV9;
  error: EngineErrorV9 | null;
}

export interface ParsedUciInfo {
  depth: number | null;
  selDepth: number | null;
  multiPv: number;
  scoreKind: 'cp' | 'mate' | null;
  scoreValue: number | null;
  scoreBound: 'lowerbound' | 'upperbound' | null;
  wdlSideToMove: WdlPermille | null;
  nodes: number | null;
  nps: number | null;
  timeMs: number | null;
  pv: string[];
}

export interface UciTransport {
  readonly runtimeKind: RuntimeKind;
  readonly binaryFingerprint: EngineRecordV9['binaryFingerprint'];
  send(command: string): void;
  onLine(handler: (line: string) => void): () => void;
  onExit(handler: (info: { code: number | null; signal: string | null; error?: Error }) => void): () => void;
  terminate(): Promise<void>;
}

export type UciTransportFactory = () => Promise<UciTransport>;

export interface EngineAdapter {
  readonly runtimeKind: RuntimeKind;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  init(): Promise<void>;
  analyzeFen(fen: string, budget: EngineBudget): Promise<EngineAnalysisResult>;
  getEngineRecord(): EngineRecordV9;
  getAdvertisedOptions(): ReadonlyMap<string, AdvertisedUciOption>;
  close(): Promise<void>;
}
