import { Chess } from 'chess.js';
import { runFourteenAuditChecks } from './auditor';
import { CLASSIFICATION_PRESETS, classifyMoveDeterministically } from './classifier';
import { buildEngineMetadata, computeComputeStats, computeSourceDistribution } from './engineMeta';
import {
  centipawnsToWinWhite,
  computeCalibratedMoveAccuracy,
  computeDetailedPlayerAccuracy,
  computeLichessMoveAccuracy,
  computeMoveAccuracy,
  computeMoveWinAndCpLoss,
  computeMoveWinLoss,
  computePlayerGameAccuracy,
  scoreToWinWhite,
} from './math';
import { normalizeRawServerPosition } from './normalizer';
import { emptyCounts } from '../engine/evalMath';
import type { PlayerReviewSummary, ReviewMoveRecord } from './types';

export interface SelfTestCaseResult {
  id: string;
  nameAr: string;
  passed: boolean;
  detailAr: string;
}

export interface CalibrationSelfTestReport {
  allPassed: boolean;
  passedCount: number;
  totalCount: number;
  cases: SelfTestCaseResult[];
  ranAt: number;
}

function makeDummyPlayerSummary(color: 'w' | 'b', moves: ReviewMoveRecord[] = []): PlayerReviewSummary {
  const counts = emptyCounts();
  for (const m of moves) counts[m.classification]++;
  const comparison = computeDetailedPlayerAccuracy({
    playerMoves: moves,
    allWinWhiteSeries: moves.map(() => 50),
    preferences: { excludeBookFromAccuracy: true, accuracyFormula: 'calibrated' },
    accuracyBlocked: false,
  });
  return {
    name: color === 'w' ? 'White' : 'Black',
    color,
    accuracy: comparison.calibratedAccuracy,
    lichessAccuracy: comparison.lichessAccuracy,
    acpl: comparison.acpl,
    openingAccuracy: comparison.opening.accuracy,
    middlegameAccuracy: comparison.middlegame.accuracy,
    endgameAccuracy: comparison.endgame.accuracy,
    openingMoves: comparison.opening.moveCount,
    middlegameMoves: comparison.middlegame.moveCount,
    endgameMoves: comparison.endgame.moveCount,
    counts,
    forcedCount: moves.filter((m) => m.forced).length,
    avgWinLoss: null,
    accuracyComparison: comparison,
  };
}

/**
 * Runs 7 fixed browser-local calibration tests independently of any external server:
 * 1. Forced Checkmate winWhite (100% / 0%)
 * 2. Free Queen Blunder (Unit Scale + Blunder ?? check)
 * 3. Opera Game 10. Nxb5 Genuine Brilliant Sacrifice (!!)
 * 4. Forced Single Legal Move (forced: true -> Best, never Brilliant/Great)
 * 5. Deliberately Flat/Zero Broken Server JSON -> Auditor must FAIL and isolate Server fault!
 * 6. Winning +6/+12 Position Inflation Guard (cpLoss=350 with tiny winLoss)
 * 7. Depth Pair Symmetry Check (asymmetric 12 vs 18 vs symmetric 18 vs 18)
 */
export function runCalibrationSelfTest(): CalibrationSelfTestReport {
  const cases: SelfTestCaseResult[] = [];

  // Case 1: Mate Math Check
  {
    const winMateWhite = scoreToWinWhite(null, 2);
    const winMateBlack = scoreToWinWhite(null, -2);
    const cpZero = centipawnsToWinWhite(0);
    const ok = winMateWhite === 100 && winMateBlack === 0 && Math.abs(cpZero - 50) < 1e-6;
    cases.push({
      id: 'mate_math',
      nameAr: '1. وضعية كش مات إجباري ومعادلة الفوز',
      passed: ok,
      detailAr: ok
        ? 'تم حساب winWhite=100 للمات الموجب و0 للسالب و50 للتعادل الصفري بدقة.'
        : `خطأ رياضي: mate+=${winMateWhite}, mate-=${winMateBlack}, cp0=${cpZero}`,
    });
  }

  // Case 2: Free Queen Loss Blunder
  {
    const fenBefore = 'r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3';
    const chess = new Chess(fenBefore);
    const mv = chess.move('Qxe5');
    const fenAfter = chess.fen();
    const evalBefore = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 40,
        depth: 16,
        multiPV: 2,
        bestMove: 'f1c4',
        pv: ['f1c4', 'g8f6'],
        pv2: ['d2d3'],
        secondBestScoreCpWhite: 10,
      },
      fenBefore,
      0,
      'github-actions',
      'Stockfish 17',
    );
    const evalAfter = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: -920,
        depth: 16,
        multiPV: 1,
        bestMove: 'c6e5',
        pv: ['c6e5', 'f1b5'],
      },
      fenAfter,
      1,
      'github-actions',
      'Stockfish 17',
    );
    const wl = computeMoveWinAndCpLoss({
      evalBefore,
      evalAfter,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
    });
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: new Chess(fenBefore).moves().length,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
      fenBefore,
      fenAfter,
      piece: mv.piece,
      captured: mv.captured,
      evalBefore,
      evalAfter,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.winLoss,
      cpLoss: wl.cpLoss,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok = cls.classification === 'blunder' && wl.winLoss >= 45;
    cases.push({
      id: 'queen_blunder',
      nameAr: '2. وضعية فقدان وزير مجاني (Blunder ??)',
      passed: ok,
      detailAr: ok
        ? `رصد المصنّف خطأً فادحاً (??) بخسارة ${wl.winLoss.toFixed(1)}% عند خسارة الوزير.`
        : `فشل: تصنيف=${cls.classification}, winLoss=${wl.winLoss.toFixed(1)}%`,
    });
  }

  // Case 3: Genuine Brilliant Sacrifice (Opera Game 10. Nxb5)
  {
    const fenBefore = 'r1bk1b1r/p2p1ppp/n1p2n2/1p2p1B1/2B1P3/1QN2N2/PPP2PPP/R3K2R w KQ - 2 10';
    const chess = new Chess(fenBefore);
    const mv = chess.move('Nxb5');
    const fenAfter = chess.fen();
    const evalBefore = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 185,
        depth: 18,
        multiPV: 2,
        bestMove: 'c3b5',
        pv: ['c3b5', 'c6b5', 'c4b5'],
        pv2: ['c4d3'],
        secondBestScoreCpWhite: 40,
      },
      fenBefore,
      0,
      'leapcell',
      'Stockfish 17',
    );
    const evalAfter = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 185,
        depth: 18,
        multiPV: 1,
        bestMove: 'c6b5',
        pv: ['c6b5', 'c4b5'],
      },
      fenAfter,
      1,
      'leapcell',
      'Stockfish 17',
    );
    const wl = computeMoveWinLoss({
      winWhiteBefore: evalBefore.winWhite ?? 50,
      winWhiteAfter: evalAfter.winWhite ?? 50,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      bestMoveUci: evalBefore.bestMoveUci,
    });
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: new Chess(fenBefore).moves().length,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
      fenBefore,
      fenAfter,
      piece: mv.piece,
      captured: mv.captured,
      evalBefore,
      evalAfter,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.winLoss,
      cpLoss: 0,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok = cls.classification === 'brilliant';
    cases.push({
      id: 'brilliant_sac',
      nameAr: '3. وضعية تضحية مدهشة حقيقية (10. Nxb5 !!)',
      passed: ok,
      detailAr: ok
        ? 'تم التحقق من التضحية الحقيقية واتباع PV وتصنيفها مدهشة (!!).'
        : `فشل: صُنّفت كـ ${cls.classification} (${cls.reasonAr})`,
    });
  }

  // Case 4: Forced Single Legal Move
  {
    const oneMoveFen = 'R6k/6pp/5r2/8/8/8/8/6K1 b - - 0 1';
    const cForced = new Chess(oneMoveFen);
    const legalMoves = cForced.moves({ verbose: true });
    const forcedMv = legalMoves[0];
    cForced.move(forcedMv);
    const afterForcedFen = cForced.fen();

    const evB = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 600,
        depth: 18,
        multiPV: 2,
        bestMove: `${forcedMv.from}${forcedMv.to}`,
        pv: [`${forcedMv.from}${forcedMv.to}`],
        secondBestScoreCpWhite: 900,
      },
      oneMoveFen,
      0,
      'leapcell',
      'Stockfish 17',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '2.1', cpWhite: 600, depth: 18, bestMove: 'a8f8', pv: ['a8f8'] },
      afterForcedFen,
      1,
      'leapcell',
      'Stockfish 17',
    );
    const wl = computeMoveWinLoss({
      winWhiteBefore: evB.winWhite ?? 50,
      winWhiteAfter: evA.winWhite ?? 50,
      mover: 'b',
      playedUci: `${forcedMv.from}${forcedMv.to}`,
      bestMoveUci: evB.bestMoveUci,
    });
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: legalMoves.length,
      mover: 'b',
      playedUci: `${forcedMv.from}${forcedMv.to}`,
      playedSan: forcedMv.san,
      fenBefore: oneMoveFen,
      fenAfter: afterForcedFen,
      piece: forcedMv.piece,
      captured: forcedMv.captured,
      evalBefore: evB,
      evalAfter: evA,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.winLoss,
      cpLoss: 0,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok = legalMoves.length === 1 && cls.forced && cls.classification === 'best';
    cases.push({
      id: 'forced_move',
      nameAr: '4. وضعية نقلة وحيدة إجبارية (Forced)',
      passed: ok,
      detailAr: ok
        ? `الوضعية تحتوي ${legalMoves.length} نقلة قانونية (${forcedMv.san})، صُنّفت «الأفضل» بوسم إجبارية دون ترقية وهمية.`
        : `فشل: legal=${legalMoves.length}, forced=${cls.forced}, cls=${cls.classification}`,
    });
  }

  // Case 5: Broken flat/zero server JSON -> Auditor MUST fail and isolate Server fault!
  {
    const fens = [
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
      'rnbqkb1r/pppp1ppp/5n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
      'rnbqkb1r/pppp1ppp/5n2/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 3 3',
      'r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 4 4',
    ];
    const flatPositions = fens.map((fen, idx) =>
      normalizeRawServerPosition(
        { schemaVersion: '1.0', fen, cp: 0, depth: 12, bestMove: null, source: 'leapcell' },
        fen,
        idx,
        'leapcell',
      ),
    );
    const meta = buildEngineMetadata({
      rawPayload: { schemaVersion: '1.0', positions: flatPositions },
      defaultProvider: 'leapcell',
      positions: flatPositions,
    });
    const wSum = makeDummyPlayerSummary('w');
    const bSum = makeDummyPlayerSummary('b');
    const audit = runFourteenAuditChecks({
      expectedFens: fens,
      positions: flatPositions,
      moves: [],
      whiteSummary: wSum,
      blackSummary: bSum,
      engineMeta: meta,
      criticalPlies: [],
      pgnValid: true,
    });
    const flatCheckFailed = audit.checks.find((c) => c.id === 'flat_zero_eval')?.status === 'fail';
    const ok = flatCheckFailed && audit.failCount >= 1 && audit.verdict === 'FAULT_ENGINE_OR_SERVER';
    cases.push({
      id: 'corrupt_flat_detector',
      nameAr: '5. اكتشاف المدقق لبيانات أصفار/مسطحة عمداً',
      passed: ok,
      detailAr: ok
        ? `نجح المدقق في كشف الفشل وعزل الطبقة المعيبة: «${audit.verdictLabelAr}».`
        : `فشل المدقق في رصد البيانات المعيبة! verdict=${audit.verdict}`,
    });
  }

  // Case 6: Winning +11/+7.5 Position Inflation Guard (350cp loss despite tiny Win% change)
  {
    const fenBefore = 'r4rk1/ppp2ppp/8/8/3NP3/2N5/PPP2PPP/R2Q1RK1 w - - 0 15';
    const c = new Chess(fenBefore);
    const mv = c.move('Na4');
    const fenAfter = c.fen();
    const evB = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 1100,
        depth: 18,
        multiPV: 3,
        bestMove: 'd1g4',
        pv: ['d1g4'],
        bestScoreCpWhite: 1100,
        secondBestScoreCpWhite: 950,
        playedMoveUci: `${mv.from}${mv.to}`,
        playedMoveScoreCpWhite: 750,
      },
      fenBefore,
      0,
      'leapcell',
      'Stockfish 17',
    );
    const evA = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 750,
        depth: 18,
        multiPV: 2,
        bestMove: 'a8d8',
        pv: ['a8d8'],
        secondBestScoreCpWhite: 820,
      },
      fenAfter,
      1,
      'leapcell',
      'Stockfish 17',
    );
    const wl = computeMoveWinAndCpLoss({
      evalBefore: evB,
      evalAfter: evA,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
    });
    const licAcc = computeLichessMoveAccuracy(wl.winLoss);
    const calAcc = computeCalibratedMoveAccuracy(wl.winLoss, wl.cpLoss);
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: new Chess(fenBefore).moves().length,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
      fenBefore,
      fenAfter,
      piece: mv.piece,
      captured: mv.captured,
      evalBefore: evB,
      evalAfter: evA,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.winLoss,
      cpLoss: wl.cpLoss,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok =
      wl.usedRootMoveTree &&
      wl.cpLoss === 350 &&
      calAcc < licAcc - 15 &&
      calAcc < 70 &&
      cls.classification !== 'best' &&
      cls.classification !== 'excellent' &&
      cls.classification !== 'good';
    cases.push({
      id: 'winning_inflation_guard',
      nameAr: '6. منع تضخم الدقة في الوضعيات الرابحة (+11 → +7.5)',
      passed: ok,
      detailAr: ok
        ? `تم كبح التضخم: Lichess=${licAcc.toFixed(1)}% مقابل CAPS=${calAcc.toFixed(1)}% وتصنيف «${cls.classification}» عند خسارة 350cp.`
        : `فشل: lichess=${licAcc.toFixed(1)}, calibrated=${calAcc.toFixed(1)}, cpLoss=${wl.cpLoss}, cls=${cls.classification}`,
    });
  }

  // Case 7: Depth Pair Symmetry Detection (Check 11)
  {
    const fen0 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const c = new Chess(fen0);
    const mv = c.move('e5');
    const fen1 = c.fen();
    const pos0 = normalizeRawServerPosition(
      { schemaVersion: '2.0', cpWhite: 20, depth: 12, bestMove: 'e7e5', pv: ['e7e5'] },
      fen0,
      0,
      'leapcell',
      'Stockfish 17',
    );
    const pos1 = normalizeRawServerPosition(
      { schemaVersion: '2.0', cpWhite: 35, depth: 18, bestMove: 'g1f3', pv: ['g1f3'] },
      fen1,
      1,
      'leapcell',
      'Stockfish 17',
    );
    const badMove: ReviewMoveRecord = {
      ply: 2,
      moveNumber: 1,
      color: 'b',
      san: 'e5',
      uci: 'e7e5',
      from: 'e7',
      to: 'e5',
      piece: 'p',
      flags: 'b',
      fenBefore: fen0,
      fenAfter: fen1,
      phase: 'middlegame',
      legalMovesCount: 20,
      forced: false,
      isBook: false,
      classification: 'best',
      classificationReasonAr: '',
      evalBefore: pos0,
      evalAfter: pos1,
      winBefore: 48,
      winAfter: 46,
      rawWinDelta: 2,
      winLoss: 0,
      bestScoreCpWhite: 20,
      playedMoveScoreCpWhite: 20,
      cpLoss: 0,
      usedRootMoveTree: false,
      horizonProtected: true,
      calibratedMoveAccuracy: 100,
      lichessMoveAccuracy: 100,
      moveAccuracy: 100,
      materialDeltaAfter: 0,
      bestMoveUci: 'e7e5',
      bestMoveSan: 'e5',
      pv1San: ['e5'],
      pv2San: [],
      pv3San: [],
      explanationAr: '',
    };
    const meta = buildEngineMetadata({
      rawPayload: { schemaVersion: '2.0', positions: [pos0, pos1] },
      defaultProvider: 'leapcell',
      positions: [pos0, pos1],
    });
    const audit = runFourteenAuditChecks({
      expectedFens: [fen0, fen1],
      positions: [pos0, pos1],
      moves: [badMove],
      whiteSummary: makeDummyPlayerSummary('w', []),
      blackSummary: makeDummyPlayerSummary('b', [badMove]),
      engineMeta: meta,
      criticalPlies: [],
      pgnValid: true,
    });
    const symCheck = audit.checks.find((x) => x.id === 'depth_pair_symmetry');
    const ok = symCheck?.status === 'fail' && (symCheck.affectedPlies ?? []).includes(2);
    cases.push({
      id: 'depth_pair_symmetry_guard',
      nameAr: '7. رصد عدم تماثل العمق (12 مقابل 18)',
      passed: ok,
      detailAr: ok
        ? 'رصد الفحص #11 عدم تماثل العمق بين النقلة وتاليتها (12 vs 18) بنجاح.'
        : `فشل: status=${symCheck?.status}, affected=${symCheck?.affectedPlies?.join(',')}`,
    });
    void mv;
  }

  void computeMoveAccuracy;
  void computePlayerGameAccuracy;
  void computeSourceDistribution;
  void computeComputeStats;

  const passedCount = cases.filter((c) => c.passed).length;
  return {
    allPassed: passedCount === cases.length,
    passedCount,
    totalCount: cases.length,
    cases,
    ranAt: Date.now(),
  };
}
