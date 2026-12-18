import { Chess, Square } from 'chess.js';
import type {
  AnalyzedMove,
  MoveClassification,
  PieceColor,
  ScoreValue,
  TacticalTag,
} from '../types/chess';
import { computeMaterialBalance, PIECE_VALUES } from './chessLogic';
import { formatEvalDisplay, scoreForPlayer } from './evalMath';

export const CLASSIFICATION_META: Record<
  MoveClassification,
  {
    labelAr: string;
    symbol: string;
    colorHex: string;
    bgClass: string;
    textClass: string;
  }
> = {
  book: {
    labelAr: 'كتابية',
    symbol: '📖',
    colorHex: '#A8845B',
    bgClass: 'bg-[#A8845B]',
    textClass: 'text-[#8A6842] dark:text-[#D4B087]',
  },
  brilliant: {
    labelAr: 'رائعة',
    symbol: '!!',
    colorHex: '#1BADA6',
    bgClass: 'bg-[#1BADA6]',
    textClass: 'text-[#16908A] dark:text-[#38D6CE]',
  },
  great: {
    labelAr: 'عظيمة',
    symbol: '!',
    colorHex: '#4E86C8',
    bgClass: 'bg-[#4E86C8]',
    textClass: 'text-[#396BA8] dark:text-[#73A7E8]',
  },
  best: {
    labelAr: 'الأفضل',
    symbol: '★',
    colorHex: '#7FA650',
    bgClass: 'bg-[#7FA650]',
    textClass: 'text-[#5C8033] dark:text-[#9AC466]',
  },
  excellent: {
    labelAr: 'ممتازة',
    symbol: '✓',
    colorHex: '#86AC57',
    bgClass: 'bg-[#86AC57]',
    textClass: 'text-[#5F8435] dark:text-[#A3CC70]',
  },
  good: {
    labelAr: 'جيدة',
    symbol: '•',
    colorHex: '#93A374',
    bgClass: 'bg-[#93A374]',
    textClass: 'text-[#6D7D51] dark:text-[#AFC08E]',
  },
  inaccuracy: {
    labelAr: 'غير دقيقة',
    symbol: '?!',
    colorHex: '#E6A832',
    bgClass: 'bg-[#E6A832]',
    textClass: 'text-[#B57D14] dark:text-[#F2BE54]',
  },
  mistake: {
    labelAr: 'خطأ',
    symbol: '?',
    colorHex: '#E07B39',
    bgClass: 'bg-[#E07B39]',
    textClass: 'text-[#B8591E] dark:text-[#F0965A]',
  },
  miss: {
    labelAr: 'فرصة ضائعة',
    symbol: '✕',
    colorHex: '#D95B5B',
    bgClass: 'bg-[#D95B5B]',
    textClass: 'text-[#B33D3D] dark:text-[#EB7A7A]',
  },
  blunder: {
    labelAr: 'خطأ فادح',
    symbol: '??',
    colorHex: '#C93B3B',
    bgClass: 'bg-[#C93B3B]',
    textClass: 'text-[#A82727] dark:text-[#E55B5B]',
  },
};

const PIECE_AR: Record<string, string> = {
  p: 'البيدق',
  n: 'الحصان',
  b: 'الفيل',
  r: 'الرخ',
  q: 'الوزير',
  k: 'الملك',
};

function getCastlingRights(fen: string, color: PieceColor): string {
  const castling = fen.split(' ')[2] ?? '-';
  const chars = color === 'w' ? ['K', 'Q'] : ['k', 'q'];
  return chars.filter((c) => castling.includes(c)).join('');
}

/**
 * Extracts deterministic tactical tags programmatically from the chess position & Stockfish outputs.
 */
export function extractTacticalTags(params: {
  fenBefore: string;
  fenAfter: string;
  color: PieceColor;
  piece: string;
  flags: string;
  san: string;
  scoreBefore: ScoreValue;
  scoreAfter: ScoreValue;
  afterPvUci: string[];
}): TacticalTag[] {
  const { fenBefore, fenAfter, color, piece, flags, san, scoreBefore, scoreAfter, afterPvUci } = params;
  const tags: TacticalTag[] = [];
  const chessAfter = new Chess(fenAfter);
  const opponent: PieceColor = color === 'w' ? 'b' : 'w';

  // 1. Check / Checkmate delivered
  if (chessAfter.isCheckmate()) {
    tags.push({ id: 'checkmate-delivered', label: 'كش مات حاسم', severity: 'positive' });
  } else if (chessAfter.inCheck()) {
    tags.push({ id: 'check-delivered', label: 'كش للملك', severity: 'info' });
  }

  // 2. Mate threat allowed or created
  const afterScoreMover = scoreForPlayer(scoreAfter, color);
  const beforeScoreMover = scoreForPlayer(scoreBefore, color);
  if (afterScoreMover.mate !== null && afterScoreMover.mate < 0) {
    tags.push({
      id: 'mate-threat-against',
      label: `تهديد كش مات في ${Math.abs(afterScoreMover.mate)} نقلات`,
      severity: 'critical',
    });
  } else if (
    afterScoreMover.mate !== null &&
    afterScoreMover.mate > 0 &&
    (beforeScoreMover.mate === null || beforeScoreMover.mate <= 0)
  ) {
    tags.push({
      id: 'mate-threat-for',
      label: `كش مات إجباري في ${afterScoreMover.mate} نقلات`,
      severity: 'positive',
    });
  }

  // 3. Castling performed vs lost castling rights without castling
  const rightsBefore = getCastlingRights(fenBefore, color);
  const rightsAfter = getCastlingRights(fenAfter, color);
  if (flags.includes('k') || flags.includes('q')) {
    tags.push({ id: 'castled', label: 'تبييت وتأمين الملك', severity: 'positive' });
  } else if (rightsBefore.length > 0 && rightsAfter.length === 0 && (piece === 'k' || piece === 'r')) {
    tags.push({ id: 'lost-castling', label: 'فقدان حق التبييت', severity: 'warning' });
  }

  // 4. Material delta
  const matBefore = computeMaterialBalance(fenBefore);
  const matAfter = computeMaterialBalance(fenAfter);
  const matDiff = color === 'w' ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;
  if (matDiff >= 3) {
    tags.push({ id: 'material-gain', label: `كسب مادي (+${matDiff})`, severity: 'positive' });
  } else if (matDiff <= -3) {
    tags.push({ id: 'material-loss', label: `خسارة مادية (${matDiff})`, severity: 'warning' });
  }

  // 5. Hanging piece detection on board after move
  const board = chessAfter.board();
  let hangingFound: { piece: string; sq: string } | null = null;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sqPiece = board[r][f];
      if (!sqPiece || sqPiece.color !== color || sqPiece.type === 'k' || sqPiece.type === 'p') continue;
      const sqName = `${String.fromCharCode(97 + f)}${8 - r}` as Square;
      const attackedByOpponent = chessAfter.isAttacked(sqName, opponent);
      const defendedByMover = chessAfter.isAttacked(sqName, color);
      if (attackedByOpponent && !defendedByMover) {
        if (!hangingFound || PIECE_VALUES[sqPiece.type] > PIECE_VALUES[hangingFound.piece]) {
          hangingFound = { piece: sqPiece.type, sq: sqName };
        }
      }
    }
  }
  if (hangingFound) {
    tags.push({
      id: 'hanging-piece',
      label: `قطعة معلقة (${PIECE_AR[hangingFound.piece]} على ${hangingFound.sq})`,
      severity: 'critical',
    });
  }

  // 6. Immediate capture threat in opponent's best response PV
  if (afterPvUci.length > 0) {
    const oppMoves = chessAfter.moves({ verbose: true });
    const topReply = oppMoves.find((m) => `${m.from}${m.to}${m.promotion ?? ''}` === afterPvUci[0]);
    if (topReply && topReply.captured && PIECE_VALUES[topReply.captured] >= 3 && !hangingFound) {
      tags.push({
        id: 'tactical-threat',
        label: `تهديد على ${PIECE_AR[topReply.captured]}`,
        severity: 'warning',
      });
    }
  }

  // 7. Promotion
  if (flags.includes('p') || san.includes('=')) {
    tags.push({ id: 'promotion', label: 'ترقية بيدق', severity: 'positive' });
  }

  return tags;
}

/**
 * Local rule-based Arabic chess coach explanation that relies strictly on
 * Stockfish's evaluated data and extracted tactical tags (zero invented moves).
 */
export function explainMoveLocally(move: AnalyzedMove): string {
  const meta = CLASSIFICATION_META[move.classification];
  const playerAr = move.color === 'w' ? 'الأبيض' : 'الأسود';
  const evalBefore = formatEvalDisplay(move.scoreBefore);
  const evalAfter = formatEvalDisplay(move.scoreAfter);
  const bestSan = move.bestMoveSan;
  const pvText = move.bestPvSan.slice(0, 4).join(' ');
  const tagsList = move.tacticalTags.map((t) => t.label);

  if (move.classification === 'book') {
    const openingLabel = move.openingName ? `ضمن تفريع «${move.openingName}»` : 'ضمن الخطوط الافتتاحية المعروفة';
    return `النقلة ${move.san} نقلة كتابية ${openingLabel}، وتُبقي على التوازن النظري للوضعية (${evalAfter}).`;
  }

  if (move.classification === 'brilliant') {
    return `نقلة رائعة (!!) من ${playerAr}: التضحية في ${move.san} مدروسة بالكامل وتحافظ على أفضلية الموقف (${evalAfter}) مع ضغط مباشر${pvText ? ` عبر التفريع: ${pvText}` : ''}.`;
  }

  if (move.classification === 'great') {
    return `نقلة عظيمة (!) ووحيدة من ${playerAr}: النقلة ${move.san} هي الخيار الفريد الذي يحسم أو ينقذ الوضعية مقارنة بالبدائل المتاحة، وتبقي التقييم عند ${evalAfter}.`;
  }

  if (move.classification === 'best' || move.classification === 'excellent' || move.classification === 'good') {
    const tagNote = tagsList.length > 0 ? ` وتُبرز هذه النقلة: ${tagsList.join('، ')}.` : '';
    const altNote =
      bestSan && bestSan !== move.san && move.winLoss > 0.5
        ? ` كان الخيار الأدق للمحرك هو ${bestSan} بفارق طفيف في احتمال الفوز (${move.winLoss.toFixed(1)}%).`
        : '';
    return `نقلة ${meta.labelAr} من ${playerAr} (${move.san}) تحافظ على تماسك الوضعية بتقييم ${evalAfter}.${tagNote}${altNote}`;
  }

  // Inaccuracy, Mistake, Miss, Blunder
  const lossStr = `${move.winLoss.toFixed(1)}%`;
  const tagNote =
    tagsList.length > 0 ? ` أبرز العوامل التكتيكية الناتجة: ${tagsList.join('، ')}.` : '';
  const bestNote = bestSan
    ? ` النقلة الأفضل وفق المحرك كانت ${bestSan}${pvText ? ` متبوعة بالخط: ${pvText}` : ''}.`
    : '';
  const threatNote =
    move.threatSan && move.classification !== 'miss'
      ? ` يتيح هذا التراجع للخصم الرد القوي عبر ${move.threatSan}.`
      : '';

  return `صُنّفت نقلة ${playerAr} (${move.san}) كـ «${meta.labelAr}» لأنها أدت إلى تراجع التقييم من ${evalBefore} إلى ${evalAfter} بخسارة ${lossStr} من احتمال الفوز.${tagNote}${bestNote}${threatNote}`;
}
