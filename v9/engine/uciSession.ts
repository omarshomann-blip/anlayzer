/**
 * ChessLab V9 — Phase 2 Stage B: Isolated Single-Threaded UCI Engine Session
 *
 * Guarantees:
 * - Strictly serial execution per engine instance (rejects concurrent calls with ENGINE_BUSY).
 * - Inspects actual advertised UCI options BEFORE issuing setoption.
 * - Never assumes UCI_ShowWDL exists; emits `unavailable` when absent.
 * - Handles invalid & terminal positions locally via Stage A validateFenStrict (no crash!).
 * - Clamps MultiPV to legal move count to prevent engine SIGSEGV.
 * - Manages Nodes & Time budgets, recording depthReached, nodes, elapsedMs, and stopReason.
 * - Timeout/crash recovery executes AT MOST ONE documented retry on a fresh transport.
 * - Separates binaryFingerprint.sha256 from runtimeSettings.settingsFingerprintSha256.
 */
import { Chess } from 'chess.js';
import { validateFenStrict } from '../validation/index';
import type {
  AdvertisedUciOption,
  EngineAnalysisResult,
  EngineBudget,
  EngineLineResult,
  EngineRecordV9,
  EngineRequestedOptions,
  ParsedUciInfo,
  PositionEvaluationV9,
  RuntimeKind,
  StopReason,
  UciTransport,
  UciTransportFactory,
} from './types';
import {
  buildPositionEvaluationFromInfo,
  computeSettingsFingerprintSha256,
  extractVersionFromIdName,
  parseBestMoveLine,
  parseIdName,
  parseInfoLine,
  parseUciOptionLine,
} from './uciParser';

function clampSpin(val: number, opt: AdvertisedUciOption): number {
  let out = Math.trunc(val);
  if (opt.min !== null && out < opt.min) out = Math.ceil(opt.min);
  if (opt.max !== null && out > opt.max) out = Math.floor(opt.max);
  return out;
}

function terminalExpectedScore(outcome: 'white_wins' | 'black_wins' | 'draw'): number {
  if (outcome === 'white_wins') return 100;
  if (outcome === 'black_wins') return 0;
  return 50;
}

export class UciEngineSession {
  private readonly runtimeKind: RuntimeKind;
  private readonly factory: UciTransportFactory;
  private readonly requested: EngineRequestedOptions;
  private readonly handshakeTimeoutMs: number;

  private transport: UciTransport | null = null;
  private unsubLine: (() => void) | null = null;
  private unsubExit: (() => void) | null = null;
  private advertised = new Map<string, AdvertisedUciOption>();
  private idName: string | null = null;
  private engineVersion: string | null = null;
  private activeOperation = false;
  private binaryFingerprint: EngineRecordV9['binaryFingerprint'] = {
    sha256: null,
    artifactName: null,
    sizeBytes: null,
    verified: false,
  };
  private actualSettings: Omit<EngineRecordV9['runtimeSettings'], 'settingsFingerprintSha256'> = {
    threadsActual: null,
    hashMbActual: null,
    multiPvActual: null,
    uciShowWdlEnabled: null,
    syzygyEnabled: null,
    searchLimitType: null,
    searchLimitValue: null,
  };

  private lineListeners = new Set<(line: string) => void>();
  private exitListeners = new Set<(info: { code: number | null; signal: string | null; error?: Error }) => void>();

  constructor(params: {
    runtimeKind: RuntimeKind;
    transportFactory: UciTransportFactory;
    options?: EngineRequestedOptions;
    handshakeTimeoutMs?: number;
  }) {
    this.runtimeKind = params.runtimeKind;
    this.factory = params.transportFactory;
    this.requested = params.options ?? {};
    this.handshakeTimeoutMs = params.handshakeTimeoutMs ?? 5000;
  }

  getAdvertisedOptions(): ReadonlyMap<string, AdvertisedUciOption> {
    return this.advertised;
  }

  getEngineRecord(): EngineRecordV9 {
    const uciShowWdlSupported = this.advertised.size > 0
      ? this.advertised.has('UCI_ShowWDL')
      : null;
    const settingsFingerprintSha256 = computeSettingsFingerprintSha256(this.actualSettings);
    return {
      identity: {
        idName: this.idName,
        version: this.engineVersion,
        runtimeKind: this.runtimeKind,
        uciShowWdlSupported,
      },
      binaryFingerprint: { ...this.binaryFingerprint },
      runtimeSettings: {
        ...this.actualSettings,
        settingsFingerprintSha256,
      },
    };
  }

  private waitForToken(match: (line: string) => boolean, timeoutMs: number): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const collected: string[] = [];
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.lineListeners.delete(onLine);
        this.exitListeners.delete(onExit);
      };

      const onLine = (line: string) => {
        if (done) return;
        collected.push(line);
        if (match(line)) {
          done = true;
          cleanup();
          resolve(collected);
        }
      };

      const onExit = (info: { code: number | null; signal: string | null; error?: Error }) => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error(`ENGINE_EXITED: code=${info.code} signal=${info.signal} err=${info.error?.message ?? ''}`));
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error(`ENGINE_HANDSHAKE_TIMEOUT: ${timeoutMs}ms`));
      }, timeoutMs);

      this.lineListeners.add(onLine);
      this.exitListeners.add(onExit);
    });
  }

  private async destroyTransport(): Promise<void> {
    this.unsubLine?.();
    this.unsubExit?.();
    this.unsubLine = null;
    this.unsubExit = null;
    const t = this.transport;
    this.transport = null;
    if (t) {
      await t.terminate();
    }
  }

  async init(): Promise<void> {
    if (this.transport) return;
    const t = await this.factory();
    this.transport = t;
    this.binaryFingerprint = { ...t.binaryFingerprint };
    this.advertised = new Map();
    this.idName = null;
    this.engineVersion = null;

    this.unsubLine = t.onLine((raw) => {
      const line = raw.trim();
      if (!line) return;
      for (const fn of this.lineListeners) fn(line);
    });
    this.unsubExit = t.onExit((info) => {
      for (const fn of this.exitListeners) fn(info);
    });

    try {
      const uciPromise = this.waitForToken((l) => l === 'uciok', this.handshakeTimeoutMs);
      t.send('uci');
      const uciLines = await uciPromise;

      for (const line of uciLines) {
        const id = parseIdName(line);
        if (id) {
          this.idName = id;
          this.engineVersion = extractVersionFromIdName(id);
          continue;
        }
        const opt = parseUciOptionLine(line);
        if (opt) {
          this.advertised.set(opt.name, opt);
        }
      }

      // Inspect advertised options BEFORE issuing setoption commands
      let threadsActual: number | null = null;
      const threadsOpt = this.advertised.get('Threads');
      if (threadsOpt) {
        const desired = this.requested.threads ?? 1;
        const clamped = clampSpin(desired, threadsOpt);
        t.send(`setoption name Threads value ${clamped}`);
        threadsActual = clamped;
      }

      let hashMbActual: number | null = null;
      const hashOpt = this.advertised.get('Hash');
      if (hashOpt) {
        const desired = this.requested.hashMb ?? 16;
        const clamped = clampSpin(desired, hashOpt);
        t.send(`setoption name Hash value ${clamped}`);
        hashMbActual = clamped;
      }

      let multiPvActual: number | null = null;
      const mpvOpt = this.advertised.get('MultiPV');
      if (mpvOpt) {
        const desired = this.requested.multiPv ?? 1;
        const clamped = clampSpin(desired, mpvOpt);
        t.send(`setoption name MultiPV value ${clamped}`);
        multiPvActual = clamped;
      }

      let uciShowWdlEnabled = false;
      const wdlOpt = this.advertised.get('UCI_ShowWDL');
      if (wdlOpt && wdlOpt.type === 'check' && (this.requested.showWdl ?? true)) {
        t.send('setoption name UCI_ShowWDL value true');
        uciShowWdlEnabled = true;
      }

      let syzygyEnabled = false;
      const syzOpt = this.advertised.get('SyzygyPath');
      if (syzOpt && this.requested.syzygyPath && this.requested.syzygyPath.trim()) {
        t.send(`setoption name SyzygyPath value ${this.requested.syzygyPath.trim()}`);
        syzygyEnabled = true;
      }

      const readyPromise = this.waitForToken((l) => l === 'readyok', this.handshakeTimeoutMs);
      t.send('isready');
      await readyPromise;

      this.actualSettings = {
        ...this.actualSettings,
        threadsActual,
        hashMbActual,
        multiPvActual,
        uciShowWdlEnabled,
        syzygyEnabled,
      };
    } catch (err) {
      await this.destroyTransport();
      throw err;
    }
  }

  private async runSingleSearch(
    fen: string,
    sideToMove: 'w' | 'b',
    legalMoveCount: number,
    budget: EngineBudget,
  ): Promise<{
    lines: EngineLineResult[];
    bestMoveUci: string | null;
    depthReached: number;
    nodes: number | null;
    stopReason: StopReason;
    elapsedMs: number;
  }> {
    if (!this.transport) {
      throw new Error('ENGINE_NOT_INITIALIZED');
    }

    const startMs = Date.now();
    const t = this.transport;

    // Clamp MultiPV strictly to legal move count to prevent engine SIGSEGV
    const mpvOpt = this.advertised.get('MultiPV');
    if (mpvOpt && legalMoveCount >= 1) {
      const targetMpv = Math.min(clampSpin(this.requested.multiPv ?? 1, mpvOpt), legalMoveCount);
      if (this.actualSettings.multiPvActual !== targetMpv) {
        t.send(`setoption name MultiPV value ${targetMpv}`);
        this.actualSettings = { ...this.actualSettings, multiPvActual: targetMpv };
        const rp = this.waitForToken((l) => l === 'readyok', this.handshakeTimeoutMs);
        t.send('isready');
        await rp;
      }
    }

    const goParts: string[] = ['go'];
    let searchLimitType: 'depth' | 'nodes' | 'movetime_ms' | null = null;
    let searchLimitValue: number | null = null;

    if (budget.maxNodes !== undefined && budget.maxNodes > 0) {
      const n = Math.trunc(budget.maxNodes);
      goParts.push('nodes', String(n));
      searchLimitType = 'nodes';
      searchLimitValue = n;
    }
    if (budget.moveTimeMs !== undefined && budget.moveTimeMs > 0) {
      const ms = Math.trunc(budget.moveTimeMs);
      goParts.push('movetime', String(ms));
      if (!searchLimitType) {
        searchLimitType = 'movetime_ms';
        searchLimitValue = ms;
      }
    }
    if (budget.maxDepth !== undefined && budget.maxDepth > 0) {
      const d = Math.trunc(budget.maxDepth);
      goParts.push('depth', String(d));
      if (!searchLimitType) {
        searchLimitType = 'depth';
        searchLimitValue = d;
      }
    }
    if (goParts.length === 1) {
      goParts.push('movetime', '500');
      searchLimitType = 'movetime_ms';
      searchLimitValue = 500;
    }

    this.actualSettings = { ...this.actualSettings, searchLimitType, searchLimitValue };

    const latestByMpv = new Map<number, ParsedUciInfo>();
    let bestMoveUci: string | null = null;
    let depthReached = 0;
    let nodes: number | null = null;
    let hitWallTimeout = false;
    let crashedError: Error | null = null;

    await new Promise<void>((resolve, reject) => {
      let finished = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        clearTimeout(wallTimer);
        if (killTimer) clearTimeout(killTimer);
        this.lineListeners.delete(onLine);
        this.exitListeners.delete(onExit);
      };

      const onLine = (line: string) => {
        if (finished) return;
        const info = parseInfoLine(line);
        if (info) {
          if (info.depth !== null && info.depth > depthReached) depthReached = info.depth;
          if (info.nodes !== null && (nodes === null || info.nodes > nodes)) nodes = info.nodes;
          if (info.scoreKind !== null && info.scoreValue !== null) {
            latestByMpv.set(info.multiPv, info);
          }
          return;
        }
        const bm = parseBestMoveLine(line);
        if (bm) {
          bestMoveUci = bm.bestMove;
          finished = true;
          cleanup();
          resolve();
        }
      };

      const onExit = (info: { code: number | null; signal: string | null; error?: Error }) => {
        if (finished) return;
        finished = true;
        cleanup();
        crashedError = new Error(
          `ENGINE_CRASHED: code=${info.code} signal=${info.signal}${info.error ? ` err=${info.error.message}` : ''}`,
        );
        reject(crashedError);
      };

      const wallTimer = setTimeout(() => {
        if (finished) return;
        hitWallTimeout = true;
        try {
          t.send('stop');
        } catch {
          // Transport may already be closed
        }
        killTimer = setTimeout(() => {
          if (finished) return;
          finished = true;
          cleanup();
          reject(new Error(`ENGINE_WALL_TIMEOUT: exceeded ${budget.wallTimeoutMs}ms`));
        }, 750);
      }, Math.max(50, Math.trunc(budget.wallTimeoutMs)));

      this.lineListeners.add(onLine);
      this.exitListeners.add(onExit);

      try {
        t.send(`position fen ${fen}`);
        t.send(goParts.join(' '));
      } catch (err) {
        finished = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const elapsedMs = Date.now() - startMs;
    const wdlEnabled = this.actualSettings.uciShowWdlEnabled === true;
    const lines: EngineLineResult[] = [];
    for (const [mpv, info] of Array.from(latestByMpv.entries()).sort((a, b) => a[0] - b[0])) {
      const evaluation = buildPositionEvaluationFromInfo(info, sideToMove, wdlEnabled);
      if (evaluation) {
        lines.push({
          multiPv: mpv,
          evaluation,
          bestMoveUci: info.pv[0] ?? (mpv === 1 ? bestMoveUci : null),
        });
      }
    }

    let stopReason: StopReason = 'bestmove';
    if (hitWallTimeout) stopReason = 'wall_timeout';
    else if (budget.maxNodes !== undefined && nodes !== null && nodes >= budget.maxNodes) stopReason = 'nodes_limit';
    else if (budget.maxDepth !== undefined && depthReached >= budget.maxDepth && budget.maxNodes === undefined && budget.moveTimeMs === undefined) stopReason = 'depth_limit';
    else if (budget.moveTimeMs !== undefined && budget.maxNodes === undefined && budget.maxDepth === undefined) stopReason = 'time_limit';

    return { lines, bestMoveUci, depthReached, nodes, stopReason, elapsedMs };
  }

  async analyzeFen(fen: string, budget: EngineBudget): Promise<EngineAnalysisResult> {
    if (this.activeOperation) {
      return {
        ok: false,
        fen,
        sideToMove: null,
        evaluation: null,
        lines: [],
        bestMoveUci: null,
        depthReached: 0,
        nodes: null,
        elapsedMs: 0,
        stopReason: 'cancelled',
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        engine: this.getEngineRecord(),
        error: {
          code: 'ENGINE_BUSY',
          message: 'Engine instance cannot run concurrent searches; isolate one engine per worker.',
          ply: null,
        },
      };
    }

    const fenCheck = validateFenStrict(fen);
    if (!fenCheck.valid || !fenCheck.fen || !fenCheck.fields) {
      return {
        ok: false,
        fen,
        sideToMove: null,
        evaluation: null,
        lines: [],
        bestMoveUci: null,
        depthReached: 0,
        nodes: null,
        elapsedMs: 0,
        stopReason: 'cancelled',
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        engine: this.getEngineRecord(),
        error: fenCheck.analysisErrors[0] ?? {
          code: 'INVALID_FEN',
          message: 'FEN validation failed.',
          ply: null,
        },
      };
    }

    const sideToMove = fenCheck.fields.sideToMove;
    if (fenCheck.terminal) {
      const terminalEval: PositionEvaluationV9 = {
        score: {
          kind: 'terminal',
          outcome: fenCheck.terminal.outcome,
          reason: fenCheck.terminal.reason,
        },
        wdlWhite: null,
        expectedScorePctWhite: terminalExpectedScore(fenCheck.terminal.outcome),
        expectedScoreSource: 'terminal_exact',
        depth: 0,
        nodes: 0,
        pv: [],
        stockfishEvaluated: false,
      };
      return {
        ok: true,
        fen: fenCheck.fen,
        sideToMove,
        evaluation: terminalEval,
        lines: [{ multiPv: 1, evaluation: terminalEval, bestMoveUci: null }],
        bestMoveUci: null,
        depthReached: 0,
        nodes: 0,
        elapsedMs: 0,
        stopReason: 'terminal_position',
        recoveryAttempted: false,
        recoverySucceeded: false,
        recoveryReason: null,
        engine: this.getEngineRecord(),
        error: null,
      };
    }

    const legalMoveCount = new Chess(fenCheck.fen).moves().length;
    this.activeOperation = true;
    const totalStart = Date.now();
    let recoveryAttempted = false;
    let recoverySucceeded = false;
    let recoveryReason: string | null = null;

    try {
      await this.init();
      try {
        const out = await this.runSingleSearch(fenCheck.fen, sideToMove, legalMoveCount, budget);
        return {
          ok: true,
          fen: fenCheck.fen,
          sideToMove,
          evaluation: out.lines[0]?.evaluation ?? null,
          lines: out.lines,
          bestMoveUci: out.bestMoveUci,
          depthReached: out.depthReached,
          nodes: out.nodes,
          elapsedMs: out.elapsedMs,
          stopReason: out.stopReason,
          recoveryAttempted,
          recoverySucceeded,
          recoveryReason,
          engine: this.getEngineRecord(),
          error: null,
        };
      } catch (firstErr) {
        // Documented MAX 1 recovery attempt on timeout or engine crash
        recoveryAttempted = true;
        recoveryReason = firstErr instanceof Error ? firstErr.message : String(firstErr);
        const isTimeout = recoveryReason.includes('WALL_TIMEOUT');

        await this.destroyTransport();
        try {
          await this.init();
          const retryOut = await this.runSingleSearch(fenCheck.fen, sideToMove, legalMoveCount, budget);
          recoverySucceeded = true;
          return {
            ok: true,
            fen: fenCheck.fen,
            sideToMove,
            evaluation: retryOut.lines[0]?.evaluation ?? null,
            lines: retryOut.lines,
            bestMoveUci: retryOut.bestMoveUci,
            depthReached: retryOut.depthReached,
            nodes: retryOut.nodes,
            elapsedMs: Date.now() - totalStart,
            stopReason: retryOut.stopReason,
            recoveryAttempted,
            recoverySucceeded,
            recoveryReason,
            engine: this.getEngineRecord(),
            error: null,
          };
        } catch (secondErr) {
          await this.destroyTransport();
          const secondMsg = secondErr instanceof Error ? secondErr.message : String(secondErr);
          return {
            ok: false,
            fen: fenCheck.fen,
            sideToMove,
            evaluation: null,
            lines: [],
            bestMoveUci: null,
            depthReached: 0,
            nodes: null,
            elapsedMs: Date.now() - totalStart,
            stopReason: isTimeout || secondMsg.includes('WALL_TIMEOUT') ? 'wall_timeout' : 'engine_crash',
            recoveryAttempted,
            recoverySucceeded: false,
            recoveryReason: `${recoveryReason} | retry_failed: ${secondMsg}`,
            engine: this.getEngineRecord(),
            error: {
              code: isTimeout || secondMsg.includes('WALL_TIMEOUT') ? 'ENGINE_TIMEOUT' : 'ENGINE_CRASH_UNRECOVERABLE',
              message: secondMsg,
              ply: null,
            },
          };
        }
      }
    } catch (initErr) {
      return {
        ok: false,
        fen: fenCheck.fen,
        sideToMove,
        evaluation: null,
        lines: [],
        bestMoveUci: null,
        depthReached: 0,
        nodes: null,
        elapsedMs: Date.now() - totalStart,
        stopReason: 'engine_crash',
        recoveryAttempted,
        recoverySucceeded: false,
        recoveryReason: initErr instanceof Error ? initErr.message : String(initErr),
        engine: this.getEngineRecord(),
        error: {
          code: 'ENGINE_INIT_FAILED',
          message: initErr instanceof Error ? initErr.message : String(initErr),
          ply: null,
        },
      };
    } finally {
      this.activeOperation = false;
    }
  }

  async close(): Promise<void> {
    if (this.transport) {
      try {
        this.transport.send('quit');
      } catch {
        // Ignore if already dead
      }
    }
    await this.destroyTransport();
  }
}
