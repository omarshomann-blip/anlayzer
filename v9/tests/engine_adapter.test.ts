import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NativeStockfishAdapter,
  UciEngineSession,
  WasmStockfishAdapter,
  buildPositionEvaluationFromInfo,
  computeSettingsFingerprintSha256,
  expectedScorePctWhiteFromWdl,
  normalizeWdlToWhite,
  parseBestMoveLine,
  parseInfoLine,
  parseUciOptionLine,
  type UciTransport,
} from '../engine/index';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
const MATE_IN_1_FEN = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1';
const FOOLS_MATE_TERMINAL = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';

class MockUciTransport implements UciTransport {
  readonly runtimeKind = 'native' as const;
  readonly binaryFingerprint = {
    sha256: 'b'.repeat(64),
    artifactName: 'mock-stockfish',
    sizeBytes: 12345,
    verified: true,
  };
  sent: string[] = [];
  terminated = false;
  private lineHandlers = new Set<(l: string) => void>();
  private exitHandlers = new Set<(info: { code: number | null; signal: string | null; error?: Error }) => void>();
  private onSendImpl: (cmd: string, self: MockUciTransport) => void;

  constructor(onSendImpl: (cmd: string, self: MockUciTransport) => void) {
    this.onSendImpl = onSendImpl;
  }

  emitLine(line: string) {
    for (const h of this.lineHandlers) h(line);
  }
  emitExit(code: number | null, signal: string | null = null) {
    for (const h of this.exitHandlers) h({ code, signal });
  }
  send(command: string) {
    this.sent.push(command);
    this.onSendImpl(command, this);
  }
  onLine(handler: (line: string) => void) {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }
  onExit(handler: (info: { code: number | null; signal: string | null; error?: Error }) => void) {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }
  async terminate() {
    this.terminated = true;
  }
}

describe('ChessLab V9 Phase 2 Stage B — Engine Adapter', () => {
  // === 1. PURE PARSER & PERSPECTIVE UNIT TESTS ===
  it('[UNIT] parses UCI options, info lines, bestmove, and converts perspectives strictly to White', () => {
    const opt = parseUciOptionLine('option name Hash type spin default 16 min 1 max 33554432');
    assert.deepEqual(opt, {
      name: 'Hash',
      type: 'spin',
      defaultValue: '16',
      min: 1,
      max: 33554432,
      vars: [],
    });

    const wdlOpt = parseUciOptionLine('option name UCI_ShowWDL type check default false');
    assert.equal(wdlOpt?.type, 'check');
    assert.equal(wdlOpt?.defaultValue, 'false');

    const infoBlack = parseInfoLine(
      'info depth 6 seldepth 11 multipv 1 score cp -32 wdl 5 933 62 nodes 3366 nps 198000 time 17 pv e7e5 g1f3',
    );
    assert.ok(infoBlack);
    assert.deepEqual(infoBlack.wdlSideToMove, { win: 5, draw: 933, loss: 62 });

    const evalWhite = buildPositionEvaluationFromInfo(infoBlack, 'b', true);
    assert.ok(evalWhite);
    assert.deepEqual(evalWhite.score, { kind: 'cp', cpWhite: 32 });
    assert.deepEqual(evalWhite.wdlWhite, { win: 62, draw: 933, loss: 5 });
    assert.equal(evalWhite.expectedScorePctWhite, 52.85);
    assert.equal(evalWhite.expectedScoreSource, 'wdl_exact');

    // No WDL available => must NOT fabricate sigmoid or WDL
    const infoNoWdl = parseInfoLine('info depth 10 multipv 1 score cp 45 nodes 5000 pv e2e4');
    assert.ok(infoNoWdl);
    const evalNoWdl = buildPositionEvaluationFromInfo(infoNoWdl, 'w', false);
    assert.ok(evalNoWdl);
    assert.equal(evalNoWdl.wdlWhite, null);
    assert.equal(evalNoWdl.expectedScorePctWhite, null);
    assert.equal(evalNoWdl.expectedScoreSource, 'unavailable');

    // Mate 0 must throw
    const mateZero = parseInfoLine('info depth 1 score mate 0 pv e2e4');
    assert.ok(mateZero);
    assert.throws(() => buildPositionEvaluationFromInfo(mateZero, 'w', true), /UCI_MATE_ZERO_DISALLOWED/);

    // Bestmove parsing
    assert.deepEqual(parseBestMoveLine('bestmove e2e4 ponder d7d5'), { bestMove: 'e2e4', ponder: 'd7d5' });
    assert.deepEqual(parseBestMoveLine('bestmove (none)'), { bestMove: null, ponder: null });

    // WDL helper invariants
    assert.deepEqual(normalizeWdlToWhite({ win: 100, draw: 800, loss: 100 }, 'b'), { win: 100, draw: 800, loss: 100 });
    assert.equal(expectedScorePctWhiteFromWdl({ win: 59, draw: 935, loss: 6 }), 52.65);

    // Changing Hash changes settingsFingerprintSha256 without affecting binaryFingerprint
    const s1 = computeSettingsFingerprintSha256({
      threadsActual: 1, hashMbActual: 16, multiPvActual: 1,
      uciShowWdlEnabled: true, syzygyEnabled: false, searchLimitType: 'nodes', searchLimitValue: 5000,
    });
    const s2 = computeSettingsFingerprintSha256({
      threadsActual: 1, hashMbActual: 64, multiPvActual: 1,
      uciShowWdlEnabled: true, syzygyEnabled: false, searchLimitType: 'nodes', searchLimitValue: 5000,
    });
    assert.notEqual(s1, s2);
  });

  // === 2. MOCK TRANSPORT LIFECYCLE TESTS ===
  it('[MOCK] does not set UCI_ShowWDL when unadvertised and returns unavailable expectedScore', async () => {
    const mock = new MockUciTransport((cmd, self) => {
      if (cmd === 'uci') {
        self.emitLine('id name MockNoWDL 19');
        self.emitLine('option name Threads type spin default 1 min 1 max 4');
        self.emitLine('option name Hash type spin default 16 min 1 max 512');
        self.emitLine('uciok');
      } else if (cmd === 'isready') {
        self.emitLine('readyok');
      } else if (cmd.startsWith('go ')) {
        self.emitLine('info depth 5 multipv 1 score cp 40 nodes 1200 pv e2e4');
        self.emitLine('bestmove e2e4');
      }
    });

    const session = new UciEngineSession({
      runtimeKind: 'native',
      transportFactory: async () => mock,
      options: { threads: 99, hashMb: 32, showWdl: true },
    });

    const res = await session.analyzeFen(START_FEN, { maxNodes: 1200, wallTimeoutMs: 2000 });
    assert.equal(res.ok, true);
    assert.equal(mock.sent.some((s) => s.includes('UCI_ShowWDL')), false);
    assert.equal(res.engine.identity.uciShowWdlSupported, false);
    assert.equal(res.engine.runtimeSettings.uciShowWdlEnabled, false);
    assert.equal(res.engine.runtimeSettings.threadsActual, 4); // clamped to advertised max=4
    assert.equal(res.engine.runtimeSettings.hashMbActual, 32);
    assert.equal(res.evaluation?.expectedScoreSource, 'unavailable');
    assert.equal(res.evaluation?.expectedScorePctWhite, null);
    assert.equal(res.evaluation?.wdlWhite, null);
    assert.equal(res.stopReason, 'nodes_limit');
    await session.close();
  });

  it('[MOCK] rejects concurrent analyzeFen calls with ENGINE_BUSY', async () => {
    const releaseHolder: { fn: (() => void) | null } = { fn: null };
    const mock = new MockUciTransport((cmd, self) => {
      if (cmd === 'uci') {
        self.emitLine('id name MockBusy 19');
        self.emitLine('uciok');
      } else if (cmd === 'isready') {
        self.emitLine('readyok');
      } else if (cmd.startsWith('go ')) {
        releaseHolder.fn = () => {
          self.emitLine('info depth 3 score cp 10 nodes 500 pv e2e4');
          self.emitLine('bestmove e2e4');
        };
      }
    });

    const session = new UciEngineSession({
      runtimeKind: 'native',
      transportFactory: async () => mock,
    });
    const first = session.analyzeFen(START_FEN, { moveTimeMs: 200, wallTimeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, 20));
    const concurrent = await session.analyzeFen(START_FEN, { moveTimeMs: 200, wallTimeoutMs: 3000 });
    assert.equal(concurrent.ok, false);
    assert.equal(concurrent.error?.code, 'ENGINE_BUSY');
    assert.ok(releaseHolder.fn, 'expected go command to register release callback');
    releaseHolder.fn();
    const firstRes = await first;
    assert.equal(firstRes.ok, true);
    await session.close();
  });

  it('[MOCK] recovers ONCE from crash and succeeds on fresh transport', async () => {
    let spawns = 0;
    const session = new UciEngineSession({
      runtimeKind: 'native',
      transportFactory: async () => {
        spawns += 1;
        const idx = spawns;
        return new MockUciTransport((cmd, self) => {
          if (cmd === 'uci') {
            self.emitLine('id name MockCrash 19');
            self.emitLine('option name UCI_ShowWDL type check default false');
            self.emitLine('uciok');
          } else if (cmd === 'isready') {
            self.emitLine('readyok');
          } else if (cmd.startsWith('go ')) {
            if (idx === 1) {
              setTimeout(() => self.emitExit(-11, 'SIGSEGV'), 5);
            } else {
              self.emitLine('info depth 4 multipv 1 score cp 15 wdl 40 940 20 nodes 900 pv e2e4');
              self.emitLine('bestmove e2e4');
            }
          }
        });
      },
    });

    const res = await session.analyzeFen(START_FEN, { moveTimeMs: 200, wallTimeoutMs: 2000 });
    assert.equal(spawns, 2);
    assert.equal(res.ok, true);
    assert.equal(res.recoveryAttempted, true);
    assert.equal(res.recoverySucceeded, true);
    assert.match(res.recoveryReason ?? '', /ENGINE_CRASHED/);
    assert.equal(res.evaluation?.expectedScorePctWhite, 51.0);
    await session.close();
  });

  it('[MOCK] stops cleanly after MAX 1 recovery retry on persistent crash (no infinite loop)', async () => {
    let spawns = 0;
    const session = new UciEngineSession({
      runtimeKind: 'native',
      transportFactory: async () => {
        spawns += 1;
        return new MockUciTransport((cmd, self) => {
          if (cmd === 'uci') {
            self.emitLine('id name MockAlwaysCrash 19');
            self.emitLine('uciok');
          } else if (cmd === 'isready') {
            self.emitLine('readyok');
          } else if (cmd.startsWith('go ')) {
            setTimeout(() => self.emitExit(-11, 'SIGSEGV'), 5);
          }
        });
      },
    });

    const res = await session.analyzeFen(START_FEN, { moveTimeMs: 200, wallTimeoutMs: 2000 });
    assert.equal(spawns, 2); // initial + exactly 1 retry
    assert.equal(res.ok, false);
    assert.equal(res.recoveryAttempted, true);
    assert.equal(res.recoverySucceeded, false);
    assert.equal(res.stopReason, 'engine_crash');
    assert.equal(res.error?.code, 'ENGINE_CRASH_UNRECOVERABLE');
    await session.close();
  });

  it('[MOCK] clamps MultiPV to legal move count before searching', async () => {
    // Position where Black king has only 1 legal move (Kh8 -> g8 is attacked? Wait: 7k/5Q2/6K1 is stalemate; use king with 1 move: 7k/8/5RK1/8/8/8/8/8 b - - 0 1 => only Kg8? Actually let's use 7k/6R1/7K/8/8/8/8/8 b - - 0 1 => stalemate. Use 6k1/5Q2/8/8/8/8/8/4K3 b - - 0 1 => Kh8 only!)
    const oneMoveFen = '7k/5Q2/8/8/8/8/8/4K3 b - - 0 1';
    // Check: h8 king attacked by f7? No, f7 attacks g8, g7, g6, h7. h8 moves only to? Wait: Kh8 is valid wait h8->g8/h7 attacked, stalemate! Use 7k/5R2/8/8/8/8/8/6K1 b - - 0 1 => Kh8? No, rank 8 open, 1 move: g8!
    const actualOneMoveFen = 'r5k1/5R2/8/8/8/8/8/6K1 b - - 0 1'; // no wait, just test a king forced move with explicit check:
    const forcedKingFen = '6k1/4R3/6K1/8/8/8/8/8 b - - 0 1'; // Black king on g8, rook on e7 covers rank 7, White king on g6 covers f7/g7/h7; legal moves: Kf8, Kh8 (2 legal moves!)
    void oneMoveFen;
    void actualOneMoveFen;

    const mock = new MockUciTransport((cmd, self) => {
      if (cmd === 'uci') {
        self.emitLine('id name MockMpv 19');
        self.emitLine('option name MultiPV type spin default 1 min 1 max 10');
        self.emitLine('uciok');
      } else if (cmd === 'isready') {
        self.emitLine('readyok');
      } else if (cmd.startsWith('go ')) {
        self.emitLine('info depth 4 multipv 1 score cp -500 nodes 300 pv g8f8');
        self.emitLine('bestmove g8f8');
      }
    });

    const session = new UciEngineSession({
      runtimeKind: 'native',
      transportFactory: async () => mock,
      options: { multiPv: 5 },
    });
    const res = await session.analyzeFen(forcedKingFen, { maxNodes: 300, wallTimeoutMs: 2000 });
    assert.equal(res.ok, true);
    assert.equal(res.engine.runtimeSettings.multiPvActual, 2);
    assert.ok(mock.sent.includes('setoption name MultiPV value 2'));
    await session.close();
  });

  // === 3. NATIVE BINARY HONEST UNAVAILABILITY TEST ===
  it('[NATIVE] reports availability honestly without faking execution', async () => {
    const native = new NativeStockfishAdapter();
    if (!native.available) {
      const res = await native.analyzeFen(START_FEN, { moveTimeMs: 200, wallTimeoutMs: 2000 });
      assert.equal(res.ok, false);
      assert.equal(res.error?.code, 'NATIVE_ENGINE_UNAVAILABLE');
      assert.equal(res.engine.identity.runtimeKind, 'native');
      assert.equal(res.engine.binaryFingerprint.verified, false);
    } else {
      const res = await native.analyzeFen(START_FEN, { maxNodes: 5000, wallTimeoutMs: 5000 });
      assert.equal(res.ok, true);
      await native.close();
    }
  });

  // === 4. REAL STOCKFISH 19 WASM INTEGRATION TESTS ===
  it('[REAL_WASM] analyzes startpos, Black-to-move, forced Mate-in-1, terminal, and invalid FEN with real Stockfish 19.0.2 WASM', async () => {
    const adapter = new WasmStockfishAdapter({
      flavor: 'single',
      options: { threads: 1, hashMb: 16, multiPv: 1, showWdl: true },
    });
    assert.equal(adapter.available, true, adapter.unavailableReason ?? '');

    try {
      // 4a. Startpos with nodes budget
      const rStart = await adapter.analyzeFen(START_FEN, { maxNodes: 4000, wallTimeoutMs: 10000 });
      assert.equal(rStart.ok, true, JSON.stringify(rStart.error));
      assert.match(rStart.engine.identity.idName ?? '', /Stockfish 19/i);
      assert.equal(rStart.engine.identity.uciShowWdlSupported, true);
      assert.equal(rStart.engine.runtimeSettings.uciShowWdlEnabled, true);
      assert.equal(rStart.engine.runtimeSettings.hashMbActual, 16);
      assert.equal(rStart.engine.binaryFingerprint.verified, true);
      assert.match(rStart.engine.binaryFingerprint.sha256 ?? '', /^[0-9a-f]{64}$/);
      assert.match(rStart.engine.runtimeSettings.settingsFingerprintSha256 ?? '', /^[0-9a-f]{64}$/);
      assert.notEqual(
        rStart.engine.binaryFingerprint.sha256,
        rStart.engine.runtimeSettings.settingsFingerprintSha256,
      );
      assert.ok(rStart.depthReached >= 1);
      assert.ok((rStart.nodes ?? 0) >= 1);
      assert.ok(rStart.elapsedMs >= 0);
      assert.equal(rStart.evaluation?.expectedScoreSource, 'wdl_exact');
      assert.ok(rStart.evaluation?.wdlWhite);
      const wdlSum =
        rStart.evaluation!.wdlWhite!.win +
        rStart.evaluation!.wdlWhite!.draw +
        rStart.evaluation!.wdlWhite!.loss;
      assert.equal(wdlSum, 1000);
      const expectedCalc =
        (rStart.evaluation!.wdlWhite!.win + 0.5 * rStart.evaluation!.wdlWhite!.draw) / 10;
      assert.ok(Math.abs((rStart.evaluation!.expectedScorePctWhite ?? -1) - expectedCalc) <= 1e-6);

      // 4b. Black to move after e4 with movetime budget (perspective flipped to White)
      const rBlack = await adapter.analyzeFen(AFTER_E4_FEN, { moveTimeMs: 150, wallTimeoutMs: 10000 });
      assert.equal(rBlack.ok, true, JSON.stringify(rBlack.error));
      assert.equal(rBlack.sideToMove, 'b');
      assert.equal(rBlack.evaluation?.score.kind, 'cp');
      assert.equal(rBlack.evaluation?.expectedScoreSource, 'wdl_exact');
      assert.ok((rBlack.evaluation?.expectedScorePctWhite ?? -1) >= 0 && (rBlack.evaluation?.expectedScorePctWhite ?? 101) <= 100);
      assert.equal(rBlack.stopReason, 'time_limit');

      // 4c. Forced Mate in 1
      const rMate = await adapter.analyzeFen(MATE_IN_1_FEN, { maxDepth: 4, wallTimeoutMs: 10000 });
      assert.equal(rMate.ok, true, JSON.stringify(rMate.error));
      assert.deepEqual(rMate.evaluation?.score, { kind: 'mate', mateInWhite: 1 });
      assert.equal(rMate.evaluation?.expectedScorePctWhite, 100);
      assert.equal(rMate.evaluation?.expectedScoreSource, 'mate_exact');
      assert.equal(rMate.bestMoveUci, 'd1d8');

      // 4d. Terminal checkmate handled locally without crashing engine
      const rTerm = await adapter.analyzeFen(FOOLS_MATE_TERMINAL, { moveTimeMs: 200, wallTimeoutMs: 5000 });
      assert.equal(rTerm.ok, true);
      assert.equal(rTerm.stopReason, 'terminal_position');
      assert.deepEqual(rTerm.evaluation?.score, { kind: 'terminal', outcome: 'black_wins', reason: 'checkmate' });
      assert.equal(rTerm.evaluation?.expectedScorePctWhite, 0);
      assert.equal(rTerm.evaluation?.expectedScoreSource, 'terminal_exact');
      assert.equal(rTerm.evaluation?.stockfishEvaluated, false);

      // 4e. Illegal FEN rejected by Stage A validator before hitting engine
      const rBad = await adapter.analyzeFen('4k3/8/8/8/8/8/8/4K3 w K - 0 1', { moveTimeMs: 200, wallTimeoutMs: 5000 });
      assert.equal(rBad.ok, false);
      assert.equal(rBad.error?.code, 'FEN_CASTLING_INVALID_SQUARE');
    } finally {
      await adapter.close();
    }
  });
});
