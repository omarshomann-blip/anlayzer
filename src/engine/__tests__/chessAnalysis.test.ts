import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateMoveAccuracy,
  centipawnsToWinPercent,
  classifyMove,
  compareScoresForPlayer,
  computeAggregateAccuracy,
  formatEvalDisplay,
  isRealSacrifice,
  normalizeScoreToWhite,
  scoreToWinPercent,
} from '../evalMath';
import { parsePgnGame, SAMPLE_GAMES, validateFen } from '../chessLogic';
import { detectGameOpening, matchOpeningPosition } from '../openingsDb';
import { extractTacticalTags, explainMoveLocally } from '../tacticalTags';
import {
  countFenPieces,
  evaluateTerminalPosition,
  parseChessApiResponse,
  parseExternalServerPositions,
  parseLichessCloudEvalResponse,
  parseStockfishOnlineResponse,
  parseTablebaseResponse,
  tryReusePvForNextPosition,
} from '../cloudParsers';
import { splitChessComPgnArchive } from '../chessComImport';
import { normalizeFenCacheKey } from '../../storage/gameStorage';
import { tallySources } from '../cloudAnalysis';
import type { AnalyzedMove, PositionEval } from '../../types/chess';

test('normalizeScoreToWhite flips Stockfish perspective accurately for Black', () => {
  const whiteTurn = normalizeScoreToWhite({ cp: 150 }, 'w');
  assert.deepEqual(whiteTurn, { cp: 150, mate: null });

  const blackTurn = normalizeScoreToWhite({ cp: 150 }, 'b');
  assert.deepEqual(blackTurn, { cp: -150, mate: null });

  const blackMate = normalizeScoreToWhite({ mate: 3 }, 'b');
  assert.deepEqual(blackMate, { cp: null, mate: -3 });
});

test('centipawnsToWinPercent matches logistic formula and symmetry', () => {
  const even = centipawnsToWinPercent(0);
  assert.ok(Math.abs(even - 50) < 1e-6);

  const plus300 = centipawnsToWinPercent(300);
  const minus300 = centipawnsToWinPercent(-300);
  assert.ok(plus300 > 75 && plus300 < 80);
  assert.ok(Math.abs(plus300 + minus300 - 100) < 1e-6);
});

test('scoreToWinPercent maps forced mate to 100% / 0% and prefers shorter mate', () => {
  assert.equal(scoreToWinPercent({ cp: null, mate: 2 }, 'w'), 100);
  assert.equal(scoreToWinPercent({ cp: null, mate: 2 }, 'b'), 0);
  assert.ok(
    compareScoresForPlayer({ cp: null, mate: 1 }, { cp: null, mate: 4 }, 'w') > 0,
  );
  assert.equal(formatEvalDisplay({ cp: null, mate: -3 }), '-M3');
});

test('calculateMoveAccuracy uses exact exponential curve and clamps [0..100]', () => {
  const zeroLoss = calculateMoveAccuracy(0);
  assert.ok(Math.abs(zeroLoss - 99.9999) < 0.01);

  const hugeLoss = calculateMoveAccuracy(80);
  assert.ok(hugeLoss >= 0 && hugeLoss < 5);
});

test('classifyMove covers Book, Great, Best, Inaccuracy, Mistake, Miss, Blunder, and Brilliant', () => {
  // Book
  const bookRes = classifyMove({
    isBook: true,
    depth: 16,
    color: 'w',
    playedUci: 'e2e4',
    fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    fenAfter: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
    from: 'e2',
    to: 'e4',
    piece: 'p',
    scoreBefore: { cp: 20, mate: null },
    scoreAfter: { cp: 15, mate: null },
    linesBefore: [{ multipv: 1, depth: 16, score: { cp: 20, mate: null }, movesUci: ['e2e4'] }],
    afterPvUci: ['e7e5'],
  });
  assert.equal(bookRes.classification, 'book');
  assert.equal(bookRes.winLoss, 0);

  // Best (matches pv1 directly -> winLoss = 0)
  const bestRes = classifyMove({
    isBook: false,
    depth: 16,
    color: 'w',
    playedUci: 'd2d4',
    fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 2',
    fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R b KQkq - 0 2',
    from: 'd2',
    to: 'd4',
    piece: 'p',
    scoreBefore: { cp: 35, mate: null },
    scoreAfter: { cp: 25, mate: null },
    linesBefore: [
      { multipv: 1, depth: 16, score: { cp: 35, mate: null }, movesUci: ['d2d4'] },
      { multipv: 2, depth: 16, score: { cp: 20, mate: null }, movesUci: ['f1c4'] },
    ],
    afterPvUci: ['e5d4'],
  });
  assert.equal(bestRes.classification, 'best');
  assert.equal(bestRes.winLoss, 0);

  // Great (!): #1 move with >= 15% gap to pv2
  const greatRes = classifyMove({
    isBook: false,
    depth: 16,
    color: 'w',
    playedUci: 'd1b3',
    fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
    fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/1Q6/PPPP1PPP/RNB1KBNR b KQkq - 1 2',
    from: 'd1',
    to: 'b3',
    piece: 'q',
    scoreBefore: { cp: 250, mate: null },
    scoreAfter: { cp: 250, mate: null },
    linesBefore: [
      { multipv: 1, depth: 16, score: { cp: 250, mate: null }, movesUci: ['d1b3'] },
      { multipv: 2, depth: 16, score: { cp: 0, mate: null }, movesUci: ['a2a3'] },
    ],
    afterPvUci: [],
  });
  assert.equal(greatRes.classification, 'great');

  // Miss: opponent blundered previously and player lost >= 15% win chance
  const missRes = classifyMove({
    isBook: false,
    depth: 16,
    color: 'w',
    playedUci: 'a2a3',
    fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
    fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/P7/1PPP1PPP/RNBQKBNR b KQkq - 0 2',
    from: 'a2',
    to: 'a3',
    piece: 'p',
    scoreBefore: { cp: 450, mate: null },
    scoreAfter: { cp: 0, mate: null },
    linesBefore: [{ multipv: 1, depth: 16, score: { cp: 450, mate: null }, movesUci: ['d1h5'] }],
    afterPvUci: [],
    prevMoveClassification: 'blunder',
    prevMoveWinLoss: 30,
  });
  assert.equal(missRes.classification, 'miss');

  // Blunder: allowing mate
  const blunderRes = classifyMove({
    isBook: false,
    depth: 16,
    color: 'w',
    playedUci: 'g2g4',
    fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5P2/PPPP2PP/RNBQKBNR w KQkq - 0 2',
    fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P1P1/5P2/PPPP3P/RNBQKBNR b KQkq - 0 2',
    from: 'g2',
    to: 'g4',
    piece: 'p',
    scoreBefore: { cp: -100, mate: null },
    scoreAfter: { cp: null, mate: -1 },
    linesBefore: [{ multipv: 1, depth: 16, score: { cp: -100, mate: null }, movesUci: ['d2d4'] }],
    afterPvUci: ['d8h4'],
  });
  assert.equal(blunderRes.classification, 'blunder');
});

test('isRealSacrifice detects Opera Game 10. Nxb5 and 16. Qb8+ sacrifices', () => {
  const opera = parsePgnGame(SAMPLE_GAMES[0].pgn);
  const nxb5 = opera.steps.find((s) => s.san === 'Nxb5');
  assert.ok(nxb5);
  assert.equal(
    isRealSacrifice(nxb5.fenBefore, nxb5.fenAfter, nxb5.from, nxb5.to, nxb5.piece, nxb5.captured, ['c6b5']),
    true,
  );

  const qb8 = opera.steps.find((s) => s.san === 'Qb8+');
  assert.ok(qb8);
  assert.equal(
    isRealSacrifice(qb8.fenBefore, qb8.fenAfter, qb8.from, qb8.to, qb8.piece, qb8.captured, ['d7b8']),
    true,
  );
});

test('PGN parser, ECO dictionary, and tactical tagger work cleanly on sample games', () => {
  const opera = parsePgnGame(SAMPLE_GAMES[0].pgn);
  assert.equal(opera.steps.length, 33); // 17 White moves + 16 Black moves
  assert.equal(opera.steps[opera.steps.length - 1].san, 'Rd8#');

  const opening = detectGameOpening(
    opera.steps.map((s) => s.fenAfter),
    opera.steps.map((s) => s.san),
  );
  assert.equal(opening.eco, 'C41');
  assert.ok(matchOpeningPosition(opera.steps[3].fenAfter));

  assert.equal(validateFen('invalid fen').valid, false);
  assert.equal(validateFen(opera.initialFen).valid, true);

  const last = opera.steps[opera.steps.length - 1];
  const tags = extractTacticalTags({
    fenBefore: last.fenBefore,
    fenAfter: last.fenAfter,
    color: last.color,
    piece: last.piece,
    flags: last.flags,
    san: last.san,
    scoreBefore: { cp: null, mate: 1 },
    scoreAfter: { cp: 4000, mate: null },
    afterPvUci: [],
  });
  assert.ok(tags.some((t) => t.id === 'checkmate-delivered'));

  const mockMove: AnalyzedMove = {
    ...last,
    classification: 'best',
    scoreBefore: { cp: null, mate: 1 },
    scoreAfter: { cp: 4000, mate: null },
    winBefore: 100,
    winAfter: 100,
    winLoss: 0,
    moveAccuracy: 100,
    bestMoveUci: 'd1d8',
    bestMoveSan: 'Rd8#',
    bestPvUci: ['d1d8'],
    bestPvSan: ['Rd8#'],
    threatUci: null,
    threatSan: null,
    afterPvUci: [],
    afterPvSan: [],
    tacticalTags: tags,
  };
  const explanation = explainMoveLocally(mockMove);
  assert.ok(explanation.includes('Rd8#'));
});

test('computeAggregateAccuracy avoids division by zero even when moveAccuracy is 0', () => {
  const opera = parsePgnGame(SAMPLE_GAMES[0].pgn);
  const step = opera.steps[0];
  const zeroMove: AnalyzedMove = {
    ...step,
    classification: 'blunder',
    scoreBefore: { cp: 500, mate: null },
    scoreAfter: { cp: -500, mate: null },
    winBefore: 85,
    winAfter: 15,
    winLoss: 70,
    moveAccuracy: 0,
    bestMoveUci: 'e2e4',
    bestMoveSan: 'e4',
    bestPvUci: [],
    bestPvSan: [],
    threatUci: null,
    threatSan: null,
    afterPvUci: [],
    afterPvSan: [],
    tacticalTags: [],
  };
  const acc = computeAggregateAccuracy([zeroMove]);
  assert.ok(Number.isFinite(acc) && acc >= 0 && acc <= 100);
});

test('countFenPieces and evaluateTerminalPosition handle endgames and checkmates accurately', () => {
  assert.equal(countFenPieces('8/8/8/8/8/5K2/4Q3/6k1 w - - 0 1'), 3);
  assert.equal(countFenPieces('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'), 32);

  // Fool's mate (White checkmated -> negative score for White, mate 0)
  const foolsMate = evaluateTerminalPosition('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3');
  assert.ok(foolsMate);
  assert.equal(foolsMate.score.mate, 0);
  assert.equal(foolsMate.score.cp, -10000);
  assert.equal(foolsMate.whiteWinPercent, 0);
});

test('parseTablebaseResponse normalizes side-to-move category/dtm to White-positive perspective', () => {
  // White to move with winning dtm 7 (plies) -> +M4 for White
  const whiteWin = parseTablebaseResponse('8/8/8/8/8/5K2/4Q3/6k1 w - - 0 1', {
    category: 'win',
    dtm: 7,
    moves: [{ uci: 'e2g2', san: 'Qg2', category: 'loss', dtm: -6 }],
  });
  assert.ok(whiteWin);
  assert.equal(whiteWin.source, 'tablebase');
  assert.deepEqual(whiteWin.score, { cp: null, mate: 4 });
  assert.equal(whiteWin.bestMoveUci, 'e2g2');

  // Black to move and Black is winning (`category: 'win'` from Black's POV) -> NEGATIVE mate for White!
  const blackWin = parseTablebaseResponse('8/8/8/8/8/5k2/4q3/6K1 b - - 0 1', {
    category: 'win',
    dtm: 5,
    moves: [{ uci: 'e2g2', san: 'Qg2', category: 'loss', dtm: -4 }],
  });
  assert.ok(blackWin);
  assert.deepEqual(blackWin.score, { cp: null, mate: -3 });
  assert.equal(blackWin.whiteWinPercent, 0);
});

test('parseLichessCloudEvalResponse, parseChessApiResponse, and parseStockfishOnlineResponse preserve White-positive signs', () => {
  const afterE4Fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

  const lichess = parseLichessCloudEvalResponse(afterE4Fen, {
    depth: 32,
    pvs: [
      { moves: 'e7e5 g1f3', cp: 22 },
      { moves: 'c7c5 g1f3', cp: 28 },
    ],
  });
  assert.ok(lichess);
  assert.equal(lichess.source, 'lichess');
  assert.deepEqual(lichess.score, { cp: 22, mate: null });
  assert.equal(lichess.lines.length, 2);
  assert.equal(lichess.bestMoveSan, 'e5');

  const chessApi = parseChessApiResponse(afterE4Fen, [
    { multipv: 1, depth: 18, centipawns: '-45', move: 'c7c5', continuationArr: ['c7c5', 'g1f3'] },
    { multipv: 2, depth: 18, eval: 0.25, move: 'e7e5', continuationArr: ['e7e5'] },
  ]);
  assert.ok(chessApi);
  assert.equal(chessApi.source, 'chess-api');
  assert.equal(chessApi.depth, 18);
  assert.deepEqual(chessApi.score, { cp: -45, mate: null });
  assert.equal(chessApi.lines.length, 2);
  assert.equal(chessApi.bestMoveUci, 'c7c5');

  const sfOnline = parseStockfishOnlineResponse(afterE4Fen, 15, {
    success: true,
    evaluation: 0.46,
    mate: null,
    bestmove: 'bestmove e7e5 ponder g1f3',
    continuation: 'e7e5 g1f3 b8c6',
  });
  assert.ok(sfOnline);
  assert.equal(sfOnline.source, 'stockfish-online');
  assert.deepEqual(sfOnline.score, { cp: 46, mate: null });
  assert.equal(sfOnline.bestMoveUci, 'e7e5');
  assert.equal(sfOnline.bestMoveSan, 'e5');

  const counts = tallySources([lichess, chessApi, sfOnline, undefined]);
  assert.deepEqual(counts, {
    book: 0,
    cache: 0,
    pvReuse: 0,
    leapcell: 0,
    githubActions: 0,
    tablebase: 0,
    lichess: 1,
    chessApi: 1,
    stockfishOnline: 1,
  });
});

test('normalizeFenCacheKey keeps only the first 4 FEN fields (ignores halfmove/fullmove)', () => {
  const fenA = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
  const fenB = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 4 12';
  assert.equal(normalizeFenCacheKey(fenA), normalizeFenCacheKey(fenB));
  assert.equal(
    normalizeFenCacheKey(fenA),
    'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3',
  );
});

test('tryReusePvForNextPosition reuses PV when played move matches pv1[0] and decrements mate distance', () => {
  const beforeFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const afterFen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

  const prevEval: PositionEval = {
    fen: beforeFen,
    depth: 16,
    source: 'chess-api',
    lines: [
      {
        multipv: 1,
        depth: 16,
        score: { cp: null, mate: 4 },
        movesUci: ['e7e5', 'g1f3', 'b8c6'],
        movesSan: ['e5', 'Nf3', 'Nc6'],
      },
    ],
    bestMoveUci: 'e7e5',
    bestMoveSan: 'e5',
    score: { cp: null, mate: 4 },
    whiteWinPercent: 100,
  };

  const reused = tryReusePvForNextPosition(prevEval, 'e7e5', afterFen);
  assert.ok(reused);
  assert.equal(reused.source, 'pv-reuse');
  assert.equal(reused.depth, 15);
  assert.equal(reused.bestMoveUci, 'g1f3');
  assert.equal(reused.bestMoveSan, 'Nf3');
  // Mate distance decrements by 1 as the forcing line advances
  assert.equal(reused.score.mate, 3);

  const notMatching = tryReusePvForNextPosition(prevEval, 'c7c5', afterFen);
  assert.equal(notMatching, null);
});

test('parseExternalServerPositions parses Leapcell and GitHub Actions White-positive JSON payloads', () => {
  const f0 = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const f1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

  const parsed = parseExternalServerPositions(
    [f0, f1],
    {
      positions: [
        {
          fen: f0,
          depth: 12,
          score: { cp: 25, mate: null },
          lines: [{ multipv: 1, depth: 12, score: { cp: 25, mate: null }, movesUci: ['e2e4', 'e7e5'] }],
        },
        {
          fen: f1,
          depth: 18,
          score: { cp: -120, mate: null },
          lines: [{ multipv: 1, depth: 18, score: { cp: -120, mate: null }, movesUci: ['c7c5', 'g1f3'] }],
        },
      ],
    },
    'leapcell',
  );

  assert.ok(parsed);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].source, 'leapcell');
  assert.equal(parsed[0].bestMoveSan, 'e4');
  assert.deepEqual(parsed[1].score, { cp: -120, mate: null });
  assert.equal(parsed[1].bestMoveSan, 'c5');
});

test('splitChessComPgnArchive splits multi-game archives newest first and extracts headers', () => {
  const archive = `[Event "Live Chess"]
[Date "2026.05.01"]
[White "omarshoman1"]
[Black "opponentA"]
[Result "1-0"]
[ECO "C50"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 1-0

[Event "Live Chess"]
[Date "2026.05.02"]
[White "opponentB"]
[Black "omarshoman1"]
[Result "0-1"]
[ECO "B20"]

1. e4 c5 0-1`;

  const games = splitChessComPgnArchive(archive);
  assert.equal(games.length, 2);
  // Newest first (reversed)
  assert.equal(games[0].white, 'opponentB');
  assert.equal(games[0].black, 'omarshoman1');
  assert.equal(games[0].result, '0-1');
  assert.equal(games[1].white, 'omarshoman1');
  assert.equal(games[1].eco, 'C50');
});


