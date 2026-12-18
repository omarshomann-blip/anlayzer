import { Chess } from 'chess.js';
import type { EvalSource, PieceColor, PositionEval, PVLine, ScoreValue } from '../types/chess';
import { uciLineToSan } from './chessLogic';
import { normalizeScoreToWhite, scoreToWinPercent } from './evalMath';
import { normalizeFenCacheKey } from '../storage/gameStorage';

/**
 * Counts total pieces (including kings & pawns) from the board section of a FEN.
 */
export function countFenPieces(fen: string): number {
  const boardPart = fen.trim().split(/\s+/)[0] ?? '';
  let count = 0;
  for (const ch of boardPart) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      count++;
    }
  }
  return count;
}

export function getFenTurn(fen: string): PieceColor {
  const parts = fen.trim().split(/\s+/);
  return parts[1] === 'b' ? 'b' : 'w';
}

export function finalizePositionEval(
  fen: string,
  depth: number,
  source: EvalSource,
  rawLines: PVLine[],
): PositionEval {
  const lines = rawLines
    .slice()
    .sort((a, b) => a.multipv - b.multipv)
    .map((line) => ({
      ...line,
      movesSan: line.movesSan ?? uciLineToSan(fen, line.movesUci, 6),
    }));

  const pv1 = lines[0];
  const score: ScoreValue = pv1?.score ?? { cp: 0, mate: null };

  return {
    fen,
    depth: pv1?.depth ?? depth,
    source,
    lines,
    bestMoveUci: pv1?.movesUci[0] ?? null,
    bestMoveSan: pv1?.movesSan?.[0] ?? null,
    score,
    whiteWinPercent: scoreToWinPercent(score, 'w'),
  };
}

/**
 * Evaluates game-over positions locally without hitting cloud endpoints.
 */
export function evaluateTerminalPosition(fen: string): PositionEval | null {
  const chess = new Chess(fen);
  if (!chess.isGameOver()) return null;

  let score: ScoreValue = { cp: 0, mate: null };
  if (chess.isCheckmate()) {
    score = { cp: chess.turn() === 'w' ? -10000 : 10000, mate: 0 };
  }

  return {
    fen,
    depth: 99,
    source: 'tablebase',
    lines: [],
    bestMoveUci: null,
    bestMoveSan: null,
    score,
    whiteWinPercent: scoreToWinPercent(score, 'w'),
  };
}

/**
 * PV Reuse optimization: when the player actually played the top move pv1[0]
 * from the previous position evaluation, derive the next position's evaluation
 * directly from the remaining PV line without sending an extra network request.
 */
export function tryReusePvForNextPosition(
  prevEval: PositionEval,
  playedUci: string,
  nextFen: string,
): PositionEval | null {
  const pv1 = prevEval.lines[0];
  if (!pv1 || pv1.movesUci.length === 0) return null;
  if (pv1.movesUci[0] !== playedUci) return null;

  // Never reuse if the next position is terminal checkmate/draw
  const terminal = evaluateTerminalPosition(nextFen);
  if (terminal) return terminal;

  const remainingUci = pv1.movesUci.slice(1);
  // Require at least 1 continuation move so threatUci / follow-up line remains valid
  if (remainingUci.length === 0) return null;

  let adjustedScore: ScoreValue = { ...pv1.score };
  if (adjustedScore.mate !== null && adjustedScore.mate !== 0) {
    // One ply closer to mate if mate is on board
    const absM = Math.abs(adjustedScore.mate);
    if (absM > 1) {
      adjustedScore = {
        cp: null,
        mate: adjustedScore.mate > 0 ? absM - 1 : -(absM - 1),
      };
    }
  }

  const reusedDepth = Math.max(1, prevEval.depth - 1);
  return finalizePositionEval(nextFen, reusedDepth, 'pv-reuse', [
    {
      multipv: 1,
      depth: reusedDepth,
      score: adjustedScore,
      movesUci: remainingUci,
    },
  ]);
}

/**
 * Parses unified White-positive JSON returned by Leapcell FastAPI `/analyze`
 * or GitHub Actions `results/{job_id}.json`.
 */
export interface ExternalServerPositionItem {
  index?: number;
  fen: string;
  depth?: number;
  cpWhite?: number | null;
  mateWhite?: number | null;
  cp?: number | null;
  eval?: number | null;
  mate?: number | null;
  score?: { cp?: number | null; mate?: number | null };
  lines?: Array<{
    multipv?: number;
    depth?: number;
    cpWhite?: number | null;
    mateWhite?: number | null;
    score?: { cp?: number | null; mate?: number | null };
    movesUci?: string[];
  }>;
  bestMove?: string | null;
  bestMoveUci?: string | null;
  pv?: string[];
  pv2?: string[];
}

export interface ExternalServerAnalysisPayload {
  schemaVersion?: string;
  depth?: number;
  engineMeta?: Record<string, unknown>;
  positions?: ExternalServerPositionItem[];
}

export function parseExternalServerPositions(
  expectedFens: string[],
  payload: ExternalServerAnalysisPayload,
  source: 'leapcell' | 'github-actions',
): PositionEval[] | null {
  if (!payload || !Array.isArray(payload.positions) || payload.positions.length === 0) {
    return null;
  }

  const byKey = new Map<string, ExternalServerPositionItem>();
  for (const item of payload.positions) {
    if (item && typeof item.fen === 'string') {
      byKey.set(normalizeFenCacheKey(item.fen), item);
    }
  }

  const results: PositionEval[] = [];
  for (let i = 0; i < expectedFens.length; i++) {
    const fen = expectedFens[i];
    const terminal = evaluateTerminalPosition(fen);
    if (terminal) {
      results.push(terminal);
      continue;
    }

    const matched = byKey.get(normalizeFenCacheKey(fen)) ?? payload.positions[i];
    if (!matched) return null;

    const itemDepth = Number(matched.depth ?? payload.depth ?? 12);
    const cpCandidate =
      matched.cpWhite ??
      matched.score?.cp ??
      matched.cp ??
      (typeof matched.eval === 'number' && Number.isFinite(matched.eval)
        ? Math.round(matched.eval * 100)
        : null);
    const mateCandidate = matched.mateWhite ?? matched.score?.mate ?? matched.mate ?? null;
    const bestMove = matched.bestMove ?? matched.bestMoveUci ?? matched.pv?.[0] ?? null;

    const rawLines: PVLine[] =
      Array.isArray(matched.lines) && matched.lines.length > 0
        ? matched.lines.map((l, idx) => ({
            multipv: Number(l.multipv ?? idx + 1),
            depth: Number(l.depth ?? itemDepth),
            score: {
              cp: l.cpWhite ?? l.score?.cp ?? null,
              mate: l.mateWhite ?? l.score?.mate ?? null,
            },
            movesUci: Array.isArray(l.movesUci) ? l.movesUci.filter(Boolean) : [],
          }))
        : [
            {
              multipv: 1,
              depth: itemDepth,
              score: {
                cp: cpCandidate,
                mate: mateCandidate,
              },
              movesUci:
                Array.isArray(matched.pv) && matched.pv.length > 0
                  ? matched.pv
                  : bestMove
                    ? [bestMove]
                    : [],
            },
          ];

    results.push(finalizePositionEval(fen, itemDepth, source, rawLines));
  }

  return results;
}

/**
 * Lichess Tablebase API (https://tablebase.lichess.ovh/standard?fen=...)
 * PERSPECTIVE: `category` and `dtm` at top level are ALWAYS from the side-to-move's perspective!
 */
export interface TablebaseApiResponse {
  checkmate?: boolean;
  stalemate?: boolean;
  category?: string;
  dtm?: number | null;
  dtz?: number | null;
  moves?: Array<{
    uci: string;
    san: string;
    category?: string;
    dtm?: number | null;
  }>;
}

export function parseTablebaseResponse(fen: string, data: TablebaseApiResponse): PositionEval | null {
  if (!data || typeof data !== 'object' || !data.category) return null;

  const turn = getFenTurn(fen);
  let rawScore: { cp?: number | null; mate?: number | null };

  if (data.checkmate) {
    return evaluateTerminalPosition(fen);
  }
  if (data.stalemate) {
    rawScore = { cp: 0, mate: null };
  } else {
    switch (data.category) {
      case 'win':
      case 'maybe-win': {
        if (typeof data.dtm === 'number') {
          rawScore = { mate: Math.max(1, Math.ceil(Math.abs(data.dtm) / 2)) };
        } else {
          rawScore = { cp: 1500 };
        }
        break;
      }
      case 'loss':
      case 'maybe-loss': {
        if (typeof data.dtm === 'number') {
          rawScore = { mate: -Math.max(1, Math.ceil(Math.abs(data.dtm) / 2)) };
        } else {
          rawScore = { cp: -1500 };
        }
        break;
      }
      case 'cursed-win':
        rawScore = { cp: 30 };
        break;
      case 'blessed-loss':
        rawScore = { cp: -30 };
        break;
      case 'draw':
      default:
        rawScore = { cp: 0 };
        break;
    }
  }

  const whiteScore = normalizeScoreToWhite(rawScore, turn);
  const topMoves = (data.moves ?? []).slice(0, 2);

  const lines: PVLine[] = topMoves.map((mv, idx) => {
    let moveScore = whiteScore;
    if (idx > 0 && mv.category) {
      const oppTurn: PieceColor = turn === 'w' ? 'b' : 'w';
      let oppRaw: { cp?: number | null; mate?: number | null } = { cp: 0 };
      if (mv.category === 'loss' || mv.category === 'maybe-loss') {
        oppRaw =
          typeof mv.dtm === 'number'
            ? { mate: -Math.max(1, Math.ceil(Math.abs(mv.dtm) / 2)) }
            : { cp: -1500 };
      } else if (mv.category === 'win' || mv.category === 'maybe-win') {
        oppRaw =
          typeof mv.dtm === 'number'
            ? { mate: Math.max(1, Math.ceil(Math.abs(mv.dtm) / 2)) }
            : { cp: 1500 };
      }
      moveScore = normalizeScoreToWhite(oppRaw, oppTurn);
    }

    return {
      multipv: idx + 1,
      depth: 99,
      score: moveScore,
      movesUci: [mv.uci],
      movesSan: mv.san ? [mv.san] : undefined,
    };
  });

  if (lines.length === 0) {
    lines.push({
      multipv: 1,
      depth: 99,
      score: whiteScore,
      movesUci: [],
      movesSan: [],
    });
  }

  return finalizePositionEval(fen, 99, 'tablebase', lines);
}

/**
 * Lichess Cloud Eval API (https://lichess.org/api/cloud-eval?fen=...&multiPv=2)
 * PERSPECTIVE: `cp` and `mate` in `pvs[]` are ALWAYS from White's perspective (White positive, Black negative).
 */
export interface LichessCloudEvalResponse {
  fen?: string;
  depth?: number;
  knodes?: number;
  pvs?: Array<{
    moves: string;
    cp?: number;
    mate?: number;
  }>;
}

export function parseLichessCloudEvalResponse(
  fen: string,
  data: LichessCloudEvalResponse,
): PositionEval | null {
  if (!data || !Array.isArray(data.pvs) || data.pvs.length === 0) return null;

  const depth = Number(data.depth ?? 20);
  const lines: PVLine[] = data.pvs.slice(0, 3).map((pv, idx) => {
    const score: ScoreValue =
      typeof pv.mate === 'number'
        ? { cp: null, mate: pv.mate }
        : { cp: Number(pv.cp ?? 0), mate: null };
    const movesUci = typeof pv.moves === 'string' ? pv.moves.trim().split(/\s+/).filter(Boolean) : [];
    return {
      multipv: idx + 1,
      depth,
      score,
      movesUci,
    };
  });

  return finalizePositionEval(fen, depth, 'lichess', lines);
}

/**
 * Chess-API.com (WSS wss://chess-api.com/v1 or POST https://chess-api.com/v1)
 * PERSPECTIVE: `eval`, `centipawns`, `mate`, `winChance` are ALWAYS from White's perspective.
 */
export interface ChessApiItem {
  eval?: number;
  centipawns?: string | number;
  mate?: number | null;
  move?: string;
  lan?: string;
  san?: string;
  continuationArr?: string[];
  depth?: number;
  winChance?: number;
  text?: string;
  taskId?: string;
  type?: string;
  error?: string;
  multipv?: number;
}

export function hasValidChessApiScore(item: ChessApiItem): boolean {
  if (!item || item.error) return false;
  const hasMate = typeof item.mate === 'number' && Number.isFinite(item.mate) && item.mate !== 0;
  const hasEval = typeof item.eval === 'number' && Number.isFinite(item.eval);
  const hasCp =
    item.centipawns !== undefined &&
    item.centipawns !== null &&
    item.centipawns !== '' &&
    Number.isFinite(Number(item.centipawns));
  return hasMate || hasEval || hasCp;
}

function parseSingleChessApiScore(item: ChessApiItem): ScoreValue {
  if (typeof item.mate === 'number' && item.mate !== 0) {
    return { cp: null, mate: item.mate };
  }
  if (item.centipawns !== undefined && item.centipawns !== null && item.centipawns !== '') {
    const cpNum = Number(item.centipawns);
    if (Number.isFinite(cpNum)) {
      return { cp: Math.round(cpNum), mate: null };
    }
  }
  if (typeof item.eval === 'number' && Number.isFinite(item.eval)) {
    return { cp: Math.round(item.eval * 100), mate: null };
  }
  return { cp: 0, mate: null };
}

export function parseChessApiResponse(
  fen: string,
  payload: ChessApiItem | ChessApiItem[],
): PositionEval | null {
  const items = (Array.isArray(payload) ? payload : [payload]).filter(
    (item) =>
      hasValidChessApiScore(item) &&
      (item.move || item.lan || (Array.isArray(item.continuationArr) && item.continuationArr.length > 0)),
  );
  if (items.length === 0) return null;

  // Deduplicate by multipv (or first move) keeping highest depth
  const byPv = new Map<number, ChessApiItem>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const pvIdx = it.multipv && it.multipv >= 1 ? it.multipv : i + 1;
    const prev = byPv.get(pvIdx);
    if (!prev || Number(it.depth ?? 0) >= Number(prev.depth ?? 0)) {
      byPv.set(pvIdx, it);
    }
  }

  const sortedItems = Array.from(byPv.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  const lines: PVLine[] = sortedItems.map((it, idx) => {
    const firstMove = it.move || it.lan || '';
    const cont = Array.isArray(it.continuationArr) ? it.continuationArr.filter(Boolean) : [];
    const movesUci =
      cont.length > 0
        ? cont[0] === firstMove || !firstMove
          ? cont
          : [firstMove, ...cont]
        : firstMove
          ? [firstMove]
          : [];

    return {
      multipv: idx + 1,
      depth: Number(it.depth ?? 12),
      score: parseSingleChessApiScore(it),
      movesUci,
    };
  });

  const maxDepth = Math.max(...lines.map((l) => l.depth));
  return finalizePositionEval(fen, maxDepth, 'chess-api', lines);
}

/**
 * Stockfish Online API (https://stockfish.online/api/s/v2.php?fen=...&depth=...)
 * PERSPECTIVE: `evaluation` (in PAWNS!) and `mate` (in moves) are ALWAYS from White's perspective.
 */
export interface StockfishOnlineResponse {
  success?: boolean;
  evaluation?: number | null;
  mate?: number | null;
  bestmove?: string;
  continuation?: string;
}

export function parseStockfishOnlineResponse(
  fen: string,
  depth: number,
  data: StockfishOnlineResponse,
): PositionEval | null {
  if (!data || data.success === false) return null;

  let score: ScoreValue;
  if (typeof data.mate === 'number' && data.mate !== 0) {
    score = { cp: null, mate: data.mate };
  } else if (typeof data.evaluation === 'number' && Number.isFinite(data.evaluation)) {
    score = { cp: Math.round(data.evaluation * 100), mate: null };
  } else {
    return null;
  }

  let bestMoveUci: string | null = null;
  if (typeof data.bestmove === 'string') {
    const parts = data.bestmove.trim().split(/\s+/);
    if (parts[0] === 'bestmove' && parts[1] && parts[1] !== '(none)') {
      bestMoveUci = parts[1];
    } else if (parts[0] && parts[0] !== 'bestmove' && parts[0] !== '(none)') {
      bestMoveUci = parts[0];
    }
  }

  const contMoves =
    typeof data.continuation === 'string'
      ? data.continuation.trim().split(/\s+/).filter(Boolean)
      : [];

  const movesUci =
    contMoves.length > 0
      ? bestMoveUci && contMoves[0] !== bestMoveUci
        ? [bestMoveUci, ...contMoves]
        : contMoves
      : bestMoveUci
        ? [bestMoveUci]
        : [];

  const line: PVLine = {
    multipv: 1,
    depth,
    score,
    movesUci,
  };

  return finalizePositionEval(fen, depth, 'stockfish-online', [line]);
}
