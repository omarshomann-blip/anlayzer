import { Chess, Move, Square } from 'chess.js';
import type { GameHeaders, GamePhase, PieceColor } from '../types/chess';

export const STANDARD_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const PIECE_VALUES: Record<string, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

export interface ParsedMoveStep {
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
}

export interface ParsedGame {
  initialFen: string;
  pgn: string;
  rawPgn?: string;
  headers: GameHeaders;
  steps: ParsedMoveStep[];
}

export interface SampleGame {
  id: string;
  title: string;
  subtitle: string;
  pgn: string;
}

export const SAMPLE_GAMES: SampleGame[] = [
  {
    id: 'opera-game',
    title: 'مباراة الأوبرا الخالدة (مورفي 1858)',
    subtitle: 'بول مورفي ضد الدوق برونزويك والكونت إيسوارد · 17 نقلة',
    pgn: `[Event "Paris Opera"]
[Site "Paris FRA"]
[Date "1858.11.02"]
[White "Paul Morphy"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`,
  },
  {
    id: 'italian-tactical',
    title: 'الافتتاح الإيطالي — أخطاء تكتيكية كلاسيكية',
    subtitle: 'مباراة تدريبية غنية بالفرص الضائعة والأخطاء الفادحة · 19 نقلة',
    pgn: `[Event "Tactical Study"]
[Site "Local Analysis"]
[Date "2026.01.15"]
[White "الأبيض"]
[Black "الأسود"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d4 exd4 6. cxd4 Bb4+ 7. Bd2 Bxd2+ 8. Nbxd2 d5 9. exd5 Nxd5 10. Qb3 Nce7 11. O-O O-O 12. Rfe1 c6 13. a4 Qb6 14. Qa3 Be6 15. a5 Qc7 16. Ne4 Rad8 17. Nc5 Bc8 18. Ne5 Nf5 19. Rad1 1-0`,
  },
  {
    id: 'sicilian-dragon',
    title: 'الدفاع الصقلي — هجوم التنين السريع',
    subtitle: 'هجوم متبادل حاد على الأجنحة المتعاكسة · 20 نقلة',
    pgn: `[Event "Sicilian Dragon Showcase"]
[Site "Club Championship"]
[Date "2025.09.10"]
[White "لاعب هجومي"]
[Black "مدافع التنين"]
[Result "1-0"]

1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 g6 6. Be3 Bg7 7. f3 O-O 8. Qd2 Nc6 9. Bc4 Bd7 10. O-O-O Rc8 11. Bb3 Ne5 12. h4 Nc4 13. Bxc4 Rxc4 14. h5 Nxh5 15. g4 Nf6 16. Bh6 Nxe4 17. Qe3 Rxc3 18. bxc3 Nf6 19. Bxg7 Kxg7 20. Qh6+ 1-0`,
  },
];

export function moveToUci(move: Pick<Move, 'from' | 'to' | 'promotion'>): string {
  return `${move.from}${move.to}${move.promotion ?? ''}`;
}

export function uciToMoveObj(uci: string): { from: Square; to: Square; promotion?: string } | null {
  const clean = uci.trim();
  if (clean.length < 4) return null;
  const from = clean.slice(0, 2) as Square;
  const to = clean.slice(2, 4) as Square;
  const promotion = clean.length >= 5 ? clean[4] : undefined;
  return { from, to, promotion };
}

/**
 * Converts a sequence of UCI moves from a starting FEN into SAN strings.
 */
export function uciLineToSan(fen: string, uciMoves: string[], maxMoves = 8): string[] {
  const chess = new Chess(fen);
  const sans: string[] = [];
  for (let i = 0; i < Math.min(uciMoves.length, maxMoves); i++) {
    const moveObj = uciToMoveObj(uciMoves[i]);
    if (!moveObj) break;
    try {
      const m = chess.move(moveObj);
      sans.push(m.san);
    } catch {
      break;
    }
  }
  return sans;
}

/**
 * Estimates game phase (Opening / Middlegame / Endgame) based on non-king material & ply.
 */
export function detectGamePhase(fen: string, ply: number): GamePhase {
  const boardPart = fen.split(' ')[0];
  let totalNonPawnMaterial = 0;
  let queens = 0;
  let backRankDeveloped = 0;

  for (const ch of boardPart) {
    const lower = ch.toLowerCase();
    if (lower === 'q') {
      totalNonPawnMaterial += 9;
      queens++;
    } else if (lower === 'r') {
      totalNonPawnMaterial += 5;
    } else if (lower === 'b' || lower === 'n') {
      totalNonPawnMaterial += 3;
    }
  }

  const ranks = boardPart.split('/');
  if (ranks.length === 8) {
    // Count how many pieces have left rank 1 and rank 8
    const r8 = ranks[0];
    const r1 = ranks[7];
    if (!r8.includes('q') || !r8.includes('n') || !r8.includes('b')) backRankDeveloped++;
    if (!r1.includes('Q') || !r1.includes('N') || !r1.includes('B')) backRankDeveloped++;
  }

  if (totalNonPawnMaterial <= 26 || (queens === 0 && totalNonPawnMaterial <= 30)) {
    return 'endgame';
  }
  if (ply <= 20 && (totalNonPawnMaterial >= 54 || backRankDeveloped < 2)) {
    return 'opening';
  }
  return 'middlegame';
}

/**
 * Computes material balance from White's perspective in pawn units.
 */
export function computeMaterialBalance(fen: string): { white: number; black: number; diff: number } {
  const boardPart = fen.split(' ')[0];
  let white = 0;
  let black = 0;
  for (const ch of boardPart) {
    if (ch >= 'A' && ch <= 'Z') {
      white += PIECE_VALUES[ch.toLowerCase()] ?? 0;
    } else if (ch >= 'a' && ch <= 'z') {
      black += PIECE_VALUES[ch] ?? 0;
    }
  }
  return { white, black, diff: white - black };
}

/**
 * Parses a PGN string into clean steps with FEN before/after and metadata.
 */
export function parsePgnGame(rawPgn: string): ParsedGame {
  const trimmed = rawPgn.trim();
  if (!trimmed) {
    throw new Error('النص المدخل فارغ. الرجاء إدخال نص PGN صالح.');
  }

  const loader = new Chess();
  try {
    loader.loadPgn(rawPgn, { strict: true });
  } catch (err) {
    const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
    throw new Error(`تعذر قراءة نص PGN بصرامة دون إصلاح صامت${detail}.`);
  }

  const rawHeaders = loader.getHeaders();
  const initialFen = rawHeaders.FEN || STANDARD_START_FEN;

  const history = loader.history({ verbose: true });
  if (history.length === 0) {
    throw new Error('لم يتم العثور على نقلات في هذا النص. أدخل مباراة تحتوي على نقلة واحدة على الأقل.');
  }

  const replay = new Chess(initialFen);
  const steps: ParsedMoveStep[] = [];

  for (let i = 0; i < history.length; i++) {
    const h = history[i];
    const fenBefore = replay.fen();
    const moveResult = replay.move({
      from: h.from,
      to: h.to,
      promotion: h.promotion,
    });
    const fenAfter = replay.fen();
    const ply = i + 1;
    const moveNumber = Math.ceil(ply / 2);

    steps.push({
      ply,
      moveNumber,
      color: moveResult.color,
      san: moveResult.san,
      uci: moveToUci(moveResult),
      from: moveResult.from,
      to: moveResult.to,
      promotion: moveResult.promotion,
      piece: moveResult.piece,
      captured: moveResult.captured,
      flags: moveResult.flags,
      fenBefore,
      fenAfter,
      phase: detectGamePhase(fenBefore, ply),
    });
  }

  const parseElo = (val?: string): number | undefined => {
    if (!val) return undefined;
    const n = parseInt(val.trim(), 10);
    return Number.isFinite(n) && n >= 100 && n <= 4000 ? n : undefined;
  };

  const headers: GameHeaders = {
    White: rawHeaders.White || 'اللاعب الأبيض',
    Black: rawHeaders.Black || 'اللاعب الأسود',
    Result: rawHeaders.Result || '*',
    Event: rawHeaders.Event,
    Date: rawHeaders.Date,
    ECO: rawHeaders.ECO,
    Opening: rawHeaders.Opening,
    WhiteElo: parseElo(rawHeaders.WhiteElo),
    BlackElo: parseElo(rawHeaders.BlackElo),
  };

  return {
    initialFen,
    pgn: rawPgn,
    rawPgn,
    headers,
    steps,
  };
}

export function validateFen(fen: string): { valid: boolean; error?: string; normalizedFen?: string } {
  try {
    const chess = new Chess(fen.trim());
    return { valid: true, normalizedFen: chess.fen() };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'وضعية FEN غير صالحة.',
    };
  }
}

export function buildPgnFromMoves(initialFen: string, movesSan: string[], headers?: Partial<GameHeaders>): string {
  const chess = new Chess(initialFen);
  if (headers?.White) chess.setHeader('White', headers.White);
  if (headers?.Black) chess.setHeader('Black', headers.Black);
  if (headers?.Event) chess.setHeader('Event', headers.Event);
  if (initialFen !== STANDARD_START_FEN) {
    chess.setHeader('FEN', initialFen);
    chess.setHeader('SetUp', '1');
  }
  for (const san of movesSan) {
    chess.move(san);
  }
  return chess.pgn();
}

export function getGameOutcomeDescription(fen: string): string | null {
  const chess = new Chess(fen);
  if (chess.isCheckmate()) {
    return chess.turn() === 'w' ? 'كش مات — فوز الأسود' : 'كش مات — فوز الأبيض';
  }
  if (chess.isStalemate()) return 'تعادل (خنق الملك)';
  if (chess.isInsufficientMaterial()) return 'تعادل (عدم كفاية القطع)';
  if (chess.isThreefoldRepetition()) return 'تعادل (تكرار الوضعية ثلاث مرات)';
  if (chess.isDraw()) return 'تعادل (قاعدة الخمسين نقلة)';
  return null;
}
