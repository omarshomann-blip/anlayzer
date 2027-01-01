import { Chess, Color, PieceSymbol, Square } from 'chess.js';
import type { MoveClassification, PieceColor } from '../types/chess';
import { PIECE_VALUES, uciToMoveObj } from '../engine/chessLogic';
import { CLASSIFICATION_META } from '../engine/tacticalTags';
import { formatScoreShortAr } from './math';
import type {
  CoachCardThreeLines,
  DeterministicTacticTag,
  MateEvent,
  NormalizedPositionEval,
  ReviewMoveRecord,
  TablebaseEvalData,
  TacticalTagId,
  TacticsSummary,
} from './types';

const PIECE_AR_NAMES: Record<string, string> = {
  p: 'البيدق',
  n: 'الحصان',
  b: 'الفيل',
  r: 'الرخ',
  q: 'الوزير',
  k: 'الملك',
};

const TACTICAL_TAG_META_AR: Record<
  TacticalTagId,
  {
    labelAr: string;
    severity: DeterministicTacticTag['severity'];
    concept: string;
  }
> = {
  fork: { labelAr: 'شوكة', severity: 'positive', concept: 'fork' },
  pin: { labelAr: 'تثبيت', severity: 'positive', concept: 'pin' },
  skewer: { labelAr: 'سيخ', severity: 'positive', concept: 'skewer' },
  discoveredAttack: { labelAr: 'هجوم مكشوف', severity: 'positive', concept: 'discovered' },
  discoveredCheck: { labelAr: 'كش مكشوف', severity: 'positive', concept: 'discovered_check' },
  hangingPiece: { labelAr: 'قطعة معلّقة', severity: 'critical', concept: 'hanging' },
  trappedPiece: { labelAr: 'قطعة محاصرة', severity: 'warning', concept: 'trapped' },
  backRankMate: { labelAr: 'تهديد الصف الأخير', severity: 'critical', concept: 'back_rank' },
  deflection: { labelAr: 'إلهاء المدافع', severity: 'positive', concept: 'deflection' },
  attraction: { labelAr: 'جذب الملك/القطعة', severity: 'positive', concept: 'attraction' },
  overloaded: { labelAr: 'مدافع مثقل بالأعباء', severity: 'warning', concept: 'overloaded' },
  sacrifice: { labelAr: 'تضحية تكتيكية', severity: 'positive', concept: 'sacrifice' },
  promotion: { labelAr: 'ترقية بيدق', severity: 'positive', concept: 'promotion' },
  advancedPawn: { labelAr: 'بيدق متقدم خطير', severity: 'info', concept: 'advanced_pawn' },
  mateThreat: { labelAr: 'تهديد كش مات', severity: 'positive', concept: 'mate_threat' },
  checkmatePattern: { labelAr: 'نمط كش مات', severity: 'positive', concept: 'checkmate_pattern' },
  tablebaseBlunder: { labelAr: 'خطأ نهايات جدولية', severity: 'critical', concept: 'tablebase' },
  // Legacy IDs
  hanging: { labelAr: 'قطعة معلّقة', severity: 'critical', concept: 'hanging' },
  discovered: { labelAr: 'هجوم مكشوف', severity: 'positive', concept: 'discovered' },
  back_rank: { labelAr: 'تهديد الصف الأخير', severity: 'warning', concept: 'back_rank' },
  mate_threat: { labelAr: 'تهديد كش مات', severity: 'positive', concept: 'mate_threat' },
  tablebase_blunder: { labelAr: 'خطأ نهايات جدولية', severity: 'critical', concept: 'tablebase' },
};

const ENDGAME_TYPE_AR: Record<string, string> = {
  KPK: 'نهاية ملك وبيدق ضد ملك (KPK)',
  KQK: 'نهاية وزير ضد ملك (KQK)',
  KRK: 'نهاية رخ ضد ملك (KRK)',
  KBNK: 'نهاية فيل وحصان ضد ملك (KBNK)',
  KBBK: 'نهاية فيلين ضد ملك (KBBK)',
  KRPKR: 'نهاية رخ وبيدق ضد رخ (Lucena/Philidor)',
  KQPKQ: 'نهاية وزير وبيدق ضد وزير',
};

function formatEndgameTypeAr(endgameType: string | null | undefined): string | null {
  if (!endgameType) return null;
  const clean = endgameType.trim();
  if (!clean) return null;
  return ENDGAME_TYPE_AR[clean] ?? `نهاية ${clean}`;
}

const FILES = 'abcdefgh';

function squareToCoords(sq: string): [number, number] | null {
  if (sq.length < 2) return null;
  const f = FILES.indexOf(sq[0]);
  const r = Number(sq[1]) - 1;
  if (f < 0 || f > 7 || !Number.isInteger(r) || r < 0 || r > 7) return null;
  return [f, r];
}

function coordsToSquare(f: number, r: number): Square | null {
  if (f < 0 || f > 7 || r < 0 || r > 7) return null;
  return `${FILES[f]}${r + 1}` as Square;
}

/**
 * Returns squares of opponent pieces attacked from `fromSq` in `chess` (using legal piece movement geometry).
 */
function getAttackedOpponentTargets(
  chess: Chess,
  fromSq: Square,
  attackerColor: Color,
): Array<{ sq: Square; type: PieceSymbol; value: number }> {
  const piece = chess.get(fromSq);
  if (!piece || piece.color !== attackerColor) return [];
  const coords = squareToCoords(fromSq);
  if (!coords) return [];
  const [f0, r0] = coords;
  const opp: Color = attackerColor === 'w' ? 'b' : 'w';
  const results: Array<{ sq: Square; type: PieceSymbol; value: number }> = [];

  const pushIfOpp = (sq: Square | null) => {
    if (!sq) return false;
    const target = chess.get(sq);
    if (!target) return false;
    if (target.color === opp) {
      results.push({
        sq,
        type: target.type,
        value: target.type === 'k' ? 100 : (PIECE_VALUES[target.type] ?? 0),
      });
    }
    return true;
  };

  if (piece.type === 'p') {
    const dir = attackerColor === 'w' ? 1 : -1;
    pushIfOpp(coordsToSquare(f0 - 1, r0 + dir));
    pushIfOpp(coordsToSquare(f0 + 1, r0 + dir));
    return results;
  }

  if (piece.type === 'n') {
    const jumps = [
      [1, 2],
      [2, 1],
      [2, -1],
      [1, -2],
      [-1, -2],
      [-2, -1],
      [-2, 1],
      [-1, 2],
    ];
    for (const [df, dr] of jumps) {
      pushIfOpp(coordsToSquare(f0 + df, r0 + dr));
    }
    return results;
  }

  if (piece.type === 'k') {
    for (let df = -1; df <= 1; df++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (df === 0 && dr === 0) continue;
        pushIfOpp(coordsToSquare(f0 + df, r0 + dr));
      }
    }
    return results;
  }

  const dirs: Array<[number, number]> = [];
  if (piece.type === 'b' || piece.type === 'q') {
    dirs.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
  }
  if (piece.type === 'r' || piece.type === 'q') {
    dirs.push([1, 0], [-1, 0], [0, 1], [0, -1]);
  }

  for (const [df, dr] of dirs) {
    let step = 1;
    while (true) {
      const sq = coordsToSquare(f0 + df * step, r0 + dr * step);
      if (!sq) break;
      const occupied = pushIfOpp(sq);
      if (occupied) break;
      step++;
    }
  }

  return results;
}

/**
 * Checks whether a sliding piece on `sliderSq` pins an opponent piece against a higher-value opponent piece or King.
 * Also detects skewers (first target is strictly more valuable than second target).
 */
function detectPinOrSkewerFromSquare(
  chess: Chess,
  sliderSq: Square,
  attackerColor: Color,
): {
  kind: 'pin' | 'skewer';
  frontSq: Square;
  frontType: PieceSymbol;
  backType: PieceSymbol;
} | null {
  const slider = chess.get(sliderSq);
  if (!slider || slider.color !== attackerColor) return null;
  if (slider.type !== 'b' && slider.type !== 'r' && slider.type !== 'q') return null;
  const coords = squareToCoords(sliderSq);
  if (!coords) return null;
  const [f0, r0] = coords;
  const opp: Color = attackerColor === 'w' ? 'b' : 'w';

  const dirs: Array<[number, number]> = [];
  if (slider.type === 'b' || slider.type === 'q') {
    dirs.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
  }
  if (slider.type === 'r' || slider.type === 'q') {
    dirs.push([1, 0], [-1, 0], [0, 1], [0, -1]);
  }

  const sliderVal = PIECE_VALUES[slider.type] ?? 0;

  for (const [df, dr] of dirs) {
    let step = 1;
    let firstOpp: { sq: Square; type: PieceSymbol; val: number } | null = null;
    while (true) {
      const sq = coordsToSquare(f0 + df * step, r0 + dr * step);
      if (!sq) break;
      const p = chess.get(sq);
      if (p) {
        if (p.color !== opp) break;
        const val = p.type === 'k' ? 100 : (PIECE_VALUES[p.type] ?? 0);
        if (!firstOpp) {
          firstOpp = { sq, type: p.type, val };
        } else {
          if (p.type === 'k' || (val > firstOpp.val && val >= sliderVal)) {
            return {
              kind: 'pin',
              frontSq: firstOpp.sq,
              frontType: firstOpp.type,
              backType: p.type,
            };
          }
          if (firstOpp.type === 'k' || (firstOpp.val > val && val >= 3)) {
            return {
              kind: 'skewer',
              frontSq: firstOpp.sq,
              frontType: firstOpp.type,
              backType: p.type,
            };
          }
          break;
        }
      }
      step++;
    }
  }
  return null;
}

function getAllValuableAttacks(chess: Chess, attackerColor: Color): Set<string> {
  const keys = new Set<string>();
  const opp: Color = attackerColor === 'w' ? 'b' : 'w';
  for (let f = 0; f < 8; f++) {
    for (let r = 0; r < 8; r++) {
      const sq = coordsToSquare(f, r);
      if (!sq) continue;
      const p = chess.get(sq);
      if (!p || p.color !== attackerColor) continue;
      const targets = getAttackedOpponentTargets(chess, sq, attackerColor);
      for (const t of targets) {
        const defended = chess.isAttacked(t.sq, opp);
        if (t.type === 'k' || t.value >= 5 || (!defended && t.value >= 3)) {
          keys.add(`${sq}->${t.sq}`);
        }
      }
    }
  }
  return keys;
}

function isForkAtSquare(chess: Chess, sq: Square, attackerColor: Color): {
  isFork: boolean;
  targets: string[];
} {
  const piece = chess.get(sq);
  if (!piece || piece.color !== attackerColor) return { isFork: false, targets: [] };
  const opp: Color = attackerColor === 'w' ? 'b' : 'w';
  const moverVal = PIECE_VALUES[piece.type] ?? 0;
  const targets = getAttackedOpponentTargets(chess, sq, attackerColor).filter((t) => {
    if (t.type === 'k') return true;
    const defended = chess.isAttacked(t.sq, opp);
    return t.value > moverVal || (!defended && t.value >= 3);
  });
  return {
    isFork: targets.length >= 2,
    targets: targets.map((t) => `${PIECE_AR_NAMES[t.type] ?? t.type} (${t.sq})`),
  };
}

function normalizeTablebaseOutcome(
  tb: TablebaseEvalData | null | undefined,
  mover: PieceColor,
): 'win' | 'draw' | 'loss' | null {
  if (!tb) return null;
  const raw = (tb.categoryWhite ?? tb.category)?.toLowerCase();
  if (!raw) return null;
  if (raw === 'draw' || raw === 'cursed-win' || raw === 'blessed-loss') return 'draw';
  if (raw === 'win') return tb.categoryWhite && mover === 'b' ? 'loss' : 'win';
  if (raw === 'loss') return tb.categoryWhite && mover === 'b' ? 'win' : 'loss';
  return null;
}

function resolveKnownTagId(raw: string): TacticalTagId | null {
  const trimmed = raw.trim();
  if (trimmed in TACTICAL_TAG_META_AR) {
    return trimmed as TacticalTagId;
  }
  return null;
}

export function detectDeterministicTactics(params: {
  fenBefore: string;
  fenAfter: string;
  mover: PieceColor;
  from: string;
  to: string;
  piece: string;
  promotion?: string;
  flags: string;
  san: string;
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  mateEvent: MateEvent;
}): DeterministicTacticTag[] {
  const tags: DeterministicTacticTag[] = [];
  const seenConcepts = new Set<string>();
  const addTag = (tag: DeterministicTacticTag) => {
    const meta = TACTICAL_TAG_META_AR[tag.id];
    const conceptKey = `${tag.origin === 'refutation' ? 'ref_' : ''}${meta?.concept ?? tag.id}`;
    if (seenConcepts.has(conceptKey)) return;
    seenConcepts.add(conceptKey);
    tags.push(tag);
  };

  const {
    fenBefore,
    fenAfter,
    mover,
    to,
    piece,
    promotion,
    flags,
    san,
    evalBefore,
    evalAfter,
    mateEvent,
  } = params;
  const opponent: PieceColor = mover === 'w' ? 'b' : 'w';

  // 0. Prioritize Schema 3.0 backend deterministic lichess-puzzler tactical tags
  if (Array.isArray(evalBefore.moveTactics)) {
    for (const rawId of evalBefore.moveTactics) {
      const id = resolveKnownTagId(rawId);
      if (!id) continue;
      const meta = TACTICAL_TAG_META_AR[id];
      addTag({
        id,
        labelAr: meta.labelAr,
        detailAr: `وسم تكتيكي مرصود للنقلة (${meta.labelAr}).`,
        severity: meta.severity,
        origin: 'move',
      });
    }
  }
  if (Array.isArray(evalBefore.refutationTactics)) {
    for (const rawId of evalBefore.refutationTactics) {
      const id = resolveKnownTagId(rawId);
      if (!id) continue;
      const meta = TACTICAL_TAG_META_AR[id];
      addTag({
        id,
        labelAr: `مسموح للخصم: ${meta.labelAr}`,
        detailAr: `تسمح النقلة برد تكتيكي من الخصم يتضمن ${meta.labelAr}.`,
        severity: 'critical',
        origin: 'refutation',
      });
    }
  }

  let chessBefore: Chess | null = null;
  let chessAfter: Chess | null = null;
  try {
    chessBefore = new Chess(fenBefore);
    chessAfter = new Chess(fenAfter);
  } catch {
    return tags;
  }

  // 1. Mate / Mate threat
  const sign = mover === 'w' ? 1 : -1;
  const mateAfterMover = evalAfter.mateWhite !== null ? evalAfter.mateWhite * sign : null;
  if (chessAfter.isCheckmate()) {
    addTag({
      id: 'checkmatePattern',
      labelAr: 'كش مات حاسم',
      detailAr: `حسمت النقلة ${san} المباراة بكش مات مباشرة.`,
      severity: 'positive',
      origin: 'local',
    });
  } else if (mateEvent === 'allowed_mate' || (mateAfterMover !== null && mateAfterMover < 0)) {
    const n = mateAfterMover !== null ? Math.abs(mateAfterMover) : null;
    addTag({
      id: 'mateThreat',
      labelAr: 'تهديد كش مات',
      detailAr: n ? `سمحت بكش مات إجباري للخصم في ${n} نقلات.` : 'سمحت بتهديد كش مات مباشر.',
      severity: 'critical',
      origin: 'local',
    });
  } else if (chessAfter.inCheck() || (mateAfterMover !== null && mateAfterMover > 0)) {
    addTag({
      id: 'mateThreat',
      labelAr: 'تهديد كش مات',
      detailAr:
        mateAfterMover && mateAfterMover > 0
          ? `تفرض كش مات في ${mateAfterMover} نقلات.`
          : 'توجه كشاً مباشراً لملك الخصم.',
      severity: 'positive',
      origin: 'local',
    });
  }

  // 2. Promotion / Advanced Pawn
  if (promotion || flags.includes('p') || san.includes('=')) {
    addTag({
      id: 'promotion',
      labelAr: 'ترقية بيدق',
      detailAr: 'ترقية بيدق إلى قطعة كبرى.',
      severity: 'positive',
      squares: [to],
      origin: 'local',
    });
  } else if (piece === 'p') {
    const rankChar = to[1];
    if ((mover === 'w' && rankChar === '7') || (mover === 'b' && rankChar === '2')) {
      addTag({
        id: 'advancedPawn',
        labelAr: 'بيدق متقدم خطير',
        detailAr: `البيدق على ${to} يهدد بالترقية فوراً.`,
        severity: 'info',
        squares: [to],
        origin: 'local',
      });
    }
  }

  // 3. Hanging pieces left by mover after the move
  let worstHanging: { type: PieceSymbol; sq: Square; val: number } | null = null;
  const boardAfter = chessAfter.board();
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sqPiece = boardAfter[r][f];
      if (!sqPiece || sqPiece.color !== mover || sqPiece.type === 'k' || sqPiece.type === 'p') continue;
      const sqName = `${FILES[f]}${8 - r}` as Square;
      const attacked = chessAfter.isAttacked(sqName, opponent);
      const defended = chessAfter.isAttacked(sqName, mover);
      if (attacked && !defended) {
        const val = PIECE_VALUES[sqPiece.type] ?? 0;
        if (!worstHanging || val > worstHanging.val) {
          worstHanging = { type: sqPiece.type, sq: sqName, val };
        }
      }
    }
  }
  if (worstHanging) {
    addTag({
      id: 'hangingPiece',
      labelAr: 'قطعة معلّقة',
      detailAr: `${PIECE_AR_NAMES[worstHanging.type]} على ${worstHanging.sq} دون حماية وتحت الهجوم.`,
      severity: 'critical',
      squares: [worstHanging.sq],
      origin: 'local',
    });
  }

  // 4. Fork (performed by moved piece OR missed in threatMove)
  const playedFork = isForkAtSquare(chessAfter, to as Square, mover);
  if (playedFork.isFork) {
    addTag({
      id: 'fork',
      labelAr: 'شوكة',
      detailAr: `${PIECE_AR_NAMES[piece] ?? 'القطعة'} على ${to} يهاجم ${playedFork.targets.join(' و')}.`,
      severity: 'positive',
      squares: [to],
      origin: 'local',
    });
  } else if (evalBefore.threatMoveUci || evalAfter.bestMoveUci) {
    const oppThreatUci = evalBefore.threatMoveUci ?? evalAfter.bestMoveUci;
    const thMoveObj = oppThreatUci ? uciToMoveObj(oppThreatUci) : null;
    if (thMoveObj) {
      try {
        const cThreat = new Chess(fenAfter);
        const playedTh = cThreat.move(thMoveObj);
        const oppFork = isForkAtSquare(cThreat, playedTh.to, opponent);
        if (oppFork.isFork) {
          addTag({
            id: 'fork',
            labelAr: 'شوكة للخصم',
            detailAr: `يسمح للخصم بشوكة عبر ${playedTh.san} على ${oppFork.targets.join(' و')}.`,
            severity: 'critical',
            squares: [playedTh.to],
            origin: 'refutation',
          });
        }
      } catch {
        // ignore invalid threat uci
      }
    }
  }

  // 5. Pin or Skewer created by moved piece
  const movedPinOrSkewer = detectPinOrSkewerFromSquare(chessAfter, to as Square, mover);
  if (movedPinOrSkewer) {
    if (movedPinOrSkewer.kind === 'pin') {
      addTag({
        id: 'pin',
        labelAr: 'تثبيت',
        detailAr: `تثبيت ${PIECE_AR_NAMES[movedPinOrSkewer.frontType]} على ${movedPinOrSkewer.frontSq} أمام ${PIECE_AR_NAMES[movedPinOrSkewer.backType]}.`,
        severity: 'positive',
        squares: [to, movedPinOrSkewer.frontSq],
        origin: 'local',
      });
    } else {
      addTag({
        id: 'skewer',
        labelAr: 'سيخ',
        detailAr: `سيخ على ${PIECE_AR_NAMES[movedPinOrSkewer.frontType]} (${movedPinOrSkewer.frontSq}) ومن خلفه ${PIECE_AR_NAMES[movedPinOrSkewer.backType]}.`,
        severity: 'positive',
        squares: [to, movedPinOrSkewer.frontSq],
        origin: 'local',
      });
    }
  }

  // 6. Discovered attack / Discovered check
  const attacksBefore = getAllValuableAttacks(chessBefore, mover);
  const attacksAfter = getAllValuableAttacks(chessAfter, mover);
  for (const key of attacksAfter) {
    if (!attacksBefore.has(key)) {
      const [sliderSq, targetSq] = key.split('->');
      if (sliderSq !== to) {
        const sliderPiece = chessAfter.get(sliderSq as Square);
        if (sliderPiece && (sliderPiece.type === 'b' || sliderPiece.type === 'r' || sliderPiece.type === 'q')) {
          const isCheckDisc = chessAfter.inCheck();
          addTag({
            id: isCheckDisc ? 'discoveredCheck' : 'discoveredAttack',
            labelAr: isCheckDisc ? 'كش مكشوف' : 'هجوم مكشوف',
            detailAr: `انكشف خط ${PIECE_AR_NAMES[sliderPiece.type]} من ${sliderSq} نحو ${targetSq}.`,
            severity: 'positive',
            squares: [sliderSq, targetSq],
            origin: 'local',
          });
          break;
        }
      }
    }
  }

  // 7. Back-rank threat (check/mate along rank 1 or 8 with trapped king)
  const checkBackRankFor = (defColor: Color): Square | null => {
    const atkColor: Color = defColor === 'w' ? 'b' : 'w';
    const backRank = defColor === 'w' ? '1' : '8';
    const pawnRank = defColor === 'w' ? '2' : '7';
    let kingSq: Square | null = null;
    for (let f = 0; f < 8; f++) {
      const sq = `${FILES[f]}${backRank}` as Square;
      const p = chessAfter!.get(sq);
      if (p?.type === 'k' && p.color === defColor) {
        kingSq = sq;
        break;
      }
    }
    if (!kingSq) return null;
    const kf = FILES.indexOf(kingSq[0]);
    let blockedPawns = 0;
    for (const df of [-1, 0, 1]) {
      const psq = coordsToSquare(kf + df, Number(pawnRank) - 1);
      if (!psq) {
        blockedPawns++;
        continue;
      }
      const pp = chessAfter!.get(psq);
      if (pp && pp.color === defColor && pp.type === 'p') blockedPawns++;
    }
    if (blockedPawns < 2) return null;
    for (let f = 0; f < 8; f++) {
      const sq = `${FILES[f]}${backRank}` as Square;
      if (chessAfter!.isAttacked(sq, atkColor)) {
        const occupier = chessAfter!.get(sq);
        if (!occupier || occupier.color === defColor) {
          return kingSq;
        }
      }
    }
    return null;
  };
  const backRankVictimMover = checkBackRankFor(mover);
  const backRankVictimOpp = checkBackRankFor(opponent);
  if (backRankVictimMover) {
    addTag({
      id: 'backRankMate',
      labelAr: 'تهديد الصف الأخير',
      detailAr: `الملك على ${backRankVictimMover} مهدد على الصف الأخير خلف البيادق.`,
      severity: 'warning',
      squares: [backRankVictimMover],
      origin: 'local',
    });
  } else if (backRankVictimOpp && chessAfter.inCheck()) {
    addTag({
      id: 'backRankMate',
      labelAr: 'تهديد الصف الأخير',
      detailAr: `ضغط مباشر على الصف الأخير لملك الخصم (${backRankVictimOpp}).`,
      severity: 'positive',
      squares: [backRankVictimOpp],
      origin: 'local',
    });
  }

  // 8. Tablebase blunder check (<= 7 pieces)
  const tbBefore = normalizeTablebaseOutcome(evalBefore.tablebase, mover);
  const tbAfter = normalizeTablebaseOutcome(evalAfter.tablebase, mover);
  if (tbBefore && tbAfter) {
    if ((tbBefore === 'win' && tbAfter !== 'win') || (tbBefore === 'draw' && tbAfter === 'loss')) {
      addTag({
        id: 'tablebaseBlunder',
        labelAr: 'خطأ نهايات جدولية',
        detailAr:
          tbBefore === 'win' && tbAfter === 'draw'
            ? 'أهدرت فوزاً نظرياً مؤكداً في جدول النهايات إلى تعادل.'
            : tbBefore === 'win' && tbAfter === 'loss'
              ? 'حوّلت فوزاً نظرياً مؤكداً إلى خسارة في جدول النهايات!'
              : 'حوّلت تعادلاً نظرياً في جدول النهايات إلى خسارة.',
        severity: 'critical',
        origin: 'local',
      });
    }
  }

  return tags;
}

export function summarizeGameTactics(moves: ReviewMoveRecord[]): TacticsSummary {
  const white: Record<string, number> = {};
  const black: Record<string, number> = {};
  let moveTacticsCount = 0;
  let refutationTacticsCount = 0;
  for (const mv of moves) {
    if (mv.isBook) continue;
    const bucket = mv.color === 'w' ? white : black;
    for (const tag of mv.tacticTags) {
      bucket[tag.id] = (bucket[tag.id] ?? 0) + 1;
      if (tag.origin === 'refutation') {
        refutationTacticsCount++;
      } else {
        moveTacticsCount++;
      }
    }
  }
  return { white, black, moveTacticsCount, refutationTacticsCount };
}

export function buildThreeLineCoachCard(params: {
  classification: MoveClassification;
  playedSan: string;
  mover: PieceColor;
  winBefore: number;
  winAfter: number;
  winLoss: number;
  cpLoss: number;
  mateEvent: MateEvent;
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  tacticTags: DeterministicTacticTag[];
  tablebaseVerdictAr: string | null;
  openingNameAr?: string;
  endgameType?: string | null;
}): CoachCardThreeLines {
  const {
    classification,
    playedSan,
    winLoss,
    cpLoss,
    mateEvent,
    evalBefore,
    evalAfter,
    tacticTags,
    tablebaseVerdictAr,
    openingNameAr,
    endgameType,
  } = params;

  const meta = CLASSIFICATION_META[classification];
  const scoreBeforeStr = formatScoreShortAr(evalBefore.cpWhite, evalBefore.mateWhite);
  const scoreAfterStr = formatScoreShortAr(evalAfter.cpWhite, evalAfter.mateWhite);
  const roundedCp = Math.round(cpLoss);

  // Line 1: Classification + numeric cause (centipawn diff + win%/mate change)
  let line1Ar: string;
  if (classification === 'book') {
    line1Ar = `تصنيف «${meta.labelAr}»: النقلة ${playedSan} مطابقة للخط النظري (${openingNameAr ?? 'الافتتاح'}) عند تقييم ${scoreAfterStr}.`;
  } else if (mateEvent === 'found_mate' && evalAfter.isTerminal) {
    line1Ar = `تصنيف «${meta.labelAr}» (★): ${playedSan} تُنهي المباراة بكش مات مباشرة (فقد 0 cp · 0.0%).`;
  } else {
    const mateNote =
      mateEvent === 'allowed_mate'
        ? ' · سمحت بمات للخصم'
        : mateEvent === 'lost_mate_to_position'
          ? ' · فقدت ماتاً إجبارياً إلى وضعية رقمية'
          : mateEvent === 'missed_mate'
            ? ' · فوّتت ماتاً إجبارياً'
            : mateEvent === 'delayed_mate'
              ? ' · أطالت طريق المات'
              : '';
    line1Ar = `تصنيف «${meta.labelAr}» (${meta.symbol}): انتقال التقييم ${scoreBeforeStr} ← ${scoreAfterStr} (فارق ${roundedCp}cp · خسارة ${winLoss.toFixed(1)}%${mateNote}).`;
  }

  // Line 2: Immediate threat created/allowed OR engine alternative (PV vs playedPV)
  const threatSan =
    evalBefore.threatMoveSan ??
    evalAfter.threatMoveSan ??
    (evalAfter.bestMoveSan && evalAfter.isTerminal === false && classification !== 'best' && classification !== 'book'
      ? evalAfter.bestMoveSan
      : null);
  const refutationLine =
    evalBefore.threatRefutationPvSan.length > 0
      ? evalBefore.threatRefutationPvSan.slice(0, 4).join(' ')
      : evalAfter.pvSan.length > 0
        ? evalAfter.pvSan.slice(0, 4).join(' ')
        : '';
  const bestPvLine = evalBefore.pvSan.slice(0, 4).join(' ');
  const playedPvLine = evalBefore.playedMovePvSan.slice(0, 4).join(' ');

  let line2Ar: string;
  if (
    (classification === 'inaccuracy' ||
      classification === 'mistake' ||
      classification === 'miss' ||
      classification === 'blunder') &&
    (threatSan || evalBefore.bestMoveSan)
  ) {
    const altPart =
      evalBefore.bestMoveSan && evalBefore.bestMoveSan !== playedSan
        ? `البديل الأدق: ${evalBefore.bestMoveSan}${bestPvLine ? ` (${bestPvLine})` : ''}`
        : '';
    const threatPart = threatSan
      ? `التهديد المباشر: ${threatSan}${refutationLine ? ` [${refutationLine}]` : ''}`
      : playedPvLine
        ? `مسار النقلة: ${playedPvLine}`
        : '';
    line2Ar = [threatPart, altPart].filter(Boolean).join(' · ') || 'اتبع خط المحرك الأعلى لتقليل الخسارة.';
  } else if (evalBefore.bestMoveSan && evalBefore.bestMoveSan !== playedSan && bestPvLine) {
    line2Ar = `خط المحرك الأول: ${bestPvLine}${playedPvLine ? ` مقابل خط النقلة: ${playedPvLine}` : ''}.`;
  } else if (bestPvLine) {
    line2Ar = `التكملة المتوقعة: ${bestPvLine}${threatSan ? ` · التهديد التالي: ${threatSan}` : ''}.`;
  } else if (threatSan) {
    line2Ar = `التهديد القادم: ${threatSan}${refutationLine ? ` (${refutationLine})` : ''}.`;
  } else {
    line2Ar = 'وضعية مستقرة بدون تهديد تكتيكي فوري ظاهر.';
  }

  // Line 3: Tactical tag / Endgame type / Tablebase verdict / Lesson
  const endgameAr = formatEndgameTypeAr(endgameType ?? evalBefore.endgameType);
  const endExtra = endgameAr ? ` · ${endgameAr}` : '';
  const tbExtra = tablebaseVerdictAr ? ` · ${tablebaseVerdictAr}` : '';

  let line3Ar: string;
  if (tacticTags.length > 0) {
    const primary = tacticTags[0];
    const extras = tacticTags
      .slice(1, 3)
      .map((t) => t.labelAr)
      .join(' · ');
    line3Ar = `الوسم التكتيكي: ${primary.labelAr}${primary.detailAr ? ` — ${primary.detailAr}` : ''}${extras ? ` (${extras})` : ''}${endExtra}${tbExtra}`;
  } else if (tablebaseVerdictAr) {
    line3Ar = `${tablebaseVerdictAr}${endExtra}`;
  } else if (endgameAr) {
    line3Ar = `${endgameAr} — حافظ على نشاط الملك والترتيب الدقيق للنقلات.`;
  } else if (classification === 'brilliant') {
    line3Ar = 'الدرس: التضحية المادية المحسوبة تفتح خطوط الهجوم وتحافظ على المبادرة.';
  } else if (classification === 'great') {
    line3Ar = 'الدرس: النقلة الوحيدة الحاسمة في موقف حساس تتفوق بوضوح على كل البدائل.';
  } else if (classification === 'blunder' || classification === 'mistake' || classification === 'miss') {
    line3Ar = 'الدرس: افحص الكشّات واللقطات والقطع غير المحمية قبل تثبيت النقلة.';
  } else {
    line3Ar = 'الدرس: نقلة متوازنة تحافظ على تماسك القطع وخطة اللعب.';
  }

  return { line1Ar, line2Ar, line3Ar };
}

