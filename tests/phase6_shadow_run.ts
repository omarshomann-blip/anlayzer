/**
 * ChessLab V9 — Phase 6 / Release Hardening Shadow Run Harness
 *
 * Compares V8 deterministic scoring math vs V9 WDL/Contract scoring pipeline
 * on identical real Stockfish 19 WASM evaluations with identical search budgets,
 * and computes `defectsFound` genuinely via `detectShadowDefects(...)` (NEVER hardcoded!).
 */
import fs from 'node:fs';
import { WasmStockfishAdapter } from '../v9/engine/wasmAdapter.ts';
import { V9AnalysisService } from '../server/v9AnalysisService.ts';
import { centipawnsToWinWhite, scoreToWinWhite, computeMoveWinLoss } from '../src/review/math.ts';
import { validateFenStrict, validatePgnStrict } from '../v9/validation/index.ts';
import { buildMoveRecordV9, buildPositionEvaluationV9 } from '../v9/scoring/scoringEngine.ts';
import { buildAnalysisReportV9 } from '../v9/reporting/reportBuilder.ts';
import { validateReportIntegrity } from '../v9/reporting/reportIntegrityGate.ts';
import {
  detectShadowDefects,
  type ShadowFinding,
  type ShadowFindingCategory,
  type ShadowMoveEvidence,
} from './shadowDefectDetector.ts';

const SHADOW_GAMES = [
  {
    id: 'opera_game_1858',
    title: 'Paul Morphy vs Duke Karl / Count Isouard (Opera Game, non-holdout classic)',
    pgn: `[Event "Paris Opera"]
[White "Paul Morphy"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`,
  },
  {
    id: 'scholars_mate_tactical',
    title: 'Scholars Mate (short forced mate transition check)',
    pgn: `[Event "Shadow Tactical"]
[White "W"]
[Black "B"]
[Result "1-0"]

1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0`,
  },
  {
    id: 'promotion_tactical_sample',
    title: 'Pawn Promotion & Checkmate Check (non-holdout synthetic)',
    pgn: `[Event "Shadow Promotion"]
[White "W"]
[Black "B"]
[SetUp "1"]
[FEN "8/4P1k1/8/8/8/8/8/4K3 w - - 0 1"]
[Result "*"]

1. e8=Q Kf6 2. Qe4 *`,
  },
];

const SHADOW_EDGE_FENS = [
  { id: 'start_position', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' },
  { id: 'promotion_edge', fen: '8/4P3/8/8/8/8/6k1/4K3 w - - 0 1' },
];

const INVALID_CASES = [
  { id: 'invalid_fen_bad_rank', kind: 'fen' as const, content: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP w KQkq - 0 1' },
  { id: 'invalid_pgn_illegal', kind: 'pgn' as const, content: '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nxe4??' },
];

async function run() {
  const budget = { maxDepth: 8, moveTimeMs: 300, wallTimeoutMs: 10_000 };
  const adapter = new WasmStockfishAdapter({
    flavor: 'lite-single',
    options: { threads: 1, hashMb: 32, multiPv: 1, showWdl: true },
    handshakeTimeoutMs: 10_000,
  });
  const multiPvAdapter = new WasmStockfishAdapter({
    flavor: 'lite-single',
    options: { threads: 1, hashMb: 32, multiPv: 3, showWdl: true },
    handshakeTimeoutMs: 10_000,
  });

  const svc = new V9AnalysisService();
  const gameResults: Array<Record<string, unknown>> = [];
  const edgeResults: Array<Record<string, unknown>> = [];
  const invalidResults: Array<Record<string, unknown>> = [];
  const allDefects: ShadowFinding[] = [];
  const totalCountsByCategory: Record<ShadowFindingCategory, number> = {
    expected_semantic_difference: 0,
    actual_functional_defect: 0,
    invalid_input: 0,
    engine_failure: 0,
    reporting_inconsistency: 0,
    incomplete_analysis: 0,
  };
  let multiPvCheck: Record<string, unknown> = {};

  try {
    await adapter.init();
    const engineInit = adapter.getEngineRecord();

    // 1. Games Shadow Run (real Stockfish 19 WASM evaluated once, scored by BOTH V8 and V9)
    for (const g of SHADOW_GAMES) {
      const pgnCheck = validatePgnStrict(g.pgn);
      if (pgnCheck.status !== 'valid' || !pgnCheck.games[0]) {
        throw new Error(`Shadow game ${g.id} unexpectedly failed validation: ${JSON.stringify(pgnCheck.errors)}`);
      }
      const game = pgnCheck.games[0];
      const fens = [game.initialFen, ...game.moves.map((m) => m.fenAfter)];
      const rawEvals = [];
      let totalNodes = 0;
      let totalElapsedMs = 0;

      for (let i = 0; i < fens.length; i += 1) {
        const fen = fens[i];
        const check = validateFenStrict(fen);
        if (check.terminal) {
          rawEvals.push({
            index: i,
            fen,
            ok: true,
            stopReason: 'terminal_position',
            depthReached: 0,
            nodes: 0,
            elapsedMs: 0,
            bestMoveUci: null,
            pv: [],
            evaluation: buildPositionEvaluationV9({
              score: { kind: 'terminal', outcome: check.terminal.outcome, reason: check.terminal.reason },
              sideToMove: check.fields!.sideToMove,
              depth: 0,
              nodes: 0,
              pv: [],
              stockfishEvaluated: false,
            }),
            engine: adapter.getEngineRecord(),
          });
          continue;
        }
        const res = await adapter.analyzeFen(fen, budget);
        totalNodes += res.nodes ?? 0;
        totalElapsedMs += res.elapsedMs;
        rawEvals.push({
          index: i,
          fen,
          ok: res.ok,
          stopReason: res.stopReason,
          depthReached: res.depthReached,
          nodes: res.nodes,
          elapsedMs: res.elapsedMs,
          bestMoveUci: res.bestMoveUci,
          pv: res.evaluation?.pv ?? [],
          evaluation: res.evaluation,
          engine: res.engine,
        });
      }

      const v9Moves = [];
      const moveComparisons = [];
      const detectorMoves: ShadowMoveEvidence[] = [];
      let maxExpectedScoreDiffPct = 0;
      let mateOrTerminalCpNullCount = 0;
      let wdlCount = 0;

      for (let i = 0; i < game.moves.length; i += 1) {
        const mv = game.moves[i];
        const before = rawEvals[i];
        const after = rawEvals[i + 1];
        const v9Rec = buildMoveRecordV9({
          ply: mv.ply,
          sideToMove: mv.sideToMove,
          uci: mv.uci,
          san: mv.san,
          fenBefore: mv.fenBefore,
          fenAfter: mv.fenAfter,
          evalBefore: before.evaluation,
          evalAfter: after.evaluation,
          isPromotion: mv.isPromotion,
        });
        v9Moves.push(v9Rec);

        const toV8Score = (ev: typeof after.evaluation) => {
          if (!ev) return { cpWhite: null, mateWhite: null };
          if (ev.score.kind === 'cp') return { cpWhite: ev.score.cpWhite, mateWhite: null };
          if (ev.score.kind === 'mate') return { cpWhite: null, mateWhite: ev.score.mateInWhite };
          if (ev.score.outcome === 'white_wins') return { cpWhite: null, mateWhite: 0 };
          if (ev.score.outcome === 'black_wins') return { cpWhite: -10000, mateWhite: 0 };
          return { cpWhite: 0, mateWhite: null };
        };
        const sBefore = toV8Score(before.evaluation);
        const sAfter = toV8Score(after.evaluation);
        const v8WinBefore = scoreToWinWhite(sBefore.cpWhite, sBefore.mateWhite);
        const v8WinAfter = scoreToWinWhite(sAfter.cpWhite, sAfter.mateWhite);
        const v8LossObj = computeMoveWinLoss({
          winWhiteBefore: v8WinBefore,
          winWhiteAfter: v8WinAfter,
          mover: mv.sideToMove,
          playedUci: mv.uci,
          bestMoveUci: before.bestMoveUci,
          depthBefore: before.depthReached,
          depthAfter: after.depthReached,
        });

        const v9ExpAfter = after.evaluation?.expectedScorePctWhite ?? null;
        const diffPct = v9ExpAfter !== null ? Math.abs(v9ExpAfter - v8WinAfter) : null;
        if (diffPct !== null && diffPct > maxExpectedScoreDiffPct) {
          maxExpectedScoreDiffPct = diffPct;
        }
        if (after.evaluation?.wdlWhite) wdlCount += 1;
        if (v9Rec.cpLoss === null) mateOrTerminalCpNullCount += 1;

        detectorMoves.push({
          ply: mv.ply,
          san: mv.san,
          uci: mv.uci,
          sideToMove: mv.sideToMove,
          fenBefore: mv.fenBefore,
          fenAfter: mv.fenAfter,
          beforeBestMoveUci: before.bestMoveUci,
          beforeOk: before.ok,
          afterOk: after.ok,
          beforeStopReason: before.stopReason,
          afterStopReason: after.stopReason,
          v8SigmoidWinWhitePct: v8WinAfter,
          v8WinLossPct: v8LossObj.winLoss,
          v9Move: v9Rec,
        });

        moveComparisons.push({
          ply: mv.ply,
          san: mv.san,
          sideToMove: mv.sideToMove,
          fenAfter: mv.fenAfter,
          depth: after.depthReached,
          nodes: after.nodes,
          elapsedMs: after.elapsedMs,
          stopReason: after.stopReason,
          bestMoveUci: after.bestMoveUci,
          pvTop3: after.pv.slice(0, 3),
          score: after.evaluation?.score ?? null,
          wdlWhite: after.evaluation?.wdlWhite ?? null,
          v8SigmoidWinWhitePct: Number(v8WinAfter.toFixed(2)),
          v9ExpectedScorePctWhite: v9ExpAfter,
          expectedVsSigmoidDiffPct: diffPct !== null ? Number(diffPct.toFixed(2)) : null,
          v8WinLossPct: Number(v8LossObj.winLoss.toFixed(2)),
          v9ExpectedScoreLossPct: v9Rec.expectedScoreLossPct,
          v9CpLoss: v9Rec.cpLoss,
          v9TransitionKind: v9Rec.lossTransitionKind,
          v9Classification: v9Rec.classification,
          parityClass:
            after.evaluation?.expectedScoreSource === 'wdl_exact' &&
            v9ExpAfter !== null &&
            Number(v9ExpAfter.toFixed(2)) !== Number(v8WinAfter.toFixed(2))
              ? 'EXPECTED_SEMANTIC_DIFF_WDL_EXACT_VS_SIGMOID'
              : v9Rec.cpLoss === null
                ? 'EXPECTED_SEMANTIC_DIFF_NON_CP_NULL_CP_LOSS'
                : 'MATCH',
        });
      }

      const lastEngine = rawEvals[rawEvals.length - 1].engine;
      const reportV9 = buildAnalysisReportV9({
        engine: lastEngine,
        validated: true,
        pgnText: g.pgn,
        initialFen: game.initialFen,
        expectedPlyCount: game.expectedPlyCount,
        moves: v9Moves,
        source: 'hardening-shadow-run:lite-single',
      });
      const gate = validateReportIntegrity(reportV9);

      // Run REAL deterministic defect detector — NEVER hardcoded!
      const detection = detectShadowDefects({
        gameId: g.id,
        report: reportV9,
        integrityViolations: gate.violations,
        moves: detectorMoves,
      });

      allDefects.push(...detection.defects);
      for (const [k, v] of Object.entries(detection.countsByCategory)) {
        totalCountsByCategory[k as ShadowFindingCategory] += v;
      }

      gameResults.push({
        id: g.id,
        title: g.title,
        plies: game.moves.length,
        totalNodes,
        totalElapsedMs,
        reportStatus: reportV9.status,
        integrityGateOk: gate.ok,
        integrityViolations: gate.violations,
        engineIdentity: reportV9.engine.identity,
        binaryFingerprint: reportV9.engine.binaryFingerprint,
        runtimeSettings: reportV9.engine.runtimeSettings,
        v9AccuracyStatus: reportV9.summary.accuracyStatus,
        v9WhiteAccuracyPct: reportV9.summary.whiteAccuracyPct,
        v9BlackAccuracyPct: reportV9.summary.blackAccuracyPct,
        wdlPopulatedMoves: wdlCount,
        mateOrTerminalNullCpLossMoves: mateOrTerminalCpNullCount,
        maxExpectedVsSigmoidDiffPct: Number(maxExpectedScoreDiffPct.toFixed(2)),
        defectsFound: detection.defectsFound,
        countsByCategory: detection.countsByCategory,
        defects: detection.defects,
        sampleMoves: moveComparisons.slice(0, 6),
        lastTwoMoves: moveComparisons.slice(-2),
      });
    }

    // 2. Edge FEN parity checks
    for (const ef of SHADOW_EDGE_FENS) {
      const check = validateFenStrict(ef.fen);
      const res = await adapter.analyzeFen(ef.fen, budget);
      const v8Win =
        res.evaluation?.score.kind === 'cp'
          ? Number(centipawnsToWinWhite(res.evaluation.score.cpWhite).toFixed(2))
          : res.evaluation?.score.kind === 'mate'
            ? res.evaluation.score.mateInWhite > 0
              ? 100
              : 0
            : null;
      edgeResults.push({
        id: ef.id,
        fen: ef.fen,
        valid: check.valid,
        stopReason: res.stopReason,
        depth: res.depthReached,
        nodes: res.nodes,
        elapsedMs: res.elapsedMs,
        bestMoveUci: res.bestMoveUci,
        pv: res.evaluation?.pv.slice(0, 4) ?? [],
        score: res.evaluation?.score ?? null,
        wdlWhite: res.evaluation?.wdlWhite ?? null,
        v8SigmoidWinWhitePct: v8Win,
        v9ExpectedScorePctWhite: res.evaluation?.expectedScorePctWhite ?? null,
        expectedScoreSource: res.evaluation?.expectedScoreSource ?? null,
      });
    }

    // 3. MultiPV=3 verification
    await multiPvAdapter.init();
    const mpvRes = await multiPvAdapter.analyzeFen(
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      { maxDepth: 7, moveTimeMs: 350, wallTimeoutMs: 10_000 },
    );
    multiPvCheck = {
      ok: mpvRes.ok,
      linesReturned: mpvRes.lines.length,
      bestMoveUci: mpvRes.bestMoveUci,
      lines: mpvRes.lines.map((l) => ({
        multiPv: l.multiPv,
        score: l.evaluation.score,
        wdlWhite: l.evaluation.wdlWhite,
        pvHead: l.evaluation.pv.slice(0, 3),
      })),
    };

    // 4. Invalid inputs validation parity
    for (const ic of INVALID_CASES) {
      const out = svc.validateInput(ic.kind, ic.content);
      invalidResults.push({
        id: ic.id,
        kind: ic.kind,
        rejectedProperly: out.ok === false,
        errorCodes:
          ic.kind === 'fen'
            ? out.fenResult?.analysisErrors.map((e) => e.code) ?? []
            : out.pgnResult?.analysisErrors.map((e) => e.code) ?? [],
      });
      if (out.ok !== false) {
        allDefects.push({
          id: `${ic.id}-defect`,
          category: 'actual_functional_defect',
          rule: 'INVALID_INPUT_ACCEPTED',
          gameId: ic.id,
          ply: null,
          reason: `Invalid input '${ic.id}' was unexpectedly accepted.`,
          evidence: { kind: ic.kind, content: ic.content },
        });
        totalCountsByCategory.actual_functional_defect += 1;
      } else {
        totalCountsByCategory.invalid_input += 1;
      }
    }

    const summary = {
      generatedAtUtc: new Date().toISOString(),
      budget,
      engineInit,
      games: gameResults,
      edgeFens: edgeResults,
      multiPvCheck,
      invalidInputs: invalidResults,
      defectDetectorMode: 'DYNAMIC_INVARIANT_AND_PARITY_DETECTOR_V1',
      countsByCategory: totalCountsByCategory,
      defectsFound: allDefects.length,
      defects: allDefects,
    };

    fs.writeFileSync('/tmp/hardening_shadow_run.json', JSON.stringify(summary, null, 2), 'utf8');
    console.log(JSON.stringify({
      ok: true,
      defectDetectorMode: summary.defectDetectorMode,
      defectsFound: summary.defectsFound,
      countsByCategory: summary.countsByCategory,
      games: gameResults.map((g) => ({
        id: g.id,
        plies: g.plies,
        status: g.reportStatus,
        integrity: g.integrityGateOk,
        wdlMoves: g.wdlPopulatedMoves,
        nullCpMoves: g.mateOrTerminalNullCpLossMoves,
        maxDiffPct: g.maxExpectedVsSigmoidDiffPct,
        defectsFound: g.defectsFound,
        totalNodes: g.totalNodes,
        totalElapsedMs: g.totalElapsedMs,
      })),
      multiPvLines: multiPvCheck.linesReturned,
      invalidRejected: invalidResults.every((x) => x.rejectedProperly),
    }, null, 2));
  } finally {
    await adapter.close();
    await multiPvAdapter.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
