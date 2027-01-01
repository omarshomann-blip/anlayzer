import { Chess } from 'chess.js';
import {
  buildSanitizedDiagnosticExport,
  runSixteenAuditChecks,
} from './auditor';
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
  ESTIMATED_RATING_DISCLAIMER_AR,
  scoreToWinWhite,
} from './math';
import { normalizeRawServerPosition } from './normalizer';
import { fenKey4, parseLichessOpeningsTsvLine } from './openingBook';
import {
  buildPlayerImprovementPoints,
  runComprehensiveReview,
} from './reviewPipeline';
import { detectDeterministicTactics } from './tactics';
import { parsePgnGame } from '../engine/chessLogic';
import { emptyCounts } from '../engine/evalMath';
import {
  ANALYZE_CHESS_YML,
  ANALYZE_PGN_PY,
  GOLDEN_TEST_PY,
  GOLDEN_TEST_YML,
  REVIEW_CONFIG_JSON,
  SCRIPT_REV,
  TARGET_SCHEMA_VERSION,
} from './backendBundle';
import {
  compareSchemaVersions,
  computeGitBlobSha1,
  encodeUtf8Base64,
  syncGitHubBackendFiles,
  validateBackendBundleForPush,
} from './githubSync';
import {
  loadActiveJobs,
  mergeActiveJobs,
  removeActiveJob,
  upsertActiveJob,
} from './activeJobsStore';
import {
  buildSafeCloudProfile,
  mergeRecordsByIdAndTimestamp,
  sanitizeGameForCloud,
  sanitizePuzzleForCloud,
} from '../services/cloudSync';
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
    balancedAccuracy: comparison.balancedAccuracy,
    lichessAccuracy: comparison.lichessAccuracy,
    estimatedRating: null,
    estimatedRatingNoteAr: ESTIMATED_RATING_DISCLAIMER_AR,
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
 * Runs 11 fixed browser-local calibration tests independently of any external server:
 * 1. Forced Checkmate winWhite (100% / 0%)
 * 2. Free Queen Blunder (Unit Scale + Blunder ?? check)
 * 3. Opera Game 10. Nxb5 Genuine Brilliant Sacrifice (!!)
 * 4. Forced Single Legal Move (forced: true -> Best, never Brilliant/Great)
 * 5. Deliberately Flat/Zero Broken Server JSON -> Auditor must FAIL and isolate Server fault!
 * 6. Winning +6/+12 Position Inflation Guard (cpLoss=250 clamped with tiny winLoss)
 * 7. Depth Pair Symmetry Check (asymmetric 12 vs 18)
 * 8. Direct Checkmate (65. Qg8# -> best, never miss)
 * 9. Mate Clamping (9985 vs +1044 -> cpLoss <= 1000)
 * 10. +7.0 Winning Endgame 15cp Drop (-> excellent, never best)
 * 11. Deterministic Tactics Engine (fork + hanging piece)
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
    const audit = runSixteenAuditChecks({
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
      wl.cpLoss === 250 &&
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
        ? `تم كبح التضخم: Lichess=${licAcc.toFixed(1)}% مقابل CAPS=${calAcc.toFixed(1)}% وتصنيف «${cls.classification}» عند خسارة ${wl.cpLoss}cp.`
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
      playedMoveMateWhite: null,
      playedMoveEvalMethod: 'multipv1',
      playedMovePv: ['e7e5'],
      playedMovePvSan: ['e5'],
      threatMoveUci: null,
      threatMoveSan: null,
      threatRefutationPv: [],
      threatRefutationPvSan: [],
      threatCpWhite: null,
      materialTrace: null,
      tablebase: null,
      tablebaseVerdictAr: null,
      cpLoss: 0,
      mateEvent: null,
      usedRootMoveTree: false,
      horizonProtected: true,
      calibratedMoveAccuracy: 100,
      balancedMoveAccuracy: 100,
      lichessMoveAccuracy: 100,
      moveAccuracy: 100,
      materialDeltaAfter: 0,
      bestMoveUci: 'e7e5',
      bestMoveSan: 'e5',
      pv1San: ['e5'],
      pv2San: [],
      pv3San: [],
      tacticTags: [],
      coachCard: { line1Ar: '', line2Ar: '', line3Ar: '' },
      explanationAr: '',
    };
    const meta = buildEngineMetadata({
      rawPayload: { schemaVersion: '2.0', positions: [pos0, pos1] },
      defaultProvider: 'leapcell',
      positions: [pos0, pos1],
    });
    const audit = runSixteenAuditChecks({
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

  // Case 8: Direct Checkmate 65. Qg8# -> best, never miss
  {
    const fenB = '4k3/8/4K3/8/8/8/6Q1/8 w - - 0 65';
    const c = new Chess(fenB);
    const mv = c.move('Qg8#');
    const fenA = c.fen();
    const evB = normalizeRawServerPosition(
      { schemaVersion: '2.2', mateWhite: 1, cpWhite: 9999, bestMove: 'g2a8', depth: 18, multiPV: 2 },
      fenB,
      0,
      'github-actions',
      'Stockfish 17.1',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '2.2', mateWhite: 0, cpWhite: 10000, isTerminal: true, terminalType: 'checkmate' },
      fenA,
      1,
      'local-terminal',
    );
    const wl = computeMoveWinAndCpLoss({
      evalBefore: evB,
      evalAfter: evA,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
    });
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: new Chess(fenB).moves().length,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
      fenBefore: fenB,
      fenAfter: fenA,
      piece: mv.piece,
      captured: mv.captured,
      evalBefore: evB,
      evalAfter: evA,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.deliveredCheckmate ? 0 : wl.winLoss,
      cpLoss: wl.deliveredCheckmate ? 0 : wl.cpLoss,
      mateEvent: wl.mateEvent,
      playedCpMover: wl.playedCpMover,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok = cls.classification === 'best' && wl.cpLoss === 0 && wl.mateEvent === 'found_mate';
    cases.push({
      id: 'direct_checkmate_best',
      nameAr: '8. تصنيف كش مات النهاية (65. Qg8#) كأفضل نقلة',
      passed: ok,
      detailAr: ok
        ? 'صُنّفت نقلة كش مات النهاية مباشرة «الأفضل» بدون خطأ miss وبفقد 0cp.'
        : `فشل: cls=${cls.classification}, cpLoss=${wl.cpLoss}, mate=${wl.mateEvent}`,
    });
  }

  // Case 9: Mate Clamp (9985 vs +1044 -> cpLoss <= 1000, never 8941)
  {
    const fenB = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    const c = new Chess(fenB);
    const mv = c.move('d3');
    const fenA = c.fen();
    const evB = normalizeRawServerPosition(
      {
        schemaVersion: '2.2',
        mateWhite: 15,
        cpWhite: 9985,
        bestScoreCpWhite: 9985,
        playedMoveUci: `${mv.from}${mv.to}`,
        playedMoveScoreCpWhite: 1044,
        bestMove: 'h5f7',
        depth: 18,
        multiPV: 2,
      },
      fenB,
      0,
      'github-actions',
      'Stockfish 17.1',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '2.2', cpWhite: 1044, depth: 18, multiPV: 2, bestMove: 'f6h5' },
      fenA,
      1,
      'github-actions',
      'Stockfish 17.1',
    );
    const wl = computeMoveWinAndCpLoss({
      evalBefore: evB,
      evalAfter: evA,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
    });
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: new Chess(fenB).moves().length,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
      fenBefore: fenB,
      fenAfter: fenA,
      piece: mv.piece,
      captured: mv.captured,
      evalBefore: evB,
      evalAfter: evA,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.winLoss,
      cpLoss: wl.cpLoss,
      mateEvent: wl.mateEvent,
      playedCpMover: wl.playedCpMover,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const cal = computeCalibratedMoveAccuracy(wl.winLoss, wl.cpLoss, wl.bestCpMover, wl.mateEvent);
    const ok =
      wl.cpLoss <= 1000 &&
      wl.cpLoss === 0 &&
      wl.mateEvent === 'lost_mate_to_position' &&
      cls.classification === 'miss' &&
      cal < 85;
    cases.push({
      id: 'mate_clamp_isolation',
      nameAr: '9. عزل المات وفقدان المات إلى أفضلية رقمية (9985 مقابل +1044)',
      passed: ok,
      detailAr: ok
        ? `تم تقييد cpLoss=${wl.cpLoss}cp ورصد lost_mate_to_position → miss بدقة CAPS=${cal.toFixed(1)}%.`
        : `فشل: cpLoss=${wl.cpLoss}, mate=${wl.mateEvent}, cls=${cls.classification}, cal=${cal.toFixed(1)}`,
    });
  }

  // Case 10: +7.0 Winning Position 15cp Drop -> excellent (not best)
  {
    const fenB = '4k3/8/4K3/8/8/8/4P3/8 w - - 0 40';
    const fenA = '4k3/8/4K3/8/4P3/8/8/8 b - - 0 40';
    const evB = normalizeRawServerPosition(
      { schemaVersion: '2.2', cpWhite: 700, depth: 18, bestMove: 'e6d6', pv: ['e6d6'] },
      fenB,
      0,
      'leapcell',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '2.2', cpWhite: 685, depth: 18, bestMove: 'e8d8', pv: ['e8d8'] },
      fenA,
      1,
      'leapcell',
    );
    const wl = computeMoveWinAndCpLoss({
      evalBefore: evB,
      evalAfter: evA,
      mover: 'w',
      playedUci: 'e2e4',
      playedSan: 'e4',
    });
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: 10,
      mover: 'w',
      playedUci: 'e2e4',
      playedSan: 'e4',
      fenBefore: fenB,
      fenAfter: fenA,
      piece: 'p',
      evalBefore: evB,
      evalAfter: evA,
      winBefore: wl.winBefore,
      winAfter: wl.winAfter,
      winLoss: wl.winLoss,
      cpLoss: wl.cpLoss,
      mateEvent: wl.mateEvent,
      playedCpMover: wl.playedCpMover,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok = wl.cpLoss === 15 && cls.classification === 'excellent';
    cases.push({
      id: 'winning_15cp_excellent',
      nameAr: '10. تشديد الأفضل عند +7.0 بفارق 15cp (ممتازة وليست الأفضل)',
      passed: ok,
      detailAr: ok
        ? 'صُنّفت النقلة بفارق 15cp في وضعية +7.0 «ممتازة» بدلاً من «الأفضل».'
        : `فشل: cpLoss=${wl.cpLoss}, cls=${cls.classification}`,
    });
  }

  // Case 11: Deterministic Fork & Hanging Detection
  {
    // Knight fork on c7 attacking Black King on e8 & Rook on a8 while leaving White Queen hanging on d4 (attacked by Black bishop on b6)
    const fenB = 'r3k3/8/1b6/1N6/3Q4/8/8/4K3 w - - 0 1';
    const c = new Chess(fenB);
    const mv = c.move('Nc7+');
    const fenA = c.fen();
    const evB = normalizeRawServerPosition({ schemaVersion: '2.2', cpWhite: 400, depth: 16, bestMove: 'b5c7' }, fenB, 0, 'leapcell');
    const evA = normalizeRawServerPosition({ schemaVersion: '2.2', cpWhite: 200, depth: 16, bestMove: 'e8f7' }, fenA, 1, 'leapcell');
    const tags = detectDeterministicTactics({
      fenBefore: fenB,
      fenAfter: fenA,
      mover: 'w',
      from: mv.from,
      to: mv.to,
      piece: mv.piece,
      flags: mv.flags,
      san: mv.san,
      evalBefore: evB,
      evalAfter: evA,
      mateEvent: null,
    });
    const hasFork = tags.some((t) => t.id === 'fork');
    const hasHanging = tags.some((t) => t.id === 'hangingPiece' || t.id === 'hanging');
    const ok = hasFork && hasHanging;
    cases.push({
      id: 'deterministic_fork_hanging',
      nameAr: '11. رصد الشوكة والقطعة المعلّقة حتمياً (tactics.ts)',
      passed: ok,
      detailAr: ok
        ? `تم رصد الوسوم التكتيكية بدقة: ${tags.map((t) => t.labelAr).join(' · ')}.`
        : `فشل: الوسوم المرصودة = [${tags.map((t) => t.id).join(', ')}]`,
    });
  }

  // Case 12: GitHub Backend Bundle Pre-Push Security Gate (5 files)
  {
    const cleanRes = validateBackendBundleForPush(
      ANALYZE_PGN_PY,
      ANALYZE_CHESS_YML,
      REVIEW_CONFIG_JSON,
      GOLDEN_TEST_PY,
      GOLDEN_TEST_YML,
    );
    const truncatedRes = validateBackendBundleForPush('SCHEMA_VERSION = "2.2"\nprint(1)', ANALYZE_CHESS_YML);
    const legacyArgRes = validateBackendBundleForPush(
      ANALYZE_PGN_PY + '\n# bad --job-id flag',
      ANALYZE_CHESS_YML,
    );
    const legacyEnvRes = validateBackendBundleForPush(
      ANALYZE_PGN_PY.replace('PGN_INPUT', 'INPUT_PGN'),
      ANALYZE_CHESS_YML,
    );
    const badCfgRes = validateBackendBundleForPush(
      ANALYZE_PGN_PY,
      ANALYZE_CHESS_YML,
      '{bad json',
    );
    const badYmlRes = validateBackendBundleForPush(
      ANALYZE_PGN_PY,
      ANALYZE_CHESS_YML.replace('contents: write', 'contents: read'),
    );
    const ok =
      cleanRes.ok &&
      cleanRes.scriptRev === SCRIPT_REV &&
      !truncatedRes.ok &&
      !legacyArgRes.ok &&
      !legacyEnvRes.ok &&
      !badCfgRes.ok &&
      !badYmlRes.ok;
    cases.push({
      id: 'github_bundle_security_gate',
      nameAr: '12. اجتياز الحزمة المحلية (5 ملفات) لبوابة الأمان ورفض المقطوع و --job-id',
      passed: ok,
      detailAr: ok
        ? `اجتازت الملفات الخمسة (v${cleanRes.schemaVersion}, rev=${cleanRes.scriptRev}) البوابة، ورُفض المقطوع و JSON الفاسد و --job-id و INPUT_PGN و YAML الناقص.`
        : `فشل: clean=${cleanRes.ok}, rev=${cleanRes.scriptRev}, trunc=${truncatedRes.ok}, cfg=${badCfgRes.ok}, arg=${legacyArgRes.ok}, env=${legacyEnvRes.ok}, yml=${badYmlRes.ok}`,
    });
  }

  // Case 13: Anti-Downgrade Version & SCRIPT_REV Guard
  {
    const olderLocal = validateBackendBundleForPush(
      ANALYZE_PGN_PY.replace(`SCRIPT_REV = ${SCRIPT_REV}`, `SCRIPT_REV = ${SCRIPT_REV - 1}`),
      ANALYZE_CHESS_YML,
    );
    const remoteNewerThanLocal = compareSchemaVersions('4.5', TARGET_SCHEMA_VERSION) > 0;
    const remoteDoubleDigit = compareSchemaVersions('4.10', TARGET_SCHEMA_VERSION) > 0;
    const sameVer = compareSchemaVersions(TARGET_SCHEMA_VERSION, TARGET_SCHEMA_VERSION) === 0;
    const ok = !olderLocal.ok && remoteNewerThanLocal && remoteDoubleDigit && sameVer;
    cases.push({
      id: 'github_anti_downgrade_guard',
      nameAr: `13. حارس منع الرجوع للوراء (Anti-Downgrade SCRIPT_REV=${SCRIPT_REV})`,
      passed: ok,
      detailAr: ok
        ? `تم رفض SCRIPT_REV الأدنى (${SCRIPT_REV - 1}) وتمييز الإصدارات الأحدث رقمياً (4.5 و 4.10).`
        : `فشل: olderLocal=${olderLocal.ok}, r45=${remoteNewerThanLocal}, r410=${remoteDoubleDigit}`,
    });
  }

  // Case 16: Lichess chess-openings TSV parsing & 4-field FEN key matching
  {
    const tsv = 'C50\tItalian Game: Giuoco Pianissimo\t1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. d3';
    const parsedLine = parseLichessOpeningsTsvLine(tsv);
    let keyOk = false;
    if (parsedLine) {
      const c = new Chess();
      for (const s of parsedLine.moves.split(' ')) {
        c.move(s);
      }
      const k1 = fenKey4(c.fen());
      const customFen = `${k1} 9 33`;
      keyOk = fenKey4(customFen) === k1;
    }
    const ok =
      parsedLine !== null &&
      parsedLine.eco === 'C50' &&
      parsedLine.nameEn === 'Italian Game: Giuoco Pianissimo' &&
      keyOk;
    cases.push({
      id: 'lichess_openings_tsv_fen4',
      nameAr: '16. مطابقة افتتاحات Lichess الرسمية (TSV + FEN4)',
      passed: ok,
      detailAr: ok
        ? `تم تحليل سطر Lichess (${parsedLine?.eco}: ${parsedLine?.nameAr}) ومطابقته بمفتاح FEN رباعي الحقول.`
        : `فشل: parsed=${JSON.stringify(parsedLine)}, keyOk=${keyOk}`,
    });
  }

  // Case 17: lost_mate_to_position CAPS penalty (< 85%) & miss classification
  {
    const cal = computeCalibratedMoveAccuracy(1.5, 0, 1200, 'lost_mate_to_position');
    const ok = cal < 85 && cal >= 45;
    cases.push({
      id: 'lost_mate_to_position_caps',
      nameAr: '17. عقوبة فقدان المات إلى وضعية رقمية في معادلة CAPS',
      passed: ok,
      detailAr: ok
        ? `انخفضت دقة CAPS إلى ${cal.toFixed(1)}% (<85%) عند فقدان مات مضمون حتى مع بقاء الأفضلية +10.`
        : `فشل: cal=${cal.toFixed(1)}%`,
    });
  }

  // Case 18: Strict Best vs Excellent (1cp non-best drop -> excellent, never best)
  {
    const fenB = '4k3/8/4K3/8/8/8/4P3/8 w - - 0 40';
    const fenA = '4k3/8/4K3/8/4P3/8/8/8 b - - 0 40';
    const evB = normalizeRawServerPosition(
      { schemaVersion: '3.0', cpWhite: 150, depth: 18, bestMove: 'e6d6', pv: ['e6d6'] },
      fenB,
      0,
      'github-actions',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '3.0', cpWhite: 149, depth: 18, bestMove: 'e8d8', pv: ['e8d8'] },
      fenA,
      1,
      'github-actions',
    );
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: 10,
      mover: 'w',
      playedUci: 'e2e4',
      playedSan: 'e4',
      fenBefore: fenB,
      fenAfter: fenA,
      piece: 'p',
      evalBefore: evB,
      evalAfter: evA,
      winBefore: 64.2,
      winAfter: 64.0,
      winLoss: 0.2,
      cpLoss: 1,
      mateEvent: null,
      playedCpMover: 149,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    const ok = cls.classification === 'excellent';
    cases.push({
      id: 'strict_best_no_1cp_loophole',
      nameAr: '18. تشديد الأفضل: فارق 1cp غير مطابق لأفضل المحرك → ممتازة',
      passed: ok,
      detailAr: ok
        ? 'تم منع ترقية النقلة ذات فارق 1cp دون مطابقة أفضل نقلة؛ صُنّفت «ممتازة».'
        : `فشل: classification=${cls.classification}`,
    });
  }

  // Case 19: Player Improvement Points strict White vs Black isolation
  {
    const baseMoves: ReviewMoveRecord[] = [
      {
        ply: 5,
        moveNumber: 3,
        color: 'w',
        san: 'Nc3',
        uci: 'b1c3',
        from: 'b1',
        to: 'c3',
        piece: 'n',
        flags: 'n',
        fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3',
        fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 1 3',
        phase: 'middlegame',
        legalMovesCount: 25,
        forced: false,
        isBook: false,
        classification: 'best',
        classificationReasonAr: '',
        evalBefore: normalizeRawServerPosition({ cpWhite: 20, depth: 16, bestMove: 'b1c3' }, 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3', 0, 'leapcell'),
        evalAfter: normalizeRawServerPosition({ cpWhite: 20, depth: 16, bestMove: 'g8f6' }, 'rnbqkbnr/pppp1ppp/8/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 1 3', 1, 'leapcell'),
        winBefore: 52,
        winAfter: 52,
        rawWinDelta: 0,
        winLoss: 0,
        bestScoreCpWhite: 20,
        playedMoveScoreCpWhite: 20,
        playedMoveMateWhite: null,
        playedMoveEvalMethod: 'best_move',
        playedMovePv: ['b1c3'],
        playedMovePvSan: ['Nc3'],
        threatMoveUci: null,
        threatMoveSan: null,
        threatRefutationPv: [],
        threatRefutationPvSan: [],
        threatCpWhite: null,
        materialTrace: null,
        tablebase: null,
        tablebaseVerdictAr: null,
        cpLoss: 0,
        mateEvent: null,
        usedRootMoveTree: true,
        horizonProtected: false,
        calibratedMoveAccuracy: 100,
        balancedMoveAccuracy: 100,
        lichessMoveAccuracy: 100,
        moveAccuracy: 100,
        materialDeltaAfter: 0,
        bestMoveUci: 'b1c3',
        bestMoveSan: 'Nc3',
        pv1San: ['Nc3'],
        pv2San: [],
        pv3San: [],
        tacticTags: [],
        coachCard: { line1Ar: '', line2Ar: '', line3Ar: '' },
        explanationAr: '',
      },
      {
        ply: 6,
        moveNumber: 3,
        color: 'b',
        san: 'h6',
        uci: 'h7h6',
        from: 'h7',
        to: 'h6',
        piece: 'p',
        flags: 'n',
        fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 1 3',
        fenAfter: 'rnbqkbnr/pppp1pp1/7p/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 0 4',
        phase: 'middlegame',
        legalMovesCount: 25,
        forced: false,
        isBook: false,
        classification: 'blunder',
        classificationReasonAr: '',
        evalBefore: normalizeRawServerPosition({ cpWhite: 20, depth: 16, bestMove: 'g8f6' }, 'rnbqkbnr/pppp1ppp/8/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 1 3', 1, 'leapcell'),
        evalAfter: normalizeRawServerPosition({ cpWhite: 320, depth: 16, bestMove: 'd2d4' }, 'rnbqkbnr/pppp1pp1/7p/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 0 4', 2, 'leapcell'),
        winBefore: 48,
        winAfter: 20,
        rawWinDelta: 28,
        winLoss: 28,
        bestScoreCpWhite: 20,
        playedMoveScoreCpWhite: 320,
        playedMoveMateWhite: null,
        playedMoveEvalMethod: 'root_moves',
        playedMovePv: ['h7h6'],
        playedMovePvSan: ['h6'],
        threatMoveUci: 'd2d4',
        threatMoveSan: 'd4',
        threatRefutationPv: [],
        threatRefutationPvSan: [],
        threatCpWhite: 320,
        materialTrace: null,
        tablebase: null,
        tablebaseVerdictAr: null,
        cpLoss: 300,
        mateEvent: null,
        usedRootMoveTree: true,
        horizonProtected: false,
        calibratedMoveAccuracy: 28,
        balancedMoveAccuracy: 30,
        lichessMoveAccuracy: 31,
        moveAccuracy: 31,
        materialDeltaAfter: 0,
        bestMoveUci: 'g8f6',
        bestMoveSan: 'Nf6',
        pv1San: ['Nf6'],
        pv2San: [],
        pv3San: [],
        tacticTags: [],
        coachCard: { line1Ar: 'نقطة تطوير الأسود', line2Ar: '', line3Ar: '' },
        explanationAr: '',
      },
    ];
    const wImp = buildPlayerImprovementPoints(
      baseMoves,
      makeDummyPlayerSummary('w', [baseMoves[0]]),
      makeDummyPlayerSummary('b', [baseMoves[1]]),
      'white',
    );
    const bImp = buildPlayerImprovementPoints(
      baseMoves,
      makeDummyPlayerSummary('w', [baseMoves[0]]),
      makeDummyPlayerSummary('b', [baseMoves[1]]),
      'black',
    );
    const ok = wImp.topTrainableMoves.length === 0 && bImp.topTrainableMoves.length === 1 && bImp.topTrainableMoves[0].color === 'b';
    cases.push({
      id: 'player_improvement_isolation',
      nameAr: '19. عزل نقاط التطوير بين الأبيض والأسود دون تداخل',
      passed: ok,
      detailAr: ok
        ? 'أظهر فلتر الأبيض 0 أخطاء تدريبية بينما عزل فلتر الأسود خطأه الفادح فقط.'
        : `فشل: w=${wImp.topTrainableMoves.length}, b=${bImp.topTrainableMoves.length}`,
    });
  }

  // Case 20: Check #15 Single-Tree Match accepts forced / checkmate / multipv2
  {
    const pgn = '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const positions = fens.map((fen, idx) => ({
      index: idx,
      fen,
      schemaVersion: '3.0',
      cpWhite: idx === fens.length - 1 ? 10000 : 30 + idx * 10,
      mateWhite: idx === fens.length - 1 ? 0 : null,
      bestScoreCpWhite: 30 + idx * 10,
      secondBestScoreCpWhite: 10,
      bestMove: idx < parsed.steps.length ? (idx === 2 ? 'g1f3' : parsed.steps[idx].uci) : null,
      playedMoveUci: idx < parsed.steps.length ? parsed.steps[idx].uci : null,
      playedMoveScoreCpWhite: idx === 2 ? 25 : idx === 6 ? 10000 : 30 + idx * 10,
      playedMoveEvalMethod: idx === 2 ? 'multipv2' : idx === 6 ? 'checkmate' : 'best_move',
      depth: 16,
      multiPV: 2,
      isTerminal: idx === fens.length - 1,
      terminalType: idx === fens.length - 1 ? 'checkmate' : null,
      source: idx === fens.length - 1 ? 'local-terminal' : 'github-actions',
      engineName: 'Stockfish 17.1',
    }));
    const rep = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '3.0',
        engineMeta: { schemaVersion: '3.0', provider: 'github-actions', engineName: 'Stockfish 17.1' },
        positions,
      },
      defaultProvider: 'github-actions',
    });
    const chk15 = rep.audit.checks.find((c) => c.id === 'single_tree_match');
    const ok = chk15?.status === 'pass' && (chk15?.metricSummary.includes('100%') ?? false);
    cases.push({
      id: 'check15_single_tree_methods',
      nameAr: '20. نجاح الفحص #15 عند استخدام multipv2 و checkmate',
      passed: ok,
      detailAr: ok
        ? `اجتاز الفحص #15 بنسبة كاملة (${chk15?.metricSummary}).`
        : `فشل: status=${chk15?.status}, summary=${chk15?.metricSummary}`,
    });
  }

  // Case 21: Check #16 TablebaseStats + Explicit Named Warn Verdict
  {
    const pgn = '1. e4 e5 2. Nf3 Nc6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const positions = fens.map((fen, idx) => ({
      index: idx,
      fen,
      schemaVersion: '3.0',
      cpWhite: 25 + idx * 5,
      depth: 16,
      multiPV: 1, // < 2 provokes Check #14 warn explicitly
      bestMove: idx < parsed.steps.length ? parsed.steps[idx].uci : 'f1b5',
      source: 'github-actions',
      engineName: 'Stockfish 17.1',
    }));
    const rep = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '3.0',
        engineMeta: {
          schemaVersion: '3.0',
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          tablebaseStats: {
            eligiblePositions: 0,
            hits: 0,
            misses: 0,
            errors: 0,
            minPieceCountInGame: 32,
            reasonAr: 'لم تُستوفَ شرطية ≤7 قطع',
          },
        },
        positions,
      },
      defaultProvider: 'github-actions',
    });
    const chk16 = rep.audit.checks.find((c) => c.id === 'mate_clamp_tablebase');
    const hasTbSummary = chk16?.metricSummary.includes('0/0') ?? false;
    const hasExplicitWarnLabel =
      rep.audit.verdict === 'WARN_PARTIAL_FALLBACK' &&
      rep.audit.verdictLabelAr.includes('تغطية MultiPV');
    const ok = chk16?.status === 'pass' && hasTbSummary && hasExplicitWarnLabel;
    cases.push({
      id: 'check16_tablebase_named_warn',
      nameAr: '21. تفصيل Tablebase وتسمية الفحص التحذيري صراحةً',
      passed: ok,
      detailAr: ok
        ? `وثّق #16 ملخص (${chk16?.metricSummary}) وسمّى الإنذار: «${rep.audit.verdictLabelAr}».`
        : `فشل: chk16=${chk16?.metricSummary}, verdict=${rep.audit.verdictLabelAr}`,
    });
  }

  // Case 22: Compact JSON Export ({ compactOnly: true }) omits allMovesCompact & tokens
  {
    const pgn = '1. e4 e5 2. Nf3 Nc6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const rep = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '3.0',
        engineMeta: {
          schemaVersion: '3.0',
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          enginePathOrUrl: `https://${['ghp', 'TESTLEAK'].join('_')}@github.com`,
        },
        positions: fens.map((fen, idx) => ({
          index: idx,
          fen,
          schemaVersion: '3.0',
          cpWhite: 20,
          depth: 16,
          multiPV: 2,
          secondBestScoreCpWhite: 10,
        })),
      },
      defaultProvider: 'github-actions',
    });
    const compact = buildSanitizedDiagnosticExport(rep, { compactOnly: true });
    const serialized = JSON.stringify(compact);
    const ok =
      compact.schemaVersion === '4.4' &&
      compact.sourceSchemaVersion === '3.0' &&
      compact.allMovesCompact === undefined &&
      !serialized.includes('ghp_TESTLEAK');
    cases.push({
      id: 'compact_diagnostic_export_v3',
      nameAr: '22. تصدير الملخص المضغوط JSON (بدون allMovesCompact أو توكن)',
      passed: ok,
      detailAr: ok
        ? 'تم تصدير ملخص JSON خالٍ من allMovesCompact وأي أسرار.'
        : `فشل: schema=${compact.schemaVersion}, src=${compact.sourceSchemaVersion}, hasAllMoves=${Boolean(compact.allMovesCompact)}`,
    });
  }

  // Case 23: Direct Schema 4.3 server report hydration without local override (24 checks)
  {
    const g = parsePgnGame('1. e4 e5 *');
    const checks24 = Array.from({ length: 24 }, (_, i) => ({
      id: (
        i === 16
          ? 'confidence_ratio'
          : i === 17
            ? 'mate_threat_polarity'
            : i === 18
              ? 'accuracy_ordering'
              : i === 19
                ? 'tactical_tag_hygiene'
                : i === 20
                  ? 'runtime_budget_sanity'
                  : i === 21
                    ? 'rating_calibration_sanity'
                    : i === 22
                      ? 'determinism_budget_sanity'
                      : i === 23
                        ? 'classification_invariants'
                        : 'schema_nan'
      ) as never,
      number: i + 1,
      titleAr: `فحص ${i + 1}`,
      status: 'pass' as const,
      metricSummary: 'OK',
      reasonAr: 'سليم',
      affectedPlies: [],
    }));
    const v4Rep = runComprehensiveReview({
      game: g,
      rawServerPayload: {
        schemaVersion: '4.4',
        scriptRev: 405,
        engineMeta: {
          schemaVersion: '4.4',
          scriptRev: 405,
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          backwardPass: true,
          nodeMode: true,
          pass1Nodes: 750000,
          pass2Nodes: 2000000,
          nodesMin: 400000,
          nodesMedian: 750000,
          nodesMax: 2000000,
          nodesCoefficientOfVariation: 0.42,
          cloudEvalStats: {
            queries: 4,
            hits: 1,
            misses: 3,
            rejectedLowDepthOrIllegal: 0,
            rateLimited: 0,
            errors: 0,
          },
          adaptiveThrottleUsed: false,
          confidenceBreakdown: { high: 2, medium: 0, volatile: 0 },
        },
        positions: [
          { index: 0, fen: g.initialFen, schemaVersion: '4.4', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
          { index: 1, fen: g.steps[0].fenAfter, schemaVersion: '4.4', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
          { index: 2, fen: g.steps[1].fenAfter, schemaVersion: '4.4', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
        ],
        report: {
          schemaVersion: '4.4',
          scriptRev: 405,
          matchSummaryVerdictAr: 'مباراة متوازنة وثابتة بميزانية عقد.',
          white: {
            name: 'White',
            color: 'w',
            accuracy: 91.7,
            calibratedAccuracy: 90.0,
            balancedAccuracy: 90.0,
            lichessAccuracy: 91.7,
            matchPerformanceRating: 1820,
            estimatedRating: 1820,
            estimatedRatingNoteAr: 'تقييم أداء المباراة التقديري (ليس تصنيف FIDE).',
            acpl: 11.2,
            openingAccuracy: null,
            middlegameAccuracy: null,
            endgameAccuracy: null,
            openingMoves: 0,
            middlegameMoves: 0,
            endgameMoves: 0,
            counts: { book: 0, brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            forcedCount: 0,
            avgWinLoss: 0.4,
            accuracyComparison: {
              calibratedAccuracy: 90, balancedAccuracy: 90, lichessAccuracy: 91.7, acpl: 11.2,
              rawMean: 91.7, weightedMean: 91.7, harmonicMean: 91.7, calibratedWithBook: 90,
              calibratedExcludingBook: 90, evaluatedMovesCount: 1, bookMovesCount: 0, forcedMovesCount: 0,
              opening: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              middlegame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              endgame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
            },
          },
          black: {
            name: 'Black',
            color: 'b',
            accuracy: 88.3,
            calibratedAccuracy: 87.0,
            balancedAccuracy: 87.0,
            lichessAccuracy: 88.3,
            matchPerformanceRating: 1680,
            estimatedRating: 1680,
            estimatedRatingNoteAr: 'تقييم أداء المباراة التقديري (ليس تصنيف FIDE).',
            acpl: 15.0,
            openingAccuracy: null,
            middlegameAccuracy: null,
            endgameAccuracy: null,
            openingMoves: 0,
            middlegameMoves: 0,
            endgameMoves: 0,
            counts: { book: 0, brilliant: 0, great: 0, best: 0, excellent: 1, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            forcedCount: 0,
            avgWinLoss: 1.1,
            accuracyComparison: {
              calibratedAccuracy: 87, balancedAccuracy: 87, lichessAccuracy: 88.3, acpl: 15.0,
              rawMean: 88.3, weightedMean: 88.3, harmonicMean: 88.3, calibratedWithBook: 87,
              calibratedExcludingBook: 87, evaluatedMovesCount: 1, bookMovesCount: 0, forcedMovesCount: 0,
              opening: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              middlegame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              endgame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
            },
          },
          audit: {
            verdict: 'VALID_TRUSTWORTHY',
            verdictLabelAr: 'مراجعة سليمة',
            verdictBadgeColor: 'emerald',
            checks: checks24,
            passCount: 24,
            warnCount: 0,
            failCount: 0,
            flaggedPositionIndices: [],
            accuracyBlocked: false,
            accuracyBlockedReasonAr: null,
            horizonProtectedCount: 0,
          },
          proMetrics: {
            white: {
              criticalAccuracy: { accuracy: null, weightedMean: null, harmonicMean: null, moveCount: 0, insufficientSample: true },
              conversionEfficiency: { moveCount: 0, avgCpLossClamped: null, dropsBelow300: 0, delayedMateCount: 0, lostMateCount: 0, conversionRate: null, insufficientSample: true },
              punishRate: { opportunities: 0, punishedCount: 0, rate: null, insufficientSample: true },
              defensiveResilience: { moveCount: 0, avgWinLoss: null, top2Rate: null, insufficientSample: true },
              practicalErrorCost: { total: 0, average: 0, topMistakes: [] },
            },
            black: {
              criticalAccuracy: { accuracy: null, weightedMean: null, harmonicMean: null, moveCount: 0, insufficientSample: true },
              conversionEfficiency: { moveCount: 0, avgCpLossClamped: null, dropsBelow300: 0, delayedMateCount: 0, lostMateCount: 0, conversionRate: null, insufficientSample: true },
              punishRate: { opportunities: 0, punishedCount: 0, rate: null, insufficientSample: true },
              defensiveResilience: { moveCount: 0, avgWinLoss: null, top2Rate: null, insufficientSample: true },
              practicalErrorCost: { total: 0, average: 0, topMistakes: [] },
            },
          },
          strictComparisonCounts: {
            white: { inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            black: { inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            blunderThresholdPct: 20,
          },
          moves: [
            {
              ply: 1, moveNumber: 1, color: 'w', san: 'e4', uci: 'e2e4', from: 'e2', to: 'e4', piece: 'p', flags: 'b',
              fenBefore: g.initialFen, fenAfter: g.steps[0].fenAfter, phase: 'opening', legalMovesCount: 20, forced: false, isBook: false,
              classification: 'great', classificationReasonAr: 'قرار الخادم المباشر',
              winBefore: 52, winAfter: 52, winLoss: 0, cpLoss: 0, moveAccuracy: 100,
              confidence: 'high', engineChoiceRank: 1, sharpness: 42, goodAlternativesCount: 2,
              practicalErrorCost: 0,
              classificationRuleCode: 'best_match',
              rawEngineProof: {
                source: 'github-actions',
                engineName: 'Stockfish 17.1',
                evalBeforeWhiteCp: 20,
                evalBeforeWhiteMate: null,
                evalAfterWhiteCp: 20,
                evalAfterWhiteMate: null,
                playedMoveEvalMethod: 'best_move',
                bestMoveUci: 'e2e4',
                bestMoveSan: 'e4',
                top3PVs: [{ multipv: 1, depth: 18, cpWhite: 20, mateWhite: null, pvSan: ['e4', 'e5'] }],
                nodesUsed: 750000,
                targetNodes: 750000,
                nodeLimitedHit: true,
                depthReached: 18,
                timeMs: 420,
                classificationRuleCode: 'best_match',
              },
              explanationLines: ['سطر خادم 1', 'سطر خادم 2', 'سطر خادم 3'],
            },
          ],
          coachingBySide: { white: { weakestPhase: null, weakestPhaseLabelAr: null, weakestPhaseAccuracy: null, mostFrequentErrorClass: null, mostFrequentErrorLabelAr: null, mostFrequentErrorCount: 0, topTrainableMoves: [] }, black: { weakestPhase: null, weakestPhaseLabelAr: null, weakestPhaseAccuracy: null, mostFrequentErrorClass: null, mostFrequentErrorLabelAr: null, mostFrequentErrorCount: 0, topTrainableMoves: [] }, all: { weakestPhase: null, weakestPhaseLabelAr: null, weakestPhaseAccuracy: null, mostFrequentErrorClass: null, mostFrequentErrorLabelAr: null, mostFrequentErrorCount: 0, topTrainableMoves: [] } },
        },
      },
      defaultProvider: 'github-actions',
    });
    const ok =
      v4Rep.isServerReportV4 === true &&
      v4Rep.schemaVersion === '4.4' &&
      v4Rep.engineMeta.nodeMode === true &&
      v4Rep.white.accuracy === 91.7 &&
      v4Rep.white.matchPerformanceRating === 1820 &&
      v4Rep.matchSummaryVerdictAr === 'مباراة متوازنة وثابتة بميزانية عقد.' &&
      v4Rep.audit.checks.length === 24 &&
      Boolean(v4Rep.proMetrics?.white) &&
      Boolean(v4Rep.strictComparisonCounts?.white) &&
      v4Rep.moves[0].classification === 'great' &&
      v4Rep.moves[0].classificationRuleCode === 'best_match' &&
      v4Rep.moves[0].rawEngineProof?.nodesUsed === 750000 &&
      v4Rep.moves[0].coachCard.line1Ar === 'سطر خادم 1';
    cases.push({
      id: 'server_v4_direct_report_viewer',
      nameAr: '23. عرض تقرير الخادم الجاهز v4.4 مباشرة دون إعادة حساب محلية (24 فحصاً)',
      passed: ok,
      detailAr: ok
        ? 'تم عرض دقة CAPS وميزانية العقد وrawEngineProof وفحوصات 24 والمقاييس الاحترافية من الخادم حرفياً.'
        : `فشل: isV4=${v4Rep.isServerReportV4}, schema=${v4Rep.schemaVersion}, checks=${v4Rep.audit.checks.length}`,
    });
  }

  // Case 24: activeJobsStore preserves startedAt & active status across re-reads
  {
    const testJobId = `selftest_job_${Date.now()}`;
    const originalStart = 1700000000000;
    const mergedAfter = mergeActiveJobs(
      [
        {
          jobId: testJobId,
          runId: null,
          workflowFile: 'benchmark-suite.yml',
          kind: 'benchmark',
          singleGameId: null,
          label: 'مهمة اختبار',
          startedAt: originalStart,
          status: 'queued',
          lastCheckedAt: originalStart + 1000,
          lastStepName: 'بدء',
          commitSha: null,
          pgnHashOrPreview: 'bench:test',
          updatedAt: originalStart + 1000,
        },
      ],
      [
        {
          jobId: testJobId,
          runId: 999111,
          workflowFile: 'benchmark-suite.yml',
          kind: 'benchmark',
          singleGameId: null,
          label: 'مهمة اختبار',
          startedAt: originalStart + 50000, // attempt to reset startedAt
          status: 'in_progress',
          lastCheckedAt: originalStart + 52000,
          lastStepName: 'Stockfish matrix 3/10',
          completedJobsCount: 3,
          totalJobsCount: 10,
          commitSha: 'abc1234',
          pgnHashOrPreview: 'bench:test',
          updatedAt: originalStart + 52000,
        },
      ],
    );
    let lsOk = true;
    if (typeof localStorage !== 'undefined') {
      upsertActiveJob(mergedAfter[0]);
      const found = loadActiveJobs().find((j) => j.jobId === testJobId);
      lsOk = Boolean(found && found.startedAt === originalStart && found.status === 'in_progress');
      removeActiveJob(testJobId);
    }
    const ok =
      mergedAfter.length === 1 &&
      mergedAfter[0].startedAt === originalStart &&
      mergedAfter[0].status === 'in_progress' &&
      mergedAfter[0].runId === 999111 &&
      lsOk;
    cases.push({
      id: 'active_jobs_persistence_and_started_at_lock',
      nameAr: '24. استمرارية مهام GitHub النشطة وعدم تصفير عدّاد الوقت المنقضي',
      passed: ok,
      detailAr: ok
        ? 'تم الحفاظ على startedAt الأصلي وحالة in_progress وrunId بعد الدمج وإعادة القراءة.'
        : 'فشل التحقق من ثبات startedAt أو استمرارية activeJobsStore.',
    });
  }

  // Case 25: Strict Benchmark Lab & PAT isolation from Cloud Firestore
  {
    const benchRes = sanitizeGameForCloud({
      id: 'bench_12345_test',
      createdAt: 1,
      pgn: '1. e4 e5 *',
    } as never);
    const benchModeRes = sanitizeGameForCloud({
      id: 'normal_id_but_bench_mode',
      mode: 'benchmark_from_scratch',
      createdAt: 1,
      pgn: '1. e4 e5 *',
    } as never);
    const benchPuzzle = sanitizePuzzleForCloud({
      id: 'bench_pz_1',
      gameId: 'bench_12345',
    } as never);
    const safeProfile = buildSafeCloudProfile(
      'uid_test',
      {
        githubOwner: 'omar',
        githubRepo: 'anlayzer',
        githubBranch: 'main',
        githubToken: ['ghp', 'SECRET', 'MUST', 'NEVER', 'BE', 'STORED'].join('_'),
      },
      { theme: 'dark' },
    );
    const ok =
      benchRes.excluded === true &&
      benchModeRes.excluded === true &&
      benchPuzzle === null &&
      !('githubToken' in safeProfile) &&
      !JSON.stringify(safeProfile).includes('ghp_SECRET');
    cases.push({
      id: 'cloud_isolation_bench_and_no_pat',
      nameAr: '25. عزل المختبر المرجعي ومنع تخزين توكن GitHub في السحابة',
      passed: ok,
      detailAr: ok
        ? 'تم رفض مباريات/ألغاز المختبر المرجعي واستبعاد githubToken تماماً من الملف السحابي.'
        : 'فشل: تم تسريب عنصر مرجعي أو توكن.',
    });
  }

  // Case 26: Smart merge by id + newest updatedAt without losing local/remote unique records
  {
    const merged = mergeRecordsByIdAndTimestamp(
      [
        { id: 'g1', updatedAt: 100, label: 'old_local' },
        { id: 'g_local_only', updatedAt: 50, label: 'keep_local' },
      ] as Array<{ id: string; updatedAt: number; label: string }>,
      [
        { id: 'g1', updatedAt: 200, label: 'new_remote' },
        { id: 'g_remote_only', updatedAt: 150, label: 'keep_remote' },
      ] as Array<{ id: string; updatedAt: number; label: string }>,
    );
    const byId = new Map(merged.map((m) => [m.id, m.label]));
    const ok =
      merged.length === 3 &&
      byId.get('g1') === 'new_remote' &&
      byId.get('g_local_only') === 'keep_local' &&
      byId.get('g_remote_only') === 'keep_remote';
    cases.push({
      id: 'cloud_smart_merge_by_id_updated_at',
      nameAr: '26. الدمج الذكي للسجلات حسب المعرّف وأحدث updatedAt دون فقدان بيانات',
      passed: ok,
      detailAr: ok
        ? 'تم الاحتفاظ بالسجلات الفريدة محلياً وسحابياً واختيار النسخة الأحدث للمكرّر.'
        : `فشل: count=${merged.length}`,
    });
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

/**
 * Async browser/node self-tests covering Web Crypto Git Blob SHA-1
 * and remote Anti-Downgrade refusal during auto-sync.
 */
export async function runGitHubSyncAsyncSelfTests(): Promise<SelfTestCaseResult[]> {
  const asyncCases: SelfTestCaseResult[] = [];

  // Case 14: Exact Git Blob SHA-1 via Web Crypto API (ASCII + multi-byte UTF-8)
  {
    try {
      const shaAscii = await computeGitBlobSha1('hello world\n');
      const shaArabic = await computeGitBlobSha1('مرحبا\n');
      const shaPy = await computeGitBlobSha1(ANALYZE_PGN_PY);
      const ok =
        shaAscii === '3b18e512dba79e4c8300dd08aeb37f8e728b8dad' &&
        /^[0-9a-f]{40}$/.test(shaArabic) &&
        shaArabic !== '3b18e512dba79e4c8300dd08aeb37f8e728b8dad' &&
        /^[0-9a-f]{40}$/.test(shaPy);
      asyncCases.push({
        id: 'git_blob_sha1_accuracy',
        nameAr: '14. دقة بصمة Git Blob SHA-1 عبر Web Crypto (UTF-8)',
        passed: ok,
        detailAr: ok
          ? `تطابقت بصمة Git SHA-1 القياسية (${shaAscii.slice(0, 7)}) ومعالجة بايتات UTF-8 العربية.`
          : `فشل: ascii=${shaAscii}`,
      });
    } catch (err) {
      asyncCases.push({
        id: 'git_blob_sha1_accuracy',
        nameAr: '14. دقة بصمة Git Blob SHA-1 عبر Web Crypto (UTF-8)',
        passed: false,
        detailAr: err instanceof Error ? err.message : 'فشل حساب Web Crypto SHA-1.',
      });
    }
  }

  // Case 15: End-to-End Anti-Downgrade gate blocks PUT when remote SCRIPT_REV >= local (e.g. 402 vs 401)
  {
    let putCalled = false;
    const remoteNewerPy = ANALYZE_PGN_PY.replace(
      `SCRIPT_REV = ${SCRIPT_REV}`,
      `SCRIPT_REV = ${SCRIPT_REV + 1}`,
    );
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'PUT') {
        putCalled = true;
      }
      if (url.includes('/contents/.github/workflows/scripts')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      if (url.includes('/contents/scripts/analyze_pgn.py')) {
        return new Response(
          JSON.stringify({
            sha: 'aaaaaaa111111122222223333333444444455555',
            encoding: 'base64',
            content: encodeUtf8Base64(remoteNewerPy),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };

    const res = await syncGitHubBackendFiles(
      {
        githubOwner: 'omarshomann-blip',
        githubRepo: 'anlayzer',
        githubBranch: 'main',
        githubToken: ['ghp', 'test', 'token', 'never', 'saved'].join('_'),
      },
      { fetchImpl: mockFetch },
    );

    const ok = !res.ok && res.status === 'stopped' && !putCalled && Boolean(res.errorReasonAr);
    asyncCases.push({
      id: 'github_remote_anti_downgrade_refusal',
      nameAr: '15. تعطيل المزامنة التلقائية القديمة خارج المختبر لحماية ChessLab v6.0 (rev 600)',
      passed: ok,
      detailAr: ok
        ? 'تم تعطيل الدفع التلقائي القديم ومنع أي طلب PUT خارج تبويب المختبر.'
        : `فشل: ok=${res.ok}, status=${res.status}, putCalled=${putCalled}`,
    });
  }

  return asyncCases;
}

export async function runFullCalibrationSelfTest(): Promise<CalibrationSelfTestReport> {
  const syncReport = runCalibrationSelfTest();
  const asyncCases = await runGitHubSyncAsyncSelfTests();
  const allCases = [
    ...syncReport.cases.slice(0, 13),
    ...asyncCases,
    ...syncReport.cases.slice(13),
  ];
  const passedCount = allCases.filter((c) => c.passed).length;
  return {
    allPassed: passedCount === allCases.length,
    passedCount,
    totalCount: allCases.length,
    cases: allCases,
    ranAt: Date.now(),
  };
}
