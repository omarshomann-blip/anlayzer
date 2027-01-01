import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  V9AnalysisService,
  normalizeV9Budget,
} from '../server/v9AnalysisService.ts';
import type { EngineAdapter, EngineAnalysisResult, EngineBudget, EngineRecordV9 } from '../v9/engine/types.ts';
import { validateReportIntegrity } from '../v9/reporting/reportIntegrityGate.ts';

function makeFakeEngineRecord(runtimeKind: 'wasm' | 'unknown' = 'wasm'): EngineRecordV9 {
  return {
    identity: {
      idName: 'Stockfish 19 Fake',
      version: '19',
      runtimeKind,
      uciShowWdlSupported: true,
    },
    binaryFingerprint: {
      sha256: 'a'.repeat(64),
      artifactName: 'fake.wasm',
      sizeBytes: 1024,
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

class StubAdapter implements EngineAdapter {
  readonly runtimeKind = 'wasm' as const;
  readonly available = true;
  readonly unavailableReason: string | null = null;
  closed = false;
  callCount = 0;

  constructor(
    private readonly handler: (fen: string, budget: EngineBudget, callIdx: number) => Promise<EngineAnalysisResult>,
  ) {}

  async init(): Promise<void> {}

  async analyzeFen(fen: string, budget: EngineBudget): Promise<EngineAnalysisResult> {
    this.callCount += 1;
    return this.handler(fen, budget, this.callCount);
  }

  getEngineRecord(): EngineRecordV9 {
    return makeFakeEngineRecord();
  }

  getAdvertisedOptions() {
    return new Map();
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('ChessLab V9 Phase 5 Integration Suite', () => {
  it('1. reports live honest system status (WASM available, Native unavailable, CALIBRATION_BLOCKED)', () => {
    const svc = new V9AnalysisService();
    const status = svc.getSystemStatus();
    assert.equal(status.contractVersion, '9.0.0');
    assert.equal(status.phaseStatus.calibrationStatus, 'CALIBRATION_BLOCKED');
    assert.equal(status.phaseStatus.blockReason, 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET');
    assert.equal(status.phaseStatus.activeProfile, null);
    assert.equal(status.phaseStatus.accuracyStatus, 'PENDING_SPEC_AND_VALIDATION');
    assert.equal(status.engines.wasmAvailable, true);
    assert.equal(status.engines.nativeAvailable, false);
  });

  it('2. normalizes budget safely and rejects invalid FEN/PGN without running Stockfish', () => {
    const clamped = normalizeV9Budget({ maxDepth: 99, moveTimeMs: 1, wallTimeoutMs: 50, multiPv: 10 });
    assert.equal(clamped.maxDepth, 20);
    assert.equal(clamped.moveTimeMs, 50);
    assert.equal(clamped.wallTimeoutMs, 1000);
    assert.equal(clamped.multiPv, 3);

    const svc = new V9AnalysisService();
    const badFen = svc.startOrGetAnalysisJob({ kind: 'fen', content: 'not-a-fen' });
    assert.equal(badFen.ok, true);
    assert.equal(badFen.job?.status, 'invalid_input');
    assert.equal(badFen.job?.report?.status, 'invalid_input');
    assert.equal(badFen.job?.integrityCheck?.ok, true);

    const badPgn = svc.startOrGetAnalysisJob({ kind: 'pgn', content: '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nxe4??' });
    assert.equal(badPgn.ok, true);
    assert.equal(badPgn.job?.status, 'invalid_input');
    assert.equal(badPgn.job?.report?.status, 'invalid_input');
    assert.equal(badPgn.job?.integrityCheck?.ok, true);
  });

  it('3. runs REAL end-to-end PGN pipeline via Stockfish 19 WASM (lite-single) with valid AnalysisReportV9', async () => {
    const pgn = '[Event "V9 Smoke"]\n[White "W"]\n[Black "B"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 *';
    const svc = new V9AnalysisService();
    const started = svc.startOrGetAnalysisJob({
      kind: 'pgn',
      content: pgn,
      budget: { maxDepth: 6, moveTimeMs: 250, wallTimeoutMs: 10_000, flavor: 'lite-single' },
    });
    assert.equal(started.ok, true);
    assert.ok(started.job?.jobId);

    // Duplicate concurrent/immediate call must deduplicate
    const dup = svc.startOrGetAnalysisJob({
      kind: 'pgn',
      content: pgn,
      budget: { maxDepth: 6, moveTimeMs: 250, wallTimeoutMs: 10_000, flavor: 'lite-single' },
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.job?.jobId, started.job?.jobId);
    assert.equal(dup.job?.deduplicated, true);

    const done = await svc.waitForJob(started.job!.jobId);
    assert.ok(done);
    assert.equal(done.status, 'completed');
    assert.equal(done.report?.status, 'complete');
    assert.equal(done.report?.moves.length, 3);
    assert.equal(done.report?.summary.accuracyStatus, 'PENDING_SPEC_AND_VALIDATION');
    assert.equal(done.report?.summary.whiteAccuracyPct, null);
    assert.equal(done.report?.summary.blackAccuracyPct, null);
    for (const mv of done.report!.moves) {
      assert.equal(mv.classification, null);
      assert.ok(mv.evalAfter);
    }
    assert.equal(done.integrityCheck?.ok, true);
    assert.equal(done.integrityCheck?.violationCount, 0);

    // Save/Restore JSON roundtrip must still pass ReportIntegrityGate
    const serialized = JSON.stringify(done.report);
    const restored = JSON.parse(serialized);
    const gate = validateReportIntegrity(restored);
    assert.equal(gate.ok, true);
    assert.equal(gate.violations.length, 0);
  });

  it('4. handles engine failure mid-game honestly as partial_failed (never fakes complete)', async () => {
    const adapter = new StubAdapter(async (fen, _budget, idx) => {
      if (idx === 2) {
        return {
          ok: false,
          fen,
          sideToMove: 'b',
          evaluation: null,
          lines: [],
          bestMoveUci: null,
          depthReached: 0,
          nodes: null,
          elapsedMs: 10,
          stopReason: 'wall_timeout',
          recoveryAttempted: false,
          recoverySucceeded: false,
          recoveryReason: null,
          engine: makeFakeEngineRecord(),
          error: { code: 'WALL_TIMEOUT', message: 'Simulated timeout on ply 1', ply: 1 },
        };
      }
      return {
        ok: true,
        fen,
        sideToMove: fen.includes(' w ') ? 'w' : 'b',
        evaluation: {
          score: { kind: 'cp', cpWhite: 20 },
          wdlWhite: { win: 520, draw: 400, loss: 80 },
          expectedScorePctWhite: 72,
          expectedScoreSource: 'wdl_exact',
          depth: 6,
          nodes: 1000,
          pv: ['e2e4'],
          stockfishEvaluated: true,
        },
        lines: [],
        bestMoveUci: 'e2e4',
        depthReached: 6,
        nodes: 1000,
        elapsedMs: 15,
        stopReason: 'depth_limit',
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        engine: makeFakeEngineRecord(),
        error: null,
      };
    });

    const svc = new V9AnalysisService({ adapterFactory: () => adapter });
    const started = svc.startOrGetAnalysisJob({
      kind: 'pgn',
      content: '1. e4 e5 *',
      budget: { maxDepth: 6, wallTimeoutMs: 5000 },
    });
    const done = await svc.waitForJob(started.job!.jobId);
    assert.ok(done);
    assert.equal(done.status, 'partial_failed');
    assert.equal(done.report?.status, 'partial_failed');
    assert.equal(done.report?.summary.analysisComplete, false);
    assert.ok((done.report?.completeness.failedPlies.length ?? 0) >= 1);
    assert.equal(done.integrityCheck?.ok, true);
    assert.equal(adapter.closed, true);
  });

  it('5. supports cancellation cleanly and closes the engine adapter', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const adapter = new StubAdapter(async (fen) => {
      await firstBlocked;
      return {
        ok: true,
        fen,
        sideToMove: 'w',
        evaluation: {
          score: { kind: 'cp', cpWhite: 0 },
          wdlWhite: { win: 300, draw: 400, loss: 300 },
          expectedScorePctWhite: 50,
          expectedScoreSource: 'wdl_exact',
          depth: 4,
          nodes: 500,
          pv: [],
          stockfishEvaluated: true,
        },
        lines: [],
        bestMoveUci: null,
        depthReached: 4,
        nodes: 500,
        elapsedMs: 5,
        stopReason: 'cancelled',
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        engine: makeFakeEngineRecord(),
        error: null,
      };
    });

    const svc = new V9AnalysisService({ adapterFactory: () => adapter });
    const started = svc.startOrGetAnalysisJob({
      kind: 'pgn',
      content: '1. e4 e5 *',
      budget: { maxDepth: 6, wallTimeoutMs: 5000 },
    });
    assert.equal(started.ok, true);

    const cancelRes = await svc.cancelJob(started.job!.jobId);
    assert.equal(cancelRes.cancelled, true);
    releaseFirst();

    const done = await svc.waitForJob(started.job!.jobId);
    assert.equal(done?.status, 'cancelled');
    assert.equal(adapter.closed, true);
  });

  it('6. guarantees zero Node-only imports inside src/v9/ browser code', () => {
    const dir = path.resolve(process.cwd(), 'src/v9');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
    assert.ok(files.length >= 2);
    const forbidden = [
      'node:child_process',
      'child_process',
      'node:fs',
      'node:crypto',
      'node:readline',
      'wasmAdapter',
      'nativeAdapter',
      'reportBuilder',
      'server/v9AnalysisService',
    ];
    for (const file of files) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const token of forbidden) {
        assert.equal(content.includes(token), false, `Forbidden Node-only token '${token}' found in src/v9/${file}`);
      }
    }
  });
});
