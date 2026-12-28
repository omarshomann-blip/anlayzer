import { Chess } from 'chess.js';
import type { MoveClassification, PieceColor } from '../types/chess';
import { computeMaterialBalance, PIECE_VALUES } from '../engine/chessLogic';
import { compareNormalizedScores, formatScoreShortAr, scoreToWinWhite, winWhiteForMover } from './math';
import type {
  ClassificationPresetId,
  ClassificationThresholds,
  MateEvent,
  NormalizedPositionEval,
} from './types';

export const CLASSIFICATION_PRESETS: Record<ClassificationPresetId, ClassificationThresholds> = {
  standard: {
    id: 'standard',
    labelAr: 'قياسي (افتراضي)',
    bestMaxWinLoss: 0.0,
    excellentMaxWinLoss: 3.5,
    inaccuracyMinWinLoss: 5.0,
    mistakeMinWinLoss: 13.0,
    blunderMinWinLoss: 20.0,
    brilliantMaxWinLoss: 1.0,
    greatMaxWinLoss: 1.0,
    greatGapMinWinDelta: 10.0,
    missMinWinLoss: 14.0,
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
  const immediateMatDelta =
    mover === 'w' ? matAfter.diff - matBefore.diff : matBefore.diff - matAfter.diff;

  const opponentResponses = chessAfter.moves({ verbose: true });
  const capturesOnDest = opponentResponses
    .filter((m) => m.to === params.toSquare && m.captured)
    .sort((a, b) => (PIECE_VALUES[a.piece] ?? 9) - (PIECE_VALUES[b.piece] ?? 9));

  const pvMatchesPlayed = params.evalBefore.bestMoveUci === params.playedUci;
  const hasPvContinuation = params.evalAfter.pv.length >= 1 || params.evalBefore.pv.length >= 2;
  const followsPvTwoPlies =
    (pvMatchesPlayed && params.evalBefore.pv.length >= 2) || hasPvContinuation;

  let risked = 0;

  const pv0Uci = params.evalAfter.pv[0];
  const pv0Move = pv0Uci
    ? opponentResponses.find((m) => `${m.from}${m.to}${m.promotion ?? ''}` === pv0Uci)
    : undefined;

  if (pv0Move) {
    const chessOpp = new Chess(params.fenAfter);
    const playedOpp = chessOpp.move({
      from: pv0Move.from,
      to: pv0Move.to,
      promotion: pv0Move.promotion,
    });
    const matAfterOpp = computeMaterialBalance(chessOpp.fen());
    const netAfterOpp =
      mover === 'w' ? matAfterOpp.diff - matBefore.diff : matBefore.diff - matAfterOpp.diff;

    const pv1Uci = params.evalAfter.pv[1];
    const moverReplies = chessOpp.moves({ verbose: true });
    const pv1Move = pv1Uci
      ? moverReplies.find((m) => `${m.from}${m.to}${m.promotion ?? ''}` === pv1Uci)
      : moverReplies.find((m) => m.to === pv0Move.to && m.captured);

    let netAfterTwoPlies = netAfterOpp;
    let recapVal = 0;
    if (pv1Move) {
      recapVal = pv1Move.captured ? (PIECE_VALUES[pv1Move.captured] ?? 0) : 0;
      const chessReply = new Chess(chessOpp.fen());
      chessReply.move({
        from: pv1Move.from,
        to: pv1Move.to,
        promotion: pv1Move.promotion,
      });
      const matAfterReply = computeMaterialBalance(chessReply.fen());
      netAfterTwoPlies =
        mover === 'w'
          ? matAfterReply.diff - matBefore.diff
          : matBefore.diff - matAfterReply.diff;
    }

    if (playedOpp.captured) {
      const oppCapVal = PIECE_VALUES[playedOpp.captured] ?? 0;
      const netExchangeLoss = oppCapVal - recapVal;
      if (oppCapVal >= 3 && netExchangeLoss >= 2 && netAfterTwoPlies <= -1) {
        risked = Math.min(9, Math.max(netExchangeLoss, Math.abs(netAfterTwoPlies)));
        if (pv0Move.to === params.toSquare && movedValue - capturedValue >= 2) {
          risked = Math.min(risked, movedValue - capturedValue);
        }
      }
    } else if (capturesOnDest.length > 0 && movedValue - capturedValue >= 2) {
      const cheapestOppCap = capturesOnDest[0];
      const chessDeclineTest = new Chess(params.fenAfter);
      chessDeclineTest.move({
        from: cheapestOppCap.from,
        to: cheapestOppCap.to,
        promotion: cheapestOppCap.promotion,
      });
      const destRecaps = chessDeclineTest
        .moves({ verbose: true })
        .filter((m) => m.to === params.toSquare && m.captured);
      const bestRecapVal = destRecaps.length > 0 ? (PIECE_VALUES[cheapestOppCap.piece] ?? 0) : 0;
      const destLoss = movedValue - bestRecapVal;
      const netIfAccepted = immediateMatDelta - destLoss;
      if (destLoss >= 2 && netIfAccepted <= -1) {
        risked = destLoss;
      }
    }
  } else if (capturesOnDest.length > 0 && movedValue - capturedValue >= 2) {
    const cheapestOppCap = capturesOnDest[0];
    const chessTest = new Chess(params.fenAfter);
    chessTest.move({
      from: cheapestOppCap.from,
      to: cheapestOppCap.to,
      promotion: cheapestOppCap.promotion,
    });
    const destRecaps = chessTest
      .moves({ verbose: true })
      .filter((m) => m.to === params.toSquare && m.captured);
    const bestRecapVal = destRecaps.length > 0 ? (PIECE_VALUES[cheapestOppCap.piece] ?? 0) : 0;
    const destLoss = movedValue - bestRecapVal;
    const netIfAccepted = immediateMatDelta - destLoss;
    if (destLoss >= 2 && netIfAccepted <= -1) {
      risked = destLoss;
    }
  }

  if (risked < 2 || risked > 9) {
    return { isRealSacrifice: false, riskedMaterialPoints: 0, followsPvTwoPlies: false };
  }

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
  mateEvent?: MateEvent;
  playedCpMover?: number | null;
  opponentPrevWinLoss: number;
  prevMoveToSquare?: string;
  prevMoveCaptured?: string;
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

  // 1b. Direct Checkmate (#): ALWAYS 'best' with cpLoss=0 and winLoss=0 (never miss/blunder)
  let deliveredCheckmate =
    (evalAfter.isTerminal && (evalAfter.terminalType === 'checkmate' || evalAfter.terminalReason === 'checkmate')) ||
    playedSan.endsWith('#');
  if (!deliveredCheckmate) {
    try {
      deliveredCheckmate = new Chess(fenAfter).isCheckmate();
    } catch {
      // ignore invalid fen
    }
  }
  if (deliveredCheckmate) {
    const reason = 'نقلة كش مات حاسمة (#) تُنهي المباراة لصالح اللاعب مباشرة.';
    return {
      classification: 'best',
      forced: legalMovesCount === 1,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: `نقلة كش مات حاسمة (${playedSan}) تُصنّف الأفضل فوراً (cpLoss=0, winLoss=0).`,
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
    input.mateEvent === 'allowed_mate' ||
    ((mateBeforeMover === null || mateBeforeMover >= 0) && mateAfterMover !== null && mateAfterMover < 0);

  // 3. Brilliant (!!): strictly requires depth >= 14, NOT forced, winBefore < 90,
  // bestMove match or cpLoss <= 10, verified genuine sacrifice, and holding win (winAfter >= 48) or saving a draw (winBefore < 35 && winAfter >= 45)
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

  const traceSacOk =
    evalBefore.materialTrace?.isRealSacrificeCandidate !== undefined
      ? evalBefore.materialTrace.isRealSacrificeCandidate && sacCheck.isRealSacrifice
      : sacCheck.isRealSacrifice;

  const holdsOrSavesGame = winAfter >= 48 || (winBefore < 35 && winAfter >= 45);
  if (
    depthBefore >= 14 &&
    evalBefore.valid &&
    (isTopEngineMove || cpLoss <= 10) &&
    cpLoss <= 10 &&
    winBefore < 90 &&
    winLoss <= thresholds.brilliantMaxWinLoss &&
    holdsOrSavesGame &&
    traceSacOk &&
    sacCheck.followsPvTwoPlies
  ) {
    const risked =
      evalBefore.materialTrace?.riskedMaterialPoints ?? sacCheck.riskedMaterialPoints;
    const reason = `تضحية مادية حقيقية (${risked} نقاط) بعمق ${depthBefore} تحافظ على الموقف (${winAfter.toFixed(1)}%).`;
    return {
      classification: 'brilliant',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('brilliant', reason),
    };
  }

  // 4. Great (!): exclude routine same-square recaptures & quiet king shuffles
  const playedToSquare = playedUci.slice(2, 4);
  const isRoutineRecapture =
    Boolean(captured) &&
    Boolean(input.prevMoveToSquare) &&
    Boolean(input.prevMoveCaptured) &&
    playedToSquare === input.prevMoveToSquare &&
    !traceSacOk;
  const isQuietKingShuffle =
    piece.toLowerCase() === 'k' &&
    !captured &&
    !playedSan.includes('+') &&
    !playedSan.includes('#') &&
    !input.mateEvent;

  const hasRealMultiPv2 =
    depthBefore >= 14 &&
    evalBefore.multiPV >= 2 &&
    (evalBefore.secondBestScoreCpWhite !== null || evalBefore.secondBestMateWhite !== null);

  if (
    !isRoutineRecapture &&
    hasRealMultiPv2 &&
    (isTopEngineMove || winLoss <= thresholds.greatMaxWinLoss) &&
    (winBefore >= 40 || winAfter >= 35)
  ) {
    const pv1Win = winBefore;
    const pv2WinWhite = scoreToWinWhite(
      evalBefore.secondBestScoreCpWhite,
      evalBefore.secondBestMateWhite ?? null,
    );
    const pv2Win = winWhiteForMover(pv2WinWhite, mover);
    const gap = pv1Win - pv2Win;
    const qualitativeFlip =
      (pv1Win >= 42 && pv2Win < 32) ||
      (pv1Win >= 68 && pv2Win < 58) ||
      (hadForcedMate && pv2Win < 95);
    const requiredGap = isQuietKingShuffle
      ? Math.max(18.0, thresholds.greatGapMinWinDelta)
      : thresholds.greatGapMinWinDelta;

    if (gap >= requiredGap || (!isQuietKingShuffle && qualitativeFlip)) {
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

  // 4b. Lost forced mate to purely numerical advantage (>= +400cp) -> ALWAYS 'miss'
  if (input.mateEvent === 'lost_mate_to_position') {
    const reason = 'فرصة ضائعة: النقلة أفقدت ماتاً إجبارياً لصالح وضعية رقمية فقط.';
    return {
      classification: 'miss',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('miss', reason),
    };
  }

  // 4c. Delayed mate (> 4 moves longer while still forced mate) -> ALWAYS 'inaccuracy'
  if (input.mateEvent === 'delayed_mate') {
    const reason = 'نقلة غير دقيقة: أطالت طريق الكش مات الإجباري بأكثر من 4 نقلات.';
    return {
      classification: 'inaccuracy',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('inaccuracy', reason),
    };
  }

  // 5. Blunder (??) for allowed mate from non-losing position or missed mate into draw/loss
  const missedMateToDrawOrLoss = hadForcedMate && !stillHasForcedMate && winAfter <= 65;
  const allowedMateFromNonLosing = allowedMateAgainst && winBefore >= 30;
  if (allowedMateFromNonLosing || missedMateToDrawOrLoss) {
    const reason = allowedMateFromNonLosing
      ? 'خطأ فادح يسمح بكش مات إجباري للخصم.'
      : 'خطأ فادح أضاع كش مات إجباري إلى تعادل أو خسارة.';
    return {
      classification: 'blunder',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('blunder', reason),
    };
  }

  // 6. Miss (X): missed mate or genuine decisive missed punishment (>=14% Win% or blown win)
  // Prevents moderate inaccuracies (~10-13% Win% without mate loss, e.g. D-8AE2149D) from escalating to miss.
  const effMissMinWinLoss =
    thresholds.id === 'standard'
      ? Math.max(14.0, thresholds.missMinWinLoss)
      : thresholds.missMinWinLoss;
  const opponentMadeBigError = opponentPrevWinLoss >= 12;
  const stillComfortablyWinning = winAfter > 65.0 && winLoss < 22.0;
  const blownWinningPosition = winBefore >= 60 && winAfter <= 52 && winLoss >= 13.0;
  const lostMateNotTagged = hadForcedMate && !stillHasForcedMate;
  if (
    !isTopEngineMove &&
    !allowedMateAgainst &&
    (lostMateNotTagged ||
      (opponentMadeBigError &&
        !stillComfortablyWinning &&
        (winLoss >= effMissMinWinLoss || (cpLoss >= 200 && winLoss >= 13.0))) ||
      blownWinningPosition)
  ) {
    const reason = lostMateNotTagged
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

  // Zero/negligible-loss Win%-first guards (prevents D-D01AE79C, D-577BA165, D-4CA7EDDA, D-AB65FC87, D-99C47F8B)
  const isDecidedPos = winBefore >= 95 || winBefore <= 5 || winAfter >= 95;
  if (
    winLoss <= 0 &&
    cpLoss <= 0 &&
    !input.mateEvent &&
    !allowedMateAgainst
  ) {
    const reason = 'نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w).';
    return {
      classification: 'best',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('best', reason),
    };
  }
  if (
    !isTopEngineMove &&
    winLoss < 1.5 &&
    !input.mateEvent &&
    !allowedMateAgainst &&
    (isDecidedPos || cpLoss < 120)
  ) {
    const reason = `نقلة ممتازة تحافظ على الفرص دون تأثير جوهري (فقد ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
    return {
      classification: 'excellent',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('excellent', reason),
    };
  }

  // 7. Blunder (??): Win%-first (never inflate tiny/zero Win% moves from cpLoss alone)
  if (winLoss >= thresholds.blunderMinWinLoss) {
    const reason = `خطأ فادح بخسارة ${winLoss.toFixed(1)}% من احتمال الفوز.`;
    return {
      classification: 'blunder',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('blunder', reason),
    };
  }

  // 8. Mistake (?):
  const downgradedMateToAdvantage = hadForcedMate && !stillHasForcedMate && winAfter > 65;
  const clearCpMistake =
    !isTopEngineMove && !isDecidedPos && !stillComfortablyWinning && cpLoss >= 150 && winLoss >= 7.0;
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

  // 9. Inaccuracy (?!): require >= 100cp (not 75cp) below 5% winLoss to avoid shallow-search noise (e.g. Kg2 4.36%/77cp)
  const subWlCpThresh = Math.max(
    100,
    (thresholds as { inaccuracyMinCpLoss?: number }).inaccuracyMinCpLoss ?? 100,
  );
  const clearCpInaccuracy =
    !isTopEngineMove &&
    winLoss >= 4.0 &&
    ((!isDecidedPos && cpLoss >= subWlCpThresh) || cpLoss >= 200);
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

  // 10. Best (★): STRICTLY requires exact bestMove match OR equal/shorter forced mate OR optimal tablebase tie.
  // Never award 'best' to non-best moves just for having small cpLoss (even 1cp)!
  const tiedShortestForcedMate =
    hadForcedMate &&
    stillHasForcedMate &&
    mateBeforeMover !== null &&
    mateAfterMover !== null &&
    mateAfterMover <= mateBeforeMover;

  const matchedTablebaseOptimal = Boolean(
    evalBefore.tablebase?.bestMove &&
      evalBefore.tablebase.bestMove === playedUci,
  );
  const equalTablebaseOptimalOutcome = Boolean(
    evalBefore.tablebase?.category &&
      evalAfter.tablebase?.category &&
      evalBefore.tablebase.category === evalAfter.tablebase.category &&
      evalBefore.tablebase.dtm !== null &&
      evalAfter.tablebase.dtm !== null &&
      Math.abs(evalAfter.tablebase.dtm) <= Math.abs(evalBefore.tablebase.dtm),
  );

  if (
    isTopEngineMove ||
    tiedShortestForcedMate ||
    matchedTablebaseOptimal ||
    equalTablebaseOptimalOutcome
  ) {
    const reason = isTopEngineMove
      ? 'تطابقت تماماً مع الخيار الأول لمحرك Stockfish.'
      : tiedShortestForcedMate
        ? 'نقلة مساوية لأقصر كش مات إجباري في الموقف.'
        : 'نقلة مثلى مطابقة لجدول النهايات النظري (Tablebase).';
    return {
      classification: 'best',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('best', reason),
    };
  }

  // 11. Excellent (✓): aligned with Oracle Win% band (decided endgames exempt from cpLoss drift)
  if (
    (winLoss <= 1.5 && (cpLoss <= 120 || isDecidedPos)) ||
    (winLoss <= thresholds.excellentMaxWinLoss && (cpLoss <= 95 || isDecidedPos))
  ) {
    const reason = `نقلة ممتازة قريبة جداً من خيار المحرك الأول (فقد ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
    return {
      classification: 'excellent',
      forced: false,
      reasonAr: reason,
      materialDeltaAfter,
      explanationAr: buildExplanation('excellent', reason),
    };
  }

  // 12. Good (•)
  const reason = `نقلة جيدة ضمن الهامش المقبول (فقد ${winLoss.toFixed(1)}% / ${Math.round(cpLoss)} سنتي بون).`;
  void compareNormalizedScores;
  void input.playedCpMover;
  return {
    classification: 'good',
    forced: false,
    reasonAr: reason,
    materialDeltaAfter,
    explanationAr: buildExplanation('good', reason),
  };
}
