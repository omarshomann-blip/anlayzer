import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Chess } from 'chess.js';
import { parsePgnGame } from '../../engine/chessLogic';
import {
  buildSanitizedDiagnosticExport,
  runTenAuditChecks,
} from '../auditor';
import {
  CLASSIFICATION_PRESETS,
  classifyMoveDeterministically,
  verifyGenuineSacrifice,
} from '../classifier';
import { buildEngineMetadata, UNDECLARED_ENGINE_LABEL } from '../engineMeta';
import {
  centipawnsToWinWhite,
  computeCalibratedMoveAccuracy,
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
import { lookupOpeningByFen4, traceGameOpeningBook } from '../openingBook';
import { runComprehensiveReview } from '../reviewPipeline';
import { runCalibrationSelfTest } from '../selfTest';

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

  it('computes 50/50 volatility-weighted and harmonic player accuracy', () => {
    const accPerfect = computePlayerGameAccuracy(
      [
        { ply: 1, moveAccuracy: 100, isBook: false },
        { ply: 3, moveAccuracy: 98, isBook: false },
      ],
      [50, 52, 51, 53],
    );
    assert.ok(accPerfect !== null && accPerfect >= 98);
    assert.ok(Math.abs(computeMoveAccuracy(0) - 100) < 0.001);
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
  it('flags v1.0 legacy payloads without guessing Stockfish version and runs 14 checks', () => {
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
    assert.equal(report.audit.checks.length, 14);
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

  it('exports full Schema 2.1 diagnostic JSON strictly without GitHub tokens or secrets', () => {
    const pgn = '1. e4 e5 2. Nf3 Nc6 *';
    const parsed = parsePgnGame(pgn);
    const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
    const report = runComprehensiveReview({
      game: parsed,
      rawServerPayload: {
        schemaVersion: '2.1',
        engineMeta: {
          schemaVersion: '2.1',
          provider: 'github-actions',
          engineName: 'Stockfish 17',
          enginePathOrUrl: 'https://ghp_SECRETTOKEN@api.github.com/repos/a/b',
        },
        positions: fens.map((fen, index) => ({
          index,
          fen,
          schemaVersion: '2.1',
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
    assert.equal(diag.schemaVersion, '2.1');
    assert.equal(diag.allMovesCompact.length, 4);
    assert.equal(diag.classificationCounts.sumMatches, true);
    assert.ok(diag.openingAudit);
    assert.equal(jsonStr.includes('ghp_SECRETTOKEN'), false);
    assert.equal(jsonStr.includes('github_pat_'), false);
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
    assert.equal(loss.cpLoss, 350);
    const licAcc = computeLichessMoveAccuracy(loss.winLoss);
    const calAcc = computeCalibratedMoveAccuracy(loss.winLoss, loss.cpLoss);
    assert.ok(calAcc < licAcc - 15);
    assert.ok(calAcc < 70);
  });

  it('passes all 7 browser-local Calibration Self-Test cases', () => {
    const suite = runCalibrationSelfTest();
    assert.equal(suite.totalCount, 7);
    assert.equal(suite.passedCount, 7, JSON.stringify(suite.cases, null, 2));
    assert.equal(suite.allPassed, true);
  });
});

void buildEngineMetadata;
void runTenAuditChecks;
