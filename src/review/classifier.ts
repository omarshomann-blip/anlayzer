import { Chess } from 'chess.js';
import type { MoveClassification, PieceColor } from '../types/chess';
import { computeMaterialBalance, PIECE_VALUES } from '../engine/chessLogic';
import { compareNormalizedScores, formatScoreShortAr, scoreToWinWhite, winWhiteForMover } from './math';
import type {
  ClassificationPresetId,
  ClassificationThresholds,
  NormalizedPositionEval,
} from './types';

export const CLASSIFICATION_PRESETS: Record<ClassificationPresetId, ClassificationThresholds> = {
  standard: {
    id: 'standard',
    labelAr: 'قياسي (افتراضي)',
    bestMaxWinLoss: 0.5,
    excellentMaxWinLoss: 2.0,
    inaccuracyMinWinLoss: 5.0,
    mistakeMinWinLoss: 10.0,
    blunderMinWinLoss: 20.0,
    brilliantMaxWinLoss: 2.5,
    greatMaxWinLoss: 1.0,
    greatGapMinWinDelta: 10.0,
    missMinWinLoss: 10.0,
  },
  strict: {
    id: 'strict',
    labelAr: 'صارم (للمنافسات)',
    bestMaxWinLoss: 0.3,
    excellentMaxWinLoss: 1.5,
    inaccuracyMinWinLoss: 3.5,
    mistakeMinWinLoss: 8.0,
    blunderMinWinLoss: 15.0,
    brilliantMaxWinLoss: 1.5,
    greatMaxWinLoss: 0.5,
    greatGapMinWinDelta: 12.0,
    missMinWinLoss: 8.0,
  },
  lenient: {
    id: 'lenient',
    labelAr: 'مرن (تدريبي)',
    bestMaxWinLoss: 0.8,
    excellentMaxWinLoss: 3.0,
    inaccuracyMinWinLoss: 6.5,
    mistakeMinWinLoss: 13.0,
    blunderMinWinLoss: 24.0,
    brilliantMaxWinLoss: 3.0,
    greatMaxWinLoss: 1.5,
    greatGapMinWinDelta: 9.0,
    missMinWinLoss: 12.0,
  },
};

export interface SacrificeVerification {
  isRealSacrifice: boolean;
  riskedMaterialPoints: number;
  followsPvTwoPlies: boolean;
}

/**
 * Verifies a genuine material sacrifice of >= knight/bishop value (2..9 net points risked),
 * rather than a simple recapture or equal exchange, and checks PV continuation.
 */
export function verifyGenuineSacrifice(params: {
  fenBefore: string;
  fenAfter: string;
  toSquare: string;
  piece: string;
  captured?: string;
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  playedUci: string;
}): SacrificeVerification {
  const movedValue = PIECE_VALUES[params.piece.toLowerCase()] ?? 0;
  if (movedValue < 3) {
    return { isRealSacrifice: false, riskedMaterialPoints: 0, followsPvTwoPlies: false };
  }

  const capturedValue = params.captured ? (PIECE_VALUES[params.captured.toLowerCase()] ?? 0) : 0;
  const matBefore = computeMaterialBalance(params.fenBefore);
  const matAfter = computeMaterialBalance(params.fenAfter);
  const chessAfter = new Chess(params.fenAfter);
  const mover: PieceColor = chessAfter.turn() === 'w' ? 'b' : 'w';
  const immediateMatDelta = mover === 'w' ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

  const opponentResponses = chessAfter.moves({ verbose: true });
  const capturesOnDest = opponentResponses.filter((m) => m.to === params.toSquare && m.captured);
  const highestAttackerCapture = capturesOnDest.reduce((mx, m) => {
    const val = PIECE_VALUES[m.captured ?? ''] ?? 0;
    return Math.max(mx, val);
  }, 0);

  let risked = 0;
  if (capturedValue > 0 && highestAttackerCapture >= movedValue && movedValue - capturedValue >= 2) {
    risked = movedValue - capturedValue;
  } else if (capturesOnDest.length > 0 && highestAttackerCapture >= 3 && movedValue - capturedValue >= 2) {
    risked = movedValue - capturedValue;
  } else if (params.evalAfter.pv.length > 0) {
    const topReply = opponentResponses.find(
      (m) => `${m.from}${m.to}${m.promotion ?? ''}` === params.evalAfter.pv[0],
    );
    if (topReply && topReply.captured) {
      const takenVal = PIECE_VALUES[topReply.captured] ?? 0;
      if (takenVal >= 3 && immediateMatDelta - takenVal <= -2) {
        risked = Math.abs(immediateMatDelta - takenVal);
      }
    }
  }

  if (risked < 2 || risked > 9) {
    return { isRealSacrifice: false, riskedMaterialPoints: 0, followsPvTwoPlies: false };
  }

  const pvMatchesPlayed = params.evalBefore.bestMoveUci === params.playedUci;
  const hasPvContinuation = params.evalAfter.pv.length >= 1 || params.evalBefore.pv.length >= 2;
  const followsPvTwoPlies = (pvMatchesPlayed && params.evalBefore.pv.length >= 2) || hasPvContinuation;

  return {
    isRealSacrifice: followsPvTwoPlies,
    riskedMaterialPoints: risked,
    followsPvTwoPlies,
  };
}

export interface DeterministicClassifyInput {
  isBook: boolean;
  openingNameAr?: string;
  legalMovesCount: number;
  mover: PieceColor;
  playedUci: string;
  playedSan: string;
  fenBefore: string;
  fenAfter: string;
  piece: string;
  captured?: string;
  evalBefore: NormalizedPositionEval;
  evalAfter: NormalizedPositionEval;
  winBefore: number;
  winAfter: number;
  winLoss: number;
  cpLoss?: number;
  opponentPrevWinLoss: number;
  thresholds: ClassificationThresholds;
}

export interface DeterministicClassifyOutput {
  classification: MoveClassification;
  forced: boolean;
  reasonAr: string;
  materialDeltaAfter: number;
  explanationAr: string;
}

export function classifyMoveDeterministically(
  input: DeterministicClassifyInput,
): DeterministicClassifyOutput {
  const {
    isBook,
    openingNameAr,
    legalMovesCount,
    mover,
    playedUci,
    playedSan,
    fenBefore,
    fenAfter,
    piece,
    captured,
    evalBefore,
    evalAfter,
    winBefore,
    winAfter,
    winLoss,
    opponentPrevWinLoss,
    thresholds,
  } = input;

  const cpLoss = Math.max(0, input.cpLoss ?? 0);
  const matBefore = computeMaterialBalance(fenBefore);
  const matAfter = computeMaterialBalance(fenAfter);
  const materialDeltaAfter = mover === 'w' ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

  const buildExplanation = (cls: MoveClassification, reason: string): string => {
    const scoreBeforeStr = formatScoreShortAr(evalBefore.cpWhite, evalBefore.mateWhite);
    const scoreAfterStr = formatScoreShortAr(evalAfter.cpWhite, evalAfter.mateWhite);
    const pv1Str = evalBefore.pvSan.slice(0, 4).join(' ');
    const pv2Str = evalBefore.pv2San.slice(0, 4).join(' ');
    const pv3Str = evalBefore.pv3San.slice(0, 4).join(' ');
    const matNote =
      materialDeltaAfter !== 0
        ? ` (تغير المادة الفوري: ${materialDeltaAfter > 0 ? '+' : ''}${materialDeltaAfter})`
        : '';

    if (cls === 'book') {
      return `نقلة كتابية (${playedSan}) ضمن «${openingNameAr ?? 'الخط النظري'}»؛ التقييم ${scoreAfterStr}${matNote}.`;
    }
    const bestAlt =
      evalBefore.bestMoveSan && evalBefore.bestMoveSan !== playedSan
        ? ` أفضل خط من المحرك كان ${evalBefore.bestMoveSan}${pv1Str ? ` (${pv1Str})` : ''}`
        : pv1Str
          ? ` التفريع المقترح: ${pv1Str}`
          : '';
    const pv2Compare =
      pv2Str && evalBefore.secondBestScoreCpWhite !== null
        ? ` مقارنة بالبديل الثاني (${pv2Str} عند ${formatScoreShortAr(evalBefore.secondBestScoreCpWhite, null)})`
        : '';
    const pv3Note =
      pv3Str && evalBefore.thirdBestScoreCpWhite !== null
        ? ` والبديل الثالث (${pv3Str} عند ${formatScoreShortAr(evalBefore.thirdBestScoreCpWhite, null)})`
        : '';
    const cpNote = cpLoss > 0 ? ` و${Math.round(cpLoss)} سنتي بون` : '';

    return `${reason} الانتقال من ${scoreBeforeStr} إلى ${scoreAfterStr} بخسارة ${winLoss.toFixed(1)}%${cpNote}${matNote}.${bestAlt}${pv2Compare}${pv3Note}.`;
  };

  // 1. Book move
  if (isBook) {
    const reason = 'مطابقة لقاموس الافتتاحيات المحلي قبل الخروج من الكتاب.';
    return {
      classification: 'book',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('book', reason),
    };
  }

  // 2. Forced move check (only 1 legal move)
  const forced = legalMovesCount === 1;
  if (forced) {
    const reason = 'نقلة وحيدة إجبارية (legalMoves = 1) تُصنّف الأفضل ولا تُرقّى لمدهشة أو رائعة.';
    return {
      classification: 'best',
      forced: true,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('best', reason),
    };
  }

  const depthBefore = evalBefore.depth ?? 0;
  const isTopEngineMove = evalBefore.bestMoveUci !== null && evalBefore.bestMoveUci === playedUci;
  const sign = mover === 'w' ? 1 : -1;
  const mateBeforeMover = evalBefore.mateWhite !== null ? evalBefore.mateWhite * sign : null;
  const mateAfterMover = evalAfter.mateWhite !== null ? evalAfter.mateWhite * sign : null;

  const hadForcedMate = mateBeforeMover !== null && mateBeforeMover > 0;
  const stillHasForcedMate = mateAfterMover !== null && mateAfterMover > 0;
  const allowedMateAgainst =
    (mateBeforeMover === null || mateBeforeMover >= 0) && mateAfterMover !== null && mateAfterMover < 0;

  // 3. Brilliant (!!)
  const sacCheck = verifyGenuineSacrifice({
    fenBefore,
    fenAfter,
    toSquare: playedUci.slice(2, 4),
    piece,
    captured,
    evalBefore,
    evalAfter,
    playedUci,
  });

  if (
    depthBefore >= 14 &&
    evalBefore.valid &&
    winBefore < 90 &&
    winLoss <= thresholds.brilliantMaxWinLoss &&
    cpLoss < 60 &&
    winAfter >= 45 &&
    sacCheck.isRealSacrifice &&
    sacCheck.followsPvTwoPlies
  ) {
    const reason = `تضحية مادية حقيقية (${sacCheck.riskedMaterialPoints} نقاط) بعمق ${depthBefore} تحافظ على الموقف (${winAfter.toFixed(1)}%).`;
    return {
      classification: 'brilliant',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('brilliant', reason),
    };
  }

  // 4. Great (!)
  const hasRealMultiPv2 =
    depthBefore >= 14 &&
    evalBefore.multiPV >= 2 &&
    evalBefore.secondBestScoreCpWhite !== null;

  if (hasRealMultiPv2 && (isTopEngineMove || (winLoss <= thresholds.greatMaxWinLoss && cpLoss < 30))) {
    const pv1Win = winBefore;
    const pv2WinWhite = scoreToWinWhite(evalBefore.secondBestScoreCpWhite, null);
    const pv2Win = winWhiteForMover(pv2WinWhite, mover);
    const gap = pv1Win - pv2Win;
    const qualitativeFlip =
      (pv1Win >= 42 && pv2Win < 32) ||
      (pv1Win >= 68 && pv2Win < 58) ||
      (hadForcedMate && pv2Win < 95);

    if (gap >= thresholds.greatGapMinWinDelta || qualitativeFlip) {
      const reason = `نقلة وحيدة حاسمة بفارق ${gap.toFixed(1)}% عن البديل الثاني عند عمق ${depthBefore}.`;
      return {
        classification: 'great',
        forced: false,
        reasonAr: reason,
        materialDeltaAfter,
        explanationAr: buildExplanation('great', reason),
      };
    }
  }

  // 5. Miss (X):
  // Opponent blundered/erred OR tactical advantage/mate existed AND player missed with winLoss OR significant >=150cp loss!
  const lostMateToNonMate = hadForcedMate && !stillHasForcedMate;
  const opponentLeftPunishment = opponentPrevWinLoss >= 10 || winBefore >= 70 || hadForcedMate;
  if (
    !isTopEngineMove &&
    opponentLeftPunishment &&
    (winLoss >= thresholds.missMinWinLoss || cpLoss >= 150 || lostMateToNonMate) &&
    !allowedMateAgainst
  ) {
    const reason = lostMateToNonMate
      ? 'فرصة ضائعة لإجبار كش مات رغم توفره قبل النقلة.'
      : `فرصة ضائعة لمعاقبة الموقف (خسارة ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
    return {
      classification: 'miss',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('miss', reason),
    };
  }

  // 6. Blunder (??):
  const missedMateToDrawOrLoss = hadForcedMate && !stillHasForcedMate && winAfter <= 65;
  const allowedMateFromNonLosing = allowedMateAgainst && winBefore >= 30;
  const severeCpBlunder = !isTopEngineMove && cpLoss >= 350 && winBefore >= 25;
  if (
    winLoss >= thresholds.blunderMinWinLoss ||
    missedMateToDrawOrLoss ||
    allowedMateFromNonLosing ||
    severeCpBlunder
  ) {
    const reason = allowedMateFromNonLosing
      ? 'خطأ فادح يسمح بكش مات إجباري للخصم.'
      : missedMateToDrawOrLoss
        ? 'خطأ فادح أضاع كش مات إجباري إلى تعادل أو خسارة.'
        : severeCpBlunder && winLoss < thresholds.blunderMinWinLoss
          ? `خطأ فادح أفقد ${Math.round(cpLoss)} سنتي بون رغم الأفضلية السابقة.`
          : `خطأ فادح بخسارة ${winLoss.toFixed(1)}% من احتمال الفوز.`;
    return {
      classification: 'blunder',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('blunder', reason),
    };
  }

  // 7. Mistake (?):
  const downgradedMateToAdvantage = hadForcedMate && !stillHasForcedMate && winAfter > 65;
  const clearCpMistake = !isTopEngineMove && cpLoss >= 175 && winBefore >= 20;
  if (winLoss >= thresholds.mistakeMinWinLoss || downgradedMateToAdvantage || clearCpMistake) {
    const reason = downgradedMateToAdvantage
      ? 'خطأ فوّت المات الإجباري واكتفى بأفضلية رقمية أضعف.'
      : clearCpMistake && winLoss < thresholds.mistakeMinWinLoss
        ? `خطأ تكتيكي أفقد ${Math.round(cpLoss)} سنتي بون من الأفضلية.`
        : `خطأ أفقد اللاعب ${winLoss.toFixed(1)}% من احتمال الفوز.`;
    return {
      classification: 'mistake',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('mistake', reason),
    };
  }

  // 8. Inaccuracy (?!):
  const clearCpInaccuracy = !isTopEngineMove && cpLoss >= 75;
  if (winLoss >= thresholds.inaccuracyMinWinLoss || clearCpInaccuracy) {
    const reason =
      clearCpInaccuracy && winLoss < thresholds.inaccuracyMinWinLoss
        ? `نقلة غير دقيقة أفقدت ${Math.round(cpLoss)} سنتي بون رغم تقارب نسبة الفوز.`
        : `نقلة غير دقيقة بخسارة ${winLoss.toFixed(1)}% من احتمال الفوز.`;
    return {
      classification: 'inaccuracy',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('inaccuracy', reason),
    };
  }

  // 9. Best (★):
  if (isTopEngineMove || (winLoss <= thresholds.bestMaxWinLoss && cpLoss <= 15)) {
    const reason = isTopEngineMove
      ? 'تطابقت تماماً مع الخيار الأول لمحرك Stockfish.'
      : `أفضل نقلة ضمن هامش ضئيل (${winLoss.toFixed(1)}%).`;
    return {
      classification: 'best',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('best', reason),
    };
  }

  // 10. Excellent (✓): strictly guards against high cpLoss (> 60cp) in winning positions
  if (winLoss <= thresholds.excellentMaxWinLoss && cpLoss < 60) {
    const reason = `نقلة ممتازة تحافظ على قوة الموقف (فقد ${winLoss.toFixed(1)}%).`;
    return {
      classification: 'excellent',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('excellent', reason),
    };
  }

  // 11. Good (👍)
  const reason = `نقلة جيدة ضمن الهامش المقبول (فقد ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
  void compareNormalizedScores;
  return {
    classification: 'good',
    forced: false,
    reasonAr: reason,
    materialDeltaAfter,
    explanationAr: buildExplanation('good', reason),
  };
}
