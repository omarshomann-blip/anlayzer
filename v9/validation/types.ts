/**
 * ChessLab V9 — Phase 2 Stage A: Unified Validation Contract Types
 * Strictly aligned with v9/schemas/analysis_v9.schema.json ($defs/errorRecord).
 * Does NOT modify Phase 1 contracts.
 */

export type ValidationErrorCode =
  // Empty / structural input
  | 'EMPTY_INPUT'
  | 'INPUT_NOT_STRING'
  // FEN syntax & legality
  | 'FEN_WRONG_FIELD_COUNT'
  | 'FEN_INVALID_RANK_COUNT'
  | 'FEN_INVALID_PIECE_CHAR'
  | 'FEN_CONSECUTIVE_DIGITS'
  | 'FEN_INVALID_RANK_WIDTH'
  | 'FEN_PAWN_ON_EDGE_RANK'
  | 'FEN_INVALID_KING_COUNT'
  | 'FEN_INVALID_ACTIVE_COLOR'
  | 'FEN_INVALID_CASTLING_SYNTAX'
  | 'FEN_CASTLING_DUPLICATE'
  | 'FEN_CASTLING_INVALID_SQUARE'
  | 'FEN_INVALID_EN_PASSANT_SYNTAX'
  | 'FEN_INVALID_EN_PASSANT_RANK'
  | 'FEN_INVALID_EN_PASSANT_SQUARE'
  | 'FEN_INVALID_HALFMOVE_CLOCK'
  | 'FEN_INVALID_FULLMOVE_NUMBER'
  | 'FEN_OPPONENT_IN_CHECK'
  | 'FEN_ENGINE_REJECTED'
  // PGN syntax & legality
  | 'PGN_UNCLOSED_TAG'
  | 'PGN_MALFORMED_TAG'
  | 'PGN_DUPLICATE_TAG'
  | 'PGN_UNCLOSED_COMMENT'
  | 'PGN_UNBALANCED_VARIATION'
  | 'PGN_INVALID_SAN'
  | 'PGN_ILLEGAL_MOVE'
  | 'PGN_UNEXPECTED_TOKEN'
  | 'PGN_MOVE_AFTER_RESULT'
  | 'PGN_SETUP_MISSING_FEN'
  | 'PGN_INVALID_RESULT'
  | 'PGN_MOVE_NUMBER_MISMATCH'
  | 'PGN_NO_GAMES_FOUND';

/** Exact shape required by v9/schemas/analysis_v9.schema.json ($defs/errorRecord). */
export interface AnalysisErrorRecord {
  code: ValidationErrorCode;
  message: string;
  ply: number | null;
}

/** Rich validation diagnostic retaining exact source coordinates. */
export interface ValidationIssue {
  code: ValidationErrorCode;
  message: string;
  ply: number | null;
  gameIndex: number | null;
  line: number | null;
  column: number | null;
  token: string | null;
}

export interface TerminalInfo {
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

export interface ParsedFenFields {
  piecePlacement: string;
  sideToMove: 'w' | 'b';
  castling: string;
  enPassant: string;
  halfmoveClock: number;
  fullmoveNumber: number;
}

export interface FenValidationResult {
  valid: boolean;
  fen: string | null;
  fields: ParsedFenFields | null;
  inCheck: boolean;
  terminal: TerminalInfo | null;
  errors: ValidationIssue[];
  analysisErrors: AnalysisErrorRecord[];
}

export interface ValidatedMove {
  ply: number;
  sideToMove: 'w' | 'b';
  uci: string;
  san: string;
  fenBefore: string;
  fenAfter: string;
  isPromotion: boolean;
  line: number;
  column: number;
}

export interface ValidatedGameResult {
  gameIndex: number;
  status: 'valid' | 'invalid_input';
  headers: Record<string, string>;
  initialFen: string;
  resultToken: string | null;
  moves: ValidatedMove[];
  expectedPlyCount: number;
  terminal: TerminalInfo | null;
  errors: ValidationIssue[];
  analysisErrors: AnalysisErrorRecord[];
}

export interface PgnValidationResult {
  status: 'valid' | 'partial_invalid' | 'invalid_input';
  gameCount: number;
  validGameCount: number;
  invalidGameCount: number;
  games: ValidatedGameResult[];
  errors: ValidationIssue[];
  analysisErrors: AnalysisErrorRecord[];
}

export function toAnalysisErrorRecords(issues: ValidationIssue[]): AnalysisErrorRecord[] {
  return issues.map((i) => ({
    code: i.code,
    message: i.message,
    ply: i.ply !== null && Number.isInteger(i.ply) && i.ply >= 1 ? i.ply : null,
  }));
}
