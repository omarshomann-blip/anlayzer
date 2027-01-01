/**
 * ChessLab V9 — Phase 2 Stage B: Native Stockfish 19 Binary Adapter
 * Separate interface sharing the exact unified result contract with WASM.
 * Never fabricates availability or fakes test results when the native binary is absent.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import type {
  AdvertisedUciOption,
  EngineAdapter,
  EngineAnalysisResult,
  EngineBudget,
  EngineRecordV9,
  EngineRequestedOptions,
  UciTransport,
} from './types';
import { fingerprintEngineArtifact } from './uciParser';
import { UciEngineSession } from './uciSession';

const DEFAULT_NATIVE_CANDIDATES = [
  '/usr/games/stockfish',
  '/usr/bin/stockfish',
  '/usr/local/bin/stockfish',
];

export function findNativeStockfishBinary(explicitPath?: string): string | null {
  const candidates = [
    ...(explicitPath ? [explicitPath] : []),
    ...(process.env.STOCKFISH_PATH ? [process.env.STOCKFISH_PATH] : []),
    ...DEFAULT_NATIVE_CANDIDATES,
  ];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch {
      // Not accessible/executable; continue checking candidates
    }
  }
  return null;
}

function spawnNativeTransport(binaryPath: string): Promise<UciTransport> {
  const binaryFingerprint = fingerprintEngineArtifact(binaryPath);
  const child = spawn(binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: child.stdout });
  const lineHandlers = new Set<(line: string) => void>();
  const exitHandlers = new Set<(info: { code: number | null; signal: string | null; error?: Error }) => void>();
  let exited = false;

  rl.on('line', (line) => {
    for (const h of lineHandlers) h(line);
  });
  child.on('exit', (code, signal) => {
    if (exited) return;
    exited = true;
    for (const h of exitHandlers) h({ code, signal });
  });
  child.on('error', (error) => {
    if (exited) return;
    exited = true;
    for (const h of exitHandlers) h({ code: null, signal: null, error });
  });

  return Promise.resolve({
    runtimeKind: 'native',
    binaryFingerprint,
    send(command: string) {
      if (exited || !child.stdin.writable) {
        throw new Error('NATIVE_ENGINE_STDIN_CLOSED');
      }
      child.stdin.write(`${command}\n`);
    },
    onLine(handler) {
      lineHandlers.add(handler);
      return () => lineHandlers.delete(handler);
    },
    onExit(handler) {
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    async terminate() {
      rl.close();
      if (!exited && child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (!exited && child.exitCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore
              }
            }
            resolve();
          }, 500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  });
}

export class NativeStockfishAdapter implements EngineAdapter {
  readonly runtimeKind = 'native' as const;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly binaryPath: string | null;
  private readonly session: UciEngineSession | null;

  constructor(params: {
    binaryPath?: string;
    options?: EngineRequestedOptions;
    handshakeTimeoutMs?: number;
  } = {}) {
    this.binaryPath = findNativeStockfishBinary(params.binaryPath);
    if (!this.binaryPath) {
      this.available = false;
      this.unavailableReason = 'No executable native Stockfish binary found (checked explicit path, STOCKFISH_PATH, /usr/games/stockfish, /usr/bin/stockfish, /usr/local/bin/stockfish).';
      this.session = null;
    } else {
      this.available = true;
      this.unavailableReason = null;
      this.session = new UciEngineSession({
        runtimeKind: 'native',
        transportFactory: () => spawnNativeTransport(this.binaryPath!),
        options: params.options,
        handshakeTimeoutMs: params.handshakeTimeoutMs ?? 5000,
      });
    }
  }

  async init(): Promise<void> {
    if (!this.session) {
      throw new Error(this.unavailableReason || 'NATIVE_ENGINE_UNAVAILABLE');
    }
    await this.session.init();
  }

  async analyzeFen(fen: string, budget: EngineBudget): Promise<EngineAnalysisResult> {
    if (!this.session) {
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
          code: 'NATIVE_ENGINE_UNAVAILABLE',
          message: this.unavailableReason || 'Native Stockfish binary not available.',
          ply: null,
        },
      };
    }
    return this.session.analyzeFen(fen, budget);
  }

  getEngineRecord(): EngineRecordV9 {
    if (!this.session) {
      return {
        identity: { idName: null, version: null, runtimeKind: 'native', uciShowWdlSupported: null },
        binaryFingerprint: { sha256: null, artifactName: null, sizeBytes: null, verified: false },
        runtimeSettings: {
          threadsActual: null,
          hashMbActual: null,
          multiPvActual: null,
          uciShowWdlEnabled: null,
          syzygyEnabled: null,
          searchLimitType: null,
          searchLimitValue: null,
          settingsFingerprintSha256: null,
        },
      };
    }
    return this.session.getEngineRecord();
  }

  getAdvertisedOptions(): ReadonlyMap<string, AdvertisedUciOption> {
    return this.session?.getAdvertisedOptions() ?? new Map();
  }

  async close(): Promise<void> {
    await this.session?.close();
  }
}
