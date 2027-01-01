import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Chess } from 'chess.js';
import { parsePgnGame } from '../../engine/chessLogic';
import { dispatchGitHubActionsJob } from '../../engine/githubJobs';
import type { HybridSettings } from '../../types/chess';
import {
  buildSanitizedDiagnosticExport,
  buildSingleMoveAuditJson,
  runSixteenAuditChecks,
  runTenAuditChecks,
} from '../auditor';
import {
  ANALYZE_CHESS_YML,
  ANALYZE_PGN_PY,
  ANALYZER_CORE_FILES,
  BENCHMARK_RUNNER_PY,
  BENCHMARK_RUNNER_TARGET_PATH,
  BENCHMARK_SUITE_YML,
  BENCHMARK_WORKFLOW_TARGET_PATH,
  GOLDEN_TEST_PY,
  GOLDEN_TEST_TARGET_PATH,
  GOLDEN_TEST_YML,
  GOLDEN_WORKFLOW_TARGET_PATH,
  PYTHON_TARGET_PATH,
  REVIEW_CONFIG_JSON,
  REVIEW_CONFIG_TARGET_PATH,
  SCRIPT_REV,
  TARGET_SCHEMA_VERSION,
  WORKFLOW_TARGET_PATH,
  WRONG_WORKFLOW_SCRIPTS_DIR,
  BACKEND_BUNDLE_REV,
} from '../backendBundle';
import {
  BENCH_EPHEMERAL_STORAGE_KEY,
  BENCHMARK_GAMES,
  BENCHMARK_MICRO_FENS,
  buildCopyableBenchmarkSummaryText,
  buildSingleBenchmarkGameJson,
  generateBenchmarkJobId,
} from '../benchmarkGames';
import { CLASSIFICATION_META } from '../../engine/tacticalTags';
import {
  CLASSIFICATION_PRESETS,
  classifyMoveDeterministically,
  verifyGenuineSacrifice,
} from '../classifier';
import { buildEngineMetadata, UNDECLARED_ENGINE_LABEL } from '../engineMeta';
import {
  compareSchemaVersions,
  computeGitBlobSha1,
  ensureGitHubBackendSyncedBeforeDispatch,
  extractPythonSchemaVersion,
  extractPythonScriptRev,
  forceResyncGitHubBackend,
  maybeAutoSyncOnStartup,
  syncGitHubBackendFiles,
  validateBackendBundleForPush,
} from '../githubSync';
import {
  centipawnsToWinWhite,
  computeBalancedMoveAccuracy,
  computeBoundedEvalDiffCp,
  computeCalibratedMoveAccuracy,
  computeEstimatedPerformanceRating,
  computeLichessMoveAccuracy,
  computeMoveAccuracy,
  computeMoveWinAndCpLoss,
  computeMoveWinLoss,
  computePlayerGameAccuracy,
  detectStrictGamePhase,
  scoreToWinWhite,
} from '../math';
import {
  inspectTerminalPosition,
  normalizeRawServerPosition,
} from '../normalizer';
import {
  lookupOpeningByFen4,
  parseLichessOpeningsTsvLine,
  traceGameOpeningBook,
} from '../openingBook';
import {
  DEFAULT_ACCURACY_PREFERENCES,
  runComprehensiveReview,
} from '../reviewPipeline';
import { runCalibrationSelfTest, runFullCalibrationSelfTest } from '../selfTest';
import { detectDeterministicTactics } from '../tactics';
import { extractPuzzlesFromGame, scheduleFsrsLite, type PuzzleCard } from '../fsrsPuzzles';
import { buildPlayerMemorySummary } from '../playerMemory';

describe('src/review/normalizer', () => {
  it('separates cp from eval (pawns) and converts eval * 100 with explicit audit tag', () => {
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const resEvalOnly = normalizeRawServerPosition(
      { fen: startFen, eval: 1.5, depth: 14, bestMove: 'e2e4', pv: ['e2e4'] },
      startFen,
      0,
      'leapcell',
      'Stockfish 17',
    );
    assert.equal(resEvalOnly.valid, true);
    assert.equal(resEvalOnly.cpWhite, 150);
    assert.equal(resEvalOnly.evalPawnsConvertedToCp, true);
    assert.ok(resEvalOnly.auditNotes.some((n) => n.includes('converted_eval_pawns_to_cp_x100')));

    const resCpOnly = normalizeRawServerPosition(
      { fen: startFen, cpWhite: 150, depth: 16, bestMove: 'e2e4', pv: ['e2e4'] },
      startFen,
      0,
      'github-actions',
      'Stockfish 17',
    );
    assert.equal(resCpOnly.cpWhite, 150);
    assert.equal(resCpOnly.evalPawnsConvertedToCp, false);
  });

  it('refuses silent 0 substitution when score fields are missing or NaN', () => {
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const missing = normalizeRawServerPosition(
      { fen: startFen, depth: 14, bestMove: 'e2e4' },
      startFen,
      0,
      'leapcell',
    );
    assert.equal(missing.valid, false);
    assert.equal(missing.cpWhite, null);
    assert.equal(missing.mateWhite, null);
    assert.equal(missing.winWhite, null);
    assert.equal(missing.validationError, 'MISSING_SCORE_CP_AND_MATE');
  });

  it('detects terminal checkmate polarity accurately using chess.js', () => {
    // Fool's mate: Black delivers checkmate on h4 -> White to move and checkmated => cpWhite = -10000
    const foolsMateFen = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
    const term = inspectTerminalPosition(foolsMateFen);
    assert.equal(term.isTerminal, true);
    assert.equal(term.reason, 'checkmate');
    assert.equal(term.cpWhite, -10000);
    assert.equal(term.mateWhite, 0);
  });
});

describe('src/review/openingBook', () => {
  it('matches all core opening families regardless of move counters via 4-field FEN', () => {
    // Caro-Kann: 1. e4 c6 2. d4 d5
    const ck = new Chess();
    ck.move('e4');
    ck.move('c6');
    ck.move('d4');
    ck.move('d5');
    // Alter halfmove/fullmove counters to prove 4-field FEN match
    const parts = ck.fen().split(' ');
    const customCountersFen = `${parts.slice(0, 4).join(' ')} 12 45`;
    const match = lookupOpeningByFen4(customCountersFen);
    assert.ok(match);
    assert.equal(match.eco, 'B12');
    assert.ok(match.nameEn.includes('Caro-Kann'));

    // London System: 1. d4 d5 2. Bf4 Nc6 (exact line requested in v2.1)
    const londonEarly = new Chess();
    ['d4', 'd5', 'Bf4', 'Nc6'].forEach((m) => londonEarly.move(m));
    const earlyMatch = lookupOpeningByFen4(londonEarly.fen());
    assert.ok(earlyMatch);
    assert.equal(earlyMatch.eco, 'D00');
    assert.ok(earlyMatch.nameEn.includes('London System'));

    // London System: 1. d4 d5 2. Nf3 Nf6 3. Bf4
    const london = new Chess();
    ['d4', 'd5', 'Nf3', 'Nf6', 'Bf4'].forEach((m) => london.move(m));
    const lMatch = lookupOpeningByFen4(london.fen());
    assert.ok(lMatch);
    assert.equal(lMatch.eco, 'D02');

    // Vienna Game: 1. e4 e5 2. Nc3
    const vienna = new Chess();
    ['e4', 'e5', 'Nc3'].forEach((m) => vienna.move(m));
    assert.equal(lookupOpeningByFen4(vienna.fen())?.eco, 'C25');
  });

  it('tracks book exit ply and exit SAN accurately including London System multi-ply trace', () => {
    const londonPgn = '1. d4 d5 2. Nf3 Nf6 3. Bf4 Nc6 4. e3 Bg4 *';
    const londonParsed = parsePgnGame(londonPgn);
    const londonTrace = traceGameOpeningBook(
      londonParsed.steps.map((s) => s.fenAfter),
      londonParsed.steps.map((s) => s.san),
    );
    assert.equal(londonTrace.eco, 'D02');
    assert.equal(londonTrace.bookFlags[4], true); // 3. Bf4 is book
    assert.equal(londonTrace.exitPly, 6);
    assert.equal(londonTrace.exitMoveSan, 'Nc6');

    const london2Bf4 = parsePgnGame('1. d4 d5 2. Bf4 Nc6 3. e3 Nf6 4. Nf3 e6 *');
    const trace2 = traceGameOpeningBook(
      london2Bf4.steps.map((s) => s.fenAfter),
      london2Bf4.steps.map((s) => s.san),
    );
    assert.equal(trace2.eco, 'D00');
    assert.equal(trace2.bookFlags[3], true); // 2...Nc6 is book
    assert.equal(trace2.bookFlags[6], true); // 4. Nf3 is book
    assert.equal(trace2.exitPly, 8);
    assert.equal(trace2.exitMoveSan, 'e6');

    const pgn = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 b5 5. Bb3 Na5 *';
    const parsed = parsePgnGame(pgn);
    const trace = traceGameOpeningBook(
      parsed.steps.map((s) => s.fenAfter),
      parsed.steps.map((s) => s.san),
    );
    assert.equal(trace.eco, 'C70');
    assert.ok(trace.exitPly > 0);
    assert.ok(trace.exitMoveSan);
  });
});

describe('src/review/math & phase', () => {
  it('computes Chess.com win% logistic curve and protects against horizon effect when playing bestMove', () => {
    assert.equal(scoreToWinWhite(null, 3), 100);
    assert.equal(scoreToWinWhite(null, -1), 0);
    assert.ok(Math.abs(centipawnsToWinWhite(0) - 50) < 1e-6);

    const wl = computeMoveWinLoss({
      winWhiteBefore: 64,
      winWhiteAfter: 56, // 8% depth-horizon drop even though player played bestMove
      mover: 'w',
      playedUci: 'e2e4',
      bestMoveUci: 'e2e4',
    });
    assert.equal(wl.winLoss, 0);
    assert.equal(wl.rawWinDelta, 8);
  });

  it('detects endgame strictly when non-pawn material per side <= 13 or <= 4 non-king pieces', () => {
    // 1 Rook + 1 Minor piece per side = 8 non-pawn points <= 13 -> endgame
    const rookMinorEndgame = '6k1/5ppp/8/8/2B5/8/5PPP/3R2K1 w - - 0 30';
    assert.equal(detectStrictGamePhase(rookMinorEndgame, 40, false), 'endgame');

    // Full board at ply 12 out of book -> opening/middlegame check
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    assert.equal(detectStrictGamePhase(startFen, 1, true), 'opening');
    assert.equal(detectStrictGamePhase(startFen, 25, false), 'middlegame');
  });

  it('computes balanced volatility-weighted and raw player accuracy', () => {
    const accPerfect = computePlayerGameAccuracy(
      [
        { ply: 1, moveAccuracy: 100, isBook: false },
        { ply: 3, moveAccuracy: 98, isBook: false },
      ],
      [50, 52, 51, 53],
    );
    assert.ok(accPerfect !== null && accPerfect >= 98);
    assert.ok(Math.abs(computeMoveAccuracy(0) - 100) < 0.001);

    // Single mate blunder in a 34-move game must not collapse accuracy below 70%
    const fritzStyleMoves = [
      ...Array.from({ length: 33 }, (_, i) => ({
        ply: i * 2 + 2,
        moveAccuracy: 95,
        isBook: false,
      })),
      { ply: 68, moveAccuracy: 0, isBook: false },
    ];
    const winSeries = Array.from({ length: 70 }, (_, i) => (i >= 68 ? 100 : 50));
    const fritzAcc = computePlayerGameAccuracy(fritzStyleMoves, winSeries);
    assert.ok(fritzAcc !== null && fritzAcc >= 70, `Expected >= 70, got ${fritzAcc}`);
  });
});

describe('src/review/classifier & presets', () => {
  it('never promotes forced single legal move (legalMoves === 1) to brilliant or great', () => {
    const oneMoveFen = 'R6k/6pp/5r2/8/8/8/8/6K1 b - - 0 1';
    const c = new Chess(oneMoveFen);
    const legal = c.moves({ verbose: true });
    assert.equal(legal.length, 1);
    c.move(legal[0]);
    const evB = normalizeRawServerPosition(
      { cpWhite: 700, depth: 18, multiPV: 2, bestMove: 'f6f8', secondBestScoreCpWhite: 1200 },
      oneMoveFen,
      0,
      'leapcell',
      'Stockfish 17',
    );
    const evA = normalizeRawServerPosition(
      { cpWhite: 700, depth: 18, bestMove: 'a8f8' },
      c.fen(),
      1,
      'leapcell',
      'Stockfish 17',
    );
    const res = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: 1,
      mover: 'b',
      playedUci: 'f6f8',
      playedSan: 'Rf8',
      fenBefore: oneMoveFen,
      fenAfter: c.fen(),
      piece: 'r',
      evalBefore: evB,
      evalAfter: evA,
      winBefore: evB.winWhite!,
      winAfter: evA.winWhite!,
      winLoss: 0,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(res.forced, true);
    assert.equal(res.classification, 'best');
  });

  it('distinguishes strict vs lenient presets on borderline winLoss (4.0%)', () => {
    const fenB = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
    const fenA = 'rnbqkbnr/ppp2ppp/3p4/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3';
    const evB = normalizeRawServerPosition(
      { cpWhite: 30, depth: 16, bestMove: 'b8c6', pv: ['b8c6'] },
      fenB,
      0,
      'github-actions',
    );
    const evA = normalizeRawServerPosition(
      { cpWhite: 85, depth: 16, bestMove: 'd2d4', pv: ['d2d4'] },
      fenA,
      1,
      'github-actions',
    );
    const strictRes = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: 20,
      mover: 'b',
      playedUci: 'd7d6',
      playedSan: 'd6',
      fenBefore: fenB,
      fenAfter: fenA,
      piece: 'p',
      evalBefore: evB,
      evalAfter: evA,
      winBefore: 47,
      winAfter: 43,
      winLoss: 4.0,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.strict,
    });
    const lenientRes = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: 20,
      mover: 'b',
      playedUci: 'd7d6',
      playedSan: 'd6',
      fenBefore: fenB,
      fenAfter: fenA,
      piece: 'p',
      evalBefore: evB,
      evalAfter: evA,
      winBefore: 47,
      winAfter: 43,
      winLoss: 4.0,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.lenient,
    });
    assert.equal(strictRes.classification, 'inaccuracy');
    assert.equal(lenientRes.classification, 'good');
  });

  it('verifies genuine sacrifice in Opera Game 10. Nxb5', () => {
    const fenBefore = 'r1bk1b1r/p2p1ppp/n1p2n2/1p2p1B1/2B1P3/1QN2N2/PPP2PPP/R3K2R w KQ - 2 10';
    const c = new Chess(fenBefore);
    const mv = c.move('Nxb5');
    const evB = normalizeRawServerPosition(
      { cpWhite: 185, depth: 18, multiPV: 2, bestMove: 'c3b5', pv: ['c3b5', 'c6b5', 'c4b5'] },
      fenBefore,
      0,
      'leapcell',
    );
    const evA = normalizeRawServerPosition(
      { cpWhite: 185, depth: 18, bestMove: 'c6b5', pv: ['c6b5', 'c4b5'] },
      c.fen(),
      1,
      'leapcell',
    );
    const sac = verifyGenuineSacrifice({
      fenBefore,
      fenAfter: c.fen(),
      toSquare: mv.to,
      piece: mv.piece,
      captured: mv.captured,
      evalBefore: evB,
      evalAfter: evA,
      playedUci: 'c3b5',
    });
    assert.equal(sac.isRealSacrifice, true);
    assert.equal(sac.riskedMaterialPoints, 2);
  });
});

describe('src/review/auditor, engineMeta & selfTest', () => {
  it('flags v1.0 legacy payloads without guessing Stockfish version and runs 16 checks', () => {
    const pgn = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const legacyPositions = fens.map((fen) => ({
      fen,
      depth: 12,
      score: { cp: 25, mate: null },
      bestMoveUci: null,
    }));

    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: { depth: 12, positions: legacyPositions },
      defaultProvider: 'github-actions',
      targetDepth: 18,
    });

    assert.equal(report.engineMeta.schemaVersion, '1.0');
    assert.equal(report.engineMeta.engineName, UNDECLARED_ENGINE_LABEL);
    assert.ok(report.engineMeta.legacyWarningAr);
    assert.equal(report.audit.checks.length, 16);
  });

  it('blocks accuracy and blames FAULT_JSON_PARSER when server returns missing/NaN score', () => {
    const pgn = '1. e4 e5 2. Nf3 Nc6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const brokenPositions = fens.map((fen, idx) => ({
      index: idx,
      fen,
      depth: 14,
      ...(idx === 2 ? {} : { cpWhite: 20 }),
    }));

    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: { schemaVersion: '2.0', positions: brokenPositions },
      defaultProvider: 'leapcell',
    });

    assert.equal(report.audit.accuracyBlocked, true);
    assert.equal(report.white.accuracy, null);
    assert.equal(report.black.accuracy, null);
    assert.equal(report.audit.verdict, 'FAULT_JSON_PARSER');
  });

  it('isolates FAULT_PERSPECTIVE_OR_UNITS when cp/eval mismatch drops < 200cp on uncompensated piece loss', () => {
    const pgn = '1. e4 e5 2. Qh5 Nc6 3. Qxe5+ *';
    const parsed = parsePgnGame(pgn);
    // White played 3. Qxe5+? (losing Queen for Pawn = -8 material, opponent Nxe5 is next; wait make it 3. Qxe5?? followed by Nxe5 then White plays non-recapture)
    const pgn2 = '1. e4 e5 2. Qh5 Nc6 3. Qxe5 Nxe5 4. a3 *';
    const parsed2 = parsePgnGame(pgn2);
    const fens = [parsed2.initialFen, ...parsed2.steps.map((s) => s.fenAfter)];
    // Simulate unit-scale bug: after Qxe5 (idx 5) cpWhite changes by only -8 (pawns treated as cp!) and after Nxe5 (idx 6) still -9
    const buggedPositions = fens.map((fen, idx) => ({
      index: idx,
      fen,
      schemaVersion: '2.0',
      cpWhite: idx >= 6 ? -8 : idx === 5 ? -1 : 25,
      depth: 16,
      bestMove: null,
    }));

    const report = runComprehensiveReview({
      game: parsed2,
      rawServerPayload: {
        schemaVersion: '2.0',
        engineMeta: { schemaVersion: '2.0', provider: 'leapcell', engineName: 'Stockfish 17' },
        positions: buggedPositions,
      },
      defaultProvider: 'leapcell',
    });
    void parsed;
    assert.equal(report.audit.checks.find((c) => c.id === 'unit_scale')?.status, 'fail');
    assert.equal(report.audit.verdict, 'FAULT_PERSPECTIVE_OR_UNITS');
  });

  it('exports full Schema 2.2 diagnostic JSON strictly without GitHub tokens or secrets', () => {
    const pgn = '1. e4 e5 2. Nf3 Nc6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '2.2',
        engineMeta: {
          schemaVersion: '2.2',
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          enginePathOrUrl: `https://${['ghp', 'SECRETTOKEN'].join('_')}@api.github.com/repos/a/b`,
          tablebaseLookups: 0,
          rootMoveChecks: 4,
          threatChecks: 2,
        },
        positions: fens.map((fen, index) => ({
          index,
          fen,
          schemaVersion: '2.2',
          cpWhite: 20 + index * 5,
          depth: 16,
          multiPV: 2,
          secondBestScoreCpWhite: 10,
        })),
      },
      defaultProvider: 'github-actions',
    });
    const diag = buildSanitizedDiagnosticExport(report);
    const jsonStr = JSON.stringify(diag);
    assert.equal(diag.schemaVersion, '4.4');
    assert.equal(diag.sourceSchemaVersion, '2.2');
    assert.equal(diag.allMovesCompact?.length, 4);
    assert.equal(diag.classificationCounts.sumMatches, true);
    assert.ok(diag.openingAudit);
    assert.equal(diag.engineMeta.rootMoveChecks, 4);
    assert.equal(jsonStr.includes('ghp_SECRETTOKEN'), false);
    assert.equal(jsonStr.includes('github_pat_'), false);

    const compactOnly = buildSanitizedDiagnosticExport(report, { compactOnly: true });
    assert.equal(compactOnly.schemaVersion, '4.4');
    assert.equal(compactOnly.allMovesCompact, undefined);
  });

  it('prefers primary Stockfish engine identity over local-terminal checkmate position and isolates <3 phase samples', () => {
    // Fool's mate (2 moves per side: checkmate at last ply uses local-terminal chess.js)
    const pgn = '1. f3 e5 2. g4 Qh4# *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const positions = fens.map((fen, index) => {
      if (index === fens.length - 1) {
        return {
          index,
          fen,
          schemaVersion: '2.1',
          cpWhite: -10000,
          mateWhite: 0,
          source: 'local-terminal',
          engineName: 'chess.js (Terminal Rule)',
        };
      }
      return {
        index,
        fen,
        schemaVersion: '2.1',
        cpWhite: index === 0 ? 20 : index === 1 ? -60 : index === 2 ? -65 : -900,
        depth: 14,
        multiPV: 2,
        bestMove: 'e2e4',
        secondBestScoreCpWhite: -20,
        source: 'leapcell',
        engineName: 'Stockfish 17',
      };
    });

    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '2.1',
        engineMeta: {
          schemaVersion: '2.1',
          provider: 'leapcell',
          engineName: 'Stockfish 17',
          engineAuthor: 'the Stockfish developers',
          pass1Depth: 14,
          pass2Depth: 18,
          multiPVPass1: 2,
          multiPVPass2: 3,
        },
        positions,
      },
      defaultProvider: 'leapcell',
    });

    assert.equal(report.engineMeta.engineName, 'Stockfish 17');
    assert.equal(report.engineMeta.provider, 'leapcell');
    assert.equal(report.engineMeta.pass1Depth, 14);
    assert.equal(report.engineMeta.pass2Depth, 18);
    // White and Black have only 2 moves total -> every phase with < 3 moves must be null ('—')
    assert.equal(report.white.openingAccuracy, null);
    assert.equal(report.white.accuracyComparison.opening.insufficientSample, true);
    assert.equal(report.black.middlegameAccuracy, null);
  });

  it('uses single-tree playedMoveScoreCpWhite and suppresses +11->+7.5 winning accuracy inflation', () => {
    const fenB = 'r4rk1/ppp2ppp/8/8/3NP3/2N5/PPP2PPP/R2Q1RK1 w - - 0 15';
    const c = new Chess(fenB);
    const mv = c.move('Na4');
    const evB = normalizeRawServerPosition(
      {
        schemaVersion: '2.1',
        cpWhite: 1100,
        bestScoreCpWhite: 1100,
        secondBestScoreCpWhite: 950,
        playedMoveUci: `${mv.from}${mv.to}`,
        playedMoveScoreCpWhite: 750,
        bestMove: 'd1g4',
        depth: 18,
        multiPV: 3,
      },
      fenB,
      0,
      'leapcell',
      'Stockfish 17',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '2.1', cpWhite: 750, depth: 18, multiPV: 2, bestMove: 'a8d8' },
      c.fen(),
      1,
      'leapcell',
      'Stockfish 17',
    );
    const loss = computeMoveWinAndCpLoss({
      evalBefore: evB,
      evalAfter: evA,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
    });
    assert.equal(loss.usedRootMoveTree, true);
    assert.equal(loss.cpLoss, 250);
    const licAcc = computeLichessMoveAccuracy(loss.winLoss);
    const calAcc = computeCalibratedMoveAccuracy(loss.winLoss, loss.cpLoss);
    assert.ok(calAcc < licAcc - 15);
    assert.ok(calAcc < 70);
  });

  it('(a) classifies direct checkmate (65. Qg8#) as best with cpLoss=0, winLoss=0, mateEvent=found_mate and never miss', () => {
    // Black king on e8, White pawn on e7/f6 or rook, White Queen goes g7->g8#
    const pgn = '[FEN "4k3/8/4K3/8/8/8/6Q1/8 w - - 0 65"]\n65. Qg8# 1-0';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '2.1',
        engineMeta: {
          schemaVersion: '2.1',
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          machine: 'x86_64',
        },
        positions: [
          {
            index: 0,
            fen: fens[0],
            schemaVersion: '2.1',
            mateWhite: 1,
            cpWhite: 9999,
            bestMove: 'g2a8', // different mating move in engine PV to try to provoke false 'miss'
            depth: 18,
            multiPV: 2,
            secondBestScoreCpWhite: 9999,
          },
          {
            index: 1,
            fen: fens[1],
            schemaVersion: '2.1',
            cpWhite: 10000,
            mateWhite: 0,
            source: 'local-terminal',
            engineName: 'chess.js (Terminal Rule)',
          },
        ],
      },
      defaultProvider: 'github-actions',
    });

    const mateMove = report.moves[0];
    assert.equal(mateMove.san, 'Qg8#');
    assert.equal(mateMove.classification, 'best');
    assert.equal(mateMove.cpLoss, 0);
    assert.equal(mateMove.winLoss, 0);
    assert.equal(mateMove.mateEvent, 'found_mate');
    assert.equal(report.engineMeta.architecture, 'x86_64');
  });

  it('(b) clamps mate vs winning cp (9985 vs +1044) so cpLoss=8941 never pollutes ACPL or topWorstMoves and delayed mate avoids miss', () => {
    const pgn = '1. e4 e5 2. Qh5 Nc6 3. Bc4 g6 4. Qf3 Nf6 5. d3 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];

    // Position before 5. d3 (idx 8) has M15 (cpWhite = 9985), played d3 has +1044cp (delayed mate);
    // Position before 3. Bc4 (idx 4) drops 600cp -> 200cp (genuine real winLoss blunder/mistake).
    const positions = fens.map((fen, idx) => {
      if (idx === 8) {
        return {
          index: idx,
          fen,
          schemaVersion: '2.1',
          mateWhite: 15,
          cpWhite: 9985,
          bestScoreCpWhite: 9985,
          playedMoveUci: 'd2d3',
          playedMoveScoreCpWhite: 1044,
          bestMove: 'f3f7',
          secondBestScoreCpWhite: 1044,
          depth: 16,
          multiPV: 2,
          source: 'leapcell',
          engineName: 'Stockfish 17.1',
        };
      }
      if (idx === 9) {
        return {
          index: idx,
          fen,
          schemaVersion: '2.1',
          cpWhite: 1044,
          depth: 16,
          multiPV: 2,
          secondBestScoreCpWhite: 950,
          source: 'leapcell',
          engineName: 'Stockfish 17.1',
        };
      }
      if (idx === 4) {
        return {
          index: idx,
          fen,
          schemaVersion: '2.1',
          cpWhite: 450,
          bestScoreCpWhite: 450,
          playedMoveUci: 'f1c4',
          playedMoveScoreCpWhite: 120,
          bestMove: 'g1f3',
          secondBestScoreCpWhite: 120,
          depth: 16,
          multiPV: 2,
          source: 'leapcell',
          engineName: 'Stockfish 17.1',
        };
      }
      return {
        index: idx,
        fen,
        schemaVersion: '2.1',
        cpWhite: idx === 5 ? 120 : 25,
        depth: 16,
        multiPV: 2,
        secondBestScoreCpWhite: 15,
        source: 'leapcell',
        engineName: 'Stockfish 17.1',
      };
    });

    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '2.1',
        engineMeta: { schemaVersion: '2.1', provider: 'leapcell', engineName: 'Stockfish 17.1' },
        positions,
      },
      defaultProvider: 'leapcell',
    });

    const lostMateMove = report.moves[8]; // 5. d3 dropped M15 -> +1044cp (lost_mate_to_position)
    assert.equal(lostMateMove.cpLoss, 0);
    assert.equal(lostMateMove.mateEvent, 'lost_mate_to_position');
    assert.equal(lostMateMove.classification, 'miss');
    assert.ok((lostMateMove.calibratedMoveAccuracy ?? 100) < 85);
    assert.ok(report.white.acpl !== null && report.white.acpl < 1000);

    const diag = buildSanitizedDiagnosticExport(report);
    for (const w of diag.topWorstMovesWhite) {
      assert.ok((w.cpLoss ?? 0) <= 1000, `Unexpected unclamped cpLoss: ${w.cpLoss}`);
    }
    // Sorted by winLoss descending first, so 3. Bc4 (~29% winLoss) ranks ahead of 5. d3 (~2.1% winLoss)
    assert.equal(diag.topWorstMovesWhite[0].san, 'Bc4');
  });

  it('(b2) separates delayed_mate (M4 -> M10) into inaccuracy rather than miss or best', () => {
    const fenB = '4k3/8/4K3/8/8/8/6Q1/8 w - - 0 60';
    const c = new Chess(fenB);
    const mv = c.move('Qg7');
    const fenA = c.fen();
    const evB = normalizeRawServerPosition(
      {
        schemaVersion: '3.0',
        mateWhite: 4,
        cpWhite: 9996,
        bestScoreCpWhite: 9996,
        playedMoveUci: `${mv.from}${mv.to}`,
        playedMoveMateWhite: 10,
        bestMove: 'g2a8',
        depth: 18,
        multiPV: 2,
      },
      fenB,
      0,
      'github-actions',
    );
    const evA = normalizeRawServerPosition(
      { schemaVersion: '3.0', mateWhite: 10, cpWhite: 9990, depth: 18, bestMove: 'e8d8' },
      fenA,
      1,
      'github-actions',
    );
    const wl = computeMoveWinAndCpLoss({
      evalBefore: evB,
      evalAfter: evA,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
    });
    assert.equal(wl.mateEvent, 'delayed_mate');
    const cls = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: new Chess(fenB).moves().length,
      mover: 'w',
      playedUci: `${mv.from}${mv.to}`,
      playedSan: mv.san,
      fenBefore: fenB,
      fenAfter: fenA,
      piece: mv.piece,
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
    assert.equal(cls.classification, 'inaccuracy');
  });

  it('tightens best (cpLoss <= 5), rejects defended/equal-trade brilliant, standardizes Arabic labels, and grants VALID_TRUSTWORTHY on small horizon_cache', () => {
    assert.equal(CLASSIFICATION_META.brilliant.labelAr, 'مدهشة');
    assert.equal(CLASSIFICATION_META.great.labelAr, 'رائعة');
    assert.equal(CLASSIFICATION_META.miss.symbol, 'X');

    // Defended rook move (17. Rfc1 where a1 defends c1 against c8): NOT a sacrifice
    const rfc1Fen = '2r3k1/5ppp/8/8/8/8/5PPP/R4RK1 w - - 0 17';
    const cRfc1 = new Chess(rfc1Fen);
    const mvRfc1 = cRfc1.move('Rfc1');
    const sacRfc1 = verifyGenuineSacrifice({
      fenBefore: rfc1Fen,
      fenAfter: cRfc1.fen(),
      toSquare: mvRfc1.to,
      piece: mvRfc1.piece,
      captured: mvRfc1.captured,
      evalBefore: normalizeRawServerPosition({ cpWhite: 20, depth: 18, bestMove: 'f1c1' }, rfc1Fen, 0, 'leapcell'),
      evalAfter: normalizeRawServerPosition({ cpWhite: 20, depth: 18, bestMove: 'c8c1', pv: ['c8c1', 'a1c1'] }, cRfc1.fen(), 1, 'leapcell'),
      playedUci: 'f1c1',
    });
    assert.equal(sacRfc1.isRealSacrifice, false);

    // Equal rook-for-bishop+knight recovery (19. Rxc4 bxc4 20. Qxa6): NOT a sacrifice
    const rxc4Fen = '6k1/5ppp/n7/1p6/2b5/Q7/5PPP/2R3K1 w - - 0 19';
    const cRxc4 = new Chess(rxc4Fen);
    const mvRxc4 = cRxc4.move('Rxc4');
    const sacRxc4 = verifyGenuineSacrifice({
      fenBefore: rxc4Fen,
      fenAfter: cRxc4.fen(),
      toSquare: mvRxc4.to,
      piece: mvRxc4.piece,
      captured: mvRxc4.captured,
      evalBefore: normalizeRawServerPosition({ cpWhite: 120, depth: 18, bestMove: 'c1c4' }, rxc4Fen, 0, 'leapcell'),
      evalAfter: normalizeRawServerPosition({ cpWhite: 120, depth: 18, bestMove: 'b5c4', pv: ['b5c4', 'a3a6'] }, cRxc4.fen(), 1, 'leapcell'),
      playedUci: 'c1c4',
    });
    assert.equal(sacRxc4.isRealSacrifice, false);

    // Small winLoss (0.2%) with cpLoss=20 (>5) must drop from 'best' to 'excellent'
    const fenB = '4k3/8/4K3/8/8/8/4P3/8 w - - 0 40';
    const fenA = '4k3/8/4K3/8/4P3/8/8/8 b - - 0 40';
    const clsBestDrop = classifyMoveDeterministically({
      isBook: false,
      legalMovesCount: 10,
      mover: 'w',
      playedUci: 'e2e4',
      playedSan: 'e4',
      fenBefore: fenB,
      fenAfter: fenA,
      piece: 'p',
      evalBefore: normalizeRawServerPosition({ cpWhite: 820, depth: 18, bestMove: 'e6d6', pv: ['e6d6'] }, fenB, 0, 'leapcell'),
      evalAfter: normalizeRawServerPosition({ cpWhite: 800, depth: 18, bestMove: 'e8d8', pv: ['e8d8'] }, fenA, 1, 'leapcell'),
      winBefore: 95.3,
      winAfter: 95.1,
      winLoss: 0.2,
      cpLoss: 20,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(clsBestDrop.classification, 'excellent');

    // Schema 2.2 with 1 out-of-book horizon-protected move + 100% depth>=14 => VALID_TRUSTWORTHY ('سليم مع حماية أفق') + criticalMoments numeric summary
    const pgnShort = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 b5 5. Bb3 h6 *';
    const parsedShort = parsePgnGame(pgnShort);
    const fensShort = [parsedShort.initialFen, ...parsedShort.steps.map((s) => s.fenAfter)];
    const shortPositions = fensShort.map((fen, idx) => {
      const legalFirst = new Chess(fen).moves({ verbose: true })[0];
      const legalUci = legalFirst ? `${legalFirst.from}${legalFirst.to}${legalFirst.promotion ?? ''}` : null;
      return {
        index: idx,
        fen,
        schemaVersion: '2.2',
        cpWhite: 25 + idx * 5,
        depth: 16,
        multiPV: 2,
        bestMove:
          idx === 8 || idx === 9
            ? parsedShort.steps[idx]?.uci ?? legalUci
            : legalUci,
        secondBestScoreCpWhite: 10,
        ...(idx === 7
          ? {
              playedMoveUci: parsedShort.steps[7].uci,
              playedMoveScoreCpWhite: 220,
              playedMoveEvalMethod: 'root_moves',
            }
          : {}),
        source: 'github-actions',
        engineName: 'Stockfish 17.1',
      };
    });
    shortPositions[7].cpWhite = 35;
    shortPositions[8].cpWhite = 220;
    shortPositions[9].cpWhite = 80;
    const shortReport = runComprehensiveReview({
      game: parsedShort,
      rawServerPayload: {
        schemaVersion: '2.2',
        engineMeta: { schemaVersion: '2.2', provider: 'github-actions', engineName: 'Stockfish 17.1', architecture: 'x86_64' },
        positions: shortPositions,
      },
      defaultProvider: 'github-actions',
    });
    assert.equal(shortReport.audit.horizonProtectedCount, 1);
    assert.equal(shortReport.audit.verdict, 'VALID_TRUSTWORTHY');
    assert.equal(shortReport.audit.verdictLabelAr, 'سليم مع حماية أفق');
    assert.equal(shortReport.audit.verdictBadgeColor, 'emerald');
    const shortDiag = buildSanitizedDiagnosticExport(shortReport);
    assert.ok(shortDiag.criticalMoments.length > 0);
    assert.ok(typeof shortDiag.criticalMoments[0].reasonShort === 'string');
    assert.equal(typeof shortDiag.criticalMoments[0].materialSwing, 'number');
  });

  it('supports Schema 2.2 fields, 3 accuracy formulas, estimated rating, improvement points, and Checks #15 & #16', () => {
    // 1. Check accuracy ordering: calibrated <= balanced <= lichess when losing cp in winning position
    const cal = computeCalibratedMoveAccuracy(1.0, 220, 700);
    const bal = computeBalancedMoveAccuracy(1.0, 220);
    const lic = computeLichessMoveAccuracy(1.0);
    assert.ok(cal < bal && bal < lic, `Expected cal(${cal}) < bal(${bal}) < lic(${lic})`);

    // 2. Estimated rating check
    const rHigh = computeEstimatedPerformanceRating({
      overallAccuracy: 94,
      openingAccuracy: 96,
      middlegameAccuracy: 93,
      endgameAccuracy: 92,
      acpl: 15,
      evaluatedMovesCount: 20,
      accuracyBlocked: false,
    });
    const rLow = computeEstimatedPerformanceRating({
      overallAccuracy: 60,
      openingAccuracy: 65,
      middlegameAccuracy: 55,
      endgameAccuracy: null,
      acpl: 95,
      evaluatedMovesCount: 20,
      accuracyBlocked: false,
    });
    assert.ok(rHigh !== null && rLow !== null && rHigh > rLow && rHigh >= 2200);

    // 3. Schema 2.2 normalizer & tablebase + threat + materialTrace parsing + Check #15/#16 + improvementPoints
    const pgn = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 b5 5. Bb3 Nf6 6. Nc3 d6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const positions = fens.map((fen, idx) => ({
      index: idx,
      fen,
      schemaVersion: '2.2',
      cpWhite: idx === 11 ? 30 : idx === 12 ? 250 : 25,
      cpWhiteClamped: idx === 11 ? 30 : idx === 12 ? 250 : 25,
      bestScoreCpWhite: idx === 11 ? 30 : 25,
      secondBestScoreCpWhite: 60,
      playedMoveUci: idx < parsed.steps.length ? parsed.steps[idx].uci : null,
      playedMoveScoreCpWhite: idx === 11 ? 250 : 25,
      playedMoveEvalMethod: idx === 11 ? 'root_moves' : 'multipv1',
      bestMove: idx < parsed.steps.length ? (idx === 11 ? 'f8e7' : parsed.steps[idx].uci) : 'a2a3',
      threatMoveUci: idx === 11 ? 'd1d6' : null,
      threatRefutationPv: idx === 11 ? ['d1d6', 'f8e7'] : [],
      threatCpWhite: idx === 11 ? 250 : null,
      materialTrace: idx === 11 ? { immediateDelta: 0, netAfterReply: -2, isRealSacrificeCandidate: false } : null,
      depth: 18,
      multiPV: 2,
      source: 'leapcell',
      engineName: 'Stockfish 17.1',
    }));
    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '2.2',
        engineMeta: {
          schemaVersion: '2.2',
          provider: 'leapcell',
          engineName: 'Stockfish 17.1',
          tablebaseLookups: 0,
          rootMoveChecks: 1,
          threatChecks: 1,
        },
        positions,
      },
      defaultProvider: 'leapcell',
      accuracyPreferences: { excludeBookFromAccuracy: true, accuracyFormula: 'balanced' },
    });

    assert.equal(report.audit.checks.length, 16);
    assert.equal(report.audit.checks[14].id, 'single_tree_match');
    assert.equal(report.audit.checks[15].id, 'mate_clamp_tablebase');
    assert.equal(report.audit.checks[15].status, 'pass');
    assert.ok(report.improvementPoints.topTrainableMoves.length >= 1);
    assert.equal(report.moves[11].coachCard.line1Ar.length > 10, true);
    assert.equal(report.moves[11].coachCard.line2Ar.length > 10, true);
    assert.equal(report.moves[11].coachCard.line3Ar.length > 10, true);
  });

  it('passes all 24 synchronous and 26 full browser-local Calibration Self-Test cases', async () => {
    const syncSuite = runCalibrationSelfTest();
    assert.equal(syncSuite.totalCount, 24);
    assert.equal(syncSuite.passedCount, 24, JSON.stringify(syncSuite.cases, null, 2));
    assert.equal(syncSuite.allPassed, true);

    const fullSuite = await runFullCalibrationSelfTest();
    assert.equal(fullSuite.totalCount, 26);
    assert.equal(fullSuite.passedCount, 26, JSON.stringify(fullSuite.cases, null, 2));
    assert.equal(fullSuite.allPassed, true);
  });
});

function nodeGitBlobSha1(content: string): string {
  const body = Buffer.from(content, 'utf8');
  const header = Buffer.from(`blob ${body.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([header, body])).digest('hex');
}

function encodeBase64Utf8ForTest(content: string): string {
  return Buffer.from(content, 'utf8').toString('base64');
}

const TEST_GH_SETTINGS: HybridSettings = {
  leapcellUrl: '',
  githubOwner: 'omarshomann-blip',
  githubRepo: 'anlayzer',
  githubBranch: 'main',
  githubWorkflow: 'analyze-chess.yml',
  githubToken: ['ghp', 'TESTTOKENSHOULDNEVERLEAK123456'].join('_'),
  chessComUsername: '',
};

describe('src/review/githubSync & backendBundle (v4.4 — 7 files)', () => {
  it('enforces single verified source: all 7 on-disk backend files match backendBundle byte-for-byte', () => {
    const diskConfig = fs.readFileSync(path.resolve(process.cwd(), REVIEW_CONFIG_TARGET_PATH), 'utf8');
    const diskPy = fs.readFileSync(path.resolve(process.cwd(), PYTHON_TARGET_PATH), 'utf8');
    const diskGoldenPy = fs.readFileSync(path.resolve(process.cwd(), GOLDEN_TEST_TARGET_PATH), 'utf8');
    const diskBenchPy = fs.readFileSync(path.resolve(process.cwd(), BENCHMARK_RUNNER_TARGET_PATH), 'utf8');
    const diskYml = fs.readFileSync(path.resolve(process.cwd(), WORKFLOW_TARGET_PATH), 'utf8');
    const diskGoldenYml = fs.readFileSync(path.resolve(process.cwd(), GOLDEN_WORKFLOW_TARGET_PATH), 'utf8');
    const diskBenchYml = fs.readFileSync(path.resolve(process.cwd(), BENCHMARK_WORKFLOW_TARGET_PATH), 'utf8');

    assert.equal(diskConfig, REVIEW_CONFIG_JSON);
    assert.equal(diskPy, ANALYZE_PGN_PY);
    assert.equal(diskGoldenPy, GOLDEN_TEST_PY);
    assert.equal(diskBenchPy, BENCHMARK_RUNNER_PY);
    assert.equal(diskYml, ANALYZE_CHESS_YML);
    assert.equal(diskGoldenYml, GOLDEN_TEST_YML);
    assert.equal(diskBenchYml, BENCHMARK_SUITE_YML);

    assert.equal(SCRIPT_REV, 421);
    assert.equal(TARGET_SCHEMA_VERSION, '4.4');
    assert.equal(extractPythonSchemaVersion(diskPy), TARGET_SCHEMA_VERSION);
    assert.equal(extractPythonScriptRev(diskPy), SCRIPT_REV);
    assert.equal(extractPythonScriptRev(diskBenchPy), SCRIPT_REV);
    assert.equal(diskBenchPy.includes('--mode'), false);
    assert.equal(diskBenchYml.includes('suite_mode'), true);
    assert.equal(diskBenchYml.includes('test_telegram'), true);
    assert.equal(diskBenchYml.includes('anchor83.sha256'), true);
    assert.equal(diskPy.includes('--job-id'), false);
    assert.equal(diskPy.includes('INPUT_PGN'), false);
    assert.equal(diskBenchPy.includes('argparse'), false);
    assert.equal(diskBenchPy.includes('--job-id'), false);
    assert.equal(diskBenchPy.includes('INPUT_PGN'), false);
    const parsedCfg = JSON.parse(diskConfig) as { schemaVersion: string; scriptRev: number };
    assert.equal(parsedCfg.schemaVersion, TARGET_SCHEMA_VERSION);
    assert.equal(parsedCfg.scriptRev, SCRIPT_REV);
  });

  it('computes exact Git Blob SHA-1 via Web Crypto matching git hash-object across ASCII, Arabic UTF-8, and analyze_pgn.py', async () => {
    const helloSha = await computeGitBlobSha1('hello world\n');
    assert.equal(helloSha, '3b18e512dba79e4c8300dd08aeb37f8e728b8dad');

    const arabicSample = 'مراجعة شطرنج دقيقة بدون تزييف 4.0';
    assert.equal(await computeGitBlobSha1(arabicSample), nodeGitBlobSha1(arabicSample));
    assert.equal(await computeGitBlobSha1(ANALYZE_PGN_PY), nodeGitBlobSha1(ANALYZE_PGN_PY));
    assert.equal(await computeGitBlobSha1(BENCHMARK_RUNNER_PY), nodeGitBlobSha1(BENCHMARK_RUNNER_PY));
    assert.equal(await computeGitBlobSha1(ANALYZE_CHESS_YML), nodeGitBlobSha1(ANALYZE_CHESS_YML));
    assert.equal(await computeGitBlobSha1(BENCHMARK_SUITE_YML), nodeGitBlobSha1(BENCHMARK_SUITE_YML));
    assert.equal(await computeGitBlobSha1(REVIEW_CONFIG_JSON), nodeGitBlobSha1(REVIEW_CONFIG_JSON));
  });

  it('validates canonical 7-file bundle in Pre-Push Security Gate and blocks truncated, invalid JSON, legacy CLI, or lower SCRIPT_REV payloads', () => {
    const valid = validateBackendBundleForPush(
      ANALYZE_PGN_PY,
      ANALYZE_CHESS_YML,
      REVIEW_CONFIG_JSON,
      GOLDEN_TEST_PY,
      GOLDEN_TEST_YML,
      BENCHMARK_RUNNER_PY,
      BENCHMARK_SUITE_YML,
    );
    assert.equal(valid.ok, true);
    assert.equal(valid.schemaVersion, TARGET_SCHEMA_VERSION);
    assert.equal(valid.scriptRev, SCRIPT_REV);

    assert.equal(validateBackendBundleForPush('print("short")', ANALYZE_CHESS_YML).ok, false);
    assert.equal(validateBackendBundleForPush(ANALYZE_PGN_PY, ANALYZE_CHESS_YML, '{invalid').ok, false);
    assert.equal(
      validateBackendBundleForPush(
        ANALYZE_PGN_PY.replace('os.environ.get("JOB_ID"', 'parser.add_argument("--job-id"'),
        ANALYZE_CHESS_YML,
      ).ok,
      false,
    );
    assert.equal(
      validateBackendBundleForPush(
        ANALYZE_PGN_PY.replace(`SCRIPT_REV = ${SCRIPT_REV}`, `SCRIPT_REV = ${SCRIPT_REV - 1}`),
        ANALYZE_CHESS_YML,
      ).ok,
      false,
    );
    assert.equal(validateBackendBundleForPush(ANALYZE_PGN_PY, 'on: push').ok, false);
    assert.equal(compareSchemaVersions('4.10', TARGET_SCHEMA_VERSION) > 0, true);
    assert.equal(compareSchemaVersions('3.0', TARGET_SCHEMA_VERSION) < 0, true);
  });

  it('permanently disables legacy v4.4/rev 417 external sync paths (zero GET/PUT calls, zero legacy commit messages)', async () => {
    let fetchCalled = false;
    const forbidFetch: typeof fetch = async () => {
      fetchCalled = true;
      return new Response('Should never be called', { status: 500 });
    };

    const startupRes = await maybeAutoSyncOnStartup(TEST_GH_SETTINGS, { fetchImpl: forbidFetch });
    assert.equal(startupRes, null);

    const syncRes = await syncGitHubBackendFiles(TEST_GH_SETTINGS, { fetchImpl: forbidFetch });
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.status, 'stopped');
    assert.equal(syncRes.files.length, 0);

    const forceRes = await forceResyncGitHubBackend(TEST_GH_SETTINGS, { fetchImpl: forbidFetch });
    assert.equal(forceRes.ok, false);
    assert.equal(forceRes.status, 'stopped');

    const preDispatchRes = await ensureGitHubBackendSyncedBeforeDispatch(TEST_GH_SETTINGS, {
      fetchImpl: forbidFetch,
    });
    assert.equal(preDispatchRes.ok, true);
    assert.equal(preDispatchRes.workflowUpdated, false);
    assert.equal(preDispatchRes.files.length, 0);
    assert.equal(fetchCalled, false);

    // Ensure no legacy Auto-sync / schema v4.4 / rev 417 strings remain in commit messages
    const ghSyncSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/review/githubSync.ts'), 'utf8');
    const commitLines = ghSyncSrc
      .split('\n')
      .filter((line) => line.includes('commitMessage:') || line.includes('message: `'));
    for (const line of commitLines) {
      assert.equal(line.includes('Auto-sync'), false, `Legacy Auto-sync in commit message: ${line}`);
      assert.equal(line.includes('schema v'), false, `Legacy schema v in commit message: ${line}`);
      assert.equal(line.includes('rev 417'), false, `Legacy rev 417 in commit message: ${line}`);
      assert.equal(line.includes('BACKEND_BUNDLE_REV'), false, `Legacy BACKEND_BUNDLE_REV in commit message: ${line}`);
    }
  });

  it('dispatches GitHub Actions jobs without running legacy pre-dispatch file sync', async () => {
    let dispatched = false;
    let touchedLegacyFile = false;
    const dispatchOnlyFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/contents/')) {
        touchedLegacyFile = true;
        return new Response('Should never sync legacy files', { status: 500 });
      }
      if (url.includes('/dispatches')) {
        dispatched = true;
        return new Response(null, { status: 204 });
      }
      return new Response('Not found', { status: 404 });
    };

    const job = await dispatchGitHubActionsJob(
      TEST_GH_SETTINGS,
      '1. e4 e5 *',
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      { White: 'White', Black: 'Black', Result: '*' },
      17,
      { fetchImpl: dispatchOnlyFetch, workflowWaitMs: 0 },
    );
    assert.equal(dispatched, true);
    assert.equal(touchedLegacyFile, false);
    assert.ok(job.jobId.startsWith('job_'));
  });

  it('bounds evalDiffCp strictly within [0, 2000] across mate and extreme non-mate swings (D-50F0E3F8)', () => {
    // ply 41 scenario: +250 best vs mate-in-3 against (-9997) -> bounded 1250, NOT 10247 / 9735
    assert.equal(computeBoundedEvalDiffCp(250, -9997, 'w'), 1250);
    // Mate-for M3 (+9997) vs mate-against M2 (-9998) -> bounded 2000, NOT 19995
    assert.equal(computeBoundedEvalDiffCp(9997, -9998, 'w'), 2000);
    // Extreme non-mate +3500 vs -3500 -> bounded 2000, NOT 7000
    assert.equal(computeBoundedEvalDiffCp(3500, -3500, 'w'), 2000);
    // Black mover symmetry: -250 best vs +9997 (mate against Black) -> 1250
    assert.equal(computeBoundedEvalDiffCp(-250, 9997, 'b'), 1250);
    // Non-finite & null guards
    assert.equal(computeBoundedEvalDiffCp(null, -9997, 'w'), 0);
    assert.equal(computeBoundedEvalDiffCp(Number.NaN, 100, 'w'), 0);

    const fenBefore = '4k1n1/1b2pp2/p2p2p1/qp6/4PN1P/2rQ1P2/nKP5/3R1BNR w - - 2 21';
    const fenAfter = '4k1n1/1b2pp2/p2p2p1/qp6/3QPN1P/2r2P2/nKP5/3R1BNR b - - 3 21';

    const mateAgainst = computeMoveWinAndCpLoss({
      evalBefore: normalizeRawServerPosition(
        {
          fen: fenBefore,
          cpWhite: 250,
          mateWhite: null,
          depth: 18,
          bestMove: 'd3e2',
          bestScoreCpWhite: 250,
          playedMoveUci: 'd3d4',
          playedMoveScoreCpWhite: -9997,
          playedMoveMateWhite: -3,
        },
        fenBefore,
        40,
        'github-actions',
      ),
      evalAfter: normalizeRawServerPosition(
        {
          fen: fenAfter,
          cpWhite: null,
          mateWhite: -3,
          depth: 18,
        },
        fenAfter,
        41,
        'github-actions',
      ),
      mover: 'w',
      playedUci: 'd3d4',
      playedSan: 'Qd4',
    });
    assert.equal(mateAgainst.cpLoss, 1000);
    assert.ok(mateAgainst.winLoss > 50, `Expected winLoss > 50, got ${mateAgainst.winLoss}`);
    assert.equal(mateAgainst.mateEvent, 'allowed_mate');

    const mateSwing = computeMoveWinAndCpLoss({
      evalBefore: normalizeRawServerPosition(
        {
          fen: fenBefore,
          cpWhite: null,
          mateWhite: 3,
          depth: 18,
          bestMove: 'd3e2',
          bestScoreCpWhite: 9997,
          playedMoveUci: 'd3d4',
          playedMoveScoreCpWhite: -9998,
          playedMoveMateWhite: -2,
        },
        fenBefore,
        40,
        'github-actions',
      ),
      evalAfter: normalizeRawServerPosition(
        {
          fen: fenAfter,
          cpWhite: null,
          mateWhite: -2,
          depth: 18,
        },
        fenAfter,
        41,
        'github-actions',
      ),
      mover: 'w',
      playedUci: 'd3d4',
      playedSan: 'Qd4',
    });
    assert.equal(mateSwing.cpLoss, 1000);
    assert.equal(mateSwing.winLoss, 100);
  });
});

describe('Schema 3.0 accuracy default, Elo rating cap, Lichess TSV, and tactical provenance', () => {
  it('defaults to lichess accuracy formula and extracts PGN WhiteElo / BlackElo with <=2350 unrated cap', () => {
    assert.equal(DEFAULT_ACCURACY_PREFERENCES.accuracyFormula, 'lichess');

    const pgnWithElo = '[White "PlayerW"]\n[Black "PlayerB"]\n[WhiteElo "1820"]\n[BlackElo "1790"]\n\n1. e4 e5 *';
    const parsedWithElo = parsePgnGame(pgnWithElo);
    assert.equal(parsedWithElo.headers.WhiteElo, 1820);
    assert.equal(parsedWithElo.headers.BlackElo, 1790);

    const noEloHigh = computeEstimatedPerformanceRating({
      overallAccuracy: 98,
      openingAccuracy: 98,
      middlegameAccuracy: 98,
      endgameAccuracy: 98,
      acpl: 4,
      evaluatedMovesCount: 25,
      accuracyBlocked: false,
      opponentElo: null,
    });
    assert.ok(noEloHigh !== null && noEloHigh <= 2350);

    const lowOppElo = computeEstimatedPerformanceRating({
      overallAccuracy: 92,
      openingAccuracy: 94,
      middlegameAccuracy: 91,
      endgameAccuracy: 90,
      acpl: 15,
      evaluatedMovesCount: 25,
      accuracyBlocked: false,
      opponentElo: 1200,
    });
    assert.ok(lowOppElo !== null && lowOppElo < 1750);
  });

  it('prioritizes Schema 3.0 backend moveTactics & refutationTactics and merges Lichess opening provenance', () => {
    const tsv = parseLichessOpeningsTsvLine('C65\tRuy Lopez: Berlin Defense\t1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6');
    assert.ok(tsv);
    assert.equal(tsv.eco, 'C65');

    const pgn = '1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 4. d3 a6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const positions = fens.map((fen, idx) => ({
      index: idx,
      fen,
      schemaVersion: '3.0',
      isBook: idx >= 1 && idx <= 6,
      cpWhite: idx === 7 ? 30 : idx === 8 ? 220 : 25,
      bestScoreCpWhite: 30,
      secondBestScoreCpWhite: 10,
      bestMove: idx < parsed.steps.length ? parsed.steps[idx].uci : 'b5a4',
      playedMoveUci: idx < parsed.steps.length ? parsed.steps[idx].uci : null,
      playedMoveScoreCpWhite: idx === 6 ? 220 : 30,
      playedMoveEvalMethod: idx === 6 ? 'root_moves' : 'best_move',
      moveTactics: idx === 6 ? ['fork'] : [],
      refutationTactics: idx === 6 ? ['hangingPiece'] : [],
      endgameType: idx === 8 ? 'K+P' : null,
      depth: 18,
      multiPV: 2,
      source: 'github-actions',
      engineName: 'Stockfish 17.1',
    }));

    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '3.0',
        engineMeta: { schemaVersion: '3.0', provider: 'github-actions', engineName: 'Stockfish 17.1' },
        opening: {
          eco: 'C65',
          nameEn: 'Ruy Lopez: Berlin Defense',
          exitPly: 7,
          exitMoveSan: 'd3',
          source: 'lichess-chess-openings',
          matchedPlies: 6,
          loadedEntriesCount: 3640,
        },
        positions,
      },
      defaultProvider: 'github-actions',
    });

    assert.equal(report.opening.source, 'lichess-chess-openings');
    assert.equal(report.opening.loadedEntriesCount, 3640);
    assert.equal(report.opening.exitPly, 7);
    assert.equal(report.moves[6].tacticTags.some((t) => t.id === 'fork' && t.origin === 'move'), true);
    assert.equal(report.moves[6].tacticTags.some((t) => t.id === 'hangingPiece' && t.origin === 'refutation'), true);
    assert.equal(report.tacticsSummary?.moveTacticsCount, 1);
    assert.equal(report.tacticsSummary?.refutationTacticsCount, 1);
    assert.ok(report.improvementPointsByPlayer.white);
    assert.ok(report.improvementPointsByPlayer.black);
  });

  it('hydrates a ready Schema 4.1 server report directly with 20 checks, proMetrics, strictComparisonCounts, and exports single-move JSON', () => {
    const parsed = parsePgnGame('1. e4 e5 *');
    const checks20 = Array.from({ length: 20 }, (_, i) => ({
      id: (
        i === 16
          ? 'confidence_ratio'
          : i === 17
            ? 'mate_threat_polarity'
            : i === 18
              ? 'accuracy_ordering'
              : i === 19
                ? 'tactical_tag_hygiene'
                : 'schema_nan'
      ) as never,
      number: i + 1,
      titleAr: `فحص ${i + 1}`,
      status: 'pass' as const,
      metricSummary: 'OK',
      reasonAr: 'سليم',
      affectedPlies: [],
    }));
    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '4.1',
        scriptRev: 401,
        engineMeta: {
          schemaVersion: '4.1',
          scriptRev: 401,
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          pass1AvgDepth: 18.2,
          pass2AvgDepth: 22.1,
          backwardPass: true,
          timeLimitedCount: 1,
          confidenceBreakdown: { high: 1, medium: 1, volatile: 0 },
        },
        positions: [
          { index: 0, fen: parsed.initialFen, schemaVersion: '4.1', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
          { index: 1, fen: parsed.steps[0].fenAfter, schemaVersion: '4.1', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
          { index: 2, fen: parsed.steps[1].fenAfter, schemaVersion: '4.1', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
        ],
        report: {
          schemaVersion: '4.1',
          scriptRev: 401,
          white: {
            name: 'White',
            color: 'w',
            accuracy: 93.4,
            balancedAccuracy: 92.0,
            lichessAccuracy: 93.4,
            estimatedRating: 2210,
            estimatedRatingNoteAr: 'تقدير تقريبي',
            acpl: 9.1,
            openingAccuracy: null,
            middlegameAccuracy: null,
            endgameAccuracy: null,
            openingMoves: 0,
            middlegameMoves: 0,
            endgameMoves: 0,
            counts: { book: 0, brilliant: 0, great: 1, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            forcedCount: 0,
            avgWinLoss: 0.2,
            accuracyComparison: {
              calibratedAccuracy: 91.2, balancedAccuracy: 92.3, lichessAccuracy: 93.4, acpl: 9.1,
              rawMean: 94.0, weightedMean: 92.8, harmonicMean: 94.0, calibratedWithBook: 91.2,
              calibratedExcludingBook: 91.2, lichessWithBook: 93.4, lichessExcludingBook: 93.4,
              evaluatedMovesCount: 1, bookMovesCount: 0, forcedMovesCount: 0,
              opening: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              middlegame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              endgame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
            },
          },
          black: {
            name: 'Black',
            color: 'b',
            accuracy: 85.2,
            balancedAccuracy: 84.0,
            lichessAccuracy: 85.2,
            estimatedRating: 1990,
            estimatedRatingNoteAr: 'تقدير تقريبي',
            acpl: 18.5,
            openingAccuracy: null,
            middlegameAccuracy: null,
            endgameAccuracy: null,
            openingMoves: 0,
            middlegameMoves: 0,
            endgameMoves: 0,
            counts: { book: 0, brilliant: 0, great: 0, best: 0, excellent: 1, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            forcedCount: 0,
            avgWinLoss: 1.5,
            accuracyComparison: {
              calibratedAccuracy: 82.8, balancedAccuracy: 84.0, lichessAccuracy: 85.2, acpl: 18.5,
              rawMean: 85.8, weightedMean: 84.6, harmonicMean: 85.8, calibratedWithBook: 82.8,
              calibratedExcludingBook: 82.8, lichessWithBook: 85.2, lichessExcludingBook: 85.2,
              evaluatedMovesCount: 1, bookMovesCount: 0, forcedMovesCount: 0,
              opening: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              middlegame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
              endgame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true },
            },
          },
          proMetrics: {
            white: {
              criticalAccuracy: { accuracy: 95.0, weightedMean: 94.0, harmonicMean: 96.0, moveCount: 2, insufficientSample: false },
              conversionEfficiency: { moveCount: 1, avgCpLossClamped: 8, dropsBelow300: 0, delayedMateCount: 0, lostMateCount: 0, conversionRate: 100, insufficientSample: false },
              punishRate: { opportunities: 1, punishedCount: 1, rate: 100, insufficientSample: false },
              defensiveResilience: { moveCount: 0, avgWinLoss: null, top2Rate: null, insufficientSample: true },
              practicalErrorCost: { total: 0, average: 0, topMistakes: [] },
            },
            black: {
              criticalAccuracy: { accuracy: 78.0, weightedMean: 76.0, harmonicMean: 80.0, moveCount: 2, insufficientSample: false },
              conversionEfficiency: { moveCount: 0, avgCpLossClamped: null, dropsBelow300: 0, delayedMateCount: 0, lostMateCount: 0, conversionRate: null, insufficientSample: true },
              punishRate: { opportunities: 0, punishedCount: 0, rate: null, insufficientSample: true },
              defensiveResilience: { moveCount: 1, avgWinLoss: 2.1, top2Rate: 100, insufficientSample: false },
              practicalErrorCost: { total: 12.5, average: 12.5, topMistakes: [] },
            },
          },
          strictComparisonCounts: {
            white: { inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 },
            black: { inaccuracy: 1, mistake: 0, miss: 0, blunder: 0 },
            blunderThresholdPct: 15,
          },
          audit: {
            verdict: 'VALID_TRUSTWORTHY',
            verdictLabelAr: 'مراجعة سليمة',
            verdictBadgeColor: 'emerald',
            checks: checks20,
            passCount: 20,
            warnCount: 0,
            failCount: 0,
            flaggedPositionIndices: [],
            accuracyBlocked: false,
            accuracyBlockedReasonAr: null,
            horizonProtectedCount: 0,
          },
          allInaccuraciesAndWorseWhite: [],
          allInaccuraciesAndWorseBlack: [],
          moves: [
            {
              ply: 1, moveNumber: 1, color: 'w', san: 'e4', uci: 'e2e4', from: 'e2', to: 'e4', piece: 'p', flags: 'b',
              fenBefore: parsed.initialFen, fenAfter: parsed.steps[0].fenAfter, phase: 'opening', legalMovesCount: 20, forced: false, isBook: false,
              classification: 'great', classificationReasonAr: 'من الخادم',
              winBefore: 52, winAfter: 52, winLoss: 0, cpLoss: 0, moveAccuracy: 100,
              confidence: 'high', engineChoiceRank: 1, sharpness: 37, goodAlternativesCount: 3, evalDriftCp: 6,
              practicalErrorCost: 4.5,
              explanationLines: ['سطر 1 من الخادم', 'سطر 2 من الخادم', 'سطر 3 من الخادم'],
            },
          ],
          coachingBySide: {
            white: { weakestPhase: null, weakestPhaseLabelAr: null, weakestPhaseAccuracy: null, mostFrequentErrorClass: null, mostFrequentErrorLabelAr: null, mostFrequentErrorCount: 0, topTrainableMoves: [] },
            black: { weakestPhase: null, weakestPhaseLabelAr: null, weakestPhaseAccuracy: null, mostFrequentErrorClass: null, mostFrequentErrorLabelAr: null, mostFrequentErrorCount: 0, topTrainableMoves: [] },
            all: { weakestPhase: null, weakestPhaseLabelAr: null, weakestPhaseAccuracy: null, mostFrequentErrorClass: null, mostFrequentErrorLabelAr: null, mostFrequentErrorCount: 0, topTrainableMoves: [] },
          },
        },
      },
      defaultProvider: 'github-actions',
    });

    assert.equal(report.isServerReportV4, true);
    assert.equal(report.schemaVersion, '4.1');
    assert.equal(report.white.accuracy, 93.4);
    assert.equal(report.black.accuracy, 85.2);
    assert.equal(report.audit.checks.length, 20);
    assert.equal(report.proMetrics?.white.criticalAccuracy.accuracy, 95.0);
    assert.equal(report.strictComparisonCounts?.blunderThresholdPct, 15);
    assert.equal(report.moves[0].practicalErrorCost, 4.5);
    assert.equal(report.moves[0].classification, 'great');
    assert.equal(report.moves[0].confidence, 'high');
    assert.equal(report.moves[0].engineChoiceRank, 1);
    assert.equal(report.moves[0].sharpness, 37);
    assert.equal(report.moves[0].goodAlternativesCount, 3);
    assert.deepEqual(report.moves[0].explanationLines, ['سطر 1 من الخادم', 'سطر 2 من الخادم', 'سطر 3 من الخادم']);

    const compact = buildSanitizedDiagnosticExport(report, { compactOnly: true });
    assert.equal(compact.schemaVersion, '4.4');
    assert.equal(compact.sourceSchemaVersion, '4.1');
    assert.equal(compact.scriptRev, 401);
    assert.equal(compact.audit.checks.length, 20);
    assert.equal(compact.proMetrics?.black.defensiveResilience.top2Rate, 100);
    assert.equal(compact.strictComparisonCounts?.black.inaccuracy, 1);
    assert.equal(compact.accuracyComparison.white.weightedMean, 92.8);
    assert.equal(compact.accuracyComparison.white.harmonicMean, 94.0);
    assert.deepEqual(compact.confidenceBreakdown, { high: 1, medium: 1, volatile: 0 });
    assert.deepEqual(compact.allInaccuraciesAndWorseWhite, []);
    assert.equal(compact.allMovesCompact, undefined);

    const singleMove = buildSingleMoveAuditJson(report, 1);
    assert.ok(singleMove);
    assert.equal(singleMove.ply, 1);
    assert.equal(singleMove.practicalErrorCost, 4.5);
    assert.equal(singleMove.confidence, 'high');
    assert.equal(singleMove.engineChoiceRank, 1);
    assert.equal(singleMove.sharpness, 37);
  });

  it('keeps SettingsModal and App.tsx clean with zero Leapcell UI buttons and prominent GitHub خلفية', () => {
    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SettingsModal.tsx'),
      'utf8',
    );
    assert.equal(modalSrc.includes('preset-selector'), false);
    assert.equal(modalSrc.includes('accuracy-prefs-section'), false);
    assert.equal(modalSrc.includes('accuracy-formula-selector'), false);
    assert.equal(modalSrc.includes('exclude-book-checkbox'), false);
    assert.equal(modalSrc.includes('leapcellUrl'), false);
    assert.equal(modalSrc.includes('leapcell-main'), false);
    assert.equal(modalSrc.includes('leapcell-docker'), false);
    assert.equal(modalSrc.includes('leapcell-req'), false);
    assert.equal(modalSrc.includes('copy-analyze-pgn-btn'), true);
    assert.equal(modalSrc.includes('github-resync-btn'), false);

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.equal(appSrc.includes('Leapcell سريع'), false);
    assert.equal(appSrc.includes('Leapcell السريع'), false);
    assert.equal(appSrc.includes('جارٍ التحليل عبر Leapcell'), false);
    assert.equal(appSrc.includes('maybeAutoSyncOnStartup'), false);
    assert.equal(appSrc.includes('forceResyncGitHubBackend'), false);
    assert.equal(appSrc.includes('syncAllLabFilesToGitHub'), false);
    assert.equal(appSrc.includes('github-sync-badge'), false);
    assert.equal(appSrc.includes('clearLegacyAutoSyncStorage'), true);
    assert.equal(appSrc.includes('GitHub خلفية'), true);
    assert.equal(appSrc.includes('PlayerMemoryPanel'), true);
    assert.equal(appSrc.includes('PuzzleTrainerPanel'), true);
  });
});

describe('v4.2 FSRS-lite puzzle trainer & Player Memory aggregation', () => {
  it('schedules all 4 FSRS-lite ratings deterministically and extracts puzzles with <=30cp alternatives', () => {
    const baseCard: PuzzleCard = {
      id: 'g1::ply_5',
      gameId: 'g1',
      ply: 5,
      moveNumber: 3,
      fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3',
      playerColor: 'w',
      playedSan: 'h3',
      classification: 'blunder',
      bestMoveUci: 'f1c4',
      bestMoveSan: 'Bc4',
      acceptableUcis: ['f1c4', 'f1b5'],
      pvLineSan: ['Bc4', 'Nc6'],
      explanationAr: 'الأفضل نشر الفيل.',
      createdAt: 1000,
      reviewCount: 0,
      lapses: 0,
      stabilityDays: 1,
      difficulty: 6,
      intervalDays: 0,
      dueAt: 1000,
      lastReviewedAt: null,
    };
    const now = 1_700_000_000_000;
    const again = scheduleFsrsLite(baseCard, 'again', now);
    const hard = scheduleFsrsLite(baseCard, 'hard', now);
    const good = scheduleFsrsLite(baseCard, 'good', now);
    const easy = scheduleFsrsLite(baseCard, 'easy', now);

    assert.equal(again.lapses, 1);
    assert.ok(again.intervalDays < 0.02); // ~10 minutes
    assert.ok(again.difficulty > baseCard.difficulty);
    assert.ok(hard.intervalDays >= 1);
    assert.equal(good.intervalDays, 1);
    assert.equal(easy.intervalDays, 4);
    assert.ok(easy.dueAt > good.dueAt && good.dueAt > again.dueAt);

    // Check <=30cp alternative extraction
    const mockGame = {
      id: 'g_alt',
      createdAt: now,
      pgn: '1. e4 e5 2. Nf3 Nc6 *',
      headers: { White: 'Alice', Black: 'Bob', Result: '*' },
      depth: 17,
      startEval: { fen: '', depth: 17, source: 'github-actions', lines: [], score: { cp: 0, mate: null }, whiteWinPercent: 50 },
      moves: [],
      white: { name: 'Alice', accuracy: 60, acpl: 60, counts: { book: 0, brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 1 } },
      black: { name: 'Bob', accuracy: 85, acpl: 20, counts: { book: 0, brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 } },
      reviewReport: {
        moves: [
          {
            ply: 3,
            moveNumber: 2,
            color: 'w',
            san: 'h3',
            uci: 'h2h3',
            fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
            isBook: false,
            forced: false,
            classification: 'blunder',
            bestMoveUci: 'g1f3',
            bestMoveSan: 'Nf3',
            bestScoreCpWhite: 30,
            pv1San: ['Nf3', 'Nc6'],
            evalBefore: {
              lines: [
                { multipv: 1, depth: 17, cpWhite: 30, mateWhite: null, movesUci: ['g1f3'] },
                { multipv: 2, depth: 17, cpWhite: 5, mateWhite: null, movesUci: ['b1c3'] }, // 25cp diff <= 30 -> ACCEPTED
                { multipv: 3, depth: 17, cpWhite: -40, mateWhite: null, movesUci: ['f2f4'] }, // 70cp diff > 30 -> REJECTED
              ],
            },
            explanationLines: ['فقدان تطور القطع.'],
          },
        ],
      },
    } as never;
    const extracted = extractPuzzlesFromGame(mockGame, { nowMs: now });
    assert.equal(extracted.length, 1);
    assert.deepEqual(extracted[0].acceptableUcis, ['g1f3', 'b1c3']);
  });

  it('aggregates cross-game Player Memory trends, proMetrics averages, weakest phase, top 3 tactics, and openings', () => {
    const mkGame = (id: string, caps: number, acpl: number, eco: string, nameAr: string, tags: string[]) => ({
      id,
      createdAt: 1000 + Number(id),
      pgn: '1. e4 c6 *',
      headers: { White: 'HeroPlayer', Black: 'Opp', Result: '1-0' },
      depth: 17,
      startEval: { fen: '', depth: 17, source: 'github-actions', lines: [], score: { cp: 0, mate: null }, whiteWinPercent: 50 },
      moves: [],
      white: { name: 'HeroPlayer', accuracy: caps, acpl, counts: { book: 0, brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, inaccuracy: 0, mistake: 1, miss: 0, blunder: 0 } },
      black: { name: 'Opp', accuracy: 70, acpl: 55, counts: { book: 0, brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 1 } },
      reviewReport: {
        opening: { eco, nameEn: nameAr, nameAr, exitPly: 4, exitMoveSan: 'd5' },
        white: {
          name: 'HeroPlayer',
          color: 'w',
          accuracy: caps,
          calibratedAccuracy: caps,
          acpl,
          openingAccuracy: 88,
          middlegameAccuracy: 62,
          endgameAccuracy: 80,
          accuracyComparison: { calibratedAccuracy: caps, balancedAccuracy: caps, lichessAccuracy: caps + 2, acpl },
        },
        black: {
          name: 'Opp',
          color: 'b',
          accuracy: 70,
          calibratedAccuracy: 70,
          acpl: 55,
          openingAccuracy: 75,
          middlegameAccuracy: 65,
          endgameAccuracy: 70,
          accuracyComparison: { calibratedAccuracy: 70, balancedAccuracy: 70, lichessAccuracy: 72, acpl: 55 },
        },
        proMetrics: {
          white: {
            criticalAccuracy: { accuracy: 70, insufficientSample: false },
            conversionEfficiency: { conversionRate: 80, insufficientSample: false },
            punishRate: { rate: 60, insufficientSample: false },
            defensiveResilience: { top2Rate: 50, insufficientSample: false },
            practicalErrorCost: { total: 10, average: 5, topMistakes: [] },
          },
          black: {
            criticalAccuracy: { accuracy: null, insufficientSample: true },
            conversionEfficiency: { conversionRate: null, insufficientSample: true },
            punishRate: { rate: null, insufficientSample: true },
            defensiveResilience: { top2Rate: null, insufficientSample: true },
            practicalErrorCost: { total: 0, average: 0, topMistakes: [] },
          },
        },
        moves: tags.map((tagId, idx) => ({
          ply: idx + 1,
          color: 'w',
          classification: 'mistake',
          tacticTags: [{ id: tagId, labelAr: tagId, origin: 'refutation' }],
        })),
      },
    });
    const summary = buildPlayerMemorySummary(
      [
        mkGame('1', 72, 42, 'B12', 'دفاع كارو-كان', ['fork', 'fork', 'pin']) as never,
        mkGame('2', 84, 24, 'B12', 'دفاع كارو-كان', ['fork', 'hangingPiece', 'skewer']) as never,
      ],
      'HeroPlayer',
    );
    assert.equal(summary.gamesMatched, 2);
    assert.equal(summary.avgCaps, 78);
    assert.equal(summary.avgAcpl, 33);
    assert.equal(summary.weakestPhase, 'middlegame');
    assert.equal(summary.proMetricsAvg.criticalAccuracy, 70);
    assert.equal(summary.topTacticalPatterns[0].tagId, 'fork');
    assert.equal(summary.topTacticalPatterns[0].count, 3);
    assert.equal(summary.openings[0].eco, 'B12');
    assert.equal(summary.openings[0].gamesCount, 2);
    assert.equal(summary.trend.length, 2);
  });

  it('safely handles legacy/partial saved reviewReport objects without accuracyComparison, opening, or moves', () => {
    const legacyPartialGame = {
      id: 'legacy_1',
      createdAt: 1000,
      pgn: '1. e4 e5 *',
      headers: { White: 'LegacyHero', Black: 'OldOpp', Result: '*' },
      openingName: 'اللعبة المفتوحة',
      openingEco: 'C20',
      depth: 12,
      startEval: { fen: '', depth: 12, source: 'cache', lines: [], score: { cp: 0, mate: null }, whiteWinPercent: 50 },
      moves: [],
      white: { name: 'LegacyHero', accuracy: 77.5, phaseAccuracy: { opening: 82, middlegame: 71, endgame: null }, counts: { book: 0, brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 }, avgWinLoss: 2 },
      black: { name: 'OldOpp', accuracy: 68.0, phaseAccuracy: { opening: 75, middlegame: 60, endgame: null }, counts: { book: 0, brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 }, avgWinLoss: 4 },
      reviewReport: {
        // intentionally missing accuracyComparison, opening, proMetrics, and moves
        white: { name: 'LegacyHero', color: 'w', accuracy: 77.5, acpl: 34 },
        black: { name: 'OldOpp', color: 'b', accuracy: 68.0 },
      },
    } as never;

    const summary = buildPlayerMemorySummary([legacyPartialGame], 'LegacyHero');
    assert.equal(summary.gamesMatched, 1);
    assert.equal(summary.avgCaps, 77.5);
    assert.equal(summary.avgAcpl, 34);
    assert.equal(summary.weakestPhase, 'middlegame');
    assert.equal(summary.openings[0].nameAr, 'اللعبة المفتوحة');
    assert.deepEqual(extractPuzzlesFromGame(legacyPartialGame), []);
  });
});

describe('v4.3 node budget, cloud-eval stats, rawEngineProof & collapsible UI', () => {
  it('hydrates and exports v4.3 nodeMode, cloudEvalStats, 24 checks, and rawEngineProof cleanly without secrets', () => {
    const g = parsePgnGame('1. e4 e5 *');
    const checks24 = Array.from({ length: 24 }, (_, i) => ({
      id: (
        i === 22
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
    const rep = runComprehensiveReview({
      game: g,
      rawServerPayload: {
        schemaVersion: '4.3',
        scriptRev: 403,
        engineMeta: {
          schemaVersion: '4.3',
          scriptRev: 403,
          provider: 'github-actions',
          engineName: 'Stockfish 17.1',
          nodeMode: true,
          pass1Nodes: 750000,
          pass2Nodes: 2000000,
          nodesMin: 400000,
          nodesMedian: 750000,
          nodesMax: 2000000,
          nodesCoefficientOfVariation: 0.35,
          cloudEvalStats: {
            queries: 5,
            hits: 2,
            misses: 3,
            rejectedLowDepthOrIllegal: 1,
            rateLimited: 0,
            errors: 0,
          },
        },
        positions: [
          { index: 0, fen: g.initialFen, schemaVersion: '4.3', cpWhite: 20, depth: 26, source: 'lichess-cloud-eval', engineName: 'Lichess Cloud Eval' },
          { index: 1, fen: g.steps[0].fenAfter, schemaVersion: '4.3', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
          { index: 2, fen: g.steps[1].fenAfter, schemaVersion: '4.3', cpWhite: 20, depth: 18, source: 'github-actions', engineName: 'Stockfish 17.1' },
        ],
        report: {
          schemaVersion: '4.3',
          scriptRev: 403,
          white: { name: 'White', color: 'w', accuracy: 92, counts: { book: 0, brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 }, forcedCount: 0, avgWinLoss: 0, openingMoves: 0, middlegameMoves: 0, endgameMoves: 0, openingAccuracy: null, middlegameAccuracy: null, endgameAccuracy: null, acpl: 8, estimatedRating: 1850, estimatedRatingNoteAr: '', lichessAccuracy: 95, balancedAccuracy: 93, calibratedAccuracy: 92, accuracyComparison: { calibratedAccuracy: 92, balancedAccuracy: 93, lichessAccuracy: 95, acpl: 8, rawMean: 95, weightedMean: 95, harmonicMean: 95, calibratedWithBook: 92, calibratedExcludingBook: 92, evaluatedMovesCount: 1, bookMovesCount: 0, forcedMovesCount: 0, opening: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true }, middlegame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true }, endgame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true } } },
          black: { name: 'Black', color: 'b', accuracy: 90, counts: { book: 0, brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0 }, forcedCount: 0, avgWinLoss: 0, openingMoves: 0, middlegameMoves: 0, endgameMoves: 0, openingAccuracy: null, middlegameAccuracy: null, endgameAccuracy: null, acpl: 10, estimatedRating: 1750, estimatedRatingNoteAr: '', lichessAccuracy: 94, balancedAccuracy: 92, calibratedAccuracy: 90, accuracyComparison: { calibratedAccuracy: 90, balancedAccuracy: 92, lichessAccuracy: 94, acpl: 10, rawMean: 94, weightedMean: 94, harmonicMean: 94, calibratedWithBook: 90, calibratedExcludingBook: 90, evaluatedMovesCount: 1, bookMovesCount: 0, forcedMovesCount: 0, opening: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true }, middlegame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true }, endgame: { accuracy: null, lichessAccuracy: null, acpl: null, moveCount: 0, startPly: null, endPly: null, insufficientSample: true } } },
          audit: { verdict: 'VALID_TRUSTWORTHY', verdictLabelAr: 'سليم', verdictBadgeColor: 'emerald', checks: checks24, passCount: 24, warnCount: 0, failCount: 0, flaggedPositionIndices: [], accuracyBlocked: false, accuracyBlockedReasonAr: null, horizonProtectedCount: 0 },
          moves: [
            {
              ply: 1, moveNumber: 1, color: 'w', san: 'e4', uci: 'e2e4', from: 'e2', to: 'e4', piece: 'p', flags: 'b',
              fenBefore: g.initialFen, fenAfter: g.steps[0].fenAfter, phase: 'opening', legalMovesCount: 20, forced: false, isBook: false,
              classification: 'best', classificationReasonAr: 'أفضل نقلة', classificationRuleCode: 'best_match',
              rawEngineProof: {
                source: 'lichess-cloud-eval',
                engineName: 'Lichess Cloud Eval',
                evalBeforeWhiteCp: 20,
                evalBeforeWhiteMate: null,
                evalAfterWhiteCp: 20,
                evalAfterWhiteMate: null,
                playedMoveEvalMethod: 'cloud_eval_pv',
                bestMoveUci: 'e2e4',
                bestMoveSan: 'e4',
                top3PVs: [{ multipv: 1, depth: 26, cpWhite: 20, mateWhite: null, pvSan: ['e4', 'e5'] }],
                nodesUsed: 750000,
                targetNodes: 750000,
                nodeLimitedHit: true,
                depthReached: 26,
                timeMs: 120,
                classificationRuleCode: 'best_match',
              },
            },
          ],
        },
      },
      defaultProvider: 'github-actions',
    });

    assert.equal(rep.schemaVersion, '4.3');
    assert.equal(rep.engineMeta.nodeMode, true);
    assert.equal(rep.engineMeta.pass1Nodes, 750000);
    assert.equal(rep.engineMeta.pass2Nodes, 2000000);
    assert.equal(rep.engineMeta.cloudEvalStats?.hits, 2);
    assert.equal(rep.audit.checks.length, 24);
    assert.equal(rep.moves[0].rawEngineProof?.source, 'lichess-cloud-eval');
    assert.equal(rep.moves[0].classificationRuleCode, 'best_match');

    const exported = buildSanitizedDiagnosticExport(rep);
    assert.equal(exported.schemaVersion, '4.4');
    assert.equal(exported.nodeMode, true);
    assert.equal(exported.nodesMin, 400000);
    assert.equal(exported.nodesMedian, 750000);
    assert.equal(exported.nodesMax, 2000000);
    assert.equal(exported.cloudEvalStats?.hits, 2);

    const single = buildSingleMoveAuditJson(rep, 1) as { classificationRuleCode?: string; rawEngineProof?: { nodesUsed?: number } };
    assert.equal(single.classificationRuleCode, 'best_match');
    assert.equal(single.rawEngineProof?.nodesUsed, 750000);

    const coachSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CoachPanel.tsx'), 'utf8');
    assert.equal(coachSrc.includes('الدليل الخام من المحرك'), true);
    assert.equal(coachSrc.includes('raw-engine-proof-toggle'), true);
    assert.equal(coachSrc.includes('scrollIntoView'), false);
    const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/SettingsModal.tsx'), 'utf8');
    assert.equal(settingsSrc.includes('ChessLab v8.0 (rev 800)'), true);
    assert.equal(settingsSrc.includes('تلقائياً عند الفتح'), false);
  });
});

describe('v4.3 rev 404 From-Scratch Benchmark Lab (isolation, 8 games, 5 microFens, report formatting)', () => {
  it('validates all 8 reference PGNs and 5 microFens legally with chess.js, enforces strict isolation and unique jobIds, and exports clean non-table summary', () => {
    assert.equal(BENCHMARK_GAMES.length, 8);
    assert.equal(BENCHMARK_MICRO_FENS.length, 5);
    assert.equal(BENCH_EPHEMERAL_STORAGE_KEY, 'bench_ephemeral_only');

    // Every game parses legally and matches expected result & plies
    for (const g of BENCHMARK_GAMES) {
      const c = new Chess();
      c.loadPgn(g.pgn);
      assert.equal(c.history().length, g.expectedPlies, `${g.id} ply mismatch`);
      assert.ok(g.pgn.includes(`[Result "${g.expectedResult}"]`), `${g.id} result header mismatch`);
    }

    // Every microFen is valid and satisfies its edge-case condition
    for (const mf of BENCHMARK_MICRO_FENS) {
      const c = new Chess(mf.fen);
      if (mf.id === 'stalemate') assert.equal(c.isStalemate(), true);
      if (mf.id === 'kbk_draw') assert.equal(c.isInsufficientMaterial(), true);
      if (mf.id === 'forced_only_move') {
        const moves = c.moves({ verbose: true });
        assert.equal(moves.length, 1);
        assert.equal(`${moves[0].from}${moves[0].to}`, 'd1e1');
      }
    }

    // Unique jobId per click
    const ids = new Set(Array.from({ length: 12 }, () => generateBenchmarkJobId()));
    assert.equal(ids.size, 12);
    for (const id of ids) {
      assert.match(id, /^bench_\d+_[a-z0-9]+$/);
    }

    // Strict isolation: benchmarkGames & BenchmarkLabModal must NOT reference history/memory/puzzle keys
    const bgSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/review/benchmarkGames.ts'), 'utf8');
    const modalSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/BenchmarkLabModal.tsx'), 'utf8');
    const forbiddenIsolationRefs = ['chess_fsrs_puzzles', 'playerMemory', 'gameStorage', 'scrollIntoView', 'ghp_'];
    for (const term of forbiddenIsolationRefs) {
      assert.equal(bgSrc.includes(term), false, `benchmarkGames.ts leaked ${term}`);
      assert.equal(modalSrc.includes(term), false, `BenchmarkLabModal.tsx leaked ${term}`);
    }
    const labShellSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/lab/LabShell.tsx'), 'utf8');
    const labSvcSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/lab/githubSyncService.ts'), 'utf8');
    for (const term of forbiddenIsolationRefs) {
      assert.equal(labShellSrc.includes(term), false, `LabShell.tsx leaked ${term}`);
      assert.equal(labSvcSrc.includes(term), false, `githubSyncService.ts leaked ${term}`);
    }
    assert.equal(modalSrc.includes('LabShell'), true);
    assert.equal(labShellSrc.includes('LabDashboardTab'), true);
    assert.equal(labShellSrc.includes('LabRunnerTab'), true);
    assert.equal(labShellSrc.includes('LabResultsTab'), true);
    assert.equal(labShellSrc.includes('LabEvolutionTab'), true);
    assert.equal(labShellSrc.includes('LabSettingsTab'), true);

    const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/SettingsModal.tsx'), 'utf8');
    assert.equal(settingsSrc.includes('فتح خانة الاختبار المرجعي (8 مباريات + 5 وضعيات)'), true);

    // Copyable report text must contain NO Markdown tables, NO NaN, and NO tokens
    const sampleResult = {
      schemaVersion: '4.4',
      scriptRev: 405,
      mode: 'benchmark_from_scratch',
      jobId: 'bench_123456_abc123',
      engineName: 'Stockfish 17.1',
      hashClearedBetweenGames: true,
      noCloudEval: true,
      noTablebase: true,
      createdAt: 1700000000000,
      totalDurationMs: 42000,
      gamesCount: 1,
      games: [
        {
          id: 'fools_mate_edge',
          titleAr: 'مات المغفل (حالة حدّية)',
          categoryAr: 'أسرع كش مات',
          expectedResult: '0-1',
          pliesCount: 4,
          durationMs: 2500,
          whiteSummary: { calibratedAccuracy: 12.5, balancedAccuracy: 20.0, lichessAccuracy: 25.0, acpl: 350, matchPerformanceRating: 450 },
          blackSummary: { calibratedAccuracy: 98.0, balancedAccuracy: 98.5, lichessAccuracy: 99.0, acpl: 0, matchPerformanceRating: 2600 },
          auditSummary: { verdict: 'VALID_TRUSTWORTHY', passCount: 24, warnCount: 0, failCount: 0 },
          tablebaseStats: { eligiblePositions: 0, hits: 0, reasonAr: 'مُعطّل عمداً' },
          cloudEvalStats: { queries: 0, hits: 0, misses: 0 },
          keyMovesDetailed: [
            { ply: 3, san: 'g4', classification: 'blunder', classificationRuleCode: 'mate_events', winLoss: 45.0, cpLoss: 1000, bestMoveSan: 'e4', tacticTags: ['checkmatePattern'] },
          ],
          expectationFlags: {
            gameId: 'fools_mate_edge',
            allPassed: true,
            flags: [{ code: 'mate_in_4_plies', passed: true, noteAr: 'plies=4' }],
          },
          fullReport: { moves: [{ ply: 3, san: 'g4', rawEngineProof: { nodesUsed: 750000 } }] },
        },
      ],
      microFens: [
        { id: 'stalemate', titleAr: 'وضعية حصر', fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', passed: true, detailAr: 'terminalType=stalemate' },
      ],
      crossGameAssertions: {
        resultHeaderMatchesExpected: true,
        zeroNetworkEvalRequests: true,
        singleTreeMatch100Percent: true,
        formulaOrderingValid: true,
        tagHygieneValid: true,
        allPassed: true,
      },
    };
    const copyText = buildCopyableBenchmarkSummaryText(sampleResult);
    assert.equal(copyText.includes('| --- |'), false, 'Markdown table forbidden in copyable report');
    assert.equal(copyText.includes('|---|'), false, 'Markdown table forbidden in copyable report');
    assert.equal(copyText.includes('NaN'), false, 'NaN forbidden in copyable report');
    assert.equal(copyText.includes('ghp_'), false, 'Token forbidden in copyable report');
    assert.equal(copyText.includes('fools_mate_edge'), true);
    assert.equal(copyText.includes('stalemate'), true);
    assert.equal(copyText.includes('ply 3 g4'), true);

    const singleGameJson = buildSingleBenchmarkGameJson(sampleResult, 'fools_mate_edge') as { game?: { fullReport?: unknown } } | null;
    assert.ok(singleGameJson?.game?.fullReport);
  });
});

describe('v4.4 rev 405 persistent activeJobsStore & Cloud Firestore isolation', () => {
  it('merges active jobs while locking startedAt and isolates benchmark & PAT data from Firestore', async () => {
    const { mergeActiveJobs, formatElapsedDurationAr } = await import('../activeJobsStore');
    const {
      buildSafeCloudProfile,
      mergeRecordsByIdAndTimestamp,
      sanitizeGameForCloud,
      sanitizePuzzleForCloud,
    } = await import('../../services/cloudSync');

    const start = 1700000000000;
    const merged = mergeActiveJobs(
      [
        {
          jobId: 'bench_job_1',
          runId: null,
          workflowFile: 'benchmark-suite.yml',
          kind: 'benchmark',
          singleGameId: null,
          label: 'All 8',
          startedAt: start,
          status: 'queued',
          lastCheckedAt: start + 1000,
          lastStepName: null,
          commitSha: null,
          pgnHashOrPreview: 'bench:all',
          updatedAt: start + 1000,
        },
      ],
      [
        {
          jobId: 'bench_job_1',
          runId: 424242,
          workflowFile: 'benchmark-suite.yml',
          kind: 'benchmark',
          singleGameId: null,
          label: 'All 8',
          startedAt: start + 99999,
          status: 'in_progress',
          lastCheckedAt: start + 100000,
          lastStepName: 'game 3/8',
          completedJobsCount: 3,
          totalJobsCount: 10,
          commitSha: 'deadbeef',
          pgnHashOrPreview: 'bench:all',
          updatedAt: start + 100000,
        },
      ],
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0].startedAt, start, 'startedAt must never reset');
    assert.equal(merged[0].runId, 424242);
    assert.equal(merged[0].status, 'in_progress');
    assert.equal(formatElapsedDurationAr(65_000), '1:05');

    // Benchmark isolation & PAT exclusion
    assert.equal(
      sanitizeGameForCloud({ id: 'bench_999', createdAt: 1, pgn: '1. e4 e5 *' } as never).excluded,
      true,
    );
    assert.equal(
      sanitizeGameForCloud({
        id: 'regular_id',
        mode: 'benchmark_from_scratch',
        createdAt: 1,
        pgn: '1. e4 e5 *',
      } as never).excluded,
      true,
    );
    assert.equal(sanitizePuzzleForCloud({ id: 'bench_pz_1', gameId: 'bench_999' } as never), null);

    const safeProfile = buildSafeCloudProfile(
      'uid_abc',
      {
        githubOwner: 'omarshomann-blip',
        githubRepo: 'anlayzer',
        githubBranch: 'main',
        githubToken: ['ghp', 'NEVER', 'STORE', 'IN', 'FIRESTORE'].join('_'),
      },
      { theme: 'dark', soundEnabled: true, chessComUsername: 'omar' },
    );
    assert.equal('githubToken' in safeProfile, false);
    assert.equal(JSON.stringify(safeProfile).includes('ghp_'), false);

    // Smart merge keeps unique records from both sides & picks newest updatedAt
    const mergedGames = mergeRecordsByIdAndTimestamp(
      [
        { id: 'shared', updatedAt: 10, tag: 'old' },
        { id: 'local_only', updatedAt: 5, tag: 'keep_local' },
      ] as Array<{ id: string; updatedAt: number; tag: string }>,
      [
        { id: 'shared', updatedAt: 20, tag: 'new' },
        { id: 'remote_only', updatedAt: 15, tag: 'keep_remote' },
      ] as Array<{ id: string; updatedAt: number; tag: string }>,
    );
    assert.equal(mergedGames.length, 3);
    assert.equal(mergedGames.find((g) => g.id === 'shared')?.tag, 'new');
    assert.ok(mergedGames.some((g) => g.id === 'local_only'));
    assert.ok(mergedGames.some((g) => g.id === 'remote_only'));
  });

  it('keeps firestore.rules aligned with buildSafeCloudProfile keys and denies githubToken', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.equal(rules.includes('allow read, write: if false;'), true);
    assert.equal(rules.includes("!('githubToken' in data)"), true);
    assert.equal(rules.includes('isOwner(userId)'), true);
  });

  it('validates pretty JSON copy without moves and calculates UTF-8 KB size', async () => {
    const {
      buildBenchmarkSummaryWithoutMoves,
      formatGamesCountAr,
      formatValidatedPrettyJson,
    } = await import('../benchmarkGames');

    const sample = {
      schemaVersion: '4.4',
      scriptRev: 405,
      jobId: 'bench_copy_test',
      createdAt: 1700000000000,
      gamesCount: 2,
      games: [
        {
          id: 'g1',
          titleAr: 'مباراة اختبار أولى',
          categoryAr: 'اختبار',
          expectedResult: '1-0',
          pliesCount: 4,
          whiteSummary: { calibratedAccuracy: 95.0 },
          blackSummary: { calibratedAccuracy: 60.0 },
          moves: [{ ply: 1, san: 'e4' }],
          fullReport: {
            summary: { verdict: 'VALID' },
            moves: [{ ply: 1, san: 'e4', rawEngineProof: { nodes: 750000 } }],
          },
        },
        {
          id: 'g2',
          titleAr: 'مباراة اختبار ثانية',
          categoryAr: 'اختبار',
          expectedResult: '0-1',
          pliesCount: 4,
          whiteSummary: { calibratedAccuracy: 50.0 },
          blackSummary: { calibratedAccuracy: 90.0 },
          fullReport: { moves: [{ ply: 1, san: 'd4' }] },
        },
      ],
      microFens: [],
      crossGameAssertions: {
        resultHeaderMatchesExpected: true,
        zeroNetworkEvalRequests: true,
        singleTreeMatch100Percent: true,
        formulaOrderingValid: true,
        tagHygieneValid: true,
        allPassed: true,
      },
    } as never;

    const summaryNoMoves = buildBenchmarkSummaryWithoutMoves(sample) as {
      games: Array<{ id: string; moves?: unknown; fullReport?: { summary?: unknown; moves?: unknown } }>;
    };
    assert.equal(summaryNoMoves.games.length, 2);
    assert.equal('moves' in summaryNoMoves.games[0], false);
    assert.equal(Boolean(summaryNoMoves.games[0].fullReport && 'moves' in summaryNoMoves.games[0].fullReport), false);
    assert.deepEqual(summaryNoMoves.games[0].fullReport?.summary, { verdict: 'VALID' });
    assert.equal('fullReport' in summaryNoMoves.games[1], false);

    const formatted = formatValidatedPrettyJson(summaryNoMoves);
    assert.equal(formatted.ok, true);
    if (formatted.ok) {
      assert.equal(formatted.json, JSON.stringify(summaryNoMoves, null, 2));
      const reparsed = JSON.parse(formatted.json) as { games: unknown[] };
      assert.equal(reparsed.games.length, 2);
      assert.ok(formatted.bytes > formatted.json.length, 'Arabic UTF-8 byte length exceeds JS string length');
      assert.match(formatted.kb, /^\d+\.\d KB$/);
    }

    // Circular object must fail validation cleanly instead of throwing
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const bad = formatValidatedPrettyJson(circular);
    assert.equal(bad.ok, false);

    assert.equal(formatGamesCountAr(1), 'مباراة واحدة');
    assert.equal(formatGamesCountAr(2), 'مباراتان');
    assert.equal(formatGamesCountAr(8), '8 مباريات');

    const resultsTabSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/lab/LabResultsTab.tsx'), 'utf8');
    const settingsTabSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/lab/LabSettingsTab.tsx'), 'utf8');
    const cfgSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/lab/labConfig.ts'), 'utf8');
    assert.equal(cfgSrc.includes("LAB_SCHEMA_VERSION = '8.0'"), true);
    assert.equal(cfgSrc.includes('LAB_SCRIPT_REV = 800'), true);
    assert.equal(resultsTabSrc.includes('تحميل digest.json'), true);
    assert.equal(resultsTabSrc.includes('تحميل الملخص النصي'), true);
    assert.equal(resultsTabSrc.includes('strictComparisonCounts'), true);
    assert.equal(settingsTabSrc.includes('PROTECTED_PATHS.txt'), true);
    assert.equal(settingsTabSrc.includes('test_telegram'), true);
    assert.equal(settingsTabSrc.includes('repo + workflow'), true);
    assert.equal(settingsTabSrc.includes('chesslab-loop.yml'), true);
    assert.equal(settingsTabSrc.includes('deploy-worker.yml'), true);
  });

  it('builds compact Markdown benchmark reports and valid UTF-8 STORE-mode ZIP archives', async () => {
    const {
      buildBenchmarkGameMarkdown,
      buildBenchmarkIndexMarkdown,
      buildBenchmarkMarkdownBundle,
      buildGameReportFilename,
      buildStoreZip,
      crc32,
    } = await import('../benchmarkExport');

    const suite = {
      schemaVersion: '4.4',
      scriptRev: 405,
      jobId: 'bench_md_test',
      createdAt: 1700000000000,
      totalDurationMs: 4321,
      gamesCount: 2,
      games: [
        {
          id: 'g1 clean/id',
          titleAr: 'اختبار نظيف',
          categoryAr: 'اختبار',
          expectedResult: '1-0',
          pgnResult: '1-0',
          pliesCount: 6,
          durationMs: 1200,
          whiteSummary: { calibratedAccuracy: 95.2 },
          blackSummary: { calibratedAccuracy: 60.4 },
          auditSummary: { verdict: 'TRUSTED', passCount: 5, warnCount: 0, failCount: 0 },
          expectationFlags: { allPassed: true, flags: [{ code: 'f1', passed: true, actual: true, expected: true, messageAr: 'ok' }] },
          keyMovesDetailed: [
            {
              ply: 4,
              moveNumber: 2,
              color: 'b',
              san: 'Qh4',
              uci: 'd8h4',
              classification: 'blunder',
              bestMoveSan: 'Nc6',
              cpLoss: 350,
              tacticTags: ['hanging_queen'],
              classificationRuleCode: 'BLUNDER_CP',
            },
          ],
          fullReport: {
            pgn: '1. e4 e5\n2. Nf3 Qh4 1-0',
            moves: [{ ply: 1, san: 'e4', rawEngineProof: { nodes: 999999 }, topPVs: ['e4 e5'], fenBefore: 'START_FEN', fenAfter: 'AFTER_FEN' }],
            audit: { checks: [{ id: 'c1', status: 'pass', passed: true }] },
          },
        },
        {
          id: 'g2_fail',
          titleAr: 'اختبار فشل',
          categoryAr: 'اختبار',
          expectedResult: '0-1',
          pgnResult: '0-1',
          pliesCount: 8,
          durationMs: 2100,
          whiteSummary: { calibratedAccuracy: 50.0 },
          blackSummary: { calibratedAccuracy: 91.5 },
          auditSummary: { verdict: 'FAILED', passCount: 3, warnCount: 1, failCount: 1 },
          expectationFlags: {
            allPassed: false,
            flags: [
              { code: 'okFlag', passed: true, actual: true, expected: true, messageAr: 'ok' },
              { code: 'resultCheck', passed: false, actual: '1-0', expected: '0-1', messageAr: 'bad' },
            ],
          },
          keyMovesDetailed: [],
          fullReport: {
            moves: [
              {
                ply: 3,
                san: 'Bc4',
                fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
                rawEngineProof: { top3PVs: [{ pvSan: ['Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6'] }] },
              },
            ],
            audit: {
              checks: [
                {
                  id: 'mate_check',
                  status: 'fail',
                  expected: 'mate',
                  actual: 'none',
                  affectedPlies: [3],
                },
              ],
            },
          },
        },
      ],
      microFens: [],
      crossGameAssertions: {
        resultHeaderMatchesExpected: true,
        zeroNetworkEvalRequests: true,
        singleTreeMatch100Percent: true,
        formulaOrderingValid: true,
        tagHygieneValid: true,
        allPassed: true,
      },
    } as never;

    const indexMd = buildBenchmarkIndexMarkdown(suite);
    const indexLines = indexMd.trim().split('\n');
    assert.equal(indexLines[0], 'Benchmark Suite | 2 | 4321 | FAIL');
    assert.equal(indexLines.some((l) => l.startsWith('FailedSuiteChecks: expectation:g2_fail | expected=PASS | actual=resultCheck; audit:g2_fail | expected=failCount=0 | actual=failCount=1')), true);
    assert.equal(indexLines.some((l) => l.startsWith('01 | g1_clean_id | 1-0 | 6 | 1200 | W:95.2% / B:60.4% | 5/5 | TRUSTED | PASS')), true);
    assert.equal(indexLines.some((l) => l.startsWith('02 | g2_fail | 0-1 | 8 | 2100 | W:50.0% / B:91.5% | 3/5(mate_check) | FAILED | FAIL:resultCheck')), true);

    assert.equal(buildGameReportFilename(0, 'g1 clean/id'), '01_g1_clean_id.md');
    const bundle = buildBenchmarkMarkdownBundle(suite);
    assert.ok(bundle.files.length <= 10);
    assert.equal(bundle.files[0].name, '00_index.md');
    assert.equal(bundle.files[1].name, '01_anomalies_and_microfens.md');
    assert.equal(bundle.files[2].name, '02_games_bundle_part1.md');

    const cleanMd = buildBenchmarkGameMarkdown((suite as { games: unknown[] }).games[0] as never);
    assert.equal(cleanMd.includes('## Key Moves'), true);
    assert.equal(cleanMd.includes('2 | b | Qh4 | blunder | -350cp (-) | Nc6 | hanging_queen;BLUNDER_CP'), true);
    assert.equal(cleanMd.includes('## Failed Audits'), false);
    assert.equal(cleanMd.includes('rawEngineProof'), false);
    assert.equal(cleanMd.includes('topPVs'), false);
    assert.equal(cleanMd.includes('START_FEN'), false);
    assert.equal(cleanMd.includes('AFTER_FEN'), false);
    assert.equal(cleanMd.includes('PGN: 1. e4 e5 2. Nf3 Qh4 1-0'), true);
    const headerLines = cleanMd.split('\n\n')[0].split('\n');
    assert.ok(headerLines.length <= 6);

    const failMd = buildBenchmarkGameMarkdown((suite as { games: unknown[] }).games[1] as never);
    assert.equal(failMd.includes('Flags: allPassed=false | failed=resultCheck'), true);
    assert.equal(failMd.includes('Stats: Brilliant:0 Great:0 Blunder:0 Miss:0 Mistake:0 Inaccuracy:0 | Depth:-/- | AvgMs:263 | EngineCalls:-'), true);
    assert.equal(failMd.includes('## Failed Audits'), true);
    assert.equal(failMd.includes('mate_check | fail | mate | none | 3 | fail'), true);
    assert.equal(failMd.includes('## Failed Flags'), true);
    assert.equal(failMd.includes('resultCheck | plies:- | fields:- | expected:0-1 | actual:1-0'), true);

    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
    const zipBytes = buildStoreZip(bundle.files.map((f) => ({ name: f.name, content: f.content })));
    const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    assert.equal(dv.getUint32(0, true), 0x04034b50); // Local file header signature
    const eocdOffset = zipBytes.byteLength - 22;
    assert.equal(dv.getUint32(eocdOffset, true), 0x06054b50); // EOCD signature
    assert.equal(dv.getUint16(eocdOffset + 10, true), bundle.files.length); // Total entries
    const cdOffset = dv.getUint32(eocdOffset + 16, true);
    assert.equal(dv.getUint32(cdOffset, true), 0x02014b50); // Central directory signature
  });

  it('always strips fullReport.moves before Firestore write, enforces 25s timeout, and preserves error.code/message', async () => {
    const {
      FIRESTORE_TIMEOUT_MS,
      extractFirestoreErrorDetails,
      sanitizeGameForCloud,
      withTimeout,
    } = await import('../../services/cloudSync');

    assert.equal(FIRESTORE_TIMEOUT_MS, 25_000);

    // Even a tiny document MUST exclude fullReport.moves (both top-level and nested)
    const sanitized = sanitizeGameForCloud({
      id: 'game_small_1',
      createdAt: 1700000000000,
      pgn: '1. e4 e5 *',
      fullReport: {
        verdict: 'VALID',
        moves: [{ ply: 1, san: 'e4' }],
      },
      reviewReport: {
        summary: { ok: true },
        fullReport: {
          meta: { v: 4 },
          moves: [{ ply: 2, san: 'e5' }],
        },
      },
    } as never);

    assert.equal(sanitized.excluded, false);
    assert.equal(sanitized.compacted, true);
    const out = sanitized.game as unknown as {
      fullReport?: { verdict?: string; moves?: unknown };
      reviewReport?: { summary?: { ok: boolean }; fullReport?: { meta?: { v: number }; moves?: unknown } };
    };
    assert.equal(out.fullReport?.verdict, 'VALID');
    assert.equal('moves' in (out.fullReport || {}), false);
    assert.equal(out.reviewReport?.summary?.ok, true);
    assert.equal(out.reviewReport?.fullReport?.meta?.v, 4);
    assert.equal('moves' in (out.reviewReport?.fullReport || {}), false);

    // Oversized game (~600KB+ with duplicated positions, evalBefore/evalAfter, rawEngineProof) MUST compact < 250KB UTF-8
    const fakeEval = {
      fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      cpWhite: 35,
      lines: Array.from({ length: 4 }, (_, i) => ({
        multipv: i + 1,
        depth: 20,
        movesUci: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6'],
        movesSan: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'],
      })),
      presentJsonKeys: ['cp', 'pv', 'depth', 'nodes', 'multipv'],
    };
    const hugeGame = {
      id: 'review_1797585720110_j4jm4',
      createdAt: 1797585720110,
      pgn: '1. e4 e5 2. Nf3 Nc6 *',
      headers: { White: 'Player A', Black: 'Player B', Result: '1-0' },
      white: { name: 'Player A', accuracy: 91.2, counts: {} },
      black: { name: 'Player B', accuracy: 74.5, counts: {} },
      moves: Array.from({ length: 90 }, (_, i) => ({
        ply: i + 1,
        moveNumber: Math.floor(i / 2) + 1,
        color: i % 2 === 0 ? 'w' : 'b',
        san: 'Nf3',
        uci: 'g1f3',
        from: 'g1',
        to: 'f3',
        classification: 'best',
        winBefore: 52,
        winAfter: 51.8,
        winLoss: 0.2,
        cpLoss: 5,
        moveAccuracy: 98,
        bestMoveSan: 'Nf3',
        bestPvUci: ['g1f3', 'd7d5', 'd2d4', 'g8f6', 'c2c4', 'e7e6'],
        bestPvSan: ['Nf3', 'd5', 'd4', 'Nf6', 'c4', 'e6'],
        afterPvUci: ['d7d5', 'd2d4', 'g8f6', 'c2c4', 'e7e6'],
        afterPvSan: ['d5', 'd4', 'Nf6', 'c4', 'e6'],
        explanationLines: ['تحليل تجريبي مفصل بالعربية يكرر نفس النص لمحاكاة تقرير ضخم.'],
        rawEngineProof: { nodesUsed: 750000, top3PVs: [{ multipv: 1, pvSan: ['Nf3', 'd5', 'd4'] }] },
      })),
      reviewReport: {
        summary: { verdict: 'VALID_TRUSTWORTHY' },
        white: { calibratedAccuracy: 91.2 },
        black: { calibratedAccuracy: 74.5 },
        positions: Array.from({ length: 91 }, () => fakeEval),
        moves: Array.from({ length: 90 }, (_, i) => ({
          ply: i + 1,
          color: i % 2 === 0 ? 'w' : 'b',
          classification: 'best',
          evalBefore: fakeEval,
          evalAfter: fakeEval,
          playedMovePv: ['g1f3', 'd7d5', 'd2d4'],
          threatRefutationPv: ['d7d5', 'e4d5'],
          rawEngineProof: { nodesUsed: 750000, top3PVs: [{ multipv: 1, pvSan: ['Nf3', 'd5'] }] },
          explanationAr: 'شرح تفصيلي بالعربية للنقلة يرفع حجم المستند في Firestore.',
        })),
      },
      fullReport: {
        moves: Array.from({ length: 90 }, (_, i) => ({ ply: i + 1, san: 'Nf3', proof: fakeEval })),
      },
    } as never;

    const rawBytes = new TextEncoder().encode(JSON.stringify(hugeGame)).length;
    assert.ok(rawBytes > 300_000, `Expected huge test payload >300KB, got ${rawBytes}`);
    const compactHuge = sanitizeGameForCloud(hugeGame);
    assert.equal(compactHuge.excluded, false);
    assert.equal(compactHuge.compacted, true);
    const outBytes = new TextEncoder().encode(JSON.stringify(compactHuge.game)).length;
    assert.ok(outBytes <= 250_000, `Expected compacted game <=250KB UTF-8, got ${outBytes}`);
    const compactOut = compactHuge.game as unknown as {
      fullReport?: unknown;
      moves?: Array<{ rawEngineProof?: unknown }>;
      reviewReport?: { positions?: unknown[]; white?: { calibratedAccuracy?: number }; moves?: Array<{ evalBefore?: unknown; evalAfter?: unknown; rawEngineProof?: unknown }> };
    };
    assert.equal('fullReport' in compactOut, false);
    assert.equal(compactOut.reviewReport?.positions?.length, 0);
    assert.equal(compactOut.reviewReport?.white?.calibratedAccuracy, 91.2);
    assert.equal(compactOut.moves?.some((m) => 'rawEngineProof' in m), false);
    assert.equal(compactOut.reviewReport?.moves?.some((m) => 'evalBefore' in m || 'evalAfter' in m || 'rawEngineProof' in m), false);

    // withTimeout resolves fast promises and rejects stalled promises with deadline-exceeded
    const fast = await withTimeout(Promise.resolve('ok'), 'fast', 100);
    assert.equal(fast, 'ok');

    let caught: (Error & { code?: string }) | null = null;
    try {
      await withTimeout(new Promise(() => {}), 'stalled_op', 25);
    } catch (e) {
      caught = e as Error & { code?: string };
    }
    assert.ok(caught);
    assert.equal(caught?.code, 'deadline-exceeded');
    assert.match(caught?.message || '', /stalled_op/);

    // extractFirestoreErrorDetails preserves code & message from both raw and wrapped JSON errors
    const rawExtracted = extractFirestoreErrorDetails({
      code: 'permission-denied',
      message: 'Missing or insufficient permissions.',
    });
    assert.deepEqual(rawExtracted, {
      code: 'permission-denied',
      message: 'Missing or insufficient permissions.',
    });

    const wrappedExtracted = extractFirestoreErrorDetails(
      new Error(
        JSON.stringify({
          code: 'unavailable',
          error: 'The client is offline.',
          operationType: 'list',
          path: 'users/abc/games',
        }),
      ),
    );
    assert.deepEqual(wrappedExtracted, {
      code: 'unavailable',
      message: 'The client is offline.',
    });

    const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/SettingsModal.tsx'), 'utf8');
    assert.equal(settingsSrc.includes('cloud-sync-error-detail'), true);
    assert.equal(settingsSrc.includes('finally'), true);
  });

  it('verifies rev 406 Firestore long-polling/timeout/error formatting and Markdown Key Moves export upgrades', async () => {
    const cloudSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/cloudSync.ts'), 'utf8');
    assert.ok(cloudSrc.includes('experimentalForceLongPolling: true'));
    assert.ok(cloudSrc.includes('timeoutSeconds: 15'));
    assert.ok(cloudSrc.includes('readWithRestFallback'));
    assert.ok(cloudSrc.includes('writeWithRestFallback'));
    assert.ok(cloudSrc.includes('writeFirestoreRestDoc'));
    assert.ok(!cloudSrc.includes('Promise.all(batch.map((g) => pushGameToCloud(g)))'));
    const {
      FIRESTORE_TIMEOUT_MS,
      MAX_GAME_DOC_BYTES,
      formatArabicCloudSyncError,
      decodeFirestoreValue,
      encodeFirestoreValue,
      sanitizeGameForCloud,
    } = await import('../../services/cloudSync');
    const { buildBenchmarkGameMarkdown, buildBenchmarkIndexMarkdown } = await import('../benchmarkExport');
    assert.equal(FIRESTORE_TIMEOUT_MS, 25_000);
    assert.equal(MAX_GAME_DOC_BYTES, 120_000);
    assert.ok(formatArabicCloudSyncError({ code: 'permission-denied', message: 'denied' }).includes('permission-denied'));
    assert.ok(formatArabicCloudSyncError({ code: 'unavailable', message: 'offline' }).includes('unavailable'));
    assert.ok(formatArabicCloudSyncError({ code: 'deadline-exceeded', message: 'timeout' }).includes('deadline-exceeded'));
    const encoded = encodeFirestoreValue({
      n: 42,
      negZero: -0,
      d: 3.5,
      b: true,
      s: 'ok',
      nil: null,
      nan: Number.NaN,
      undef: undefined,
      arr: ['a', 1, undefined],
    });
    assert.deepEqual(encoded, {
      mapValue: {
        fields: {
          n: { integerValue: '42' },
          negZero: { integerValue: '0' },
          d: { doubleValue: 3.5 },
          b: { booleanValue: true },
          s: { stringValue: 'ok' },
          nil: { nullValue: null },
          nan: { nullValue: null },
          arr: { arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }, { nullValue: null }] } },
        },
      },
    });
    assert.deepEqual(
      decodeFirestoreValue(encoded),
      { n: 42, negZero: 0, d: 3.5, b: true, s: 'ok', nil: null, nan: null, arr: ['a', 1, null] },
    );
    assert.deepEqual(
      decodeFirestoreValue({
        mapValue: {
          fields: {
            n: { integerValue: '42' },
            d: { doubleValue: 3.5 },
            b: { booleanValue: true },
            s: { stringValue: 'ok' },
            nil: { nullValue: null },
            arr: { arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }] } },
          },
        },
      }),
      { n: 42, d: 3.5, b: true, s: 'ok', nil: null, arr: ['a', 1] },
    );

    // ~175KB game (previously slipped just below 180KB and timed out on SDK setDoc) MUST compact cleanly <= 120KB
    const game175k = {
      id: 'review_v4_1798538247959_3tprp',
      createdAt: 1798538247959,
      pgn: '1. e4 e5 2. Nf3 Nc6 *',
      headers: { White: 'White', Black: 'Black', Result: '1-0' },
      white: { name: 'White', accuracy: 88.4, counts: {} },
      black: { name: 'Black', accuracy: 79.1, counts: {} },
      moves: Array.from({ length: 136 }, (_, i) => ({
        ply: i + 1,
        moveNumber: Math.floor(i / 2) + 1,
        color: i % 2 === 0 ? 'w' : 'b',
        san: 'Nf3',
        uci: 'g1f3',
        from: 'g1',
        to: 'f3',
        classification: 'best',
        winBefore: 52,
        winAfter: 51.8,
        winLoss: 0.2,
        cpLoss: 5,
        moveAccuracy: 98,
        bestMoveSan: 'Nf3',
        bestPvUci: ['g1f3', 'd7d5', 'd2d4', 'g8f6', 'c2c4', 'e7e6', 'b1c3', 'f8e7', 'c1g5', 'h7h6'],
        bestPvSan: ['Nf3', 'd5', 'd4', 'Nf6', 'c4', 'e6', 'Nc3', 'Be7', 'Bg5', 'h6'],
        afterPvUci: ['d7d5', 'd2d4', 'g8f6', 'c2c4', 'e7e6', 'b1c3', 'f8e7', 'c1g5', 'h7h6'],
        afterPvSan: ['d5', 'd4', 'Nf6', 'c4', 'e6', 'Nc3', 'Be7', 'Bg5', 'h6'],
        explanationLines: [
          'شرح مطوّل باللغة العربية لاختبار ضغط بيانات المباراة قبل الإرسال إلى Firestore مع تفاصيل إضافية عن الخطة والتكتيك والتقييم.',
          'مقارنة بين النقلة الملعوبة وأفضل نقلة مقترحة من المحرك مع توضيح أثرها على نسبة الفوز.',
        ],
      })),
      reviewReport: {
        summary: { verdict: 'VALID_TRUSTWORTHY' },
        white: { calibratedAccuracy: 88.4 },
        black: { calibratedAccuracy: 79.1 },
        moves: Array.from({ length: 136 }, (_, i) => ({
          ply: i + 1,
          color: i % 2 === 0 ? 'w' : 'b',
          classification: 'best',
          pv1San: ['Nf3', 'd5', 'd4', 'Nf6', 'c4', 'e6', 'Nc3', 'Be7', 'Bg5', 'h6'],
          pv2San: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O'],
          pv3San: ['d4', 'Nf6', 'c4', 'e6', 'Nf3', 'd5', 'Nc3', 'Be7'],
          explanationAr: 'شرح مطوّل بالعربية للنقلة يرفع حجم المستند فوق الحد المثالي للإرسال السريع عبر Firestore SDK.',
        })),
      },
    } as never;
    const raw175kBytes = new TextEncoder().encode(JSON.stringify(game175k)).length;
    assert.ok(raw175kBytes > 165_000, `Expected fixture >165KB, got ${raw175kBytes}`);
    const compact175k = sanitizeGameForCloud(game175k);
    assert.equal(compact175k.excluded, false);
    assert.equal(compact175k.compacted, true);
    assert.ok((compact175k.bytes ?? Infinity) <= MAX_GAME_DOC_BYTES, `Expected <=${MAX_GAME_DOC_BYTES}, got ${compact175k.bytes}`);
    const compact175kGame = compact175k.game as unknown as {
      moves?: Array<{ san: string }>;
      reviewReport?: { white?: { calibratedAccuracy?: number } };
    };
    assert.equal(compact175kGame.moves?.length, 136);
    assert.equal(compact175kGame.reviewReport?.white?.calibratedAccuracy, 88.4);

    const kasparovLike = {
      id: 'kasparov_topalov_1999',
      titleAr: 'كاسباروف ضد توبالوف',
      categoryAr: 'هجوم',
      expectedResult: '1-0',
      pgnResult: '1-0',
      pliesCount: 88,
      durationMs: 4200,
      whiteSummary: { calibratedAccuracy: 92.1, counts: { brilliant: 1, great: 1, blunder: 0, miss: 0, mistake: 0, inaccuracy: 0 } },
      blackSummary: { calibratedAccuracy: 81.4, counts: { brilliant: 0, great: 0, blunder: 1, miss: 0, mistake: 0, inaccuracy: 0 } },
      auditSummary: { verdict: 'trusted', passCount: 24, warnCount: 0, failCount: 0 },
      expectationFlags: { gameId: 'kasparov_topalov_1999', allPassed: true, flags: [] },
      keyMovesDetailed: [
        {
          ply: 1, moveNumber: 1, color: 'w', san: 'f3', uci: 'f2f3',
          classification: 'book', classificationRuleCode: 'book', bestMoveSan: 'e4',
          winLoss: 0, rawWinLoss: 8.2, cpLoss: 0, rawCpLoss: 85, isBook: true,
        },
        {
          ply: 47, moveNumber: 24, color: 'w', san: 'Rxd4', uci: 'd1d4',
          piece: 'r',
          classification: 'brilliant', classificationRuleCode: 'best_match', bestMoveSan: 'Rxd4',
          winLoss: 0, cpLoss: 0,
        },
        {
          ply: 49, moveNumber: 25, color: 'w', san: 'Rxe7', uci: 'e1e7',
          classification: 'great', classificationRuleCode: 'only_move(+253cp)',
          pvGapWin: 18.4, runnerUpSan: 'Qe2', bestMoveSan: 'Rxe7',
          winLoss: 0, cpLoss: 0,
        },
        {
          ply: 82, moveNumber: 41, color: 'b', san: 'Rc2#', uci: 'c8c2',
          classification: 'best', classificationRuleCode: 'checkmate_terminal', bestMoveSan: 'Ba3#',
          mateEvent: 'found_mate', mateBeforeWhite: -1, mateAfterWhite: 0,
          winLoss: 0, cpLoss: 0,
        },
      ],
      engineMeta: { targetDepth: 16, maxDepth: 28, avgMsPerPly: 95.2, engineCalls: 42 },
      fullReport: {
        moves: Array.from({ length: 88 }, (_, idx) => {
          const ply = idx + 1;
          return {
            ply,
            moveNumber: Math.ceil(ply / 2),
            color: ply % 2 === 1 ? 'w' : 'b',
            san: ply === 78 ? 'bxc4' : 'Nf3',
            uci: 'g1f3',
            classification: ply === 78 ? 'blunder' : 'good',
            classificationRuleCode: ply === 78 ? 'blunder_winloss' : 'good_winloss',
            bestMoveSan: 'Nf3',
            winLoss: ply === 78 ? 25.4 : 1.0,
            cpLoss: ply === 78 ? 310 : 12,
          };
        }),
      },
    };
    const md = buildBenchmarkGameMarkdown(kasparovLike);
    assert.ok(md.includes('Stats: Brilliant:1 Great:1 Blunder:1 Miss:0 Mistake:0 Inaccuracy:0 | Depth:16/28 | AvgMs:95 | EngineCalls:42'), `Missing stats line: ${md}`);
    assert.ok(md.includes('1 | w | f3 | book | -85cp (-8.2%w) | e4 | book_sideline'), `Missing book_sideline: ${md}`);
    assert.ok(md.includes('24 | w | Rxd4 | brilliant | 0cp (0.0%w) | Rxd4 | sacrifice(R,5p)'), `Missing sacrifice(R,5p): ${md}`);
    assert.ok(md.includes('25 | w | Rxe7 | great | 0cp (0.0%w) | Rxe7 | only_move(+18%w vs Qe2)'), `Missing normalized only_move %w: ${md}`);
    assert.ok(md.includes('41 | b | Rc2# | best | 0cp (0.0%w) | Rc2# | checkmate_terminal'), `Checkmate bestMove mismatch or unexpected M1 tag: ${md}`);
    assert.ok(!md.includes('found_mate(M1);checkmate_terminal'), `Terminal checkmate must not carry found_mate(M1): ${md}`);
    assert.ok(!md.includes('sacrifice(mat)'), `Should not emit generic sacrifice(mat): ${md}`);
    assert.ok(!md.includes('only_move(+253cp)'), `Should not emit cp-unit only_move: ${md}`);
    assert.ok(!md.includes('best_match'), `Should not emit generic best_match: ${md}`);
    assert.ok(md.includes('39 | b | bxc4 | blunder | -310cp (-25.4%w)'), `Missing late move past 38: ${md}`);
    assert.ok(md.includes('44 | b | Nf3 | good'), `Missing final ply 88: ${md}`);

    // Verify rev 408: BaseCalls/ProbeCalls stats, sentinel maxDepth >= 100 filtering, sacrifice(R@e1,5p), slower_mate(M4->M5)
    const rev408Game = {
      ...kasparovLike,
      engineMeta: {
        ...kasparovLike.engineMeta,
        maxDepth: 245,
        baseCalls: 30,
        probeCalls: 12,
      },
      keyMovesDetailed: [
        {
          ply: 58,
          moveNumber: 29,
          color: 'b',
          san: 'Bf8',
          classification: 'brilliant',
          classificationRuleCode: 'sacrifice(R@e1,5p)',
          bestMoveSan: 'Bf8',
          winLoss: 0.0,
          cpLoss: 0,
        },
        {
          ply: 72,
          moveNumber: 36,
          color: 'b',
          san: 'Ng3+',
          classification: 'best',
          classificationRuleCode: 'slower_mate(M4->M5)',
          mateEvent: 'slower_mate',
          mateBeforeWhite: -4,
          mateAfterWhite: -5,
          bestMoveSan: 'Ng3+',
          winLoss: 0.0,
          cpLoss: 0,
        },
      ],
      fullReport: {
        ...kasparovLike.fullReport,
        computeStats: { maxDepth: 245 },
        moves: [],
      },
    };
    const md408 = buildBenchmarkGameMarkdown(rev408Game);
    assert.ok(md408.includes('Depth:16/- |'), `Sentinel maxDepth 245 must be filtered: ${md408}`);
    assert.ok(md408.includes('BaseCalls:30 ProbeCalls:12'), `Missing BaseCalls/ProbeCalls split: ${md408}`);
    assert.ok(md408.includes('sacrifice(R@e1,5p)'), `Missing piece@square sacrifice tag: ${md408}`);
    assert.ok(md408.includes('slower_mate(M4->M5)'), `Missing slower_mate tag: ${md408}`);

    // Verify WARN_PARTIAL_FALLBACK (23/24, 0 fails, 1 warn, allPassed=true) still emits ## Failed Audits and 00_index.md (check_id)
    const warnSuite = {
      schemaVersion: '4.4',
      scriptRev: 409,
      jobId: 'warn_test',
      totalDurationMs: 5000,
      games: [
        {
          id: 'ding_gukesh_2024_g14',
          titleAr: 'دينغ ضد غوكيش',
          categoryAr: 'بطولة',
          expectedResult: '0-1',
          pgnResult: '0-1',
          pliesCount: 116,
          durationMs: 5000,
          whiteSummary: { calibratedAccuracy: 88.2 },
          blackSummary: { calibratedAccuracy: 92.4 },
          auditSummary: { verdict: 'WARN_PARTIAL_FALLBACK', passCount: 23, warnCount: 1, failCount: 0 },
          expectationFlags: { gameId: 'ding_gukesh_2024_g14', allPassed: true, flags: [] },
          keyMovesDetailed: [],
          fullReport: {
            audit: {
              checks: [
                {
                  id: 'single_tree_match',
                  status: 'warn',
                  expected: '100% root match',
                  actual: '1 fallback_next_pos',
                  affectedPlies: [109],
                  reasonAr: 'fallback_next_pos used once',
                },
              ],
            },
          },
        },
      ],
      microFens: [],
    } as never;
    const warnIndex = buildBenchmarkIndexMarkdown(warnSuite);
    assert.ok(warnIndex.includes('23/24(single_tree_match) | WARN_PARTIAL_FALLBACK'), `Expected (single_tree_match) in index: ${warnIndex}`);
    const warnMd = buildBenchmarkGameMarkdown((warnSuite as { games: unknown[] }).games[0] as never);
    assert.ok(warnMd.includes('## Failed Audits'), `Missing ## Failed Audits on WARN_PARTIAL_FALLBACK: ${warnMd}`);
    assert.ok(warnMd.includes('single_tree_match | warn | 100% root match | 1 fallback_next_pos | 109 | fallback_next_pos used once'), `Missing exact warn line: ${warnMd}`);

    // Verify rev 409 Stage 1: FailedSuiteChecks line on FAIL & duplicate/invalid mate-tag suppression
    const failSuite = {
      schemaVersion: '4.4',
      scriptRev: 409,
      jobId: 'suite_fail_test',
      totalDurationMs: 12000,
      gamesCount: 1,
      games: [
        {
          id: 'byrne_fischer_1956',
          titleAr: 'بيرن ضد فيشر',
          categoryAr: 'مباراة',
          expectedResult: '0-1',
          pgnResult: '0-1',
          pliesCount: 82,
          durationMs: 12000,
          whiteSummary: { calibratedAccuracy: 74.0 },
          blackSummary: { calibratedAccuracy: 94.0 },
          expectationFlags: { gameId: 'byrne_fischer_1956', allPassed: true, flags: [] },
          keyMovesDetailed: [
            {
              ply: 72,
              moveNumber: 36,
              color: 'b',
              san: 'Ng3+',
              classification: 'best',
              classificationRuleCode: 'found_mate(M5)',
              mateEvent: 'found_mate',
              mateDetailTag: 'found_mate(M4)',
              bestMoveSan: 'Ng3+',
              winLoss: 0.0,
              cpLoss: 0,
            },
            {
              ply: 74,
              moveNumber: 37,
              color: 'b',
              san: 'Bb4+',
              classification: 'best',
              classificationRuleCode: 'slower_mate(M4->M4)',
              mateEvent: 'slower_mate',
              mateDetailTag: 'slower_mate(M4->M4)',
              bestMoveSan: 'Bb4+',
              winLoss: 0.0,
              cpLoss: 0,
            },
          ],
        },
      ],
      microFens: [],
      crossGameAssertions: {
        resultHeaderMatchesExpected: true,
        zeroNetworkEvalRequests: true,
        singleTreeMatch100Percent: true,
        formulaOrderingValid: true,
        tagHygieneValid: true,
        determinism_smoke: false,
        allPassed: false,
        details: { determinism_smoke: ['ply 1: cpLoss 0 != 2'] },
      },
    } as never;
    const failIndex = buildBenchmarkIndexMarkdown(failSuite);
    assert.ok(failIndex.startsWith('Benchmark Suite | 1 | 12000 | FAIL\n') && failIndex.includes('\nFailedSuiteChecks: determinism_smoke | expected=true | actual=false'), `Missing FailedSuiteChecks line: ${failIndex}`);
    const byrneMd = buildBenchmarkGameMarkdown((failSuite as { games: unknown[] }).games[0] as never);
    assert.ok(byrneMd.includes('found_mate(M4)'), `Missing canonical found_mate(M4): ${byrneMd}`);
    assert.ok(!byrneMd.includes('found_mate(M5)'), `Duplicate found_mate(M5) leaked: ${byrneMd}`);
    assert.ok(!byrneMd.includes('slower_mate(M4->M4)'), `Invalid slower_mate(M4->M4) leaked: ${byrneMd}`);
  });

  it('supports expanded30 registry (09-38), strict chess.js PGN validation, scaled runtime budget, anomalies_summary.md, and missing_pgns.md', async () => {
    const {
      EXPANDED_BENCHMARK_GAMES,
      computeScaledRuntimeBudgetSec,
      matchAndValidateImportedPgns,
      validateBenchmarkPgnCandidate,
    } = await import('../benchmarkExpandedGames');
    const {
      buildAnomaliesSummaryMarkdown,
      buildBenchmarkMarkdownBundle,
      buildMissingPgnsMarkdown,
    } = await import('../benchmarkExport');

    assert.equal(EXPANDED_BENCHMARK_GAMES.length, 30);
    const ready = EXPANDED_BENCHMARK_GAMES.filter((g) => g.status === 'ready');
    const pending = EXPANDED_BENCHMARK_GAMES.filter((g) => g.status === 'pending_pgn_import');
    assert.equal(ready.length, 1);
    assert.equal(ready[0].id, '38_gibaud_lazard_1924');
    assert.equal(pending.length, 29);

    const v38 = validateBenchmarkPgnCandidate(ready[0].pgn, ready[0].result, ready[0].expectedPlies);
    assert.equal(v38.ok, true);
    assert.equal(v38.plies, 8);
    assert.equal(v38.result, '0-1');

    const badPgn = validateBenchmarkPgnCandidate('1. e4 e5 2. Qh5?? illegalmove 1-0', '1-0');
    assert.equal(badPgn.ok, false);

    const merged = matchAndValidateImportedPgns(ready[0].pgn);
    assert.equal(Object.keys(merged.matched).length, 1);
    assert.ok(merged.matched['38_gibaud_lazard_1924']);

    assert.equal(computeScaledRuntimeBudgetSec(271, true), 245);
    assert.equal(computeScaledRuntimeBudgetSec(80, true), 180);

    const miniSuite = {
      schemaVersion: '4.4',
      scriptRev: 412,
      jobId: 'bench_expanded_test',
      totalDurationMs: 5000,
      games: [],
      microFens: [],
      crossGameAssertions: {
        resultHeaderMatchesExpected: true,
        zeroNetworkEvalRequests: true,
        singleTreeMatch100Percent: true,
        formulaOrderingValid: true,
        tagHygieneValid: true,
        allPassed: true,
      },
    } as never;

    const anomMd = buildAnomaliesSummaryMarkdown(miniSuite, {
      suiteMode: 'all38',
      catalogGames: EXPANDED_BENCHMARK_GAMES,
    });
    assert.ok(anomMd.includes('SuiteMode:all38') && anomMd.includes('PendingPGNs:29'));
    assert.ok(anomMd.includes('pending_or_invalid_pgn | count=29'));

    const missingMd = buildMissingPgnsMarkdown(EXPANDED_BENCHMARK_GAMES);
    assert.ok(missingMd.startsWith('PendingPGNs | 29'));
    assert.ok(missingMd.includes('16_carlsen_nepo_2021_g6'));

    const bundle = buildBenchmarkMarkdownBundle(miniSuite, {
      suiteMode: 'expanded30',
      catalogGames: EXPANDED_BENCHMARK_GAMES,
    });
    assert.ok(bundle.files.length <= 10);
    assert.ok(bundle.files.some((f) => f.name === '00_index.md'));
    assert.ok(bundle.files.some((f) => f.name === '01_anomalies_and_microfens.md'));
    assert.ok(bundle.anomaliesContent.includes('PendingPGNs:29'));
  });

  it('rev 412: validates importer helpers, mammoth63 accounting, 12 legal weak_synthetic games, <=10 ZIP cap on 82 games, and correctness audits', async () => {
    const {
      stripLeadingNumericPrefix,
      formatIndexedGameId,
      splitPgnBlocksSafely,
      sanitizePgnMoveText,
      normalizeIrregularDate,
    } = await import('../benchmarkPgnImporter');
    const {
      MAMMOTH63_GAMES,
      MAMMOTH63_FEN_CHAPTERS,
      MAMMOTH63_INGESTION_STATS,
    } = await import('../mammoth63Data');
    const { WEAK_SYNTHETIC_GAMES } = await import('../weakSyntheticGames');
    const {
      MAX_ZIP_FILES,
      buildBenchmarkMarkdownBundle,
      runSuiteCorrectnessAudits,
    } = await import('../benchmarkExport');
    const { Chess } = await import('chess.js');

    // 1. Double-numeric ID fix
    assert.equal(stripLeadingNumericPrefix('38_gibaud_lazard_1924'), 'gibaud_lazard_1924');
    assert.equal(formatIndexedGameId(9, '38_gibaud_lazard_1924'), '09_gibaud_lazard_1924');

    // 2. PGN block splitter must NOT split inside {...} comments containing [Tag "..."]
    const tricky = '[Event "A"]\n[Result "1-0"]\n\n1. e4 { [Note "not a header"] } e5 1-0\n\n[Event "B"]\n[Result "0-1"]\n\n1. d4 d5 0-1\n';
    assert.equal(splitPgnBlocksSafely(tricky).length, 2);

    // 3. Sanitizer strips annotations, comments, variations, and NAGs
    const cleaned = sanitizePgnMoveText('1. e4! {great} (1. d4 d5) $1 e5? 1... c5 1-0');
    assert.equal(cleaned.includes('{'), false);
    assert.equal(cleaned.includes('$1'), false);
    assert.equal(cleaned.includes('('), false);

    // 4. Irregular date normalizer
    assert.equal(normalizeIrregularDate('1995.??.??').year, 1995);
    assert.equal(normalizeIrregularDate('1972').year, 1972);

    // 5. Mammoth63 ingestion accounting
    assert.equal(MAMMOTH63_INGESTION_STATS.totalBlocks, 64);
    assert.equal(MAMMOTH63_INGESTION_STATS.standardGames, 62);
    assert.equal(MAMMOTH63_INGESTION_STATS.fenChapters, 1);
    assert.equal(MAMMOTH63_INGESTION_STATS.duplicatesMerged, 1);
    assert.equal(MAMMOTH63_INGESTION_STATS.rejectedCount, 0);
    assert.equal(MAMMOTH63_GAMES.length, 62);
    assert.equal(MAMMOTH63_FEN_CHAPTERS.length, 1);

    // 6. All 12 weak_synthetic games are 100% legal in chess.js
    assert.equal(WEAK_SYNTHETIC_GAMES.length, 12);
    for (const wg of WEAK_SYNTHETIC_GAMES) {
      const c = new Chess();
      c.loadPgn(wg.pgn);
      assert.ok(c.history().length > 0, `Empty weak game: ${wg.id}`);
    }

    // 7. HARD <= 10 files cap in benchmark_reports.zip even with 82 games
    assert.equal(MAX_ZIP_FILES, 10);
    const bigGames = Array.from({ length: 82 }, (_, i) => ({
      id: `game_${String(i + 1).padStart(2, '0')}`,
      titleAr: `Game ${i + 1}`,
      expectedResult: '1-0',
      pgnResult: '1-0',
      durationMs: 100,
      whiteSummary: { calibratedAccuracy: 82.0 },
      blackSummary: { calibratedAccuracy: 74.0 },
      engineMeta: {
        engineCallCount: 12,
        probeBreakdown: { sac: 1, mate: 2, recap: 3, mpv: 4, other: 2 },
      },
      expectationFlags: { gameId: `game_${String(i + 1).padStart(2, '0')}`, allPassed: true, flags: [] },
      keyMovesDetailed: [],
      fullReport: { audit: { checks: [] }, moves: [] },
    }));
    const bigSuite = {
      schemaVersion: '4.4',
      scriptRev: 412,
      jobId: 'bench_82_cap_test',
      suiteMode: 'all_ready',
      totalDurationMs: 8400,
      gamesSumMs: 8200,
      microFensMs: 150,
      overheadMs: 50,
      games: bigGames,
      microFens: [],
      crossGameAssertions: {
        resultHeaderMatchesExpected: true,
        zeroNetworkEvalRequests: true,
        singleTreeMatch100Percent: true,
        formulaOrderingValid: true,
        tagHygieneValid: true,
        allPassed: true,
      },
    } as never;
    const bigBundle = buildBenchmarkMarkdownBundle(bigSuite);
    assert.ok(bigBundle.files.length <= 10, `Expected <= 10 files, got ${bigBundle.files.length}`);
    assert.equal(bigBundle.files[0].name, '00_index.md');
    assert.equal(bigBundle.files[1].name, '01_anomalies_and_microfens.md');

    // 8. runSuiteCorrectnessAudits catches double-numeric ID, invalid recapture, best+slower_mate, cp/win mismatch, timing drift
    const badAuditSuite = {
      schemaVersion: '4.4',
      scriptRev: 412,
      jobId: 'bench_bad_audit',
      totalDurationMs: 2000,
      gamesSumMs: 1000,
      microFensMs: 100,
      overheadMs: 50,
      games: [
        {
          id: '09_38_gibaud_lazard_1924',
          titleAr: 'Bad',
          expectedResult: '1-0',
          pgnResult: '1-0',
          durationMs: 1000,
          whiteSummary: { calibratedAccuracy: 50.0 },
          blackSummary: { calibratedAccuracy: 50.0 },
          expectationFlags: { gameId: '09_38_gibaud_lazard_1924', allPassed: true, flags: [] },
          keyMovesDetailed: [
            { ply: 1, moveNumber: 1, color: 'w', san: 'Qxd4', classification: 'best', classificationRuleCode: 'best_recapture', prevCap: false, prevTo: 'e5' },
            { ply: 2, moveNumber: 1, color: 'b', san: 'Bb4+', classification: 'best', mateEvent: 'slower_mate', evalDiffCp: 0, winLoss: 2.5 },
          ],
          fullReport: { audit: { checks: [] }, moves: [] },
        },
      ],
      microFens: [],
      crossGameAssertions: { allPassed: true },
    } as never;
    const auditRes = runSuiteCorrectnessAudits(badAuditSuite);
    assert.equal(auditRes.passed, false);
    assert.ok(auditRes.issues.some((x) => x.includes('double_numeric_id')));
    assert.ok(auditRes.issues.some((x) => x.includes('invalid_recapture')));
    assert.ok(auditRes.issues.some((x) => x.includes('best_with_slower_mate')));
    assert.ok(auditRes.issues.some((x) => x.includes('cp_win_mismatch')));
    assert.ok(auditRes.issues.some((x) => x.includes('timing_mismatch')));

    // 9. Minimal game shards: <=12 games emits 1 shard (3 files total)
    const eightBundle = buildBenchmarkMarkdownBundle({
      ...(bigSuite as Record<string, unknown>),
      games: bigGames.slice(0, 8),
    } as never);
    assert.equal(eightBundle.files.length, 3);
    assert.deepEqual(
      eightBundle.files.map((f) => f.name),
      ['00_index.md', '01_anomalies_and_microfens.md', '02_games_bundle_part1.md'],
    );

    // 10. dedupeGamesByCanonicalSanHash removes duplicate PGNs across differing IDs
    const { dedupeGamesByCanonicalSanHash } = await import('../benchmarkPgnImporter');
    const dedup = dedupeGamesByCanonicalSanHash([
      { id: 'mammoth_g64_fischer_spassky_1972', pgn: '[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0' },
      { id: '09_fischer_spassky_1972_g6', pgn: '[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0' },
      { id: '38_gibaud_lazard_1924', pgn: '[Result "0-1"]\n\n1. d4 Nf6 2. Nd2 e5 3. dxe5 Ng4 4. h3 Ne3 0-1' },
    ]);
    assert.equal(dedup.unique.length, 2);
    assert.equal(dedup.duplicatesRemoved, 1);

    // 11. rev 414: buildAnomaliesSummaryMarkdown skips probe_call_bloat for baseCalls <= 12,
    // exempts slower_mate from zero_loss_not_best, exempts mate transitions from eval_zero_winloss_nonzero,
    // and normalizes 38_gibaud_lazard_1924 -> gibaud_lazard_1924 across anomaly logs.
    const { buildAnomaliesSummaryMarkdown, buildBenchmarkIndexMarkdown } = await import('../benchmarkExport');
    const rev414Suite = {
      schemaVersion: '4.4',
      scriptRev: 414,
      jobId: 'bench_rev414_anomalies',
      suiteMode: 'all_ready',
      totalDurationMs: 1200,
      gamesSumMs: 1000,
      microFensMs: 150,
      overheadMs: 50,
      games: [
        {
          id: '38_gibaud_lazard_1924',
          tier: 'expanded30',
          titleAr: 'Gibaud vs Lazard',
          expectedResult: '0-1',
          pgnResult: '0-1',
          pliesCount: 8,
          durationMs: 250,
          engineMeta: { baseCalls: 8, probeCalls: 12 },
          whiteSummary: { calibratedAccuracy: 40.0 },
          blackSummary: { calibratedAccuracy: 95.0 },
          expectationFlags: { gameId: '38_gibaud_lazard_1924', allPassed: true, flags: [] },
          keyMovesDetailed: [],
          fullReport: { audit: { checks: [{ id: 'depth_multipv', status: 'warn', expected: 'ok', actual: 'low' }] }, moves: [] },
        },
        {
          id: 'byrne_fischer_1956',
          tier: 'core8',
          titleAr: 'Byrne vs Fischer',
          expectedResult: '0-1',
          pgnResult: '0-1',
          pliesCount: 82,
          durationMs: 750,
          engineMeta: { baseCalls: 40, probeCalls: 10 },
          whiteSummary: { calibratedAccuracy: 70.0 },
          blackSummary: { calibratedAccuracy: 95.0 },
          expectationFlags: { gameId: 'byrne_fischer_1956', allPassed: true, flags: [] },
          keyMovesDetailed: [
            { ply: 71, moveNumber: 36, color: 'w', san: 'Kf1', classification: 'mistake', evalDiffCp: 0, winLoss: 4.0, evalBeforeWhiteCp: -1010, evalAfterWhiteCp: -10000, mateAfterWhite: -5 },
            { ply: 74, moveNumber: 37, color: 'b', san: 'Bb4+', classification: 'excellent', mateEvent: 'slower_mate', mateDetailTag: 'slower_mate(M4->M5)', evalDiffCp: 0, winLoss: 0.0 },
          ],
          fullReport: { audit: { checks: [] }, moves: [] },
        },
      ],
      microFens: [],
      crossGameAssertions: { allPassed: true },
    } as never;
    const rev414Index = buildBenchmarkIndexMarkdown(rev414Suite);
    assert.ok(rev414Index.includes('Tiers: expanded30:1 | core8:1'), `Missing tier breakdown: ${rev414Index}`);
    const rev414Anom = buildAnomaliesSummaryMarkdown(rev414Suite);
    assert.ok(rev414Anom.includes('probe_call_bloat | count=0'), `probe_call_bloat should be skipped when baseCalls<=12: ${rev414Anom}`);
    assert.ok(rev414Anom.includes('eval_zero_winloss_nonzero | count=0'), `Mate transition should be exempt: ${rev414Anom}`);
    assert.ok(rev414Anom.includes('zero_loss_not_best | count=0'), `slower_mate should be exempt: ${rev414Anom}`);
    assert.ok(rev414Anom.includes('audit_fail_or_warn | count=1 | games=gibaud_lazard_1924'), `Expected normalized game id: ${rev414Anom}`);

    // 12. rev 415 checks: legal kqk_win FEN, formatEvalToken M#, allowed_mate exemption in isZeroLossViolation, unique ZIP entries
    const { BENCHMARK_MICRO_FENS } = await import('../benchmarkGames');
    const { formatEvalToken, isZeroLossViolation, buildStoreZip } = await import('../benchmarkExport');
    const kqkMicro = BENCHMARK_MICRO_FENS.find((m) => m.id === 'kqk_win');
    assert.ok(kqkMicro && kqkMicro.fen === '8/8/8/8/4k3/8/3Q4/4K3 w - - 0 1');
    assert.equal(formatEvalToken(9997, 3), 'M3');
    assert.equal(formatEvalToken(-9997, -3), '-M3');
    assert.equal(formatEvalToken(9996, null), 'M4');
    assert.equal(isZeroLossViolation({ classification: 'mistake', mateEvent: 'allowed_mate', evalDiffCp: 0, winLoss: 0.0 }), false);
    assert.equal(isZeroLossViolation({ classification: 'excellent', mateEvent: null, evalDiffCp: 0, winLoss: 0.0 }), true);
    const dedupZip = buildStoreZip([
      { name: '01_anomalies_and_microfens.md', content: 'first' },
      { name: '01_anomalies_and_microfens.md', content: 'second' },
    ]);
    assert.ok(dedupZip.byteLength > 0);
  });

  it('ships clean ChessLab v6.0 (rev 600) bundle with 4 atomic state files, unified workflow, and 6-button silent Worker', async () => {
    const {
      isProtectedRuntimePath,
      isCreateIfMissingStatePath,
      syncAllLabFilesToGitHub,
    } = await import('../../components/lab/githubSyncService');
    const { LAB_BUNDLE_FILES, LAB_BUNDLE_SCRIPT_REV } = await import('../../components/lab/labBundle');
    assert.equal(LAB_BUNDLE_SCRIPT_REV, 800);
    assert.equal(isProtectedRuntimePath('lab/state/control.json'), true);
    assert.equal(isCreateIfMissingStatePath('lab/state/state.json'), true);
    assert.equal(isCreateIfMissingStatePath('lab/state/defects.json'), true);
    assert.equal(isCreateIfMissingStatePath('lab/state/seen_hashes.json'), true);

    const forbiddenLegacyPaths = [
      'lab/pool/unified_games.jsonl',
      'lab/scripts/evolution_loop.py',
      'lab/scripts/patch_writer.py',
      'lab/state/digest.json',
      'lab/state/learning_log.jsonl',
      'lab/state/hourly_audit.json',
      'lab/state/tuned_params.json',
      'lab/state/remote_control.json',
      '.github/workflows/auto-evolution.yml',
      '.github/workflows/hourly-auditor.yml',
      '.github/workflows/match-factory.yml',
      '.github/workflows/telegram-actions.yml',
      '.github/workflows/telegram-command-center.yml',
      '.github/workflows/auto-loop.yml',
      '.github/workflows/game-factory.yml',
    ];
    for (const bad of forbiddenLegacyPaths) {
      assert.equal(LAB_BUNDLE_FILES.some((f) => f.path === bad), false, `Legacy file must not be bundled: ${bad}`);
      assert.equal(fs.existsSync(path.resolve(process.cwd(), bad)), false, `Legacy file must be deleted from disk: ${bad}`);
    }

    const stateDirEntries = fs.readdirSync(path.resolve(process.cwd(), 'lab/state')).sort();
    assert.deepEqual(stateDirEntries, ['control.json', 'defects.json', 'seen_hashes.json', 'state.json']);

    // Mock localStorage in Node test env
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    };
    try {
      const missingState = 'lab/state/defects.json';
      const existingState = 'lab/state/state.json';
      const putPaths: string[] = [];
      const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const m = (init?.method || 'GET').toUpperCase();
        const idx = u.indexOf('/contents/');
        const rest = idx >= 0 ? u.slice(idx + '/contents/'.length).split('?')[0] : u;
        const p = decodeURIComponent(rest);
        if (m === 'GET') {
          if (p === missingState) {
            return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ sha: 'cccccccccccccccccccccccccccccccccccccccc' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        putPaths.push(p);
        return new Response(JSON.stringify({ content: { sha: 'dddddddddddddddddddddddddddddddddddddddd' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const res = await syncAllLabFilesToGitHub({
        settings: {
          githubOwner: 'omarshomann-blip',
          githubRepo: 'anlayzer',
          githubBranch: 'main',
          githubToken: ['ghp', 'dummy', 'token', 'for', 'unit', 'test', '000000'].join('_'),
        },
        branch: 'main',
        force: true,
        fetchImpl: mockFetch as typeof fetch,
      });

      assert.equal(res.ok, true);
      assert.equal(putPaths.includes(missingState), true, 'Missing lab/state file (404) must be created once');
      assert.equal(putPaths.includes(existingState), false, 'Existing lab/state file (200) must NOT be overwritten');
      assert.equal(putPaths.includes('scripts/analyze_pgn.py'), true, 'scripts/analyze_pgn.py must be synced with Lab rev 600');
      assert.equal(putPaths.includes('scripts/review_config.json'), true);
      assert.equal(putPaths.includes('scripts/golden_test.py'), true);
      assert.equal(putPaths.includes('scripts/benchmark_runner.py'), true);
      assert.equal(putPaths.includes('src/review/math.ts'), true);
      assert.equal(putPaths.includes('src/review/classifier.ts'), true, 'src/review/classifier.ts must be synced with Lab rev 600');
      assert.equal(putPaths.includes('cloudflare/worker.js'), true);
      assert.equal(putPaths.includes('.github/workflows/chesslab-loop.yml'), true);

      const bundledAnalyzePy = LAB_BUNDLE_FILES
        .filter((f) => f.path === 'scripts/analyze_pgn.py' || f.path.startsWith('scripts/analyzer_core/'))
        .map((f) => f.content)
        .join('\n');
      assert.equal(bundledAnalyzePy.includes('D-50F0E3F8'), true, 'Bundled analyzer must include D-50F0E3F8 evalDiffCp fix');
      assert.equal(bundledAnalyzePy.includes('clamp(0, 2000, bm_c - am_c)'), true);

      const workerSrc = fs.readFileSync(path.resolve(process.cwd(), 'cloudflare/worker.js'), 'utf8');
      const loopYml = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/chesslab-loop.yml'), 'utf8');
      assert.equal(workerSrc.includes('raw.githubusercontent.com'), false);
      assert.equal(workerSrc.includes('cacheEverything: false'), true);
      assert.equal(/fetchImpl\([^)]*cache\s*:/.test(workerSrc), false, 'worker.js must never pass cache: in fetch options');
      assert.equal(workerSrc.includes('computeLiveAnalyzerHash'), true);
      assert.equal(workerSrc.includes('fetchActiveWorkflowRun'), true);
      assert.equal(workerSrc.includes('is_persistent: true'), true);
      for (const btn of ['تشغيل / استئناف', 'إيقاف مؤقت', 'الحالة الحية', 'فحص المفاتيح', 'اصنع برومبت الآن', 'الأخطاء الحالية']) {
        assert.equal(workerSrc.includes(btn), true, `Missing required button: ${btn}`);
      }
      for (const oldBtn of ['آخر مراجعة', 'ملخص اليوم', 'تشغيل دورة', 'مراجعة فورية', 'اختبار المفاتيح']) {
        assert.equal(workerSrc.includes(oldBtn), false, `Old button must be removed: ${oldBtn}`);
      }
      const rkMatch = workerSrc.match(/export const REPLY_KEYBOARD = \{[\s\S]*?\};/);
      assert.ok(rkMatch, 'REPLY_KEYBOARD must be exported');
      assert.equal(rkMatch[0].includes('تراجع'), false, 'REPLY_KEYBOARD must keep exactly the 6 main buttons without تراجع');
      assert.equal(loopYml.includes('|| true'), false, 'chesslab-loop.yml must not mask failures with || true');
      assert.equal(/^\s*push\s*:/m.test(loopYml), false, 'chesslab-loop.yml must NOT trigger directly on push (runs via workflow_run after Golden Tests)');
      assert.equal(loopYml.includes('workflow_run:'), true, 'chesslab-loop.yml must trigger via workflow_run');
      assert.equal(loopYml.includes('"ChessLab Golden Tests"'), true);
      assert.equal(loopYml.includes('verify_new_update'), true);
      assert.equal(loopYml.includes('python3 -u -m lab.main'), true);
    } finally {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });

  it('fixes P-002-20261226 classification regressions (Win%-first, zero-loss best, miss tightening, allowed_mate)', () => {
    const mkEval = (cpWhite: number | null, mateWhite: number | null, bestMoveUci: string, depth = 16) =>
      ({
        index: 0,
        fen: '',
        fenKey4: '',
        turn: 'w' as const,
        valid: true,
        isTerminal: false,
        terminalType: null,
        terminalReason: null,
        cpWhite,
        mateWhite,
        scoreSource: 'stockfish' as const,
        scoreText: '',
        winPercentWhite: 50,
        winPercentMover: 50,
        bestMoveUci,
        bestMoveSan: null,
        depth,
        nodes: null,
        nps: null,
        timeMs: null,
        multiPV: 2,
        pv: [bestMoveUci],
        pvSan: [],
        pv2: [],
        pv2San: [],
        pv3: [],
        pv3San: [],
        pv4: [],
        pv4San: [],
        bestScoreCpWhite: cpWhite,
        secondBestScoreCpWhite: null,
        secondBestMateWhite: null,
        thirdBestScoreCpWhite: null,
        thirdBestMateWhite: null,
        fourthBestScoreCpWhite: null,
        fourthBestMateWhite: null,
        evalSource: 'engine' as const,
        tablebase: null,
        openingName: null,
        openingEco: null,
        isBook: false,
        materialTrace: null,
      }) as unknown as Parameters<typeof classifyMoveDeterministically>[0]['evalBefore'];

    // D-8AE2149D: ply 30 Bxb2, winLoss=11.89, cpLoss=130 -> inaccuracy (never miss)
    const r8ae = classifyMoveDeterministically({
      fenBefore: '2rqk1n1/1b2pp2/pn1p2p1/1p5N/3bP2P/5P2/PPPQ4/1K1R1BNR b - - 0 15',
      fenAfter: '2rqk1n1/1b2pp2/pn1p2p1/1p5N/4P2P/5P2/PbPQ4/1K1R1BNR w - - 0 16',
      mover: 'b',
      playedUci: 'd4b2',
      playedSan: 'Bxb2',
      piece: 'b',
      captured: 'p',
      legalMovesCount: 25,
      isBook: false,
      evalBefore: mkEval(-200, null, 'd8c7'),
      evalAfter: mkEval(-70, null, 'b1b2'),
      winBefore: 68.0,
      winAfter: 56.11,
      winLoss: 11.89,
      cpLoss: 130,
      opponentPrevWinLoss: 15.0,
      mateEvent: null,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(r8ae.classification, 'inaccuracy');

    // D-4CA7EDDA: ply 40 Rc3, winLoss=0.92, cpLoss=16 -> excellent (never inaccuracy)
    const r4ca = classifyMoveDeterministically({
      fenBefore: '2r1k1n1/1b2pp2/p2p2p1/qp6/4PN1P/3Q1P2/nKP5/3R1BNR b - - 1 20',
      fenAfter: '4k1n1/1b2pp2/p2p2p1/qp6/4PN1P/2rQ1P2/nKP5/3R1BNR w - - 2 21',
      mover: 'b',
      playedUci: 'c8c3',
      playedSan: 'Rc3',
      piece: 'r',
      legalMovesCount: 22,
      isBook: false,
      evalBefore: mkEval(-550, null, 'c8c4'),
      evalAfter: mkEval(-534, null, 'b2a1'),
      winBefore: 90.0,
      winAfter: 89.08,
      winLoss: 0.92,
      cpLoss: 16,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(r4ca.classification, 'excellent');

    // D-AB65FC87: ply 57 Bc2, winLoss=3.03, cpLoss=88 -> excellent (never inaccuracy)
    const rab6 = classifyMoveDeterministically({
      fenBefore: '4k3/1b2pp2/p2p1np1/1p6/4Pq1P/3B1P2/8/RK4NR w - - 2 29',
      fenAfter: '4k3/1b2pp2/p2p1np1/1p6/4Pq1P/5P2/2B5/RK4NR b - - 3 29',
      mover: 'w',
      playedUci: 'd3c2',
      playedSan: 'Bc2',
      piece: 'b',
      legalMovesCount: 18,
      isBook: false,
      evalBefore: mkEval(-350, null, 'b1c2'),
      evalAfter: mkEval(-438, null, 'd6d5'),
      winBefore: 12.0,
      winAfter: 8.97,
      winLoss: 3.03,
      cpLoss: 88,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(rab6.classification, 'excellent');

    // D-99C47F8B: ply 83 Rxc3, winLoss=3.53, cpLoss=109 -> good (never mistake)
    const r99c = classifyMoveDeterministically({
      fenBefore: '4k3/4pp2/p5p1/1pqb2N1/3R3P/2nR1P2/2B5/2K5 w - - 5 42',
      fenAfter: '4k3/4pp2/p5p1/1pqb2N1/3R3P/2R2P2/2B5/2K5 b - - 0 42',
      mover: 'w',
      playedUci: 'd3c3',
      playedSan: 'Rxc3',
      piece: 'r',
      captured: 'n',
      legalMovesCount: 15,
      isBook: false,
      evalBefore: mkEval(-260, null, 'c1b2'),
      evalAfter: mkEval(-369, null, 'c5c3'),
      winBefore: 18.0,
      winAfter: 14.47,
      winLoss: 3.53,
      cpLoss: 109,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(r99c.classification, 'good');

    // D-D01AE79C & D-577BA165: zero loss & 0 cpLoss without mateEvent -> best (never blunder/mistake)
    const rd01 = classifyMoveDeterministically({
      fenBefore: '4k3/5p2/p3pqp1/3b4/1p3P2/1BR5/1K6/8 w - - 0 48',
      fenAfter: '4k3/5p2/p3pqp1/3B4/1p3P2/2R5/1K6/8 b - - 0 48',
      mover: 'w',
      playedUci: 'b3d5',
      playedSan: 'Bxd5',
      piece: 'b',
      captured: 'b',
      legalMovesCount: 10,
      isBook: false,
      evalBefore: mkEval(900, null, 'b3c2'),
      evalAfter: mkEval(900, null, 'f6c3'),
      winBefore: 98.0,
      winAfter: 98.0,
      winLoss: 0.0,
      cpLoss: 0,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(rd01.classification, 'best');

    const r577 = classifyMoveDeterministically({
      fenBefore: '8/4kp2/p3pqp1/3B4/1p3P2/2R5/1K6/8 w - - 1 49',
      fenAfter: '8/4kp2/p3pqp1/3B4/1p3P2/2R5/8/1K6 b - - 2 49',
      mover: 'w',
      playedUci: 'b2b1',
      playedSan: 'Kb1',
      piece: 'k',
      legalMovesCount: 10,
      isBook: false,
      evalBefore: mkEval(900, null, 'b2a2'),
      evalAfter: mkEval(900, null, 'e6d5'),
      winBefore: 98.0,
      winAfter: 98.0,
      winLoss: 0.0,
      cpLoss: 0,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(r577.classification, 'best');

    // D-12177701: Kf1 allowing forced mate -> blunder with allowed_mate
    const r121 = classifyMoveDeterministically({
      fenBefore: '1rq2bk1/5ppp/8/8/1P6/PR1pr2P/5PR1/3NK3 w - - 0 34',
      fenAfter: '1rq2bk1/5ppp/8/8/1P6/PR1pr2P/5PR1/3N1K2 b - - 1 34',
      mover: 'w',
      playedUci: 'e1f1',
      playedSan: 'Kf1',
      piece: 'k',
      legalMovesCount: 5,
      isBook: false,
      evalBefore: mkEval(-100, null, 'd1e3'),
      evalAfter: mkEval(null, -4, 'c8c1'),
      winBefore: 40.0,
      winAfter: 0.0,
      winLoss: 40.0,
      cpLoss: 900,
      mateEvent: 'allowed_mate',
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(r121.classification, 'blunder');

    // D-77688871 & D-69852FFD: lost_mate_to_position stays miss when detected
    const r776 = classifyMoveDeterministically({
      fenBefore: '1rq2bk1/5ppp/8/8/1P6/PR1pr2P/5PR1/3N1K2 b - - 1 34',
      fenAfter: '1rq2bk1/5ppp/8/8/1P6/PR1p3r/5PR1/3N1K2 w - - 0 35',
      mover: 'b',
      playedUci: 'e3h3',
      playedSan: 'Rxh3',
      piece: 'r',
      captured: 'p',
      legalMovesCount: 14,
      isBook: false,
      evalBefore: mkEval(null, -3, 'c8c1'),
      evalAfter: mkEval(-1200, null, 'g2g1'),
      winBefore: 100.0,
      winAfter: 99.12,
      winLoss: 0.88,
      cpLoss: 0,
      mateEvent: 'lost_mate_to_position',
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(r776.classification, 'miss');
  });

  it('fixes P-003-20261226 oracle draw-hold, horizon-shifted mate, horizonProtected skip, and latest-evidence refresh', async () => {
    const { getLabBundleFile } = await import('../../components/lab/labBundle');
    const oracleFile = getLabBundleFile('lab/core/oracle_verifier.py');
    const promptFile = getLabBundleFile('lab/core/prompt_builder.py');
    assert.ok(oracleFile, 'oracle_verifier.py must be in labBundle');
    assert.ok(promptFile, 'prompt_builder.py must be in labBundle');

    const oracleSrc = oracleFile.content;
    // D-971D546A: never use 2-fold repetition or blind draw-hold override ignoring win_loss
    assert.equal(oracleSrc.includes('board.is_repetition(2)'), false);
    assert.equal(oracleSrc.includes('board.is_repetition(3)'), true);
    assert.equal(oracleSrc.includes('board.can_claim_fifty_moves()'), true);
    assert.equal(oracleSrc.includes('if is_legal_draw_hold and mate_event is None and win_loss <= good_max:'), true);

    // D-7A5D4AB2 / D-77688871 / D-69852FFD: horizon-shifted crushing mate -> slower_mate (never false miss)
    assert.equal(oracleSrc.includes('elif win_loss >= 0.07 or cp_loss >= 150.0 or wa < 0.90:'), true);
    assert.equal(oracleSrc.includes('mate_event = "slower_mate"'), true);

    // D-4CA7EDDA: non-best win_loss <= best_max returns 'excellent', not misleading 'best'
    assert.equal(oracleSrc.includes('return "best" if win_loss == 0.0 else "excellent"'), true);

    // Skip horizon-unstable oracle_cls_gap & attach two-sided numeric evidence
    assert.equal(oracleSrc.includes('if _is_severity_gap(a_cls, o_cls) and not om.get("horizonProtected"):'), true);
    assert.equal(oracleSrc.includes('"analyzerWinLoss": mv.get("winLoss")'), true);
    assert.equal(oracleSrc.includes('"oracleHorizonProtected": bool(om.get("horizonProtected"))'), true);

    // prompt_builder refreshes rec["evidence"] to latest occurrence (while keeping firstEvidence separately)
    assert.equal(promptFile.content.includes('rec["evidence"] = raw_ev'), true);
    assert.equal(promptFile.content.includes('rec["firstEvidence"] = rec["evidence"]'), true);
    assert.equal(promptFile.content.includes('rec["lastGameId"] = game_id'), true);
  });

  it('verifies unified v6.0 upgrade: pure-proxy worker.js, check-keys.yml, shared AI client single-fetch cache, D-45E46FBC, numeric promptSeq', async () => {
    const { getLabBundleFile, LAB_BUNDLE_FILES } = await import('../../components/lab/labBundle');
    const { CHESSLAB_LOOP_YML_V6, CHECK_KEYS_YML_V6, DEPLOY_WORKER_YML_V6 } = await import('../../components/lab/workflowTemplates');

    assert.equal(LAB_BUNDLE_FILES.length, 61);
    const protectedFiles = [
      'lab/state/control.json',
      'lab/state/state.json',
      'lab/state/defects.json',
      'lab/state/seen_hashes.json',
      'tuned_params.json',
      'lab/data/holdout/holdout_games.json',
    ];
    for (const pf of protectedFiles) {
      assert.equal(getLabBundleFile(pf)?.createIfMissingOnly, true, `${pf} must stay createIfMissingOnly`);
    }
    const alwaysSyncedCodeFiles = [
      'lab/tuner/__init__.py',
      'lab/tuner/metrics.py',
      'lab/tuner/build_corpus.py',
      'lab/tuner/optimizer.py',
      'lab/tuner/run_daily.py',
      'scripts/canary_suite.py',
      'scripts/notify_telegram.py',
    ];
    for (const cf of alwaysSyncedCodeFiles) {
      assert.notEqual(getLabBundleFile(cf)?.createIfMissingOnly, true, `${cf} must NOT be createIfMissingOnly`);
    }

    // workflowTemplates byte-for-byte parity
    const loopDisk = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/chesslab-loop.yml'), 'utf8');
    const checkKeysDisk = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/check-keys.yml'), 'utf8');
    const deployDisk = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/deploy-worker.yml'), 'utf8');
    assert.equal(CHESSLAB_LOOP_YML_V6, loopDisk);
    assert.equal(CHECK_KEYS_YML_V6, checkKeysDisk);
    assert.equal(DEPLOY_WORKER_YML_V6, deployDisk);
    assert.equal(checkKeysDisk.includes('workflow_dispatch:'), true);
    assert.equal(checkKeysDisk.includes('fetch-depth: 1'), true);
    assert.equal(checkKeysDisk.includes('python3 -m lab.core.check_keys'), true);
    assert.equal(checkKeysDisk.includes('stockfish'), false);
    assert.equal(checkKeysDisk.includes('|| true'), false);
    assert.equal(deployDisk.includes('GEMINI_API_KEY'), false);
    assert.equal(deployDisk.includes('GROQ_API_KEY'), false);
    assert.equal(deployDisk.includes('OPENROUTER_API_KEY'), false);

    // D-45E46FBC: is_best checked BEFORE allowed_mate/missed_mate/lost_mate_to_position
    const oracleSrc = getLabBundleFile('lab/core/oracle_verifier.py')!.content;
    const idxIsBest = oracleSrc.indexOf('if is_best:');
    const idxAllowedMate = oracleSrc.indexOf('if mate_event == "allowed_mate":');
    assert.ok(idxIsBest > 0 && idxAllowedMate > idxIsBest, 'is_best MUST precede allowed_mate');
    assert.equal(oracleSrc.includes('"oracleMateIn": o_mate_in'), true);

    // Numeric sequential prompt naming + ratings + Oracle-first gate + protected raw evidence
    const promptSrc = getLabBundleFile('lab/core/prompt_builder.py')!.content;
    assert.equal(promptSrc.includes('prompt_seq = int(state.get("promptSeq") or 0) + 1'), true);
    assert.equal(promptSrc.includes('get_numbered_prompt_path(prompt_seq)'), true);
    assert.equal(promptSrc.includes('send_telegram_document(numbered_path, caption)'), true);
    assert.equal(promptSrc.includes('MISSING_LABEL = "غير متوفر في اللقطة"'), true);
    assert.equal(promptSrc.includes('## بوابة المرجع أولاً (Oracle-First Gate Warnings)'), true);
    assert.equal(promptSrc.includes('## الأدلة الخام المحمية برمجياً'), true);

    // storage.py AQ. redaction & promptSeq monotonic max merge
    const storageSrc = getLabBundleFile('lab/core/storage.py')!.content;
    assert.equal(storageSrc.includes('AQ\\.[0-9A-Za-z\\-_]{16,}'), true);
    assert.equal(storageSrc.includes('merged["promptSeq"] = max('), true);

    // ai_reviewer.py single-fetch-per-run model cache, x-goog-api-key, OpenRouter :free & openrouter/free, shared check_all_ai_keys
    const aiSrc = getLabBundleFile('lab/core/ai_reviewer.py')!.content;
    assert.equal(aiSrc.includes('"x-goog-api-key": api_key'), true);
    assert.equal(aiSrc.includes('?key='), false);
    assert.equal(aiSrc.includes('cache_key = f"gemini_models:{api_version}"'), true);
    assert.equal(aiSrc.includes('cache_key = "groq_models"'), true);
    assert.equal(aiSrc.includes('catalog_key = "or_models_catalog"'), true);
    assert.equal(aiSrc.includes('openrouter/free'), true);
    assert.equal(aiSrc.includes('def check_all_ai_keys('), true);
    assert.equal(aiSrc.includes('def format_key_check_report_ar('), true);

    // check_keys.py parity & zero state writes
    const ckDisk = fs.readFileSync(path.resolve(process.cwd(), 'lab/core/check_keys.py'), 'utf8');
    assert.equal(getLabBundleFile('lab/core/check_keys.py')?.content, ckDisk);
    assert.equal(ckDisk.includes('check_all_ai_keys'), true);
    assert.equal(ckDisk.includes('finally:'), true);
    assert.equal(ckDisk.includes('save_state'), false);

    // worker.js MUST be a pure 6-button Telegram proxy with ZERO AI calls or AI secrets
    const workerDisk = fs.readFileSync(path.resolve(process.cwd(), 'cloudflare/worker.js'), 'utf8');
    assert.equal(getLabBundleFile('cloudflare/worker.js')?.content, workerDisk);
    const workerCodeOnly = workerDisk.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.equal(/\bcache\s*:/.test(workerCodeOnly), false, 'worker.js must never use cache: in fetch options');
    assert.equal(workerCodeOnly.includes('generativelanguage.googleapis.com'), false);
    assert.equal(workerCodeOnly.includes('api.groq.com'), false);
    assert.equal(workerCodeOnly.includes('openrouter.ai'), false);
    assert.equal(workerCodeOnly.includes('GEMINI_API_KEY'), false);
    assert.equal(workerCodeOnly.includes('GROQ_API_KEY'), false);
    assert.equal(workerCodeOnly.includes('OPENROUTER_API_KEY'), false);
    assert.equal(workerCodeOnly.includes('handleFreeTextAdvisor'), false);
    assert.equal(workerCodeOnly.includes('check-keys.yml'), true);
    assert.equal(workerDisk.includes('AQ\\.[0-9A-Za-z\\-_]{16,}'), true);
  });

  it('verifies unified v6.0+420 fix: constitution, evidence schema lock, fact-check gate, open blocker pinning, hash-scoped 5-game escalation & timeouts', async () => {
    const { getLabBundleFile } = await import('../../components/lab/labBundle');
    const mkEval = (cpWhite: number | null, mateWhite: number | null, bestMoveUci: string) =>
      ({
        cpWhite,
        mateWhite,
        winPercentWhite: 50,
        winPercentMover: 50,
        bestMoveUci,
        bestMoveSan: null,
        depth: 16,
        nodes: 500000,
        nps: null,
        timeMs: null,
        multiPV: 2,
        pv: [bestMoveUci],
        pvSan: [],
        pv2: [],
        pv2San: [],
        pv3: [],
        pv3San: [],
        pv4: [],
        pv4San: [],
        bestScoreCpWhite: cpWhite,
        secondBestScoreCpWhite: null,
        secondBestMateWhite: null,
        thirdBestScoreCpWhite: null,
        thirdBestMateWhite: null,
        fourthBestScoreCpWhite: null,
        fourthBestMateWhite: null,
        evalSource: 'engine' as const,
        tablebase: null,
        openingName: null,
        openingEco: null,
        isBook: false,
        materialTrace: null,
      }) as unknown as Parameters<typeof classifyMoveDeterministically>[0]['evalBefore'];

    // D-8AE2149D: Bc5 ply 86 — still comfortably winning (>65%, wl < 22%) must NOT be penalized as 'miss'
    // on an unpunished opponent error; oracle 10.18% / 214cp classifies as 'inaccuracy'.
    const d8Oracle = classifyMoveDeterministically({
      fenBefore: '8/5pk1/3b2p1/8/8/5Q2/5PP1/6K1 b - - 0 43',
      fenAfter: '8/5pk1/6p1/2b5/8/5Q2/5PP1/6K1 w - - 1 44',
      mover: 'b',
      playedUci: 'd6c5',
      playedSan: 'Bc5',
      piece: 'b',
      legalMovesCount: 15,
      isBook: false,
      evalBefore: mkEval(-480, null, 'g7f8'),
      evalAfter: mkEval(-266, null, 'f3c3'),
      winBefore: 85.0,
      winAfter: 74.82,
      winLoss: 10.18,
      cpLoss: 214,
      mateEvent: null,
      opponentPrevWinLoss: 25.0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(d8Oracle.classification, 'inaccuracy');
    assert.notEqual(d8Oracle.classification, 'miss');

    // Preserve classic golden test: winBefore=65, winAfter=50 (<=65%), winLoss=15, opp blunder -> miss
    const goldenMiss = classifyMoveDeterministically({
      fenBefore: '8/5pk1/3b2p1/8/8/5Q2/5PP1/6K1 w - - 0 43',
      fenAfter: '8/5pk1/3b2p1/8/8/5Q2/5PP1/5K2 b - - 1 43',
      mover: 'w',
      playedUci: 'g1f1',
      playedSan: 'Kf1',
      piece: 'k',
      legalMovesCount: 15,
      isBook: false,
      evalBefore: mkEval(180, null, 'f3c3'),
      evalAfter: mkEval(0, null, 'd6e5'),
      winBefore: 65.0,
      winAfter: 50.0,
      winLoss: 15.0,
      cpLoss: 180,
      mateEvent: null,
      opponentPrevWinLoss: 22.0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(goldenMiss.classification, 'miss');

    // D-4CA7EDDA: Kg2 ply 53 — borderline 4.36% / 77cp must NOT trip clearCpInaccuracy (raised to >=100cp below 5%)
    const d4Borderline = classifyMoveDeterministically({
      fenBefore: '8/5pk1/3b2p1/8/8/5Q2/5PP1/6K1 w - - 0 27',
      fenAfter: '8/5pk1/3b2p1/8/8/5Q2/5PK1/8 b - - 1 27',
      mover: 'w',
      playedUci: 'g1g2',
      playedSan: 'Kg2',
      piece: 'k',
      legalMovesCount: 12,
      isBook: false,
      evalBefore: mkEval(110, null, 'f3c3'),
      evalAfter: mkEval(33, null, 'd6e5'),
      winBefore: 60.0,
      winAfter: 55.64,
      winLoss: 4.36,
      cpLoss: 77,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(d4Borderline.classification, 'good');
    assert.notEqual(d4Borderline.classification, 'inaccuracy');

    // Exact bestMove -> 'best'
    const d4Best = classifyMoveDeterministically({
      fenBefore: '8/5pk1/3b2p1/8/8/5Q2/5PP1/6K1 w - - 0 27',
      fenAfter: '8/5pk1/3b2p1/8/8/5Q2/5PK1/8 b - - 1 27',
      mover: 'w',
      playedUci: 'g1g2',
      playedSan: 'Kg2',
      piece: 'k',
      legalMovesCount: 12,
      isBook: false,
      evalBefore: mkEval(110, null, 'g1g2'),
      evalAfter: mkEval(110, null, 'd6e5'),
      winBefore: 60.0,
      winAfter: 60.0,
      winLoss: 0.0,
      cpLoss: 0,
      mateEvent: null,
      opponentPrevWinLoss: 0,
      thresholds: CLASSIFICATION_PRESETS.standard,
    });
    assert.equal(d4Best.classification, 'best');

    // D-A298FD6A + v420 exports: verify analyzer emits evalBefore/evalAfter/depth/mateIn/ruleCode/analyzerReasonAr and maxCriticalMoves=34
    const cfgObj = JSON.parse(REVIEW_CONFIG_JSON) as { scriptRev: number; engine: { maxCriticalMoves: number } };
    assert.equal(cfgObj.scriptRev, 421);
    assert.equal(cfgObj.engine.maxCriticalMoves, 34);
    const combinedAnalyzerPy = [ANALYZE_PGN_PY, ...ANALYZER_CORE_FILES.map((f) => f.content)].join('\n');
    assert.equal(combinedAnalyzerPy.includes('"evalBefore": before_pos.get("cpWhite") if before_pos.get("cpWhite") is not None else wl_res.get("bestScoreCpWhite")'), true);
    assert.equal(combinedAnalyzerPy.includes('"evalAfter": after_pos.get("cpWhite") if after_pos.get("cpWhite") is not None else wl_res.get("playedMoveScoreCpWhite")'), true);
    assert.equal(combinedAnalyzerPy.includes('"ruleCode": rule_code'), true);
    assert.equal(combinedAnalyzerPy.includes('"analyzerReasonAr": reason_ar'), true);
    assert.equal(combinedAnalyzerPy.includes('"mateIn": wl_res.get("mateMoves") if wl_res.get("mateMoves") is not None else before_pos.get("mateWhite")'), true);
    assert.equal(combinedAnalyzerPy.includes('"depth": before_pos.get("depth")'), true);
    assert.equal(combinedAnalyzerPy.includes('borderline_boost = 45.0'), true);
    assert.equal(BACKEND_BUNDLE_REV, 421);

    // Lab config: significantRepeatGames=5 & stable Flash before gemini-flash-latest
    const labCfg = JSON.parse(getLabBundleFile('lab/config.json')!.content) as {
      escalation: { significantRepeatGames: number };
      ai: { geminiModelsFallback: string[] };
    };
    assert.equal(labCfg.escalation.significantRepeatGames, 5);
    assert.ok(
      labCfg.ai.geminiModelsFallback.indexOf('gemini-2.5-flash') <
        labCfg.ai.geminiModelsFallback.indexOf('gemini-flash-latest'),
    );

    // Constitution & exclusive read-only AI semantic audit role
    const constSrc = getLabBundleFile('lab/prompts/constitution.md')!.content;
    assert.equal(constSrc.includes('1.md'), true);
    assert.equal(constSrc.includes('minor'), true);
    assert.equal(constSrc.includes('Gemini'), true);
    assert.equal(constSrc.includes('Groq'), true);
    assert.equal(constSrc.includes('OpenRouter'), true);

    // AI reviewer: per-model cooldowns, truncation, contradiction, minor-only & fact-check guards
    const aiSrc = getLabBundleFile('lab/core/ai_reviewer.py')!.content;
    assert.equal(aiSrc.includes('_MODEL_COOLDOWNS'), true);
    assert.equal(aiSrc.includes('def is_truncated_advisory_text('), true);
    assert.equal(aiSrc.includes('def fact_check_advisory_sentences('), true);
    assert.equal(aiSrc.includes('def validate_advisory_text('), true);
    assert.equal(aiSrc.includes('_ALLOWED_AI_SEVERITIES = ("minor",)'), true);
    assert.equal(aiSrc.includes('x-ratelimit-remaining-tokens'), true);

    // Oracle verifier: canonical expected schema lock & timeout guard
    const oracleSrc = getLabBundleFile('lab/core/oracle_verifier.py')!.content;
    assert.equal(oracleSrc.includes('CANONICAL_EXPECTED_CLASSES'), true);
    assert.equal(oracleSrc.includes('CANONICAL_EXPECTED_MATE_EVENTS'), true);
    assert.equal(oracleSrc.includes('def is_canonical_expected('), true);
    assert.equal(oracleSrc.includes('oracle_timeout_sec'), true);

    // Prompt builder: legacy/incomplete gate, accounting header, hash-scoped counter, branch AST/TS snippets
    const promptSrc = getLabBundleFile('lab/core/prompt_builder.py')!.content;
    assert.equal(promptSrc.includes('def is_legacy_or_incomplete_defect('), true);
    assert.equal(promptSrc.includes('def summarize_defect_accounting('), true);
    assert.equal(promptSrc.includes('def _hash_game_ids('), true);
    assert.equal(promptSrc.includes('def format_win_loss_pct('), true);
    assert.equal(promptSrc.includes('def validate_prompt_completeness('), true);
    assert.equal(promptSrc.includes('def _extract_python_ast_snippet('), true);
    assert.equal(promptSrc.includes('def _extract_ts_brace_snippet('), true);

    // Game factory: rating band classification, rotation & EdgeCase validation
    const gfSrc = getLabBundleFile('lab/core/game_factory.py')!.content;
    assert.equal(gfSrc.includes('def classify_rating_band('), true);
    assert.equal(gfSrc.includes('def validate_edge_case_category('), true);
    assert.equal(gfSrc.includes('mate_in_1_queen'), true);
    assert.equal(gfSrc.includes('avoid_bands'), true);
    assert.equal(gfSrc.includes('avoid_source'), true);

    // Loop workflow step timeout guard (zero || true)
    const loopWf = getLabBundleFile('.github/workflows/chesslab-loop.yml')!.content;
    assert.equal(loopWf.includes('timeout-minutes: 45'), true);
    assert.equal(loopWf.includes('timeout --kill-after=30 2640 python3 -u -m lab.main'), true);
    assert.equal(loopWf.includes('|| true'), false);
  });

  it('verifies ChessLab v7.0 tuned_params.json parity and Telegram Worker PR callback security guards', async () => {
    const tuned = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'tuned_params.json'), 'utf8')) as {
      schemaVersion: string;
      enabled: boolean;
      thresholds: { standard: Record<string, number> };
    };
    assert.equal(tuned.schemaVersion, '7.0');
    assert.equal(tuned.enabled, true);
    const std = CLASSIFICATION_PRESETS.standard;
    assert.equal(tuned.thresholds.standard.bestMaxWinLoss, std.bestMaxWinLoss);
    assert.equal(tuned.thresholds.standard.excellentMaxWinLoss, std.excellentMaxWinLoss);
    assert.equal(tuned.thresholds.standard.inaccuracyMinWinLoss, std.inaccuracyMinWinLoss);
    assert.equal(tuned.thresholds.standard.mistakeMinWinLoss, std.mistakeMinWinLoss);
    assert.equal(tuned.thresholds.standard.blunderMinWinLoss, std.blunderMinWinLoss);
    assert.equal(tuned.thresholds.standard.brilliantMaxWinLoss, std.brilliantMaxWinLoss);
    assert.equal(tuned.thresholds.standard.greatMaxWinLoss, std.greatMaxWinLoss);
    assert.equal(tuned.thresholds.standard.missMinWinLoss, std.missMinWinLoss);
    const revCfg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'scripts/review_config.json'), 'utf8')) as {
      classificationPresets: { standard: Record<string, number> };
    };
    assert.equal(tuned.thresholds.standard.goodMaxWinLoss, revCfg.classificationPresets.standard.goodMaxWinLoss);
    assert.equal(tuned.thresholds.standard.inaccuracyMinCpLoss, revCfg.classificationPresets.standard.inaccuracyMinCpLoss);
    assert.equal(tuned.thresholds.standard.mistakeMinCpLoss, revCfg.classificationPresets.standard.mistakeMinCpLoss);
    assert.equal(tuned.thresholds.standard.blunderMinCpLoss, revCfg.classificationPresets.standard.blunderMinCpLoss);

    const workerUrl = path.resolve(process.cwd(), 'cloudflare/worker.js');
    const workerMod = (await import(`file://${workerUrl}`)) as {
      handleTunerCallback: (
        data: string,
        env: Record<string, string>,
        fetchImpl: typeof fetch,
        chatId: string,
        messageId: number | null,
      ) => Promise<{ text: string; buttons: Array<Array<{ text: string; callback_data: string }>> | null }>;
    };
    const env = {
      GITHUB_PAT: 'test-token-placeholder',
      GITHUB_OWNER: 'o',
      GITHUB_REPO: 'r',
      GITHUB_BRANCH: 'main',
      TELEGRAM_BOT_TOKEN: 'tg-placeholder',
    };
    const makeJson = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

    // 1. Reject PR modifying != 1 file
    const multiFileRes = await workerMod.handleTunerCallback(
      'tuner_approve:11',
      env,
      async (url) => {
        if (String(url).endsWith('/pulls/11')) return makeJson({ state: 'open', base: { ref: 'main' }, changed_files: 2 });
        return makeJson({}, 404);
      },
      '123',
      1,
    );
    assert.equal(multiFileRes.text.includes('رُفض الدمج أمنياً'), true);

    // 2. Reject PR modifying a non-tuned_params.json file
    const wrongFileRes = await workerMod.handleTunerCallback(
      'tuner_approve:12',
      env,
      async (url) => {
        if (String(url).endsWith('/pulls/12')) return makeJson({ state: 'open', base: { ref: 'main' }, changed_files: 1 });
        if (String(url).includes('/pulls/12/files')) return makeJson([{ filename: 'scripts/analyze_pgn.py' }]);
        return makeJson({}, 404);
      },
      '123',
      1,
    );
    assert.equal(wrongFileRes.text.includes('رُفض الدمج أمنياً'), true);

    // 3. Defer merge when chesslab-loop.yml is in_progress
    const deferredRes = await workerMod.handleTunerCallback(
      'tuner_approve:13',
      env,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/pulls/13')) return makeJson({ state: 'open', base: { ref: 'main' }, changed_files: 1, head: { sha: 'abc1234' } });
        if (u.includes('/pulls/13/files')) return makeJson([{ filename: 'tuned_params.json' }]);
        if (u.includes('/actions/workflows/chesslab-loop.yml/runs')) return makeJson({ workflow_runs: [{ id: 99, status: 'in_progress' }] });
        return makeJson({}, 404);
      },
      '123',
      1,
    );
    assert.equal(deferredRes.text.includes('تم تأجيل الدمج'), true);

    // 4. Squash merge valid PR and emit Revert button
    let mergedMethod = '';
    const okRes = await workerMod.handleTunerCallback(
      'tuner_approve:14',
      env,
      async (url, init) => {
        const u = String(url);
        if (u.endsWith('/pulls/14')) return makeJson({ state: 'open', base: { ref: 'main' }, changed_files: 1, head: { sha: 'abc1234567' } });
        if (u.includes('/pulls/14/files')) return makeJson([{ filename: 'tuned_params.json' }]);
        if (u.includes('/actions/workflows/chesslab-loop.yml/runs')) return makeJson({ workflow_runs: [] });
        if (u.includes('/check-runs')) return makeJson({ check_runs: [{ name: 'validate', conclusion: 'success' }] });
        if (u.endsWith('/pulls/14/merge')) {
          mergedMethod = JSON.parse(String(init?.body || '{}')).merge_method;
          return makeJson({ sha: 'deadbeef1234567890' });
        }
        return makeJson({ ok: true });
      },
      '123',
      77,
    );
    assert.equal(mergedMethod, 'squash');
    assert.equal(okRes.text.includes('تم دمج PR #14'), true);
    assert.equal(okRes.buttons?.[0]?.[0]?.callback_data, 'tuner_revert:deadbeef1234567890');

    // 5. Reject closes PR without touching tuned_params.json
    let patchedState = '';
    let touchedContents = false;
    const rejRes = await workerMod.handleTunerCallback(
      'tuner_reject:15',
      env,
      async (url, init) => {
        const u = String(url);
        if (u.includes('/contents/')) touchedContents = true;
        if (u.endsWith('/pulls/15') && init?.method === 'PATCH') {
          patchedState = JSON.parse(String(init.body || '{}')).state;
          return makeJson({ state: 'closed' });
        }
        if (u.endsWith('/pulls/15')) return makeJson({ state: 'open', head: { ref: 'tuner/2026-12-28' } });
        return makeJson({ ok: true });
      },
      '123',
      88,
    );
    assert.equal(patchedState, 'closed');
    assert.equal(touchedContents, false);
    assert.equal(rejRes.text.includes('تم رفض وإغلاق PR #15'), true);

    // 6. Version-neutral worker header, 5th REPLY_KEYBOARD row, and routeCommand handlers
    const workerSrc = fs.readFileSync(workerUrl, 'utf8');
    assert.equal(workerSrc.includes('ChessLab — Pure Telegram Proxy Cloudflare Worker'), true);
    assert.equal(workerSrc.includes('ChessLab Worker OK'), true);
    assert.equal(workerSrc.includes('ChessLab v6.0'), false);
    const fullWorker = workerMod as unknown as {
      REPLY_KEYBOARD: { keyboard: string[][] };
      _resetWorkerCooldownCachesForTests: () => void;
      routeCommand: (
        text: string,
        env: Record<string, string>,
        fromUser: string,
        fetchImpl: typeof fetch,
        chatId: string,
      ) => Promise<string>;
      handleReleaseCallback: (
        callbackData: string,
        env: Record<string, string>,
        fetchImpl: typeof fetch,
        chatId: string,
        messageId: number | null,
      ) => Promise<{ text: string; buttons: unknown }>;
    };
    assert.equal(fullWorker.REPLY_KEYBOARD.keyboard.length, 5);
    assert.deepEqual(fullWorker.REPLY_KEYBOARD.keyboard[3], ['تشغيل المُحسّن', 'حالة المُحسّن']);
    assert.deepEqual(fullWorker.REPLY_KEYBOARD.keyboard[4], ['ملخص التحديث', 'تحديث كبير الآن']);

    fullWorker._resetWorkerCooldownCachesForTests();
    let dispatchedUrl = '';
    const runReply = await fullWorker.routeCommand(
      'تشغيل المُحسّن',
      env,
      'tester',
      async (url) => {
        dispatchedUrl = String(url);
        return new Response(null, { status: 204 });
      },
      '123',
    );
    assert.equal(dispatchedUrl.includes('/workflows/auto-tuner.yml/dispatches'), true);
    assert.equal(runReply.includes('auto-tuner.yml'), true);

    const statusReply = await fullWorker.routeCommand(
      'حالة المُحسّن',
      env,
      'tester',
      async (url) => {
        const u = String(url);
        if (u.includes('/workflows/auto-tuner.yml/runs')) {
          return makeJson({ workflow_runs: [{ run_number: 7, status: 'completed', conclusion: 'success', created_at: '2026-12-28T03:00:00Z' }] });
        }
        if (u.includes('/pulls?state=open')) {
          return makeJson([{ number: 42, title: 'tuner: update tuned_params.json', head: { ref: 'tuner/auto-1' } }]);
        }
        if (u.includes('/contents/tuned_params.json')) {
          return makeJson({ content: Buffer.from(JSON.stringify({ enabled: true, schemaVersion: '7.0' })).toString('base64') });
        }
        return makeJson({}, 404);
      },
      '123',
    );
    assert.equal(statusReply.includes('#42'), true);
    assert.equal(statusReply.includes('enabled=true'), true);
    assert.equal(statusReply.includes('#7'), true);

    // 7. auto-tuner.yml permissions, Stockfish, gates, and non-silent Telegram alerts
    const atYml = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/auto-tuner.yml'), 'utf8');
    assert.equal(atYml.includes('contents: write'), true);
    assert.equal(atYml.includes('pull-requests: write'), true);
    assert.equal(atYml.includes('TELEGRAM_BOT_TOKEN'), true);
    assert.equal(atYml.includes('TELEGRAM_CHAT_ID'), true);
    assert.equal(atYml.includes('GITHUB_TOKEN'), true);
    assert.equal(atYml.includes('STOCKFISH_PATH'), true);
    assert.equal(atYml.includes('python3 scripts/golden_test.py'), true);
    assert.equal(atYml.includes('if: failure()'), true);
    assert.equal(atYml.includes('|| true'), false);
  });
});

void buildEngineMetadata;
void runSixteenAuditChecks;
void runTenAuditChecks;
void detectDeterministicTactics;

