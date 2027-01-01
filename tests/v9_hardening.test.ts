/**
 * ChessLab V9 — Release Hardening Comprehensive Test Suite
 *
 * Covers:
 * 1. PGN strict raw pass-through (zero silent repair) & all 8 required PGN edge cases
 * 2. Multi-game PGN full batch analysis + full rejection of partial_invalid files
 * 3. Real Shadow Run defect detector (zero false positives + detects every injected defect)
 * 4. Job & dedup Map TTL, max cap across 30 sequential jobs, active-job protection, cancellation & races
 * 5. Terminal metadata sideToMove extraction (no hardcoded 'w')
 * 6. Report storage QuotaExceededError safety + strict JSON Import/Export validation
 * 7. Real Stockfish 19 WASM standalone FEN + multi-game batch E2E
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import {
  V9AnalysisService,
  buildTerminalEvaluation,
  extractSideToMoveFromFen,
} from '../server/v9AnalysisService.ts';
import { parsePgnGame } from '../src/engine/chessLogic.ts';
import {
  isValidV9ReportShape,
  parseImportedV9ReportJson,
  saveV9ReportLocally,
} from '../src/v9/v9Client.ts';
import { buildPositionEvaluationV9, buildMoveRecordV9 } from '../v9/scoring/scoringEngine.ts';
import { buildAnalysisReportV9, createUnknownEngineRecord } from '../v9/reporting/reportBuilder.ts';
import { validateReportIntegrity } from '../v9/reporting/reportIntegrityGate.ts';
import { validateFenStrict, validatePgnStrict } from '../v9/validation/index.ts';
import type { EngineAdapter, EngineAnalysisResult, EngineBudget, EngineRecordV9 } from '../v9/engine/types.ts';
import { detectShadowDefects, type ShadowMoveEvidence } from './shadowDefectDetector.ts';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeFakeEngineRecord(): EngineRecordV9 {
  return {
    identity: {
      idName: 'TestStubEngine',
      version: '19',
      runtimeKind: 'wasm',
      uciShowWdlSupported: true,
    },
    binaryFingerprint: {
      sha256: 'a'.repeat(64),
      artifactName: 'stub.wasm',
      sizeBytes: 1234,
      verified: true,
    },
    runtimeSettings: {
      threadsActual: 1,
      hashMbActual: 32,
      multiPvActual: 1,
      uciShowWdlEnabled: true,
      syzygyEnabled: false,
      searchLimitType: 'depth',
      searchLimitValue: 8,
      settingsFingerprintSha256: 'b'.repeat(64),
    },
  };
}

class ControlledStubAdapter implements EngineAdapter {
  public readonly runtimeKind = 'wasm' as const;
  public readonly available = true;
  public readonly unavailableReason = null;
  public closed = false;
  public calls = 0;
  private readonly delayMs: number;
  private readonly failAfter?: number;

  constructor(opts: { delayMs?: number; failAfter?: number } = {}) {
    this.delayMs = opts.delayMs ?? 0;
    this.failAfter = opts.failAfter;
  }

  getAdvertisedOptions() {
    return new Map();
  }
  async init(): Promise<void> {}
  getEngineRecord(): EngineRecordV9 {
    return makeFakeEngineRecord();
  }
  async analyzeFen(fen: string, _budget: EngineBudget): Promise<EngineAnalysisResult> {
    this.calls += 1;
    const side = extractSideToMoveFromFen(fen) ?? 'w';
    if (this.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
    if (this.closed) {
      return {
        ok: false,
        fen,
        sideToMove: side,
        stopReason: 'cancelled',
        depthReached: 0,
        nodes: 0,
        elapsedMs: 1,
        bestMoveUci: null,
        evaluation: null,
        lines: [],
        engine: makeFakeEngineRecord(),
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        error: { code: 'CANCELLED', message: 'Closed', ply: null },
      };
    }
    if (this.failAfter !== undefined && this.calls > this.failAfter) {
      return {
        ok: false,
        fen,
        sideToMove: side,
        stopReason: 'engine_crash',
        depthReached: 0,
        nodes: 0,
        elapsedMs: 1,
        bestMoveUci: null,
        evaluation: null,
        lines: [],
        engine: makeFakeEngineRecord(),
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        error: { code: 'ENGINE_CRASH', message: 'Stub failure', ply: null },
      };
    }
    const evaluation = buildPositionEvaluationV9({
      score: { kind: 'cp', cpWhite: 20 },
      wdlWhite: { win: 50, draw: 940, loss: 10 },
      sideToMove: side,
      depth: 8,
      nodes: 1000,
      pv: ['e2e4'],
      stockfishEvaluated: true,
    });
    return {
      ok: true,
      fen,
      sideToMove: side,
      stopReason: 'bestmove',
      depthReached: 8,
      nodes: 1000,
      elapsedMs: 1,
      bestMoveUci: 'e2e4',
      evaluation,
      lines: [],
      engine: makeFakeEngineRecord(),
      recoveryAttempted: false,
      recoverySucceeded: false,
      recoveryReason: null,
      error: null,
    };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// 1. PGN Strict Raw Pass-Through & Edge Cases
// ---------------------------------------------------------------------------
test('parsePgnGame preserves exact rawPgn verbatim and rejects malformed PGN strictly', () => {
  const rawWithComments = `[Event "Raw Check"]\n[White "A"]\n[Black "B"]\n\n1. e4 {center control} e5 (1... c5 2. Nf3) 2. Nf3 *\n`;
  const parsed = parsePgnGame(rawWithComments);
  assert.equal(parsed.rawPgn, rawWithComments);
  assert.equal(parsed.pgn, rawWithComments);
  assert.equal(parsed.steps.length, 3);

  // Illegal move / bad SAN must throw under strict:true
  assert.throws(() => parsePgnGame('1. e4 e5 2. Qh5 Nc6 3. Bc4 Nxe4??'), /strict|صامت|PGN/i);
  assert.throws(() => parsePgnGame('1. e4 e5 2. Qz9'), /strict|صامت|PGN/i);
  assert.throws(() => parsePgnGame('   '), /فارغ/);
});

test('V9AnalysisService handles all 8 PGN edge cases honestly with exact SHA-256', async () => {
  const svc = new V9AnalysisService({ adapterFactory: () => new ControlledStubAdapter() });

  // 1) Single valid game
  const single = `[Event "Single"]\n\n1. e4 e5 2. Nf3 *`;
  const rSingle = svc.startOrGetAnalysisJob({ kind: 'pgn', content: single });
  assert.equal(rSingle.ok, true);
  assert.equal(rSingle.job?.inputSha256, sha256(single));
  const doneSingle = await svc.waitForJob(rSingle.job!.jobId);
  assert.equal(doneSingle?.status, 'completed');
  assert.equal(doneSingle?.batchSummary?.totalGames, 1);
  assert.equal(doneSingle?.report?.input.pgnSha256, sha256(single));

  // 2) Multiple valid games -> BOTH analyzed in batch (never silently drop game #2!)
  const multi = `[Event "G1"]\n[White "W1"]\n[Black "B1"]\n\n1. e4 e5 *\n\n[Event "G2"]\n[White "W2"]\n[Black "B2"]\n\n1. d4 d5 2. c4 *`;
  const rMulti = svc.startOrGetAnalysisJob({ kind: 'pgn', content: multi });
  assert.equal(rMulti.ok, true);
  const doneMulti = await svc.waitForJob(rMulti.job!.jobId);
  assert.equal(doneMulti?.status, 'completed');
  assert.equal(doneMulti?.batchSummary?.totalGames, 2);
  assert.equal(doneMulti?.batchSummary?.completedGames, 2);
  assert.equal(doneMulti?.batchReports?.length, 2);
  assert.equal(doneMulti?.batchReports?.[0].expectedPlyCount, 2);
  assert.equal(doneMulti?.batchReports?.[1].expectedPlyCount, 3);

  // 3) Corrupt game inside multi-game file -> MUST reject entire file (partial_invalid)
  const partialBad = `[Event "Good"]\n\n1. e4 e5 *\n\n[Event "Bad"]\n\n1. e4 e5 2. Kf7 *`;
  const rPartial = svc.startOrGetAnalysisJob({ kind: 'pgn', content: partialBad });
  assert.equal(rPartial.ok, true);
  assert.equal(rPartial.job?.status, 'invalid_input');
  assert.equal(rPartial.job?.batchReports, null);
  assert.ok(rPartial.job!.validationIssues.some((i) => i.gameIndex === 2 && i.line !== null && i.column !== null));

  // 4) Custom [FEN] header
  const customFenPgn = `[Event "CustomFEN"]\n[SetUp "1"]\n[FEN "8/4P1k1/8/8/8/8/8/4K3 w - - 0 1"]\n\n1. e8=Q *`;
  const vFen = svc.validateInput('pgn', customFenPgn);
  assert.equal(vFen.ok, true);
  assert.equal(vFen.pgnResult?.games[0].moves[0].isPromotion, true);

  // 5) Comments & nested variations
  const nested = `[Event "Nested"]\n\n1. e4 {opening} e5 (1... c5 2. Nf3 (2. c3 d5)) 2. Nf3 Nc6 *`;
  const vNested = svc.validateInput('pgn', nested);
  assert.equal(vNested.ok, true);
  assert.equal(vNested.pgnResult?.games[0].moves.length, 4);

  // 6) Invalid SAN token
  const badSan = svc.validateInput('pgn', '1. e4 e5 2. XYZ9');
  assert.equal(badSan.ok, false);
  assert.ok(badSan.pgnResult?.errors.some((e) => e.code === 'PGN_INVALID_SAN' && e.line === 1 && e.column !== null));

  // 7) Empty file
  const empty = svc.validateInput('pgn', '   \n\t  ');
  assert.equal(empty.ok, false);
  assert.equal(empty.pgnResult?.errors[0].code, 'EMPTY_INPUT');

  // 8) Truncated input (unclosed comment / variation / tag)
  assert.equal(svc.validateInput('pgn', '1. e4 {unclosed comment').ok, false);
  assert.equal(svc.validateInput('pgn', '1. e4 (1... e5').ok, false);
  assert.equal(svc.validateInput('pgn', '[Event "Truncated').ok, false);
});

// ---------------------------------------------------------------------------
// 2. Real Shadow Run Defect Detector (Clean + Injected Bad Fixtures)
// ---------------------------------------------------------------------------
test('Shadow defect detector finds 0 defects on valid semantic diffs and catches every injected defect', () => {
  const fen0 = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const fen1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const ev0 = buildPositionEvaluationV9({
    score: { kind: 'cp', cpWhite: 30 },
    wdlWhite: { win: 60, draw: 930, loss: 10 },
    sideToMove: 'w',
    depth: 8,
    nodes: 500,
    pv: ['e2e4'],
    stockfishEvaluated: true,
  });
  const ev1 = buildPositionEvaluationV9({
    score: { kind: 'cp', cpWhite: 20 },
    wdlWhite: { win: 40, draw: 950, loss: 10 },
    sideToMove: 'b',
    depth: 8,
    nodes: 600,
    pv: ['e7e5'],
    stockfishEvaluated: true,
  });
  const goodMove = buildMoveRecordV9({
    ply: 1,
    sideToMove: 'w',
    uci: 'e2e4',
    san: 'e4',
    fenBefore: fen0,
    fenAfter: fen1,
    evalBefore: ev0,
    evalAfter: ev1,
    isPromotion: false,
  });
  const goodReport = buildAnalysisReportV9({
    engine: makeFakeEngineRecord(),
    validated: true,
    pgnText: '1. e4 *',
    initialFen: fen0,
    expectedPlyCount: 1,
    moves: [goodMove],
    source: 'unit-test',
  });
  const goodGate = validateReportIntegrity(goodReport);
  const goodEvidence: ShadowMoveEvidence[] = [
    {
      ply: 1,
      san: 'e4',
      uci: 'e2e4',
      sideToMove: 'w',
      fenBefore: fen0,
      fenAfter: fen1,
      beforeBestMoveUci: 'e2e4',
      beforeOk: true,
      afterOk: true,
      beforeStopReason: 'bestmove',
      afterStopReason: 'bestmove',
      // Deliberately large V8 sigmoid vs WDL difference (25%) — still expected semantic diff, NOT a defect!
      v8SigmoidWinWhitePct: 76.5,
      v8WinLossPct: 0,
      v9Move: goodMove,
    },
  ];
  const cleanRes = detectShadowDefects({
    gameId: 'clean_case',
    report: goodReport,
    integrityViolations: goodGate.violations,
    moves: goodEvidence,
  });
  assert.equal(cleanRes.defectsFound, 0);
  assert.equal(cleanRes.countsByCategory.expected_semantic_difference, 1);

  // Inject multiple distinct REAL defects into a cloned fixture
  const badMove = structuredClone(goodMove);
  badMove.isPromotion = true; // PROMOTION_FLAG_MISMATCH
  badMove.cpLoss = 999; // CP_LOSS_CALCULATION_MISMATCH
  badMove.expectedScoreLossPct = 55; // EXPECTED_SCORE_LOSS_WRONG
  badMove.classification = 'best' as unknown as null; // UNAPPROVED_CLASSIFICATION_LEAK
  badMove.evalAfter!.wdlWhite = { win: 700, draw: 400, loss: 0 }; // WDL_NORMALIZATION_INVALID (sum=1100)

  const badReport = structuredClone(goodReport);
  badReport.summary.whiteAccuracyPct = 95.0; // UNAPPROVED_ACCURACY_FABRICATED
  badReport.completeness.analyzedPlyCount = 9; // ANALYZED_PLY_COUNT_MISMATCH
  badReport.moves = [badMove];

  const badEvidence: ShadowMoveEvidence[] = [
    {
      ...goodEvidence[0],
      uci: 'e2e5', // ILLEGAL_PLAYED_MOVE
      beforeBestMoveUci: 'a1a8', // ILLEGAL_ENGINE_BESTMOVE
      afterOk: false, // ENGINE_EVAL_FAILED
      v9Move: badMove,
    },
  ];

  const badRes = detectShadowDefects({
    gameId: 'injected_defects',
    report: badReport,
    integrityViolations: [],
    moves: badEvidence,
  });
  const rules = new Set(badRes.defects.map((d) => d.rule));
  assert.ok(badRes.defectsFound >= 8);
  assert.ok(rules.has('ILLEGAL_PLAYED_MOVE'));
  assert.ok(rules.has('ILLEGAL_ENGINE_BESTMOVE'));
  assert.ok(rules.has('PROMOTION_FLAG_MISMATCH'));
  assert.ok(rules.has('WDL_NORMALIZATION_INVALID'));
  assert.ok(rules.has('CP_LOSS_CALCULATION_MISMATCH'));
  assert.ok(rules.has('EXPECTED_SCORE_LOSS_WRONG'));
  assert.ok(rules.has('UNAPPROVED_CLASSIFICATION_LEAK'));
  assert.ok(rules.has('UNAPPROVED_ACCURACY_FABRICATED'));
  assert.ok(rules.has('ANALYZED_PLY_COUNT_MISMATCH'));
  assert.ok(rules.has('ENGINE_EVAL_FAILED'));
});

// ---------------------------------------------------------------------------
// 3. Job Lifecycle, TTL, Deduplication Cap & Cancellation Safety
// ---------------------------------------------------------------------------
test('V9AnalysisService bounds jobs & dedup keys across 30 jobs, reuses after TTL, and cleans on cancel', async () => {
  let fakeNow = 1_000_000;
  const svc = new V9AnalysisService({
    adapterFactory: () => new ControlledStubAdapter(),
    maxStoredJobs: 3,
    maxDedupKeys: 3,
    dedupWindowMs: 5_000,
    jobRetentionMs: 10_000,
    nowFn: () => fakeNow,
  });

  // Run 30 sequential unique FEN jobs
  for (let i = 0; i < 30; i += 1) {
    fakeNow += 100;
    const fen = `rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 ${i + 1}`;
    const res = svc.startOrGetAnalysisJob({ kind: 'fen', content: fen });
    assert.equal(res.ok, true);
    await svc.waitForJob(res.job!.jobId);
  }
  const statsAfter30 = svc.getRetentionStats();
  assert.ok(statsAfter30.storedJobCount <= 3, `storedJobCount=${statsAfter30.storedJobCount}`);
  assert.ok(statsAfter30.dedupKeyCount <= 3, `dedupKeyCount=${statsAfter30.dedupKeyCount}`);

  // Key deduplication within TTL, then reuse cleanly after TTL expiry
  const sameFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const first = svc.startOrGetAnalysisJob({ kind: 'fen', content: sameFen });
  await svc.waitForJob(first.job!.jobId);
  const dedupHit = svc.startOrGetAnalysisJob({ kind: 'fen', content: sameFen });
  assert.equal(dedupHit.job?.deduplicated, true);
  assert.equal(dedupHit.job?.jobId, first.job?.jobId);

  fakeNow += 6_000; // Past dedupWindowMs (5000ms)
  const afterTtl = svc.startOrGetAnalysisJob({ kind: 'fen', content: sameFen });
  assert.equal(afterTtl.job?.deduplicated, false);
  assert.notEqual(afterTtl.job?.jobId, first.job?.jobId);
  await svc.waitForJob(afterTtl.job!.jobId);

  // Race guard (409 ENGINE_BUSY) + cancel leaves zero active/dedup leaks
  const slowAdapter = new ControlledStubAdapter({ delayMs: 80 });
  const svcSlow = new V9AnalysisService({ adapterFactory: () => slowAdapter });
  const j1 = svcSlow.startOrGetAnalysisJob({ kind: 'fen', content: sameFen });
  assert.equal(j1.statusCode, 202);
  const busy = svcSlow.startOrGetAnalysisJob({
    kind: 'fen',
    content: '8/4P3/8/8/8/8/6k1/4K3 w - - 0 1',
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.statusCode, 409);
  assert.equal(busy.errorCode, 'ENGINE_BUSY');

  const cancelRes = await svcSlow.cancelJob(j1.job!.jobId);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.status, 'cancelled');
  assert.equal(slowAdapter.closed, true);
  assert.equal(svcSlow.getRetentionStats().activeJobId, null);
  assert.equal(svcSlow.getRetentionStats().dedupKeyCount, 0);
});

// ---------------------------------------------------------------------------
// 4. Terminal Metadata Side-to-Move Extraction
// ---------------------------------------------------------------------------
test('buildTerminalEvaluation extracts actual sideToMove and refuses unknown/contradictory metadata', () => {
  assert.equal(extractSideToMoveFromFen('r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4'), 'b');
  assert.equal(extractSideToMoveFromFen('8/8/8/8/8/8/6k1/4K3 w - - 0 1'), 'w');
  assert.equal(extractSideToMoveFromFen('not-a-fen'), null);
  assert.equal(extractSideToMoveFromFen(null), null);

  // Black checkmated by White -> sideToMove must be 'b'
  const wWins = buildTerminalEvaluation(
    { outcome: 'white_wins', reason: 'checkmate' },
    'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4',
  );
  assert.equal(wWins.meta.sideToMove, 'b');
  assert.equal(wWins.meta.sideToMoveAvailable, true);
  assert.equal(wWins.evaluation?.expectedScorePctWhite, 100);

  // White checkmated by Black -> sideToMove must be 'w'
  const bWins = buildTerminalEvaluation({ outcome: 'black_wins', reason: 'checkmate' }, 'w');
  assert.equal(bWins.meta.sideToMove, 'w');
  assert.equal(bWins.evaluation?.expectedScorePctWhite, 0);

  // Stalemate draw with Black to move
  const drawB = buildTerminalEvaluation({ outcome: 'draw', reason: 'stalemate' }, 'b');
  assert.equal(drawB.meta.sideToMove, 'b');
  assert.equal(drawB.evaluation?.expectedScorePctWhite, 50);

  // Contradictory checkmate metadata (white_wins but 'w' to move) -> refuse to guess!
  const contradictory = buildTerminalEvaluation({ outcome: 'white_wins', reason: 'checkmate' }, 'w');
  assert.equal(contradictory.evaluation, null);
  assert.equal(contradictory.meta.sideToMove, null);
  assert.equal(contradictory.meta.sideToMoveAvailable, false);

  // Unknown sideToMove -> MUST NOT default to 'w'
  const unknown = buildTerminalEvaluation({ outcome: 'draw', reason: 'fifty_move_rule' }, null);
  assert.equal(unknown.evaluation, null);
  assert.equal(unknown.meta.sideToMove, null);
  assert.equal(unknown.meta.sideToMoveAvailable, false);
});

// ---------------------------------------------------------------------------
// 5. Report Import/Export & QuotaExceededError Handling
// ---------------------------------------------------------------------------
test('parseImportedV9ReportJson validates strictly and saveV9ReportLocally handles QuotaExceededError', () => {
  const report = buildAnalysisReportV9({
    engine: createUnknownEngineRecord(),
    validated: false,
    pgnText: '1. e4 *',
    initialFen: null,
    expectedPlyCount: 1,
    moves: [],
    errors: [{ code: 'TEST', message: 'test', ply: null }],
    source: 'unit',
  });
  assert.equal(isValidV9ReportShape(report), true);
  assert.equal(parseImportedV9ReportJson(JSON.stringify(report)).ok, true);
  assert.equal(parseImportedV9ReportJson('{bad json').ok, false);
  assert.equal(parseImportedV9ReportJson(JSON.stringify({ contractVersion: '8.0.0' })).ok, false);
  assert.equal(parseImportedV9ReportJson('').ok, false);

  // Simulate QuotaExceededError in mocked window.localStorage
  const origWindow = (globalThis as { window?: unknown }).window;
  const store = new Map<string, string>();
  (globalThis as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: () => {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      },
    },
  };
  try {
    const res = saveV9ReportLocally('QuotaTest', report as unknown as Parameters<typeof saveV9ReportLocally>[1]);
    assert.equal(res.ok, false);
    assert.equal(res.quotaExceeded, true);
    assert.ok(res.error && res.error.includes('localStorage'));
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = origWindow;
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Real Stockfish 19 WASM: Standalone FEN (Normal + Terminal) & Multi-Game Batch
// ---------------------------------------------------------------------------
test('Real Stockfish 19 WASM handles standalone FEN, terminal mate FEN, and multi-game PGN batch', async () => {
  const svc = new V9AnalysisService();

  // Normal FEN
  const promoFen = '8/4P3/8/8/8/8/6k1/4K3 w - - 0 1';
  const fStart = svc.startOrGetAnalysisJob({
    kind: 'fen',
    content: promoFen,
    budget: { maxDepth: 8, moveTimeMs: 300, wallTimeoutMs: 10_000 },
  });
  const fDone = await svc.waitForJob(fStart.job!.jobId);
  assert.equal(fDone?.status, 'completed');
  assert.equal(fDone?.fenSideToMove, 'w');
  assert.ok(fDone?.fenBestMoveUci);
  assert.equal(fDone?.fenEvaluation?.stockfishEvaluated, true);
  assert.equal(fDone?.fenEvaluation?.expectedScoreSource, 'wdl_exact');

  // Terminal checkmate FEN (Black checkmated -> sideToMove === 'b')
  const mateFen = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4';
  const mStart = svc.startOrGetAnalysisJob({ kind: 'fen', content: mateFen });
  const mDone = await svc.waitForJob(mStart.job!.jobId);
  assert.equal(mDone?.status, 'completed');
  assert.equal(mDone?.fenSideToMove, 'b');
  assert.equal(mDone?.fenTerminalMeta?.outcome, 'white_wins');
  assert.equal(mDone?.fenTerminalMeta?.reason, 'checkmate');
  assert.equal(mDone?.fenEvaluation?.expectedScorePctWhite, 100);
  assert.equal(mDone?.fenEvaluation?.stockfishEvaluated, false);

  // Multi-game PGN batch with real Stockfish 19 WASM
  const multiPgn = `[Event "Batch1"]\n\n1. e4 e5 *\n\n[Event "Batch2"]\n\n1. d4 d5 *`;
  const bStart = svc.startOrGetAnalysisJob({
    kind: 'pgn',
    content: multiPgn,
    budget: { maxDepth: 6, moveTimeMs: 200, wallTimeoutMs: 10_000 },
  });
  const bDone = await svc.waitForJob(bStart.job!.jobId);
  assert.equal(bDone?.status, 'completed');
  assert.equal(bDone?.batchSummary?.totalGames, 2);
  assert.equal(bDone?.batchSummary?.allComplete, true);
  assert.equal(bDone?.batchReports?.[0].integrityCheck.ok, true);
  assert.equal(bDone?.batchReports?.[1].integrityCheck.ok, true);
  assert.equal(bDone?.batchReports?.[0].report.summary.whiteAccuracyPct, null);
  assert.equal(bDone?.batchReports?.[1].report.summary.blackAccuracyPct, null);

  // Strict FEN validation helper sanity
  assert.equal(validateFenStrict(mateFen).fields?.sideToMove, 'b');
  assert.equal(validatePgnStrict(multiPgn).gameCount, 2);
});
