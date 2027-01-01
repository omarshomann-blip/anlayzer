/**
 * ChessLab V9 — Phase 2 Stage A: Standards-Compliant FEN Validator
 *
 * Uses installed `chess.js` (1.4.0) strictly for attack/terminal checks, while
 * enforcing exact FEN standard rules WITHOUT silently modifying inputs and
 * WITHOUT rejecting legal edge cases (e.g. EP square with no adjacent capturing
 * pawn, high halfmove clocks >= 100, promoted pieces, checkmate/stalemate).
 */
import { Chess, type Square } from 'chess.js';
import {
  type FenValidationResult,
  type ParsedFenFields,
  type TerminalInfo,
  type ValidationErrorCode,
  type ValidationIssue,
  toAnalysisErrorRecords,
} from './types';

const VALID_PIECES = new Set(['P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k']);
const CASTLING_ORDER_SET = new Set(['K', 'Q', 'k', 'q']);
const SQUARE_RE = /^[a-h][1-8]$/;
const NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const POS_INT_RE = /^[1-9][0-9]*$/;

function makeIssue(
  code: ValidationErrorCode,
  message: string,
  token: string | null = null,
): ValidationIssue {
  return {
    code,
    message,
    ply: null,
    gameIndex: null,
    line: 1,
    column: 1,
    token,
  };
}

function finalize(
  errors: ValidationIssue[],
  fen: string | null = null,
  fields: ParsedFenFields | null = null,
  inCheck = false,
  terminal: TerminalInfo | null = null,
): FenValidationResult {
  return {
    valid: errors.length === 0,
    fen: errors.length === 0 ? fen : null,
    fields: errors.length === 0 ? fields : null,
    inCheck: errors.length === 0 ? inCheck : false,
    terminal: errors.length === 0 ? terminal : null,
    errors,
    analysisErrors: toAnalysisErrorRecords(errors),
  };
}

function boardMatrixFromPlacement(placement: string): (string | null)[][] {
  const ranks = placement.split('/');
  const board: (string | null)[][] = [];
  for (const rankStr of ranks) {
    const row: (string | null)[] = [];
    for (const ch of rankStr) {
      if (ch >= '1' && ch <= '8') {
        for (let i = 0; i < Number(ch); i += 1) row.push(null);
      } else {
        row.push(ch);
      }
    }
    board.push(row);
  }
  return board;
}

function pieceAt(board: (string | null)[][], fileIdx: number, rankNum: number): string | null {
  // rankNum 8 -> row 0, rankNum 1 -> row 7
  const row = 8 - rankNum;
  if (row < 0 || row > 7 || fileIdx < 0 || fileIdx > 7) return null;
  return board[row][fileIdx];
}

function findKingSquare(board: (string | null)[][], kingChar: 'K' | 'k'): Square | null {
  const files = 'abcdefgh';
  for (let r = 0; r < 8; r += 1) {
    for (let f = 0; f < 8; f += 1) {
      if (board[r][f] === kingChar) {
        return `${files[f]}${8 - r}` as Square;
      }
    }
  }
  return null;
}

export function detectTerminalState(chess: Chess): TerminalInfo | null {
  if (chess.isCheckmate()) {
    return {
      outcome: chess.turn() === 'w' ? 'black_wins' : 'white_wins',
      reason: 'checkmate',
    };
  }
  if (chess.isStalemate()) {
    return { outcome: 'draw', reason: 'stalemate' };
  }
  if (chess.isInsufficientMaterial()) {
    return { outcome: 'draw', reason: 'insufficient_material' };
  }
  if (chess.isThreefoldRepetition()) {
    return { outcome: 'draw', reason: 'threefold_repetition' };
  }
  const fenParts = chess.fen().split(' ');
  const halfmove = Number(fenParts[4] || '0');
  if (halfmove >= 150) {
    return { outcome: 'draw', reason: 'seventyfive_move_rule' };
  }
  if (halfmove >= 100) {
    return { outcome: 'draw', reason: 'fifty_move_rule' };
  }
  return null;
}

export function validateFenStrict(rawInput: unknown): FenValidationResult {
  if (typeof rawInput !== 'string') {
    return finalize([makeIssue('INPUT_NOT_STRING', 'FEN input must be a string.')]);
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return finalize([makeIssue('EMPTY_INPUT', 'FEN input is empty.')]);
  }

  // Reject tabs/newlines/multiple consecutive spaces strictly without silently normalizing
  if (/[\r\n\t]/.test(rawInput) || / {2,}/.test(trimmed)) {
    return finalize([
      makeIssue(
        'FEN_WRONG_FIELD_COUNT',
        'FEN must contain exactly 6 space-separated fields on a single line.',
        rawInput,
      ),
    ]);
  }

  const parts = trimmed.split(' ');
  if (parts.length !== 6) {
    return finalize([
      makeIssue(
        'FEN_WRONG_FIELD_COUNT',
        `Expected 6 FEN fields, found ${parts.length}.`,
        trimmed,
      ),
    ]);
  }

  const [placement, activeColor, castling, enPassant, halfmoveStr, fullmoveStr] = parts;
  const errors: ValidationIssue[] = [];

  // 1. Piece placement
  const ranks = placement.split('/');
  if (ranks.length !== 8) {
    errors.push(
      makeIssue(
        'FEN_INVALID_RANK_COUNT',
        `Expected 8 ranks separated by '/', found ${ranks.length}.`,
        placement,
      ),
    );
  }

  let whiteKings = 0;
  let blackKings = 0;
  let validBoardGeometry = ranks.length === 8;

  for (let r = 0; r < ranks.length; r += 1) {
    const rankStr = ranks[r];
    const rankNumber = 8 - r;
    let width = 0;
    let prevWasDigit = false;
    for (const ch of rankStr) {
      if (ch >= '1' && ch <= '8') {
        if (prevWasDigit) {
          errors.push(
            makeIssue(
              'FEN_CONSECUTIVE_DIGITS',
              `Consecutive empty-square digits in rank ${rankNumber}.`,
              rankStr,
            ),
          );
          validBoardGeometry = false;
        }
        width += Number(ch);
        prevWasDigit = true;
      } else if (VALID_PIECES.has(ch)) {
        prevWasDigit = false;
        width += 1;
        if (ch === 'K') whiteKings += 1;
        if (ch === 'k') blackKings += 1;
        if ((ch === 'P' || ch === 'p') && (rankNumber === 1 || rankNumber === 8)) {
          errors.push(
            makeIssue(
              'FEN_PAWN_ON_EDGE_RANK',
              `Pawn '${ch}' cannot occupy rank ${rankNumber}.`,
              rankStr,
            ),
          );
        }
      } else {
        errors.push(
          makeIssue(
            'FEN_INVALID_PIECE_CHAR',
            `Invalid character '${ch}' in rank ${rankNumber}.`,
            rankStr,
          ),
        );
        validBoardGeometry = false;
      }
    }
    if (width !== 8) {
      errors.push(
        makeIssue(
          'FEN_INVALID_RANK_WIDTH',
          `Rank ${rankNumber} has width ${width}, expected 8.`,
          rankStr,
        ),
      );
      validBoardGeometry = false;
    }
  }

  if (validBoardGeometry && (whiteKings !== 1 || blackKings !== 1)) {
    errors.push(
      makeIssue(
        'FEN_INVALID_KING_COUNT',
        `Expected exactly 1 White king and 1 Black king, found W=${whiteKings}, B=${blackKings}.`,
        placement,
      ),
    );
  }

  // 2. Active color
  if (activeColor !== 'w' && activeColor !== 'b') {
    errors.push(
      makeIssue(
        'FEN_INVALID_ACTIVE_COLOR',
        `Active color must be 'w' or 'b', got '${activeColor}'.`,
        activeColor,
      ),
    );
  }

  // 3. Castling availability
  if (castling !== '-') {
    const seen = new Set<string>();
    for (const ch of castling) {
      if (!CASTLING_ORDER_SET.has(ch)) {
        errors.push(
          makeIssue(
            'FEN_INVALID_CASTLING_SYNTAX',
            `Invalid castling character '${ch}' in '${castling}'.`,
            castling,
          ),
        );
      } else if (seen.has(ch)) {
        errors.push(
          makeIssue(
            'FEN_CASTLING_DUPLICATE',
            `Duplicate castling flag '${ch}' in '${castling}'.`,
            castling,
          ),
        );
      } else {
        seen.add(ch);
      }
    }
  }

  // 4. En passant syntax
  if (enPassant !== '-') {
    if (!SQUARE_RE.test(enPassant)) {
      errors.push(
        makeIssue(
          'FEN_INVALID_EN_PASSANT_SYNTAX',
          `Invalid en passant square '${enPassant}'.`,
          enPassant,
        ),
      );
    } else if (activeColor === 'w' || activeColor === 'b') {
      const epRank = Number(enPassant[1]);
      const expectedRank = activeColor === 'w' ? 6 : 3;
      if (epRank !== expectedRank) {
        errors.push(
          makeIssue(
            'FEN_INVALID_EN_PASSANT_RANK',
            `En passant target rank must be ${expectedRank} when side to move is '${activeColor}', got '${enPassant}'.`,
            enPassant,
          ),
        );
      }
    }
  }

  // 5. Halfmove clock & fullmove number (do NOT cap halfmove at 100!)
  if (!NON_NEG_INT_RE.test(halfmoveStr)) {
    errors.push(
      makeIssue(
        'FEN_INVALID_HALFMOVE_CLOCK',
        `Halfmove clock must be a non-negative integer, got '${halfmoveStr}'.`,
        halfmoveStr,
      ),
    );
  }
  if (!POS_INT_RE.test(fullmoveStr)) {
    errors.push(
      makeIssue(
        'FEN_INVALID_FULLMOVE_NUMBER',
        `Fullmove number must be an integer >= 1, got '${fullmoveStr}'.`,
        fullmoveStr,
      ),
    );
  }

  if (validBoardGeometry && whiteKings === 1 && blackKings === 1) {
    const board = boardMatrixFromPlacement(placement);

    // Standard chess castling piece placement consistency
    if (castling !== '-') {
      const checks: Array<{ flag: string; kingSq: [number, number]; king: string; rookSq: [number, number]; rook: string }> = [
        { flag: 'K', kingSq: [4, 1], king: 'K', rookSq: [7, 1], rook: 'R' },
        { flag: 'Q', kingSq: [4, 1], king: 'K', rookSq: [0, 1], rook: 'R' },
        { flag: 'k', kingSq: [4, 8], king: 'k', rookSq: [7, 8], rook: 'r' },
        { flag: 'q', kingSq: [4, 8], king: 'k', rookSq: [0, 8], rook: 'r' },
      ];
      for (const chk of checks) {
        if (castling.includes(chk.flag)) {
          const actualKing = pieceAt(board, chk.kingSq[0], chk.kingSq[1]);
          const actualRook = pieceAt(board, chk.rookSq[0], chk.rookSq[1]);
          if (actualKing !== chk.king || actualRook !== chk.rook) {
            errors.push(
              makeIssue(
                'FEN_CASTLING_INVALID_SQUARE',
                `Castling right '${chk.flag}' requires king '${chk.king}' and rook '${chk.rook}' on their home squares.`,
                castling,
              ),
            );
          }
        }
      }
    }

    // Standard FEN en passant geometry (DOES NOT require an adjacent enemy capturing pawn!)
    if (enPassant !== '-' && SQUARE_RE.test(enPassant) && (activeColor === 'w' || activeColor === 'b')) {
      const fileIdx = enPassant.charCodeAt(0) - 97;
      const epRank = Number(enPassant[1]);
      if ((activeColor === 'w' && epRank === 6) || (activeColor === 'b' && epRank === 3)) {
        const originRank = activeColor === 'w' ? 7 : 2;
        const landedRank = activeColor === 'w' ? 5 : 4;
        const expectedPawn = activeColor === 'w' ? 'p' : 'P';
        if (
          pieceAt(board, fileIdx, epRank) !== null ||
          pieceAt(board, fileIdx, originRank) !== null ||
          pieceAt(board, fileIdx, landedRank) !== expectedPawn
        ) {
          errors.push(
            makeIssue(
              'FEN_INVALID_EN_PASSANT_SQUARE',
              `En passant square '${enPassant}' is inconsistent with board pawn placement.`,
              enPassant,
            ),
          );
        }
      }
    }

    // Reject impossible positions where the NON-active player's king is already in check
    if (errors.length === 0) {
      let chess: Chess;
      try {
        chess = new Chess(trimmed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return finalize([makeIssue('FEN_ENGINE_REJECTED', `chess.js rejected FEN: ${msg}`, trimmed)]);
      }

      const oppColor = activeColor === 'w' ? 'b' : 'w';
      const oppKingChar: 'K' | 'k' = oppColor === 'w' ? 'K' : 'k';
      const oppKingSq = findKingSquare(board, oppKingChar);
      if (oppKingSq && chess.isAttacked(oppKingSq, activeColor as 'w' | 'b')) {
        errors.push(
          makeIssue(
            'FEN_OPPONENT_IN_CHECK',
            `Illegal position: non-moving side's king (${oppKingSq}) is already in check.`,
            trimmed,
          ),
        );
      } else {
        const fields: ParsedFenFields = {
          piecePlacement: placement,
          sideToMove: activeColor as 'w' | 'b',
          castling,
          enPassant,
          halfmoveClock: Number(halfmoveStr),
          fullmoveNumber: Number(fullmoveStr),
        };
        return finalize([], trimmed, fields, chess.inCheck(), detectTerminalState(chess));
      }
    }
  }

  return finalize(errors);
}
