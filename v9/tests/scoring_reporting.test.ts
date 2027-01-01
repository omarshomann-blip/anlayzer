import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertValidPercentage,
  assertValidScore,
  buildMoveRecordV9,
  buildPositionEvaluationV9,
  classifyLossTransition,
  computeCpLoss,
  computeExpectedScoreFromPosition,
  computeExpectedScoreLoss,
  computeExpectedScorePctWhiteFromWdl,
  mirrorWdlPerspective,
  normalizeWdlToWhite,
  scoreMoveTransition,
  toMoverExpectedScorePct,
  validateWdlPermille,
  ScoringValidationError,
  type PositionEvaluationV9,
  type PositionScoreV9,
  type SideToMove,
  type WdlPermille,
} from '../scoring/index';
import {
  buildAnalysisReportV9,
  computeParamsSha256,
  createUnknownEngineRecord,
  validateReportIntegrity,
} from '../reporting/index';
import { validatePgnStrict } from '../validation/index';
import { WasmStockfishAdapter } from '../engine/index';

const phase1Vectors = JSON.parse(
  fs.readFileSync(path.resolve('v9/tests/golden_math_vectors.json'), 'utf8'),
);
const phase3Vectors = JSON.parse(
  fs.readFileSync(path.resolve('v9/tests/golden_scoring_vectors_v9.json'), 'utf8'),
);
const TOL = 1e-6;

function makeEval(
  score: PositionScoreV9,
  expectedScorePctWhite: number | null,
  wdlWhite: WdlPermille | null = null,
  stockfishEvaluated = true,
): PositionEvaluationV9 {
  const source =
    score.kind === 'terminal'
      ? 'terminal_exact'
      : score.kind === 'mate'
        ? 'mate_exact'
        : wdlWhite !== null && stockfishEvaluated
          ? 'wdl_exact'
          : 'unavailable';
  return {
    score,
    wdlWhite,
    expectedScorePctWhite,
    expectedScoreSource: source,
    depth: 10,
    nodes: 5000,
    pv: score.kind === 'terminal' ? [] : ['e2e4'],
    stockfishEvaluated,
  };
}

function makeCpEvalFromWdl(cpWhite: number, wdlWhite: WdlPermille): PositionEvaluationV9 {
  return buildPositionEvaluationV9({
    score: { kind: 'cp', cpWhite },
    wdlWhite,
    sideToMove: 'w',
    depth: 10,
    nodes: 5000,
    pv: ['e2e4'],
    stockfishEvaluated: true,
  });
}

describe('ChessLab V9 Phase 3 — Scoring Engine & Golden Vectors', () => {
  it('passes all Phase 1 golden_math_vectors.json (read-only) strictly', () => {
    for (const v of phase1Vectors.wdlNormalizationAndExpectedScore) {
      const wdlW = normalizeWdlToWhite(v.rawWdlSideToMove, v.sideToMove);
      assert.deepEqual(wdlW, v.expectedWdlWhite, v.id);
      const pct = computeExpectedScorePctWhiteFromWdl(wdlW);
      assert.ok(Math.abs(pct - v.expectedScorePctWhite) <= TOL, `${v.id}: got ${pct}`);
    }

    for (const sym of phase1Vectors.symmetryPairs) {
      if (sym.whiteSideWdl) {
        const wPct = computeExpectedScorePctWhiteFromWdl(sym.whiteSideWdl);
        const bPct = computeExpectedScorePctWhiteFromWdl(sym.blackSideWdl);
        assert.deepEqual(mirrorWdlPerspective(sym.whiteSideWdl), sym.blackSideWdl, sym.id);
        assert.ok(Math.abs(wPct - sym.expectedWhiteSidePct) <= TOL, sym.id);
        assert.ok(Math.abs(bPct - sym.expectedBlackSidePct) <= TOL, sym.id);
        assert.ok(Math.abs(wPct + bPct - sym.expectedSumPct) <= TOL, sym.id);
      } else {
        const wRes = scoreMoveTransition({
          sideToMove: 'w',
          evalBefore: makeEval({ kind: 'cp', cpWhite: sym.whiteCase.before.cpWhite }, sym.whiteCase.before.expectedScorePctWhite),
          evalAfter: makeEval({ kind: 'cp', cpWhite: sym.whiteCase.after.cpWhite }, sym.whiteCase.after.expectedScorePctWhite),
        });
        const bRes = scoreMoveTransition({
          sideToMove: 'b',
          evalBefore: makeEval({ kind: 'cp', cpWhite: sym.blackCase.before.cpWhite }, sym.blackCase.before.expectedScorePctWhite),
          evalAfter: makeEval({ kind: 'cp', cpWhite: sym.blackCase.after.cpWhite }, sym.blackCase.after.expectedScorePctWhite),
        });
        assert.equal(wRes.cpLoss, sym.expectedCpLoss);
        assert.equal(bRes.cpLoss, sym.expectedCpLoss);
        assert.equal(wRes.expectedScoreLossPct, sym.expectedScoreLossPct);
        assert.equal(bRes.expectedScoreLossPct, sym.expectedScoreLossPct);
        assert.equal(wRes.rawMoverExpectedScoreDeltaPct, sym.expectedRawMoverDeltaPct);
        assert.equal(bRes.rawMoverExpectedScoreDeltaPct, sym.expectedRawMoverDeltaPct);
      }
    }

    for (const mv of phase1Vectors.moveLossVectors) {
      const res = scoreMoveTransition({
        sideToMove: mv.sideToMove,
        evalBefore: makeEval(mv.before.score, mv.before.expectedScorePctWhite),
        evalAfter: makeEval(mv.after.score, mv.after.expectedScorePctWhite),
      });
      assert.equal(res.lossTransitionKind, mv.expectedTransitionKind, mv.id);
      assert.equal(res.cpLoss, mv.expectedCpLoss, mv.id);
      assert.equal(res.classification, null, mv.id);
      if (mv.expectedRawMoverDeltaPct === null) {
        assert.equal(res.rawMoverExpectedScoreDeltaPct, null, mv.id);
      } else {
        assert.ok(Math.abs((res.rawMoverExpectedScoreDeltaPct ?? NaN) - mv.expectedRawMoverDeltaPct) <= TOL, mv.id);
      }
      if (mv.expectedScoreLossPct === null) {
        assert.equal(res.expectedScoreLossPct, null, mv.id);
      } else {
        assert.ok(Math.abs((res.expectedScoreLossPct ?? NaN) - mv.expectedScoreLossPct) <= TOL, mv.id);
      }
    }
  });

  it('passes all independent Phase 3 golden_scoring_vectors_v9.json (all 12 transition kinds + symmetry)', () => {
    for (const v of phase3Vectors.wdlVectors) {
      const wdlW = normalizeWdlToWhite(v.raw, v.sideToMove as SideToMove);
      assert.deepEqual(wdlW, v.expectedWdlWhite, v.id);
      const pct = computeExpectedScorePctWhiteFromWdl(wdlW);
      assert.ok(Math.abs(pct - v.expectedScorePctWhite) <= TOL, v.id);
    }

    for (const v of phase3Vectors.expectedScoreSpecialVectors) {
      const res = computeExpectedScoreFromPosition({
        score: v.score as PositionScoreV9,
        wdlWhite: v.wdlWhite,
        stockfishEvaluated: v.stockfishEvaluated,
      });
      assert.equal(res.expectedScoreSource, v.expectedSource, v.id);
      assert.equal(res.expectedScorePctWhite, v.expectedScorePctWhite, v.id);
    }

    const coveredTransitions = new Set<string>();
    for (const v of phase3Vectors.allTransitionVectors) {
      const eb = v.evalBefore ? makeEval(v.evalBefore.score, v.evalBefore.expectedScorePctWhite) : null;
      const ea = v.evalAfter ? makeEval(v.evalAfter.score, v.evalAfter.expectedScorePctWhite) : null;
      const res = scoreMoveTransition({
        sideToMove: v.sideToMove as SideToMove,
        evalBefore: eb,
        evalAfter: ea,
      });
      coveredTransitions.add(res.lossTransitionKind);
      assert.equal(res.lossTransitionKind, v.expectedTransitionKind, v.id);
      assert.equal(res.cpLoss, v.expectedCpLoss, v.id);
      assert.equal(res.rawMoverExpectedScoreDeltaPct, v.expectedRawMoverDeltaPct, v.id);
      assert.equal(res.expectedScoreLossPct, v.expectedScoreLossPct, v.id);
      assert.equal(res.classification, null, v.id);
      if (res.lossTransitionKind !== 'cp_to_cp') {
        assert.equal(res.cpLoss, null, `${v.id}: cpLoss must be null outside cp_to_cp`);
      }
    }
    assert.equal(coveredTransitions.size, 12, 'Must cover all 12 LossTransitionKind values');

    for (const sym of phase3Vectors.symmetryCases) {
      if (sym.white) {
        const wLoss = computeExpectedScoreLoss(sym.white.beforePct, sym.white.afterPct, 'w');
        const bLoss = computeExpectedScoreLoss(sym.black.beforePct, sym.black.afterPct, 'b');
        const wCp = computeCpLoss({ kind: 'cp', cpWhite: sym.white.beforeCp }, { kind: 'cp', cpWhite: sym.white.afterCp }, 'w');
        const bCp = computeCpLoss({ kind: 'cp', cpWhite: sym.black.beforeCp }, { kind: 'cp', cpWhite: sym.black.afterCp }, 'b');
        assert.equal(wCp, sym.expectedCpLoss);
        assert.equal(bCp, sym.expectedCpLoss);
        assert.equal(wLoss.rawMoverExpectedScoreDeltaPct, sym.expectedRawMoverDeltaPct);
        assert.equal(bLoss.rawMoverExpectedScoreDeltaPct, sym.expectedRawMoverDeltaPct);
        assert.equal(wLoss.expectedScoreLossPct, sym.expectedScoreLossPct);
        assert.equal(bLoss.expectedScoreLossPct, sym.expectedScoreLossPct);
      } else {
        const wk = classifyLossTransition({ kind: 'mate', mateInWhite: sym.whiteBeforeMate }, { kind: 'mate', mateInWhite: sym.whiteAfterMate }, 'w');
        const bk = classifyLossTransition({ kind: 'mate', mateInWhite: sym.blackBeforeMate }, { kind: 'mate', mateInWhite: sym.blackAfterMate }, 'b');
        assert.equal(wk, sym.expectedTransitionKind);
        assert.equal(bk, sym.expectedTransitionKind);
      }
    }
  });

  it('rejects invalid WDL, mate 0, float cp, out-of-range pct, NaN, and Infinity', () => {
    for (const inv of phase3Vectors.invalidInputCases) {
      if (inv.kind === 'wdl') {
        assert.throws(() => validateWdlPermille(inv.payload), ScoringValidationError, inv.id);
      } else if (inv.kind === 'score') {
        assert.throws(() => assertValidScore(inv.payload as PositionScoreV9), ScoringValidationError, inv.id);
      } else if (inv.kind === 'pct') {
        assert.throws(() => assertValidPercentage(inv.payload as number), ScoringValidationError, inv.id);
      }
    }
    assert.throws(() => assertValidPercentage(Number.NaN), ScoringValidationError);
    assert.throws(() => assertValidPercentage(Number.POSITIVE_INFINITY), ScoringValidationError);
    assert.throws(() => assertValidPercentage(Number.NEGATIVE_INFINITY), ScoringValidationError);
    assert.throws(() => toMoverExpectedScorePct(Number.NaN, 'b'), ScoringValidationError);
  });
});

describe('ChessLab V9 Phase 3 — Reporting Layer & ReportIntegrityGate', () => {
  const realParamsSha = computeParamsSha256();

  function buildValidSampleReport() {
    const e0 = makeCpEvalFromWdl(30, { win: 60, draw: 930, loss: 10 }); // 52.5
    const e1 = makeCpEvalFromWdl(-20, { win: 10, draw: 920, loss: 70 }); // 47.0
    const e2 = makeCpEvalFromWdl(10, { win: 40, draw: 930, loss: 30 }); // 50.5

    const m1 = buildMoveRecordV9({
      ply: 1,
      sideToMove: 'w',
      uci: 'e2e4',
      san: 'e4',
      fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      fenAfter: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      isPromotion: false,
      evalBefore: e0,
      evalAfter: e1,
    });
    const m2 = buildMoveRecordV9({
      ply: 2,
      sideToMove: 'b',
      uci: 'e7e5',
      san: 'e5',
      fenBefore: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      isPromotion: false,
      evalBefore: e1,
      evalAfter: e2,
    });

    return buildAnalysisReportV9({
      engine: createUnknownEngineRecord(),
      validated: true,
      pgnText: '1. e4 e5 *',
      initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      expectedPlyCount: 2,
      moves: [m1, m2],
      source: 'unit_test',
      analyzedAtUtc: '2026-12-31T12:00:00Z',
    });
  }

  it('builds and validates complete, partial_failed, and invalid_input reports with real paramsSha256', () => {
    assert.match(realParamsSha, /^[0-9a-f]{64}$/);
    const complete = buildValidSampleReport();
    assert.equal(complete.status, 'complete');
    assert.equal(complete.provenance.paramsSha256, realParamsSha);
    assert.equal(complete.summary.accuracyStatus, 'PENDING_SPEC_AND_VALIDATION');
    assert.equal(complete.summary.whiteAccuracyPct, null);
    assert.equal(complete.summary.blackAccuracyPct, null);
    const gateOk = validateReportIntegrity(complete, { expectedParamsSha256: realParamsSha });
    assert.equal(gateOk.ok, true, JSON.stringify(gateOk.violations));

    // partial_failed (ply 2 missing evalAfter)
    const e0 = makeCpEvalFromWdl(30, { win: 60, draw: 930, loss: 10 });
    const e1 = makeCpEvalFromWdl(-20, { win: 10, draw: 920, loss: 70 });
    const partial = buildAnalysisReportV9({
      engine: createUnknownEngineRecord(),
      validated: true,
      pgnText: '1. e4 e5 *',
      initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      expectedPlyCount: 2,
      moves: [
        buildMoveRecordV9({
          ply: 1,
          sideToMove: 'w',
          uci: 'e2e4',
          san: 'e4',
          fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
          fenAfter: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
          isPromotion: false,
          evalBefore: e0,
          evalAfter: e1,
        }),
        buildMoveRecordV9({
          ply: 2,
          sideToMove: 'b',
          uci: 'e7e5',
          san: 'e5',
          fenBefore: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
          fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
          isPromotion: false,
          evalBefore: e1,
          evalAfter: null,
        }),
      ],
      source: 'unit_test_partial',
      analyzedAtUtc: '2026-12-31T12:00:00Z',
    });
    assert.equal(partial.status, 'partial_failed');
    assert.equal(partial.summary.analysisComplete, false);
    assert.deepEqual(partial.completeness.failedPlies, [2]);
    const partialGate = validateReportIntegrity(partial, { expectedParamsSha256: realParamsSha });
    assert.equal(partialGate.ok, true, JSON.stringify(partialGate.violations));

    // invalid_input
    const badPgn = validatePgnStrict('1. e4 Qxe5??');
    assert.notEqual(badPgn.status, 'valid');
    const invalidReport = buildAnalysisReportV9({
      engine: createUnknownEngineRecord(),
      validated: false,
      pgnText: '1. e4 Qxe5??',
      initialFen: null,
      expectedPlyCount: null,
      moves: [],
      errors: badPgn.analysisErrors,
      source: 'unit_test_invalid',
      analyzedAtUtc: '2026-12-31T12:00:00Z',
    });
    assert.equal(invalidReport.status, 'invalid_input');
    const invGate = validateReportIntegrity(invalidReport, { expectedParamsSha256: realParamsSha });
    assert.equal(invGate.ok, true, JSON.stringify(invGate.violations));
  });

  it('rejects every tampered violation category in ReportIntegrityGate', () => {
    const base = buildValidSampleReport();
    const clone = () => structuredClone(base) as unknown as Record<string, any>;

    const cases: Array<[string, (r: Record<string, any>) => void, string]> = [
      ['extra root key', (r) => { r.extra = true; }, 'SCHEMA_EXTRA_KEY'],
      ['missing root key', (r) => { delete r.provenance; }, 'SCHEMA_MISSING_KEY'],
      ['mate 0 disallowed', (r) => { r.moves[0].evalBefore.score = { kind: 'mate', mateInWhite: 0 }; }, 'MATE_ZERO_DISALLOWED'],
      ['wdl sum != 1000', (r) => { r.moves[0].evalBefore.wdlWhite = { win: 60, draw: 930, loss: 11 }; }, 'WDL_SUM_NOT_1000'],
      ['wrong expected source', (r) => { r.moves[0].evalBefore.expectedScorePctWhite = 99; }, 'EXPECTED_SCORE_FORMULA_MISMATCH'],
      ['wrong mover perspective cpLoss', (r) => { r.moves[1].cpLoss = 0; }, 'CP_LOSS_PERSPECTIVE_MISMATCH'],
      ['negative cpLoss', (r) => { r.moves[0].cpLoss = -10; }, 'INVALID_CP_LOSS'],
      ['cpLoss on mate transition', (r) => {
        r.moves[0].evalAfter = makeEval({ kind: 'mate', mateInWhite: 2 }, 100);
        r.moves[0].lossTransitionKind = 'cp_to_mate_for';
        r.moves[0].cpLoss = 9999;
      }, 'FORBIDDEN_CP_LOSS'],
      ['NaN leak', (r) => { r.moves[0].expectedScoreLossPct = Number.NaN; }, 'NON_FINITE_NUMBER'],
      ['duplicate ply', (r) => { r.moves[1].ply = 1; }, 'DUPLICATE_PLY'],
      ['complete with error', (r) => { r.errors = [{ code: 'BOOM', message: 'boom', ply: 1 }]; }, 'STATUS_CONTRADICTION'],
      ['complete missing expected ply', (r) => { r.input.expectedPlyCount = 3; r.completeness.expectedPlyCount = 3; }, 'INCOMPLETE_REPORT'],
      ['premature accuracy while pending', (r) => { r.summary.whiteAccuracyPct = 91.2; }, 'ACCURACY_NOT_APPROVED'],
      ['premature classification', (r) => { r.moves[0].classification = 'best'; }, 'CLASSIFICATION_NOT_APPROVED'],
      ['fabricated failed ply', (r) => {
        r.status = 'partial_failed';
        r.summary.analysisComplete = false;
        r.completeness.failedPlies = [2];
        r.errors = [{ code: 'FAIL', message: 'failed', ply: 2 }];
      }, 'FABRICATED_FAILED_PLY'],
    ];

    for (const [label, mutate, expectedRule] of cases) {
      const tampered = clone();
      mutate(tampered);
      const res = validateReportIntegrity(tampered, { expectedParamsSha256: realParamsSha });
      assert.equal(res.ok, false, `Expected failure for: ${label}`);
      assert.ok(
        res.violations.some((v) => v.ruleId === expectedRule),
        `Expected rule '${expectedRule}' for '${label}', got: ${JSON.stringify(res.violations)}`,
      );
    }
  });

  it('runs real end-to-end V9 pipeline (Validation -> Stockfish 19 WASM -> Scoring -> ReportIntegrityGate) on Fool\'s Mate', async () => {
    const pgn = '[Event "V9 E2E"]\n[Site "?"]\n[Result "0-1"]\n\n1. f3 e5 2. g4 Qh4# 0-1\n';
    const parsed = validatePgnStrict(pgn);
    assert.equal(parsed.status, 'valid');
    const game = parsed.games[0];
    assert.equal(game.moves.length, 4);

    const adapter = new WasmStockfishAdapter({
      flavor: 'single',
      options: { threads: 1, hashMb: 16, multiPv: 1, showWdl: true },
    });
    assert.equal(adapter.available, true);
    await adapter.init();

    try {
      const evals = new Map<string, PositionEvaluationV9>();
      const fens = [game.initialFen, ...game.moves.map((m) => m.fenAfter)];
      for (const fen of fens) {
        const res = await adapter.analyzeFen(fen, { maxNodes: 2500, wallTimeoutMs: 5000 });
        assert.equal(res.ok, true, JSON.stringify(res.error));
        assert.ok(res.evaluation !== null);
        evals.set(fen, res.evaluation);
      }

      const moveRecords = game.moves.map((m) =>
        buildMoveRecordV9({
          ply: m.ply,
          sideToMove: m.sideToMove,
          uci: m.uci,
          san: m.san,
          fenBefore: m.fenBefore,
          fenAfter: m.fenAfter,
          isPromotion: m.isPromotion,
          evalBefore: evals.get(m.fenBefore) ?? null,
          evalAfter: evals.get(m.fenAfter) ?? null,
        }),
      );

      // Final move Qh4# must transition to terminal (black_wins checkmate), cpLoss MUST be null.
      const lastMove = moveRecords[moveRecords.length - 1];
      assert.equal(lastMove.lossTransitionKind, 'to_terminal');
      assert.equal(lastMove.cpLoss, null);
      assert.equal(lastMove.evalAfter?.score.kind, 'terminal');
      assert.equal(lastMove.evalAfter?.expectedScorePctWhite, 0);

      const report = buildAnalysisReportV9({
        engine: adapter.getEngineRecord(),
        validated: true,
        pgnText: pgn,
        initialFen: game.initialFen,
        expectedPlyCount: game.expectedPlyCount,
        moves: moveRecords,
        source: 'e2e_stockfish19_wasm_fools_mate',
      });
      const gate = validateReportIntegrity(report, { expectedParamsSha256: realParamsSha });
      assert.equal(gate.ok, true, JSON.stringify(gate.violations));
      assert.equal(report.status, 'complete');
      assert.equal(report.summary.accuracyStatus, 'PENDING_SPEC_AND_VALIDATION');
      assert.equal(report.summary.whiteAccuracyPct, null);
      assert.equal(report.summary.blackAccuracyPct, null);
    } finally {
      await adapter.close();
    }
  });
});
