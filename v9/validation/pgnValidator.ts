/**
 * ChessLab V9 — Phase 2 Stage A: Strict Multi-Game PGN Parser & Validator
 *
 * - Never silently repairs inputs or guesses moves.
 * - Tracks exact 1-indexed line & column for every diagnostic.
 * - Supports multiple games in one file, custom [FEN] headers, comments, NAGs,
 *   and nested variations (validated for balanced parentheses without polluting mainline).
 * - Uses `chess.js` (1.4.0) strict SAN legality validation move-by-move.
 */
import { Chess } from 'chess.js';
import { detectTerminalState, validateFenStrict } from './fenValidator';
import {
  type PgnValidationResult,
  type ValidatedGameResult,
  type ValidatedMove,
  type ValidationErrorCode,
  type ValidationIssue,
  toAnalysisErrorRecords,
} from './types';

export const STANDARD_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const RESULT_TOKENS = new Set(['1-0', '0-1', '1/2-1/2', '*']);
const MOVE_NUM_RE = /^([1-9][0-9]*)(\.+)$/;
const NAG_RE = /^\$(?:0|[1-9][0-9]*)$/;
const SAN_SYNTAX_RE = /^(?:O-O-O|O-O|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?)[+#]?$/;
const TAG_PAIR_RE = /^\[([A-Za-z0-9_]+)\s+"((?:\\.|[^"\\])*)"\]$/;

type TokenKind =
  | 'tag'
  | 'movetext_token'
  | 'open_paren'
  | 'close_paren'
  | 'eof';

interface LocatedToken {
  kind: TokenKind;
  value: string;
  line: number;
  column: number;
}

interface TokenizeResult {
  tokens: LocatedToken[];
  errors: ValidationIssue[];
}

function unescapeTagValue(raw: string): string {
  return raw.replace(/\\(["\\])/g, '$1');
}

function issue(
  code: ValidationErrorCode,
  message: string,
  opts: {
    ply?: number | null;
    gameIndex?: number | null;
    line?: number | null;
    column?: number | null;
    token?: string | null;
  } = {},
): ValidationIssue {
  return {
    code,
    message,
    ply: opts.ply ?? null,
    gameIndex: opts.gameIndex ?? null,
    line: opts.line ?? null,
    column: opts.column ?? null,
    token: opts.token ?? null,
  };
}

function tokenizePgn(source: string): TokenizeResult {
  const tokens: LocatedToken[] = [];
  const errors: ValidationIssue[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = () => {
    const ch = source[i];
    i += 1;
    if (ch === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    return ch;
  };

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\ufeff') {
      advance();
      continue;
    }

    // Semicolon line comment
    if (ch === ';') {
      while (i < len && source[i] !== '\n') advance();
      continue;
    }

    // Brace comment { ... }
    if (ch === '{') {
      const startLine = line;
      const startCol = col;
      advance();
      let closed = false;
      while (i < len) {
        if (source[i] === '}') {
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        errors.push(
          issue('PGN_UNCLOSED_COMMENT', 'Unclosed brace comment \'{\'.', {
            line: startLine,
            column: startCol,
            token: '{',
          }),
        );
      }
      continue;
    }

    // Tag pair [Key "Value"]
    if (ch === '[') {
      const startLine = line;
      const startCol = col;
      let raw = '';
      let inQuotes = false;
      let escaped = false;
      let closed = false;
      while (i < len) {
        const c = advance();
        raw += c;
        if (inQuotes) {
          if (escaped) {
            escaped = false;
          } else if (c === '\\') {
            escaped = true;
          } else if (c === '"') {
            inQuotes = false;
          }
        } else {
          if (c === '"') {
            inQuotes = true;
          } else if (c === ']') {
            closed = true;
            break;
          } else if (c === '\n') {
            break;
          }
        }
      }
      if (!closed) {
        errors.push(
          issue('PGN_UNCLOSED_TAG', 'Unclosed PGN tag pair.', {
            line: startLine,
            column: startCol,
            token: raw.trim(),
          }),
        );
      } else {
        tokens.push({
          kind: 'tag',
          value: raw,
          line: startLine,
          column: startCol,
        });
      }
      continue;
    }

    if (ch === '(') {
      tokens.push({ kind: 'open_paren', value: '(', line, column: col });
      advance();
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'close_paren', value: ')', line, column: col });
      advance();
      continue;
    }

    // Generic movetext token (move number, SAN, NAG, result, or garbage)
    const startLine = line;
    const startCol = col;
    let tok = '';
    while (i < len) {
      const c = source[i];
      if (
        c === ' ' ||
        c === '\t' ||
        c === '\r' ||
        c === '\n' ||
        c === '{' ||
        c === '}' ||
        c === '(' ||
        c === ')' ||
        c === ';' ||
        c === '['
      ) {
        break;
      }
      tok += advance();
    }
    // Separate attached move-number prefix like "1.e4" or "1...e5" carefully as ONE token so strict check decides
    if (tok) {
      // Standard PGN allows "1.e4" or "1...e5" glued; do NOT split trailing dots of "1..."
      const glued = tok.match(/^([1-9][0-9]*\.+)([^.\s].*)$/);
      if (glued) {
        tokens.push({ kind: 'movetext_token', value: glued[1], line: startLine, column: startCol });
        tokens.push({
          kind: 'movetext_token',
          value: glued[2],
          line: startLine,
          column: startCol + glued[1].length,
        });
      } else {
        tokens.push({ kind: 'movetext_token', value: tok, line: startLine, column: startCol });
      }
    }
  }

  return { tokens, errors };
}

interface RawGameBlock {
  tagTokens: LocatedToken[];
  bodyTokens: LocatedToken[];
}

function splitGameBlocks(tokens: LocatedToken[]): RawGameBlock[] {
  const games: RawGameBlock[] = [];
  let current: RawGameBlock | null = null;
  let inMovetext = false;

  for (const tok of tokens) {
    if (tok.kind === 'tag') {
      if (!current || inMovetext) {
        current = { tagTokens: [], bodyTokens: [] };
        games.push(current);
        inMovetext = false;
      }
      current.tagTokens.push(tok);
    } else {
      if (!current) {
        current = { tagTokens: [], bodyTokens: [] };
        games.push(current);
      }
      inMovetext = true;
      current.bodyTokens.push(tok);
      // After a top-level result token (depth 0), a subsequent non-tag movetext token starts a new game
      if (tok.kind === 'movetext_token' && RESULT_TOKENS.has(tok.value)) {
        let depth = 0;
        for (const bt of current.bodyTokens) {
          if (bt.kind === 'open_paren') depth += 1;
          else if (bt.kind === 'close_paren') depth -= 1;
        }
        if (depth === 0) {
          // Stay inMovetext; if next token is a tag, a new block starts cleanly.
          // Handled inside validateSingleGame if garbage follows result within same block.
        }
      }
    }
  }
  return games;
}

function validateSingleGame(gameIndex: number, block: RawGameBlock): ValidatedGameResult {
  const headers: Record<string, string> = {};
  const errors: ValidationIssue[] = [];

  for (const tt of block.tagTokens) {
    const m = tt.value.match(TAG_PAIR_RE);
    if (!m) {
      errors.push(
        issue('PGN_MALFORMED_TAG', `Malformed PGN tag pair '${tt.value}'.`, {
          gameIndex,
          line: tt.line,
          column: tt.column,
          token: tt.value,
        }),
      );
      continue;
    }
    const key = m[1];
    const val = unescapeTagValue(m[2]);
    if (Object.prototype.hasOwnProperty.call(headers, key)) {
      errors.push(
        issue('PGN_DUPLICATE_TAG', `Duplicate PGN tag '${key}'.`, {
          gameIndex,
          line: tt.line,
          column: tt.column,
          token: key,
        }),
      );
      continue;
    }
    headers[key] = val;
  }

  let initialFen = STANDARD_START_FEN;
  let fenValid = true;
  if (headers.SetUp === '1' && !headers.FEN) {
    fenValid = false;
    errors.push(
      issue('PGN_SETUP_MISSING_FEN', "Tag [SetUp \"1\"] requires a [FEN] tag.", {
        gameIndex,
        line: block.tagTokens[0]?.line ?? 1,
        column: block.tagTokens[0]?.column ?? 1,
        token: 'SetUp',
      }),
    );
  }
  if (headers.FEN !== undefined) {
    const fenCheck = validateFenStrict(headers.FEN);
    if (!fenCheck.valid || !fenCheck.fen) {
      fenValid = false;
      const fenTag = block.tagTokens.find((t) => t.value.startsWith('[FEN '));
      for (const fe of fenCheck.errors) {
        errors.push({
          ...fe,
          gameIndex,
          line: fenTag?.line ?? fe.line,
          column: fenTag?.column ?? fe.column,
        });
      }
    } else {
      initialFen = fenCheck.fen;
    }
  }

  const moves: ValidatedMove[] = [];
  let resultToken: string | null = null;
  let terminal = null;

  if (fenValid) {
    const chess = new Chess(initialFen);
    let variationDepth = 0;
    let ply = 0;
    let resultSeen = false;
    let haltedOnError = false;

    for (const tok of block.bodyTokens) {
      if (tok.kind === 'open_paren') {
        variationDepth += 1;
        continue;
      }
      if (tok.kind === 'close_paren') {
        if (variationDepth === 0) {
          errors.push(
            issue('PGN_UNBALANCED_VARIATION', "Unexpected closing parenthesis ')' with no matching '('.", {
              ply: ply || null,
              gameIndex,
              line: tok.line,
              column: tok.column,
              token: tok.value,
            }),
          );
        } else {
          variationDepth -= 1;
        }
        continue;
      }

      // Skip variation contents after checking balanced parentheses
      if (variationDepth > 0) {
        continue;
      }

      const v = tok.value;

      if (RESULT_TOKENS.has(v)) {
        if (resultSeen) {
          errors.push(
            issue('PGN_MOVE_AFTER_RESULT', `Unexpected result token '${v}' after game result '${resultToken}'.`, {
              ply: ply || null,
              gameIndex,
              line: tok.line,
              column: tok.column,
              token: v,
            }),
          );
        } else {
          resultToken = v;
          resultSeen = true;
        }
        continue;
      }

      if (resultSeen) {
        errors.push(
          issue('PGN_MOVE_AFTER_RESULT', `Unexpected token '${v}' after game result '${resultToken}'.`, {
            ply: ply + 1,
            gameIndex,
            line: tok.line,
            column: tok.column,
            token: v,
          }),
        );
        continue;
      }

      if (haltedOnError) {
        continue;
      }

      // Ignore NAG glyphs like $1, $2, $14
      if (NAG_RE.test(v)) {
        continue;
      }

      // Move number token (e.g., "1.", "12...", "3.")
      const mn = v.match(MOVE_NUM_RE);
      if (mn) {
        const expectedFull = chess.moveNumber();
        const declaredFull = Number(mn[1]);
        if (declaredFull !== expectedFull) {
          errors.push(
            issue(
              'PGN_MOVE_NUMBER_MISMATCH',
              `Move number mismatch: expected ${expectedFull}, got '${v}'.`,
              {
                ply: ply + 1,
                gameIndex,
                line: tok.line,
                column: tok.column,
                token: v,
              },
            ),
          );
        }
        continue;
      }

      // Validate SAN token strictly without guessing or silently fixing
      if (!SAN_SYNTAX_RE.test(v)) {
        errors.push(
          issue('PGN_INVALID_SAN', `Malformed or unrecognized SAN token '${v}'.`, {
            ply: ply + 1,
            gameIndex,
            line: tok.line,
            column: tok.column,
            token: v,
          }),
        );
        haltedOnError = true;
        continue;
      }

      const fenBefore = chess.fen();
      const sideToMove = chess.turn();
      try {
        const played = chess.move(v, { strict: true });
        ply += 1;
        const uci = `${played.from}${played.to}${played.promotion ?? ''}`;
        moves.push({
          ply,
          sideToMove,
          uci,
          san: played.san,
          fenBefore,
          fenAfter: chess.fen(),
          isPromotion: Boolean(played.promotion),
          line: tok.line,
          column: tok.column,
        });
      } catch {
        errors.push(
          issue('PGN_ILLEGAL_MOVE', `Illegal move '${v}' at ply ${ply + 1}.`, {
            ply: ply + 1,
            gameIndex,
            line: tok.line,
            column: tok.column,
            token: v,
          }),
        );
        haltedOnError = true;
      }
    }

    if (variationDepth > 0) {
      errors.push(
        issue('PGN_UNBALANCED_VARIATION', `Unclosed variation parenthesis '(' (${variationDepth} remaining).`, {
          ply: ply || null,
          gameIndex,
          line: block.bodyTokens[block.bodyTokens.length - 1]?.line ?? 1,
          column: block.bodyTokens[block.bodyTokens.length - 1]?.column ?? 1,
          token: '(',
        }),
      );
    }

    if (headers.Result !== undefined && !RESULT_TOKENS.has(headers.Result)) {
      errors.push(
        issue('PGN_INVALID_RESULT', `Invalid [Result] tag value '${headers.Result}'.`, {
          ply: ply || null,
          gameIndex,
          line: block.tagTokens.find((t) => t.value.startsWith('[Result '))?.line ?? 1,
          column: 1,
          token: headers.Result,
        }),
      );
    }

    terminal = errors.length === 0 ? detectTerminalState(chess) : null;
  }

  return {
    gameIndex,
    status: errors.length === 0 ? 'valid' : 'invalid_input',
    headers,
    initialFen,
    resultToken,
    moves,
    expectedPlyCount: moves.length,
    terminal,
    errors,
    analysisErrors: toAnalysisErrorRecords(errors),
  };
}

export function validatePgnStrict(rawInput: unknown): PgnValidationResult {
  if (typeof rawInput !== 'string') {
    const err = [issue('INPUT_NOT_STRING', 'PGN input must be a string.')];
    return {
      status: 'invalid_input',
      gameCount: 0,
      validGameCount: 0,
      invalidGameCount: 0,
      games: [],
      errors: err,
      analysisErrors: toAnalysisErrorRecords(err),
    };
  }

  if (!rawInput.trim()) {
    const err = [issue('EMPTY_INPUT', 'PGN input is empty.', { line: 1, column: 1 })];
    return {
      status: 'invalid_input',
      gameCount: 0,
      validGameCount: 0,
      invalidGameCount: 0,
      games: [],
      errors: err,
      analysisErrors: toAnalysisErrorRecords(err),
    };
  }

  const { tokens, errors: lexErrors } = tokenizePgn(rawInput);
  if (tokens.length === 0) {
    const allErrs = lexErrors.length > 0
      ? lexErrors
      : [issue('PGN_NO_GAMES_FOUND', 'No PGN games or moves found in input.', { line: 1, column: 1 })];
    return {
      status: 'invalid_input',
      gameCount: 0,
      validGameCount: 0,
      invalidGameCount: 0,
      games: [],
      errors: allErrs,
      analysisErrors: toAnalysisErrorRecords(allErrs),
    };
  }

  const blocks = splitGameBlocks(tokens);
  const games = blocks.map((blk, idx) => validateSingleGame(idx + 1, blk));
  const allErrors: ValidationIssue[] = [...lexErrors];
  for (const g of games) allErrors.push(...g.errors);

  const validGameCount = games.filter((g) => g.status === 'valid').length;
  const invalidGameCount = games.length - validGameCount;

  let status: PgnValidationResult['status'];
  if (lexErrors.length === 0 && invalidGameCount === 0) {
    status = 'valid';
  } else if (games.length === 1 && lexErrors.length > 0) {
    status = 'invalid_input';
  } else if (validGameCount > 0) {
    status = 'partial_invalid';
  } else {
    status = 'invalid_input';
  }

  return {
    status,
    gameCount: games.length,
    validGameCount,
    invalidGameCount,
    games,
    errors: allErrors,
    analysisErrors: toAnalysisErrorRecords(allErrors),
  };
}
