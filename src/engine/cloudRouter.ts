import type {
  ChessApiTransport,
  DiagnosticEntry,
  HybridSettings,
  PositionEval,
} from '../types/chess';
import { getCachedPositionEval, saveCachedPositionEval } from '../storage/gameStorage';
import { getLichessBlockedUntil, setLichessBlocked24Hours } from './hybridSettings';
import {
  ChessApiItem,
  countFenPieces,
  evaluateTerminalPosition,
  hasValidChessApiScore,
  LichessCloudEvalResponse,
  parseChessApiResponse,
  parseLichessCloudEvalResponse,
  parseStockfishOnlineResponse,
  parseTablebaseResponse,
  StockfishOnlineResponse,
  TablebaseApiResponse,
} from './cloudParsers';

export interface CloudEvalRequestOptions {
  depth: number;
  variants: number;
  maxThinkingTime: number;
  transport: ChessApiTransport;
  directEngineOnly?: boolean;
  skipCache?: boolean;
}

const TABLEBASE_ENDPOINT = 'https://tablebase.lichess.ovh/standard';
const LICHESS_CLOUD_EVAL_ENDPOINT = 'https://lichess.org/api/cloud-eval';
const CHESS_API_HTTP_ENDPOINT = 'https://chess-api.com/v1';
const CHESS_API_WS_ENDPOINT = 'wss://chess-api.com/v1';
const STOCKFISH_ONLINE_ENDPOINT = 'https://stockfish.online/api/s/v2.php';

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('CANCELLED');
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('CANCELLED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('CANCELLED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  throwIfAborted(outerSignal);
  const ctrl = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  const onOuterAbort = () => ctrl.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (outerSignal?.aborted) {
      throw new Error('CANCELLED');
    }
    if (timedOut) {
      throw new Error('TIMEOUT');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

function parseChessApiTextPayload(fen: string, text: string): PositionEval | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as ChessApiItem | ChessApiItem[];
    return parseChessApiResponse(fen, parsed);
  } catch {
    const items: ChessApiItem[] = [];
    for (const line of trimmed.split('\n')) {
      const l = line.trim();
      if (!l) continue;
      try {
        items.push(JSON.parse(l) as ChessApiItem);
      } catch {
        // ignore non-JSON line
      }
    }
    return items.length > 0 ? parseChessApiResponse(fen, items) : null;
  }
}

interface PendingWsTask {
  fen: string;
  targetDepth: number;
  variants: number;
  items: ChessApiItem[];
  settleTimer: ReturnType<typeof setTimeout> | null;
  timeoutTimer: ReturnType<typeof setTimeout>;
  resolve: (val: PositionEval | null) => void;
  reject: (err: Error) => void;
}

class ChessApiWebSocketPool {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private pending = new Map<string, PendingWsTask>();
  private taskCounter = 0;

  private ensureSocket(signal?: AbortSignal): Promise<WebSocket> {
    throwIfAborted(signal);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise<WebSocket>((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('WebSocket unavailable'));
        return;
      }

      const socket = new WebSocket(CHESS_API_WS_ENDPOINT);
      const connectTimer = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        this.connectPromise = null;
        reject(new Error('WS_CONNECT_TIMEOUT'));
      }, 4500);

      socket.onopen = () => {
        clearTimeout(connectTimer);
        this.ws = socket;
        this.connectPromise = null;
        resolve(socket);
      };

      socket.onerror = () => {
        clearTimeout(connectTimer);
        this.connectPromise = null;
        this.failAllPending(new Error('WS_ERROR'));
        reject(new Error('WS_ERROR'));
      };

      socket.onclose = () => {
        clearTimeout(connectTimer);
        this.ws = null;
        this.connectPromise = null;
        this.failAllPending(new Error('WS_CLOSED'));
      };

      socket.onmessage = (event) => {
        this.handleMessage(String(event.data ?? ''));
      };
    });

    return this.connectPromise;
  }

  private failAllPending(err: Error): void {
    for (const [taskId, task] of this.pending.entries()) {
      if (task.settleTimer) clearTimeout(task.settleTimer);
      clearTimeout(task.timeoutTimer);
      this.pending.delete(taskId);
      task.reject(err);
    }
  }

  private finishTask(taskId: string): void {
    const task = this.pending.get(taskId);
    if (!task) return;
    if (task.settleTimer) clearTimeout(task.settleTimer);
    clearTimeout(task.timeoutTimer);
    this.pending.delete(taskId);
    task.resolve(parseChessApiResponse(task.fen, task.items));
  }

  private handleMessage(raw: string): void {
    let data: ChessApiItem;
    try {
      data = JSON.parse(raw) as ChessApiItem;
    } catch {
      return;
    }
    const taskId = data.taskId;
    if (!taskId) return;
    const task = this.pending.get(taskId);
    if (!task) return;

    if (data.error) {
      if (task.settleTimer) clearTimeout(task.settleTimer);
      clearTimeout(task.timeoutTimer);
      this.pending.delete(taskId);
      task.reject(new Error(data.error));
      return;
    }

    // Accept both `type === 'move'` and `type === 'bestmove'` provided eval or mate is present
    const isMoveOrBestmove =
      !data.type || data.type === 'move' || data.type === 'bestmove';
    if (
      isMoveOrBestmove &&
      hasValidChessApiScore(data) &&
      (data.move || data.lan || (data.continuationArr && data.continuationArr.length > 0))
    ) {
      task.items.push(data);
    }

    if (data.type === 'bestmove' && task.items.length > 0) {
      this.finishTask(taskId);
      return;
    }

    if (
      data.type === 'move' &&
      task.items.length > 0 &&
      Number(data.depth ?? 0) >= task.targetDepth
    ) {
      if (!task.settleTimer) {
        task.settleTimer = setTimeout(() => {
          this.finishTask(taskId);
        }, task.variants > 1 ? 260 : 90);
      }
    }
  }

  public async evaluate(
    fen: string,
    depth: number,
    variants: number,
    maxThinkingTime: number,
    signal?: AbortSignal,
  ): Promise<PositionEval | null> {
    const socket = await this.ensureSocket(signal);
    throwIfAborted(signal);

    const taskId = `ca_${Date.now()}_${++this.taskCounter}`;

    return new Promise<PositionEval | null>((resolve, reject) => {
      const timeoutTimer = setTimeout(() => {
        const task = this.pending.get(taskId);
        if (!task) return;
        if (task.settleTimer) clearTimeout(task.settleTimer);
        this.pending.delete(taskId);
        if (task.items.length > 0) {
          resolve(parseChessApiResponse(fen, task.items));
        } else {
          reject(new Error('WS_TIMEOUT'));
        }
      }, 6500);

      const onAbort = () => {
        const task = this.pending.get(taskId);
        if (task) {
          if (task.settleTimer) clearTimeout(task.settleTimer);
          clearTimeout(task.timeoutTimer);
          this.pending.delete(taskId);
        }
        reject(new Error('CANCELLED'));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(taskId, {
        fen,
        targetDepth: depth,
        variants,
        items: [],
        settleTimer: null,
        timeoutTimer,
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });

      try {
        socket.send(
          JSON.stringify({
            fen,
            depth,
            variants,
            maxThinkingTime,
            taskId,
          }),
        );
      } catch (err) {
        clearTimeout(timeoutTimer);
        this.pending.delete(taskId);
        signal?.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error('WS_SEND_FAILED'));
      }
    });
  }

  public close(): void {
    this.failAllPending(new Error('CANCELLED'));
    try {
      this.ws?.close();
    } catch {
      // ignore close errors
    }
    this.ws = null;
    this.connectPromise = null;
  }
}

export class CloudAnalysisRouter {
  private lichessQueue: Promise<unknown> = Promise.resolve();
  private lichessPausedUntil = getLichessBlockedUntil();
  private lichessConsecutive404 = 0;
  private lichessDisabledForGame = false;

  private chessApiConsecutiveFailures = 0;
  private chessApiCircuitOpen = false;
  private stockfishSlowTriggered = false;

  private onStateChange?: () => void;
  private wsPool = new ChessApiWebSocketPool();
  private diagnostics: Record<string, DiagnosticEntry> = {};

  constructor(onStateChange?: () => void) {
    this.onStateChange = onStateChange;
  }

  public get isLichessPaused(): boolean {
    return Date.now() < this.lichessPausedUntil;
  }

  public get isLichessDisabledBy404(): boolean {
    return this.lichessDisabledForGame;
  }

  public get isChessApiCircuitOpen(): boolean {
    return this.chessApiCircuitOpen;
  }

  public get usedStockfishEmergency(): boolean {
    return this.stockfishSlowTriggered;
  }

  public getDiagnosticsSnapshot(): Record<string, DiagnosticEntry> {
    return { ...this.diagnostics };
  }

  private recordDiagnostic(
    source: string,
    labelAr: string,
    statusCode: number | string | null,
    latencyMs: number | null,
    ok: boolean,
    lastError: string | null,
  ): void {
    this.diagnostics[source] = {
      source,
      labelAr,
      statusCode,
      latencyMs,
      ok,
      lastError,
      checkedAt: Date.now(),
    };
    this.onStateChange?.();
  }

  public dispose(): void {
    this.wsPool.close();
  }

  /**
   * 1) Tablebase (<= 7 pieces)
   */
  public async fetchTablebase(fen: string, signal?: AbortSignal): Promise<PositionEval | null> {
    if (countFenPieces(fen) > 7) return null;
    throwIfAborted(signal);

    const t0 = performance.now();
    try {
      const url = `${TABLEBASE_ENDPOINT}?fen=${encodeURIComponent(fen)}`;
      const res = await fetchWithTimeout(url, { method: 'GET' }, 3500, signal);
      const ms = Math.round(performance.now() - t0);
      if (!res.ok) {
        this.recordDiagnostic('tablebase', 'Tablebase', res.status, ms, false, `HTTP ${res.status}`);
        return null;
      }
      const data = (await res.json()) as TablebaseApiResponse;
      const parsed = parseTablebaseResponse(fen, data);
      this.recordDiagnostic('tablebase', 'Tablebase', res.status, ms, Boolean(parsed), parsed ? null : 'Empty response');
      if (parsed) {
        void saveCachedPositionEval(parsed);
      }
      return parsed;
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED') throw err;
      const ms = Math.round(performance.now() - t0);
      this.recordDiagnostic(
        'tablebase',
        'Tablebase',
        'ERR',
        ms,
        false,
        err instanceof Error ? err.message : 'Network error',
      );
      return null;
    }
  }

  /**
   * 2) Lichess Cloud Eval (strictly 1-at-a-time):
   * - Stops for rest of game after 3 consecutive 404s
   * - Blocks for 24 hours in localStorage on 429
   */
  public fetchLichessCloudEval(fen: string, signal?: AbortSignal): Promise<PositionEval | null> {
    const task = this.lichessQueue.then(async (): Promise<PositionEval | null> => {
      throwIfAborted(signal);

      if (this.lichessDisabledForGame) {
        return null;
      }

      const now = Date.now();
      if (now < this.lichessPausedUntil) {
        this.onStateChange?.();
        return null;
      }

      const t0 = performance.now();
      try {
        const url = `${LICHESS_CLOUD_EVAL_ENDPOINT}?fen=${encodeURIComponent(fen)}&multiPv=2`;
        const res = await fetchWithTimeout(url, { method: 'GET' }, 3800, signal);
        const ms = Math.round(performance.now() - t0);

        if (res.status === 429) {
          this.lichessPausedUntil = setLichessBlocked24Hours();
          this.recordDiagnostic(
            'lichess',
            'Lichess Cloud',
            429,
            ms,
            false,
            'تم بلوغ الحد (429) — موقوف 24 ساعة',
          );
          return null;
        }

        if (res.status === 404) {
          this.lichessConsecutive404++;
          if (this.lichessConsecutive404 >= 3) {
            this.lichessDisabledForGame = true;
          }
          this.recordDiagnostic(
            'lichess',
            'Lichess Cloud',
            404,
            ms,
            false,
            this.lichessDisabledForGame
              ? '3 ردود 404 متتالية — تم الإيقاف لبقية المباراة'
              : 'الوضعية غير محفوظة في Lichess (404)',
          );
          return null;
        }

        if (!res.ok) {
          this.recordDiagnostic('lichess', 'Lichess Cloud', res.status, ms, false, `HTTP ${res.status}`);
          return null;
        }

        const data = (await res.json()) as LichessCloudEvalResponse;
        const parsed = parseLichessCloudEvalResponse(fen, data);
        if (parsed) {
          this.lichessConsecutive404 = 0;
          this.recordDiagnostic('lichess', 'Lichess Cloud', 200, ms, true, null);
          void saveCachedPositionEval(parsed);
        }
        return parsed;
      } catch (err) {
        if (err instanceof Error && err.message === 'CANCELLED') throw err;
        const ms = Math.round(performance.now() - t0);
        this.recordDiagnostic(
          'lichess',
          'Lichess Cloud',
          'ERR',
          ms,
          false,
          err instanceof Error ? err.message : 'Network error',
        );
        return null;
      }
    });

    this.lichessQueue = task.catch(() => undefined);
    return task;
  }

  /**
   * 3) Chess-API.com: WebSocket primary (up to 4 concurrent over 1 socket) + REST fallback + Circuit breaker after 3 consecutive failures
   */
  private async fetchChessApi(
    fen: string,
    depth: number,
    variants: number,
    maxThinkingTime: number,
    transport: ChessApiTransport,
    signal?: AbortSignal,
  ): Promise<PositionEval | null> {
    if (this.chessApiCircuitOpen) return null;

    const tryWsFirst = transport === 'ws';
    const order: Array<'ws' | 'rest'> = tryWsFirst ? ['ws', 'rest'] : ['rest', 'ws'];

    for (const mode of order) {
      throwIfAborted(signal);
      const t0 = performance.now();
      try {
        if (mode === 'ws') {
          const wsResult = await this.wsPool.evaluate(
            fen,
            depth,
            variants,
            maxThinkingTime,
            signal,
          );
          const ms = Math.round(performance.now() - t0);
          if (wsResult) {
            this.chessApiConsecutiveFailures = 0;
            this.recordDiagnostic('chess-api', 'Chess-API (WSS)', 'WS OK', ms, true, null);
            void saveCachedPositionEval(wsResult);
            return wsResult;
          }
          this.recordDiagnostic('chess-api', 'Chess-API (WSS)', 'EMPTY', ms, false, 'لم يصل تقييم صالح');
        } else {
          const res = await fetchWithTimeout(
            CHESS_API_HTTP_ENDPOINT,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ fen, depth, variants, maxThinkingTime }),
            },
            6000,
            signal,
          );
          const ms = Math.round(performance.now() - t0);
          if (!res.ok) {
            this.recordDiagnostic('chess-api', 'Chess-API (REST)', res.status, ms, false, `HTTP ${res.status}`);
            continue;
          }
          const text = await res.text();
          const parsed = parseChessApiTextPayload(fen, text);
          if (parsed) {
            this.chessApiConsecutiveFailures = 0;
            this.recordDiagnostic('chess-api', 'Chess-API (REST)', 200, ms, true, null);
            void saveCachedPositionEval(parsed);
            return parsed;
          }
          this.recordDiagnostic('chess-api', 'Chess-API (REST)', res.status, ms, false, 'استجابة غير مكتملة');
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'CANCELLED') throw err;
        const ms = Math.round(performance.now() - t0);
        this.recordDiagnostic(
          'chess-api',
          `Chess-API (${mode.toUpperCase()})`,
          'ERR',
          ms,
          false,
          err instanceof Error ? err.message : 'فشل الاتصال',
        );
      }
    }

    this.chessApiConsecutiveFailures++;
    if (this.chessApiConsecutiveFailures >= 3) {
      this.chessApiCircuitOpen = true;
      this.recordDiagnostic(
        'chess-api',
        'Chess-API',
        'OPEN',
        null,
        false,
        'قاطع الدائرة مفتوح بعد 3 إخفاقات متتالية',
      );
    }
    return null;
  }

  /**
   * 4) Stockfish.online last-resort emergency fallback (clamped <= 15)
   */
  private async fetchStockfishOnline(
    fen: string,
    requestedDepth: number,
    signal?: AbortSignal,
  ): Promise<PositionEval | null> {
    this.stockfishSlowTriggered = true;
    this.onStateChange?.();

    const clampedDepth = Math.min(15, Math.max(1, Math.round(requestedDepth)));
    const maxAttempts = 2;
    let delayMs = 450;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      throwIfAborted(signal);
      const t0 = performance.now();
      try {
        const url = `${STOCKFISH_ONLINE_ENDPOINT}?fen=${encodeURIComponent(fen)}&depth=${clampedDepth}`;
        const res = await fetchWithTimeout(url, { method: 'GET' }, 7500, signal);
        const ms = Math.round(performance.now() - t0);

        if (res.status === 429 || res.status >= 500) {
          this.recordDiagnostic('stockfish-online', 'Stockfish Online', res.status, ms, false, `HTTP ${res.status}`);
          if (attempt < maxAttempts) {
            await sleep(delayMs, signal);
            delayMs *= 2;
            continue;
          }
          return null;
        }

        if (!res.ok) {
          this.recordDiagnostic('stockfish-online', 'Stockfish Online', res.status, ms, false, `HTTP ${res.status}`);
          return null;
        }

        const data = (await res.json()) as StockfishOnlineResponse;
        const parsed = parseStockfishOnlineResponse(fen, clampedDepth, data);
        if (parsed) {
          this.recordDiagnostic('stockfish-online', 'Stockfish Online', 200, ms, true, null);
          void saveCachedPositionEval(parsed);
          return parsed;
        }
        this.recordDiagnostic('stockfish-online', 'Stockfish Online', res.status, ms, false, 'بيانات غير مكتملة');
        return null;
      } catch (err) {
        if (err instanceof Error && err.message === 'CANCELLED') throw err;
        const ms = Math.round(performance.now() - t0);
        this.recordDiagnostic(
          'stockfish-online',
          'Stockfish Online',
          'ERR',
          ms,
          false,
          err instanceof Error ? err.message : 'فشل الاتصال',
        );
        if (attempt < maxAttempts) {
          await sleep(delayMs, signal);
          delayMs *= 2;
          continue;
        }
        return null;
      }
    }

    return null;
  }

  public async evaluatePosition(
    fen: string,
    options: CloudEvalRequestOptions,
    signal?: AbortSignal,
  ): Promise<PositionEval> {
    throwIfAborted(signal);

    const terminal = evaluateTerminalPosition(fen);
    if (terminal) return terminal;

    if (!options.skipCache) {
      const cached = await getCachedPositionEval(fen, options.depth, options.variants);
      if (cached) return cached;
    }

    if (!options.directEngineOnly) {
      const tb = await this.fetchTablebase(fen, signal);
      if (tb) return tb;

      const lichess = await this.fetchLichessCloudEval(fen, signal);
      if (
        lichess &&
        lichess.depth >= options.depth &&
        (options.variants <= 1 || lichess.lines.length >= options.variants)
      ) {
        return lichess;
      }
    }

    const chessApiResult = await this.fetchChessApi(
      fen,
      options.depth,
      options.variants,
      options.maxThinkingTime,
      options.transport,
      signal,
    );
    if (chessApiResult) return chessApiResult;

    const stockfishOnlineResult = await this.fetchStockfishOnline(fen, options.depth, signal);
    if (stockfishOnlineResult) return stockfishOnlineResult;

    throw new Error('تعذر الحصول على تقييم سحابي لهذه الوضعية من جميع المصادر المتاحة.');
  }

  public async evaluateWithEngineTiers(
    fen: string,
    options: CloudEvalRequestOptions,
    signal?: AbortSignal,
  ): Promise<PositionEval> {
    throwIfAborted(signal);

    const terminal = evaluateTerminalPosition(fen);
    if (terminal) return terminal;

    const chessApiResult = await this.fetchChessApi(
      fen,
      options.depth,
      options.variants,
      options.maxThinkingTime,
      options.transport,
      signal,
    );
    if (chessApiResult) return chessApiResult;

    const stockfishOnlineResult = await this.fetchStockfishOnline(fen, options.depth, signal);
    if (stockfishOnlineResult) return stockfishOnlineResult;

    throw new Error('تعذر الوصول إلى خادمي Chess-API و Stockfish Online مؤقتاً.');
  }
}

/**
 * Dynamic priority concurrency runner supporting real-time queue re-ordering
 * around the user's current ply focus.
 */
export async function runWithDynamicPriority<T extends number>(
  indices: T[],
  concurrency: number,
  getFocusIndex: () => number,
  worker: (index: T) => Promise<void>,
  alreadyDone?: (index: T) => boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (indices.length === 0) return;
  const pending = new Set<T>(indices);
  const limit = Math.max(1, Math.min(concurrency, indices.length));

  function pickNext(): T | undefined {
    const focus = getFocusIndex();
    let best: T | undefined;
    let bestDist = Infinity;
    for (const idx of pending) {
      if (alreadyDone?.(idx)) {
        pending.delete(idx);
        continue;
      }
      const dist = Math.abs(idx - focus);
      if (dist < bestDist) {
        bestDist = dist;
        best = idx;
      }
    }
    if (best !== undefined) {
      pending.delete(best);
    }
    return best;
  }

  async function next(): Promise<void> {
    while (true) {
      throwIfAborted(signal);
      const item = pickNext();
      if (item === undefined) return;
      await worker(item);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
}

/**
 * Live diagnostic check testing all configured and fallback endpoints with status code, latency (ms), and error.
 */
export async function runAllConnectivityDiagnostics(
  settings: HybridSettings,
  signal?: AbortSignal,
): Promise<DiagnosticEntry[]> {
  const sampleFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const endgameFen = '8/8/8/8/8/5K2/4Q3/6k1 w - - 0 1';
  const results: DiagnosticEntry[] = [];

  // 1. Leapcell /health
  if (settings.leapcellUrl) {
    const t0 = performance.now();
    try {
      const res = await fetchWithTimeout(`${settings.leapcellUrl}/health`, { method: 'GET' }, 3000, signal);
      const ms = Math.round(performance.now() - t0);
      results.push({
        source: 'leapcell',
        labelAr: 'خادم Leapcell (/health)',
        statusCode: res.status,
        latencyMs: ms,
        ok: res.ok,
        lastError: res.ok ? null : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({
        source: 'leapcell',
        labelAr: 'خادم Leapcell (/health)',
        statusCode: 'ERR',
        latencyMs: Math.round(performance.now() - t0),
        ok: false,
        lastError: err instanceof Error ? err.message : 'فشل الاتصال',
      });
    }
  } else {
    results.push({
      source: 'leapcell',
      labelAr: 'خادم Leapcell (/health)',
      statusCode: '—',
      latencyMs: null,
      ok: false,
      lastError: 'لم يُضبط رابط Leapcell في الإعدادات',
    });
  }

  // 2. GitHub Actions Workflow endpoint
  if (settings.githubOwner && settings.githubRepo && settings.githubToken) {
    const t0 = performance.now();
    try {
      const url = `https://api.github.com/repos/${encodeURIComponent(settings.githubOwner)}/${encodeURIComponent(settings.githubRepo)}/actions/workflows/${encodeURIComponent(settings.githubWorkflow)}`;
      const res = await fetchWithTimeout(
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${settings.githubToken}`,
          },
        },
        4500,
        signal,
      );
      const ms = Math.round(performance.now() - t0);
      results.push({
        source: 'github-actions',
        labelAr: 'GitHub Actions API',
        statusCode: res.status,
        latencyMs: ms,
        ok: res.ok,
        lastError: res.ok ? null : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({
        source: 'github-actions',
        labelAr: 'GitHub Actions API',
        statusCode: 'ERR',
        latencyMs: Math.round(performance.now() - t0),
        ok: false,
        lastError: err instanceof Error ? err.message : 'فشل الاتصال',
      });
    }
  } else {
    results.push({
      source: 'github-actions',
      labelAr: 'GitHub Actions API',
      statusCode: '—',
      latencyMs: null,
      ok: false,
      lastError: 'بيانات المستودع أو التوكن غير مكتملة',
    });
  }

  // 3. Lichess Tablebase
  {
    const t0 = performance.now();
    try {
      const res = await fetchWithTimeout(
        `${TABLEBASE_ENDPOINT}?fen=${encodeURIComponent(endgameFen)}`,
        { method: 'GET' },
        3500,
        signal,
      );
      const ms = Math.round(performance.now() - t0);
      results.push({
        source: 'tablebase',
        labelAr: 'Tablebase (Lichess)',
        statusCode: res.status,
        latencyMs: ms,
        ok: res.ok,
        lastError: res.ok ? null : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({
        source: 'tablebase',
        labelAr: 'Tablebase (Lichess)',
        statusCode: 'ERR',
        latencyMs: Math.round(performance.now() - t0),
        ok: false,
        lastError: err instanceof Error ? err.message : 'فشل الاتصال',
      });
    }
  }

  // 4. Lichess Cloud Eval
  {
    const blockedUntil = getLichessBlockedUntil();
    if (Date.now() < blockedUntil) {
      results.push({
        source: 'lichess',
        labelAr: 'Lichess Cloud Eval',
        statusCode: 429,
        latencyMs: 0,
        ok: false,
        lastError: 'موقوف محلياً لمدة 24 ساعة بعد رمز 429',
      });
    } else {
      const t0 = performance.now();
      try {
        const res = await fetchWithTimeout(
          `${LICHESS_CLOUD_EVAL_ENDPOINT}?fen=${encodeURIComponent(sampleFen)}&multiPv=2`,
          { method: 'GET' },
          3800,
          signal,
        );
        const ms = Math.round(performance.now() - t0);
        results.push({
          source: 'lichess',
          labelAr: 'Lichess Cloud Eval',
          statusCode: res.status,
          latencyMs: ms,
          ok: res.ok,
          lastError: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          source: 'lichess',
          labelAr: 'Lichess Cloud Eval',
          statusCode: 'ERR',
          latencyMs: Math.round(performance.now() - t0),
          ok: false,
          lastError: err instanceof Error ? err.message : 'فشل الاتصال',
        });
      }
    }
  }

  // 5. Chess-API WebSocket + REST
  {
    const pool = new ChessApiWebSocketPool();
    const t0 = performance.now();
    try {
      const val = await pool.evaluate(sampleFen, 10, 1, 30, signal);
      const ms = Math.round(performance.now() - t0);
      results.push({
        source: 'chess-api-ws',
        labelAr: 'Chess-API (WebSocket)',
        statusCode: val ? 'WS 200' : 'EMPTY',
        latencyMs: ms,
        ok: Boolean(val),
        lastError: val ? null : 'استجابة فارغة',
      });
    } catch (err) {
      results.push({
        source: 'chess-api-ws',
        labelAr: 'Chess-API (WebSocket)',
        statusCode: 'ERR',
        latencyMs: Math.round(performance.now() - t0),
        ok: false,
        lastError: err instanceof Error ? err.message : 'فشل WebSocket',
      });
    } finally {
      pool.close();
    }
  }

  // 6. Stockfish.online
  {
    const t0 = performance.now();
    try {
      const res = await fetchWithTimeout(
        `${STOCKFISH_ONLINE_ENDPOINT}?fen=${encodeURIComponent(sampleFen)}&depth=10`,
        { method: 'GET' },
        6000,
        signal,
      );
      const ms = Math.round(performance.now() - t0);
      results.push({
        source: 'stockfish-online',
        labelAr: 'Stockfish Online (طارئ)',
        statusCode: res.status,
        latencyMs: ms,
        ok: res.ok,
        lastError: res.ok ? null : `HTTP ${res.status}`,
      });
    } catch (err) {
      results.push({
        source: 'stockfish-online',
        labelAr: 'Stockfish Online (طارئ)',
        statusCode: 'ERR',
        latencyMs: Math.round(performance.now() - t0),
        ok: false,
        lastError: err instanceof Error ? err.message : 'فشل الاتصال',
      });
    }
  }

  return results;
}
