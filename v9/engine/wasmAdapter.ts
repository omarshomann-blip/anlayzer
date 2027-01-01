/**
 * ChessLab V9 — Phase 2 Stage B: Stockfish 19 WASM Adapter
 * Uses the already-installed `stockfish` npm package (19.0.2) in an isolated
 * child process — zero downloads, zero shared engine state.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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

export type WasmEngineFlavor = 'full' | 'lite' | 'single' | 'lite-single' | 'asm';

function resolveInstalledWasmPaths(flavor: WasmEngineFlavor): { jsPath: string; wasmPath: string | null } | null {
  const pkgRoot = path.resolve(process.cwd(), 'node_modules/stockfish');
  const pkgJsonPath = path.join(pkgRoot, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return null;
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { buildVersion?: string };
  const ver = pkg.buildVersion || '19';
  const baseName = flavor === 'full' ? `stockfish-${ver}` : `stockfish-${ver}-${flavor}`;
  const jsPath = path.join(pkgRoot, 'bin', `${baseName}.js`);
  if (!fs.existsSync(jsPath)) return null;
  const wasmCandidate = path.join(pkgRoot, 'bin', `${baseName}.wasm`);
  return {
    jsPath,
    wasmPath: fs.existsSync(wasmCandidate) ? wasmCandidate : null,
  };
}

function spawnWasmTransport(jsPath: string, wasmPath: string | null): Promise<UciTransport> {
  const binaryFingerprint = fingerprintEngineArtifact(wasmPath ?? jsPath);
  const child = spawn(process.execPath, [jsPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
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

  const transport: UciTransport = {
    runtimeKind: 'wasm',
    binaryFingerprint,
    send(command: string) {
      if (exited || !child.stdin.writable) {
        throw new Error('WASM_ENGINE_STDIN_CLOSED');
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
          // Ignore already exited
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
  };

  return Promise.resolve(transport);
}

export class WasmStockfishAdapter implements EngineAdapter {
  readonly runtimeKind = 'wasm' as const;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  private readonly session: UciEngineSession | null;

  constructor(params: {
    flavor?: WasmEngineFlavor;
    options?: EngineRequestedOptions;
    handshakeTimeoutMs?: number;
  } = {}) {
    const resolved = resolveInstalledWasmPaths(params.flavor ?? 'single');
    if (!resolved) {
      this.available = false;
      this.unavailableReason = `Installed Stockfish WASM flavor '${params.flavor ?? 'single'}' not found in node_modules/stockfish/bin.`;
      this.session = null;
    } else {
      this.available = true;
      this.unavailableReason = null;
      this.session = new UciEngineSession({
        runtimeKind: 'wasm',
        transportFactory: () => spawnWasmTransport(resolved.jsPath, resolved.wasmPath),
        options: params.options,
        handshakeTimeoutMs: params.handshakeTimeoutMs ?? 10000,
      });
    }
  }

  async init(): Promise<void> {
    if (!this.session) {
      throw new Error(this.unavailableReason || 'WASM_ENGINE_UNAVAILABLE');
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
          code: 'WASM_ENGINE_UNAVAILABLE',
          message: this.unavailableReason || 'WASM Stockfish not found.',
          ply: null,
        },
      };
    }
    return this.session.analyzeFen(fen, budget);
  }

  getEngineRecord(): EngineRecordV9 {
    if (!this.session) {
      return {
        identity: { idName: null, version: null, runtimeKind: 'wasm', uciShowWdlSupported: null },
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
