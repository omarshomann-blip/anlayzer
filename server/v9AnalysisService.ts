/**
 * ChessLab V9 — Release Hardening: Backend Integration Service (Node-only)
 *
 * Orchestrates the locked Phase 1–4 modules as a single authoritative pipeline:
 *   v9/validation -> v9/engine (Stockfish 19 WASM) -> v9/scoring -> v9/reporting
 *
 * Hardening guarantees:
 * - Zero Node-only imports leak into the browser bundle (server-side only).
 * - Zero V8 accuracy/classification formulas (always PENDING_SPEC_AND_VALIDATION / null).
 * - Exact raw input pass-through & SHA-256 traceability (never trims/repairs/regenerates PGN).
 * - Multi-game PGN handled honestly as a full batch of AnalysisReportV9 entries;
 *   any invalid game rejects the whole batch with line/column/ply/gameIndex issues.
 * - Real terminal sideToMove extraction from validated FEN (never hardcoded 'w').
 * - Bounded job & deduplication Maps with explicit TTL, max caps, eviction sync,
 *   active-job protection, and race-safe single-worker locking.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  WasmStockfishAdapter,
  findNativeStockfishBinary,
  type EngineAdapter,
  type EngineBudget,
  type EngineRecordV9,
  type PositionEvaluationV9,
  type WasmEngineFlavor,
} from '../v9/engine';
import {
  buildAnalysisReportV9,
  computeStringSha256,
  createUnknownEngineRecord,
  validateReportIntegrity,
  type AnalysisReportV9,
  type ErrorRecordV9,
  type IntegrityViolation,
  type MoveRecordV9,
} from '../v9/reporting';
import { buildMoveRecordV9, buildPositionEvaluationV9 } from '../v9/scoring';
import {
  validateFenStrict,
  validatePgnStrict,
  type FenValidationResult,
  type PgnValidationResult,
  type TerminalInfo,
  type ValidationIssue,
} from '../v9/validation';

export type V9InputKind = 'pgn' | 'fen';
export type V9JobStatus = 'queued' | 'running' | 'completed' | 'partial_failed' | 'invalid_input' | 'cancelled' | 'failed';

export interface V9BudgetRequest {
  maxDepth?: number;
  moveTimeMs?: number;
  maxNodes?: number;
  wallTimeoutMs?: number;
  multiPv?: number;
  flavor?: WasmEngineFlavor;
}

export interface V9NormalizedBudget {
  maxDepth?: number;
  moveTimeMs?: number;
  maxNodes?: number;
  wallTimeoutMs: number;
  multiPv: number;
  flavor: WasmEngineFlavor;
}

export interface V9TerminalMeta {
  outcome: TerminalInfo['outcome'];
  reason: TerminalInfo['reason'];
  sideToMove: 'w' | 'b' | null;
  sideToMoveAvailable: boolean;
  source: 'fen_field' | 'explicit_arg' | 'unavailable';
}

export interface V9BatchGameReport {
  gameIndex: number;
  headers: Record<string, string>;
  initialFen: string;
  expectedPlyCount: number;
  status: AnalysisReportV9['status'];
  report: AnalysisReportV9;
  integrityCheck: {
    ok: boolean;
    violationCount: number;
    violations: IntegrityViolation[];
  };
}

export interface V9BatchSummary {
  totalGames: number;
  completedGames: number;
  partialFailedGames: number;
  invalidGames: number;
  allComplete: boolean;
}

export interface V9JobSnapshot {
  jobId: string;
  inputKey: string;
  inputSha256: string;
  kind: V9InputKind;
  status: V9JobStatus;
  deduplicated: boolean;
  progress: {
    completedPositions: number;
    totalPositions: number;
    percent: number;
    currentPly: number | null;
    currentGameIndex: number | null;
    totalGames: number;
  };
  startedAtUtc: string;
  finishedAtUtc: string | null;
  elapsedMs: number;
  errorMessage: string | null;
  validationIssues: ValidationIssue[];
  fenSideToMove: 'w' | 'b' | null;
  fenTerminalMeta: V9TerminalMeta | null;
  fenEvaluation: PositionEvaluationV9 | null;
  fenBestMoveUci: string | null;
  report: AnalysisReportV9 | null;
  batchReports: V9BatchGameReport[] | null;
  batchSummary: V9BatchSummary | null;
  integrityCheck: {
    ok: boolean;
    violationCount: number;
    violations: IntegrityViolation[];
  } | null;
  engineMeta: {
    idName: string | null;
    version: string | null;
    runtimeKind: EngineRecordV9['identity']['runtimeKind'];
    flavor: WasmEngineFlavor;
  } | null;
}

export interface V9RetentionPolicy {
  maxStoredJobs: number;
  maxDedupKeys: number;
  dedupWindowMs: number;
  jobRetentionMs: number;
  maxPgnPlies: number;
  maxBatchGames: number;
  maxBatchTotalPlies: number;
}

export interface V9SystemStatus {
  contractVersion: string;
  phaseStatus: {
    phase1: string;
    phase2: string;
    phase3: string;
    phase3ExitGate: string;
    phase4: string;
    calibrationStatus: string;
    blockReason: string | null;
    activeProfile: null | Record<string, unknown>;
    accuracyStatus: string;
    classificationStatus: string;
  };
  engines: {
    wasmAvailable: boolean;
    wasmFlavors: WasmEngineFlavor[];
    defaultWasmFlavor: WasmEngineFlavor;
    nativeAvailable: boolean;
    nativeReason: string;
  };
  activeJobId: string | null;
  storedJobCount: number;
  dedupKeyCount: number;
  retentionPolicy: V9RetentionPolicy;
}

interface InternalJob {
  snapshot: V9JobSnapshot;
  abortController: AbortController;
  activeAdapter: EngineAdapter | null;
  completionPromise: Promise<V9JobSnapshot>;
  createdAtMs: number;
  finishedAtMs: number | null;
}

interface DedupEntry {
  jobId: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface V9ServiceOptions {
  adapterFactory?: (budget: V9NormalizedBudget) => EngineAdapter;
  maxStoredJobs?: number;
  maxDedupKeys?: number;
  maxPgnPlies?: number;
  maxBatchGames?: number;
  maxBatchTotalPlies?: number;
  dedupWindowMs?: number;
  jobRetentionMs?: number;
  nowFn?: () => number;
}

const DEFAULT_MAX_STORED_JOBS = 20;
const DEFAULT_MAX_DEDUP_KEYS = 50;
const DEFAULT_MAX_PGN_PLIES = 240;
const DEFAULT_MAX_BATCH_GAMES = 25;
const DEFAULT_MAX_BATCH_TOTAL_PLIES = 600;
const DEFAULT_DEDUP_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_JOB_RETENTION_MS = 15 * 60 * 1000;
const ALLOWED_WASM_FLAVORS: readonly WasmEngineFlavor[] = ['lite-single', 'single', 'lite', 'full', 'asm'];

export function detectAvailableWasmFlavors(): WasmEngineFlavor[] {
  const pkgRoot = path.resolve(process.cwd(), 'node_modules/stockfish');
  const pkgJsonPath = path.join(pkgRoot, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return [];
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { buildVersion?: string };
    const ver = pkg.buildVersion || '19';
    const found: WasmEngineFlavor[] = [];
    for (const flavor of ALLOWED_WASM_FLAVORS) {
      const base = flavor === 'full' ? `stockfish-${ver}` : `stockfish-${ver}-${flavor}`;
      if (fs.existsSync(path.join(pkgRoot, 'bin', `${base}.js`))) {
        found.push(flavor);
      }
    }
    return found;
  } catch {
    return [];
  }
}

export function normalizeV9Budget(req?: V9BudgetRequest): V9NormalizedBudget {
  const available = detectAvailableWasmFlavors();
  const preferredDefault: WasmEngineFlavor = available.includes('lite-single')
    ? 'lite-single'
    : available[0] ?? 'lite-single';

  const flavor: WasmEngineFlavor =
    req?.flavor && ALLOWED_WASM_FLAVORS.includes(req.flavor) && (available.length === 0 || available.includes(req.flavor))
      ? req.flavor
      : preferredDefault;

  const maxDepth =
    typeof req?.maxDepth === 'number' && Number.isFinite(req.maxDepth)
      ? Math.max(1, Math.min(20, Math.round(req.maxDepth)))
      : undefined;

  const moveTimeMs =
    typeof req?.moveTimeMs === 'number' && Number.isFinite(req.moveTimeMs)
      ? Math.max(50, Math.min(5000, Math.round(req.moveTimeMs)))
      : undefined;

  const maxNodes =
    typeof req?.maxNodes === 'number' && Number.isFinite(req.maxNodes)
      ? Math.max(1000, Math.min(2_000_000, Math.round(req.maxNodes)))
      : undefined;

  const hasSearchLimit = maxDepth !== undefined || moveTimeMs !== undefined || maxNodes !== undefined;
  const wallTimeoutMs =
    typeof req?.wallTimeoutMs === 'number' && Number.isFinite(req.wallTimeoutMs)
      ? Math.max(1000, Math.min(30_000, Math.round(req.wallTimeoutMs)))
      : 10_000;

  const multiPv =
    typeof req?.multiPv === 'number' && Number.isFinite(req.multiPv)
      ? Math.max(1, Math.min(3, Math.round(req.multiPv)))
      : 1;

  return {
    ...(hasSearchLimit ? { maxDepth, moveTimeMs, maxNodes } : { maxDepth: 10, moveTimeMs: 350 }),
    wallTimeoutMs,
    multiPv,
    flavor,
  };
}

function computeInputKey(kind: V9InputKind, rawSha256: string, budget: V9NormalizedBudget): string {
  const payload = JSON.stringify({
    kind,
    rawSha256,
    budget,
  });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 24);
}

/**
 * Strictly extracts side to move from a FEN string without guessing or defaulting to 'w'.
 */
export function extractSideToMoveFromFen(fen: string | null | undefined): 'w' | 'b' | null {
  if (typeof fen !== 'string') return null;
  const parts = fen.trim().split(' ');
  if (parts.length !== 6) return null;
  if (parts[1] === 'w' || parts[1] === 'b') {
    return parts[1];
  }
  return null;
}

/**
 * Builds a strict terminal PositionEvaluationV9 with genuine sideToMove metadata.
 * Never hardcodes sideToMove = 'w'. When sideToMove cannot be extracted from a
 * reliable source, returns evaluation = null with honest terminalMeta metadata.
 */
export function buildTerminalEvaluation(
  terminal: TerminalInfo,
  sideSource?: 'w' | 'b' | string | null,
): { evaluation: PositionEvaluationV9 | null; meta: V9TerminalMeta } {
  let resolvedSide: 'w' | 'b' | null = null;
  let source: V9TerminalMeta['source'] = 'unavailable';

  if (sideSource === 'w' || sideSource === 'b') {
    resolvedSide = sideSource;
    source = 'explicit_arg';
  } else if (typeof sideSource === 'string') {
    const extracted = extractSideToMoveFromFen(sideSource);
    if (extracted) {
      resolvedSide = extracted;
      source = 'fen_field';
    }
  }

  // Consistency check for checkmate outcomes: side in checkmate CANNOT be the winner.
  if (terminal.reason === 'checkmate' && resolvedSide !== null) {
    const expectedCheckmatedSide: 'w' | 'b' = terminal.outcome === 'white_wins' ? 'b' : 'w';
    if (resolvedSide !== expectedCheckmatedSide) {
      resolvedSide = null;
      source = 'unavailable';
    }
  }

  const meta: V9TerminalMeta = {
    outcome: terminal.outcome,
    reason: terminal.reason,
    sideToMove: resolvedSide,
    sideToMoveAvailable: resolvedSide !== null,
    source,
  };

  if (resolvedSide === null) {
    return { evaluation: null, meta };
  }

  const evaluation = buildPositionEvaluationV9({
    score: {
      kind: 'terminal',
      outcome: terminal.outcome,
      reason: terminal.reason,
    },
    sideToMove: resolvedSide,
    depth: 0,
    nodes: 0,
    pv: [],
    stockfishEvaluated: false,
  });

  return { evaluation, meta };
}

function cloneSnapshot(snap: V9JobSnapshot): V9JobSnapshot {
  return JSON.parse(JSON.stringify(snap)) as V9JobSnapshot;
}

function isJobActive(status: V9JobStatus): boolean {
  return status === 'queued' || status === 'running';
}

function readPhaseStatusFile(): V9SystemStatus['phaseStatus'] {
  const defaultState: V9SystemStatus['phaseStatus'] = {
    phase1: 'LOCKED_UNCHANGED',
    phase2: 'LOCKED_UNCHANGED',
    phase3: 'IMPLEMENTATION_COMPLETE',
    phase3ExitGate: 'PASSED',
    phase4: 'IMPLEMENTATION_COMPLETE',
    calibrationStatus: 'CALIBRATION_BLOCKED',
    blockReason: 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET',
    activeProfile: null,
    accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
    classificationStatus: 'UNAPPROVED_NULL',
  };
  try {
    const filePath = path.resolve(process.cwd(), 'v9/PHASE_STATUS.json');
    if (!fs.existsSync(filePath)) return defaultState;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      phases?: {
        phase1_foundation_contracts?: { status?: string };
        phase2_validation_and_engine?: { status?: string };
        phase3_scoring_and_reporting?: {
          implementationStatus?: string;
          exitGateStatus?: string;
          accuracyStatus?: string;
          classificationStatus?: string;
        };
        phase4_calibration_laboratory?: {
          implementationStatus?: string;
          calibrationStatus?: string;
          blockReason?: string | null;
          activeProfile?: Record<string, unknown> | null;
        };
      };
    };
    return {
      phase1: raw.phases?.phase1_foundation_contracts?.status ?? defaultState.phase1,
      phase2: raw.phases?.phase2_validation_and_engine?.status ?? defaultState.phase2,
      phase3: raw.phases?.phase3_scoring_and_reporting?.implementationStatus ?? defaultState.phase3,
      phase3ExitGate: raw.phases?.phase3_scoring_and_reporting?.exitGateStatus ?? defaultState.phase3ExitGate,
      phase4: raw.phases?.phase4_calibration_laboratory?.implementationStatus ?? defaultState.phase4,
      calibrationStatus: raw.phases?.phase4_calibration_laboratory?.calibrationStatus ?? defaultState.calibrationStatus,
      blockReason: raw.phases?.phase4_calibration_laboratory?.blockReason ?? defaultState.blockReason,
      activeProfile: raw.phases?.phase4_calibration_laboratory?.activeProfile ?? null,
      accuracyStatus: raw.phases?.phase3_scoring_and_reporting?.accuracyStatus ?? defaultState.accuracyStatus,
      classificationStatus: raw.phases?.phase3_scoring_and_reporting?.classificationStatus ?? defaultState.classificationStatus,
    };
  } catch {
    return defaultState;
  }
}

export class V9AnalysisService {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly inputKeyToJobId = new Map<string, DedupEntry>();
  private activeJobId: string | null = null;
  private startingJobLock = false;
  private readonly adapterFactory: (budget: V9NormalizedBudget) => EngineAdapter;
  private readonly maxStoredJobs: number;
  private readonly maxDedupKeys: number;
  private readonly maxPgnPlies: number;
  private readonly maxBatchGames: number;
  private readonly maxBatchTotalPlies: number;
  private readonly dedupWindowMs: number;
  private readonly jobRetentionMs: number;
  private readonly nowFn: () => number;

  constructor(options: V9ServiceOptions = {}) {
    this.adapterFactory =
      options.adapterFactory ??
      ((budget) =>
        new WasmStockfishAdapter({
          flavor: budget.flavor,
          options: {
            threads: 1,
            hashMb: 32,
            multiPv: budget.multiPv,
            showWdl: true,
          },
          handshakeTimeoutMs: Math.min(12_000, Math.max(4000, budget.wallTimeoutMs)),
        }));
    this.maxStoredJobs = options.maxStoredJobs ?? DEFAULT_MAX_STORED_JOBS;
    this.maxDedupKeys = options.maxDedupKeys ?? DEFAULT_MAX_DEDUP_KEYS;
    this.maxPgnPlies = options.maxPgnPlies ?? DEFAULT_MAX_PGN_PLIES;
    this.maxBatchGames = options.maxBatchGames ?? DEFAULT_MAX_BATCH_GAMES;
    this.maxBatchTotalPlies = options.maxBatchTotalPlies ?? DEFAULT_MAX_BATCH_TOTAL_PLIES;
    this.dedupWindowMs = options.dedupWindowMs ?? DEFAULT_DEDUP_WINDOW_MS;
    this.jobRetentionMs = options.jobRetentionMs ?? DEFAULT_JOB_RETENTION_MS;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  /**
   * Explicit retention & TTL garbage collection for jobs and deduplication keys.
   * Never deletes running/queued jobs. Keeps jobs Map and inputKeyToJobId Map in sync.
   */
  pruneExpiredEntries(nowMs = this.nowFn()): { evictedJobs: number; evictedDedupKeys: number } {
    let evictedJobs = 0;
    let evictedDedupKeys = 0;

    // 1. Remove expired dedup entries or entries pointing to missing/cancelled/failed/invalid jobs
    for (const [key, entry] of this.inputKeyToJobId.entries()) {
      const job = this.jobs.get(entry.jobId);
      const expired = nowMs >= entry.expiresAtMs;
      const nonReusable =
        !job ||
        (!isJobActive(job.snapshot.status) && job.snapshot.status !== 'completed');
      if (expired || nonReusable) {
        this.inputKeyToJobId.delete(key);
        evictedDedupKeys += 1;
      }
    }

    // 2. Remove finished jobs past jobRetentionMs (never remove active jobs!)
    for (const [jobId, job] of this.jobs.entries()) {
      if (jobId === this.activeJobId || isJobActive(job.snapshot.status)) continue;
      const finishedAt = job.finishedAtMs ?? job.createdAtMs;
      if (nowMs - finishedAt >= this.jobRetentionMs) {
        this.jobs.delete(jobId);
        this.removeDedupPointersForJob(jobId);
        evictedJobs += 1;
      }
    }

    // 3. Enforce maxStoredJobs cap by evicting oldest finished jobs first
    if (this.jobs.size > this.maxStoredJobs) {
      const finished = Array.from(this.jobs.entries())
        .filter(([id, j]) => id !== this.activeJobId && !isJobActive(j.snapshot.status))
        .sort((a, b) => (a[1].finishedAtMs ?? a[1].createdAtMs) - (b[1].finishedAtMs ?? b[1].createdAtMs));
      for (const [jobId] of finished) {
        if (this.jobs.size <= this.maxStoredJobs) break;
        this.jobs.delete(jobId);
        this.removeDedupPointersForJob(jobId);
        evictedJobs += 1;
      }
    }

    // 4. Enforce maxDedupKeys cap (oldest createdAtMs evicted first)
    if (this.inputKeyToJobId.size > this.maxDedupKeys) {
      const entries = Array.from(this.inputKeyToJobId.entries()).sort((a, b) => a[1].createdAtMs - b[1].createdAtMs);
      for (const [key, entry] of entries) {
        if (this.inputKeyToJobId.size <= this.maxDedupKeys) break;
        const job = this.jobs.get(entry.jobId);
        if (job && isJobActive(job.snapshot.status)) continue;
        this.inputKeyToJobId.delete(key);
        evictedDedupKeys += 1;
      }
    }

    return { evictedJobs, evictedDedupKeys };
  }

  private removeDedupPointersForJob(jobId: string): void {
    for (const [key, entry] of this.inputKeyToJobId.entries()) {
      if (entry.jobId === jobId) {
        this.inputKeyToJobId.delete(key);
      }
    }
  }

  getRetentionStats(): { storedJobCount: number; dedupKeyCount: number; activeJobId: string | null } {
    return {
      storedJobCount: this.jobs.size,
      dedupKeyCount: this.inputKeyToJobId.size,
      activeJobId: this.activeJobId,
    };
  }

  getSystemStatus(): V9SystemStatus {
    this.pruneExpiredEntries();
    const flavors = detectAvailableWasmFlavors();
    const nativePath = findNativeStockfishBinary();
    return {
      contractVersion: '9.0.0',
      phaseStatus: readPhaseStatusFile(),
      engines: {
        wasmAvailable: flavors.length > 0,
        wasmFlavors: flavors,
        defaultWasmFlavor: flavors.includes('lite-single') ? 'lite-single' : flavors[0] ?? 'lite-single',
        nativeAvailable: Boolean(nativePath),
        nativeReason: nativePath
          ? 'Native Stockfish binary detected.'
          : 'لا يوجد ثنائي Stockfish الأصلي داخل بيئة التشغيل الحالية؛ يتم استخدام Stockfish 19 WASM.',
      },
      activeJobId: this.activeJobId,
      storedJobCount: this.jobs.size,
      dedupKeyCount: this.inputKeyToJobId.size,
      retentionPolicy: {
        maxStoredJobs: this.maxStoredJobs,
        maxDedupKeys: this.maxDedupKeys,
        dedupWindowMs: this.dedupWindowMs,
        jobRetentionMs: this.jobRetentionMs,
        maxPgnPlies: this.maxPgnPlies,
        maxBatchGames: this.maxBatchGames,
        maxBatchTotalPlies: this.maxBatchTotalPlies,
      },
    };
  }

  validateInput(kind: V9InputKind, content: string): {
    kind: V9InputKind;
    ok: boolean;
    rawSha256: string;
    fenResult?: FenValidationResult;
    pgnResult?: PgnValidationResult;
  } {
    const rawSha256 = computeStringSha256(typeof content === 'string' ? content : '');
    if (kind === 'fen') {
      const fenResult = validateFenStrict(content);
      return { kind, ok: fenResult.valid, rawSha256, fenResult };
    }
    const pgnResult = validatePgnStrict(content);
    return { kind, ok: pgnResult.status === 'valid', rawSha256, pgnResult };
  }

  getJob(jobId: string): V9JobSnapshot | null {
    this.pruneExpiredEntries();
    const found = this.jobs.get(jobId);
    return found ? cloneSnapshot(found.snapshot) : null;
  }

  async waitForJob(jobId: string): Promise<V9JobSnapshot | null> {
    const found = this.jobs.get(jobId);
    if (!found) return null;
    await found.completionPromise;
    return cloneSnapshot(found.snapshot);
  }

  async cancelJob(jobId?: string): Promise<{ ok: boolean; cancelled: boolean; jobId: string | null; status: V9JobStatus | null }> {
    const targetId = jobId ?? this.activeJobId;
    if (!targetId) {
      return { ok: true, cancelled: false, jobId: null, status: null };
    }
    const job = this.jobs.get(targetId);
    if (!job) {
      return { ok: false, cancelled: false, jobId: targetId, status: null };
    }
    if (!isJobActive(job.snapshot.status)) {
      return { ok: true, cancelled: false, jobId: targetId, status: job.snapshot.status };
    }

    job.abortController.abort();
    const adapter = job.activeAdapter;
    job.activeAdapter = null;
    this.removeDedupPointersForJob(targetId);
    if (adapter) {
      try {
        await adapter.close();
      } catch {
        // Ignore close errors during cancellation
      }
    }
    await job.completionPromise.catch(() => {});
    this.pruneExpiredEntries();
    return { ok: true, cancelled: true, jobId: targetId, status: job.snapshot.status };
  }

  startOrGetAnalysisJob(params: {
    kind: V9InputKind;
    content: string;
    budget?: V9BudgetRequest;
  }): { ok: boolean; statusCode: number; errorCode?: string; errorMessage?: string; job?: V9JobSnapshot } {
    const nowMs = this.nowFn();
    this.pruneExpiredEntries(nowMs);

    const kind: V9InputKind = params.kind === 'fen' ? 'fen' : 'pgn';
    // Raw unmodified input — NEVER trimmed, repaired, or regenerated!
    const content = typeof params.content === 'string' ? params.content : '';
    const inputSha256 = computeStringSha256(content);
    const budget = normalizeV9Budget(params.budget);
    const inputKey = computeInputKey(kind, inputSha256, budget);

    // 1. Deduplicate identical active or fresh completed jobs
    const existingEntry = this.inputKeyToJobId.get(inputKey);
    if (existingEntry) {
      const existingJob = this.jobs.get(existingEntry.jobId);
      const isFresh = nowMs < existingEntry.expiresAtMs;
      if (
        existingJob &&
        isFresh &&
        (isJobActive(existingJob.snapshot.status) || existingJob.snapshot.status === 'completed')
      ) {
        const snap = cloneSnapshot(existingJob.snapshot);
        snap.deduplicated = true;
        return { ok: true, statusCode: 200, job: snap };
      }
      this.inputKeyToJobId.delete(inputKey);
    }

    // 2. Validate strictly on raw input before reserving engine worker
    if (kind === 'fen') {
      const fenCheck = validateFenStrict(content);
      if (!fenCheck.valid || !fenCheck.fen) {
        const jobId = `v9-${crypto.randomUUID().slice(0, 12)}`;
        const startedAtUtc = new Date(nowMs).toISOString();
        const report = buildAnalysisReportV9({
          engine: createUnknownEngineRecord(),
          validated: false,
          pgnText: null,
          pgnSha256: null,
          initialFen: null,
          expectedPlyCount: 0,
          moves: [],
          errors: fenCheck.analysisErrors,
          source: 'chesslab-v9-backend-api',
          analyzedAtUtc: startedAtUtc,
        });
        const gate = validateReportIntegrity(report);
        const snap: V9JobSnapshot = {
          jobId,
          inputKey,
          inputSha256,
          kind,
          status: 'invalid_input',
          deduplicated: false,
          progress: { completedPositions: 0, totalPositions: 0, percent: 0, currentPly: null, currentGameIndex: null, totalGames: 0 },
          startedAtUtc,
          finishedAtUtc: startedAtUtc,
          elapsedMs: 0,
          errorMessage: fenCheck.analysisErrors[0]?.message ?? 'Invalid FEN input.',
          validationIssues: fenCheck.errors,
          fenSideToMove: null,
          fenTerminalMeta: null,
          fenEvaluation: null,
          fenBestMoveUci: null,
          report,
          batchReports: null,
          batchSummary: null,
          integrityCheck: { ok: gate.ok, violationCount: gate.violations.length, violations: gate.violations },
          engineMeta: null,
        };
        this.storeJob(snap, new AbortController(), Promise.resolve(snap), nowMs, nowMs);
        return { ok: true, statusCode: 200, job: cloneSnapshot(snap) };
      }
    } else {
      const pgnCheck = validatePgnStrict(content);
      // Reject ANY invalid or partial_invalid multi-game PGN so extra/broken games are NEVER dropped silently!
      if (pgnCheck.status !== 'valid' || pgnCheck.games.length === 0) {
        const jobId = `v9-${crypto.randomUUID().slice(0, 12)}`;
        const startedAtUtc = new Date(nowMs).toISOString();
        const firstGame = pgnCheck.games[0];
        const report = buildAnalysisReportV9({
          engine: createUnknownEngineRecord(),
          validated: false,
          pgnText: content,
          pgnSha256: inputSha256,
          initialFen: firstGame?.initialFen ?? null,
          expectedPlyCount: firstGame?.expectedPlyCount ?? null,
          moves: [],
          errors:
            pgnCheck.analysisErrors.length > 0
              ? pgnCheck.analysisErrors
              : [{ code: 'PGN_NO_GAMES_FOUND', message: 'No valid game found in PGN.', ply: null }],
          source: 'chesslab-v9-backend-api',
          analyzedAtUtc: startedAtUtc,
        });
        const gate = validateReportIntegrity(report);
        const isPartial = pgnCheck.status === 'partial_invalid';
        const errorMessage = isPartial
          ? `ملف PGN متعدد المباريات يحتوي على ${pgnCheck.invalidGameCount} مباراة تالفة من أصل ${pgnCheck.gameCount}. تم رفض الملف بالكامل لمنع تجاهل أي مباراة بصمت.`
          : report.errors[0]?.message ?? 'Invalid PGN input.';
        const snap: V9JobSnapshot = {
          jobId,
          inputKey,
          inputSha256,
          kind,
          status: 'invalid_input',
          deduplicated: false,
          progress: { completedPositions: 0, totalPositions: 0, percent: 0, currentPly: null, currentGameIndex: null, totalGames: pgnCheck.gameCount },
          startedAtUtc,
          finishedAtUtc: startedAtUtc,
          elapsedMs: 0,
          errorMessage,
          validationIssues: pgnCheck.errors,
          fenSideToMove: null,
          fenTerminalMeta: null,
          fenEvaluation: null,
          fenBestMoveUci: null,
          report,
          batchReports: null,
          batchSummary: null,
          integrityCheck: { ok: gate.ok, violationCount: gate.violations.length, violations: gate.violations },
          engineMeta: null,
        };
        this.storeJob(snap, new AbortController(), Promise.resolve(snap), nowMs, nowMs);
        return { ok: true, statusCode: 200, job: cloneSnapshot(snap) };
      }

      if (pgnCheck.games.length > this.maxBatchGames) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'PGN_TOO_MANY_GAMES',
          errorMessage: `عدد المباريات (${pgnCheck.games.length}) يتجاوز الحد الأقصى للتحليل الدفعي (${this.maxBatchGames} مباراة).`,
        };
      }

      let totalBatchPlies = 0;
      for (const g of pgnCheck.games) {
        if (g.moves.length > this.maxPgnPlies) {
          return {
            ok: false,
            statusCode: 400,
            errorCode: 'PGN_TOO_LONG',
            errorMessage: `المباراة #${g.gameIndex}: عدد النقلات (${g.moves.length}) يتجاوز الحد الأقصى (${this.maxPgnPlies} نقلة).`,
          };
        }
        totalBatchPlies += g.moves.length;
      }
      if (totalBatchPlies > this.maxBatchTotalPlies) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'PGN_BATCH_TOO_LONG',
          errorMessage: `إجمالي نقلات الدفعة (${totalBatchPlies}) يتجاوز الحد الأقصى (${this.maxBatchTotalPlies} نقلة).`,
        };
      }
    }

    // 3. Enforce single active WASM engine worker with atomic lock
    if (this.startingJobLock || this.activeJobId) {
      const running = this.activeJobId ? this.jobs.get(this.activeJobId) : null;
      if (this.startingJobLock || (running && isJobActive(running.snapshot.status))) {
        return {
          ok: false,
          statusCode: 409,
          errorCode: 'ENGINE_BUSY',
          errorMessage: 'يوجد تحليل V9 آخر قيد التشغيل حاليًا. أوقفه أولًا أو انتظر اكتماله.',
        };
      }
      this.activeJobId = null;
    }

    // 4. Atomically reserve worker and launch async job
    this.startingJobLock = true;
    const jobId = `v9-${crypto.randomUUID().slice(0, 12)}`;
    const abortController = new AbortController();
    const startedAtUtc = new Date(nowMs).toISOString();
    const snapshot: V9JobSnapshot = {
      jobId,
      inputKey,
      inputSha256,
      kind,
      status: 'running',
      deduplicated: false,
      progress: {
        completedPositions: 0,
        totalPositions: kind === 'fen' ? 1 : 0,
        percent: 0,
        currentPly: null,
        currentGameIndex: kind === 'pgn' ? 1 : null,
        totalGames: kind === 'fen' ? 1 : 0,
      },
      startedAtUtc,
      finishedAtUtc: null,
      elapsedMs: 0,
      errorMessage: null,
      validationIssues: [],
      fenSideToMove: null,
      fenTerminalMeta: null,
      fenEvaluation: null,
      fenBestMoveUci: null,
      report: null,
      batchReports: null,
      batchSummary: null,
      integrityCheck: null,
      engineMeta: null,
    };

    this.activeJobId = jobId;
    try {
      const completionPromise = this.runJob({
        snapshot,
        abortController,
        kind,
        content,
        inputSha256,
        budget,
      });
      this.storeJob(snapshot, abortController, completionPromise, nowMs, null);
      this.inputKeyToJobId.set(inputKey, {
        jobId,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + this.dedupWindowMs,
      });
      this.pruneExpiredEntries(nowMs);
      return { ok: true, statusCode: 202, job: cloneSnapshot(snapshot) };
    } finally {
      this.startingJobLock = false;
    }
  }

  private storeJob(
    snapshot: V9JobSnapshot,
    abortController: AbortController,
    completionPromise: Promise<V9JobSnapshot>,
    createdAtMs: number,
    finishedAtMs: number | null,
  ): void {
    this.jobs.set(snapshot.jobId, {
      snapshot,
      abortController,
      activeAdapter: null,
      completionPromise,
      createdAtMs,
      finishedAtMs,
    });
    this.pruneExpiredEntries(createdAtMs);
  }

  private async runJob(params: {
    snapshot: V9JobSnapshot;
    abortController: AbortController;
    kind: V9InputKind;
    content: string;
    inputSha256: string;
    budget: V9NormalizedBudget;
  }): Promise<V9JobSnapshot> {
    const startMs = this.nowFn();
    const { snapshot, abortController, kind, content, inputSha256, budget } = params;
    const internalJob = this.jobs.get(snapshot.jobId);
    const adapter = this.adapterFactory(budget);
    if (internalJob) internalJob.activeAdapter = adapter;

    const engineBudget: EngineBudget = {
      ...(budget.maxDepth !== undefined ? { maxDepth: budget.maxDepth } : {}),
      ...(budget.moveTimeMs !== undefined ? { moveTimeMs: budget.moveTimeMs } : {}),
      ...(budget.maxNodes !== undefined ? { maxNodes: budget.maxNodes } : {}),
      wallTimeoutMs: budget.wallTimeoutMs,
    };

    try {
      await adapter.init();
      const initRecord = adapter.getEngineRecord();
      snapshot.engineMeta = {
        idName: initRecord.identity.idName,
        version: initRecord.identity.version,
        runtimeKind: initRecord.identity.runtimeKind,
        flavor: budget.flavor,
      };

      if (kind === 'fen') {
        const fenCheck = validateFenStrict(content);
        const fen = fenCheck.fen!;
        snapshot.fenSideToMove = fenCheck.fields?.sideToMove ?? extractSideToMoveFromFen(fen);
        snapshot.progress.totalPositions = 1;
        snapshot.progress.totalGames = 1;

        if (abortController.signal.aborted) {
          snapshot.status = 'cancelled';
          snapshot.errorMessage = 'تم إلغاء التحليل من قِبل المستخدم.';
          return snapshot;
        }
        if (fenCheck.terminal) {
          const term = buildTerminalEvaluation(fenCheck.terminal, snapshot.fenSideToMove);
          snapshot.fenTerminalMeta = term.meta;
          snapshot.fenEvaluation = term.evaluation;
          snapshot.fenBestMoveUci = null;
          snapshot.progress = {
            completedPositions: 1,
            totalPositions: 1,
            percent: 100,
            currentPly: null,
            currentGameIndex: null,
            totalGames: 1,
          };
          if (!term.evaluation) {
            snapshot.status = 'partial_failed';
            snapshot.errorMessage = 'وضعية نهائية تعذر استخراج الدور الفعلي منها دون تخمين.';
          } else {
            snapshot.status = 'completed';
          }
          return snapshot;
        }

        const evalRes = await adapter.analyzeFen(fen, engineBudget);
        if (abortController.signal.aborted) {
          snapshot.status = 'cancelled';
          snapshot.errorMessage = 'تم إلغاء التحليل من قِبل المستخدم.';
          return snapshot;
        }
        if (!evalRes.ok || !evalRes.evaluation) {
          snapshot.status = 'failed';
          snapshot.errorMessage = evalRes.error?.message ?? 'تعذر تقييم الوضعية عبر Stockfish 19 WASM.';
          return snapshot;
        }
        snapshot.fenEvaluation = evalRes.evaluation;
        snapshot.fenBestMoveUci = evalRes.bestMoveUci ?? null;
        snapshot.progress = {
          completedPositions: 1,
          totalPositions: 1,
          percent: 100,
          currentPly: null,
          currentGameIndex: null,
          totalGames: 1,
        };
        snapshot.status = 'completed';
        snapshot.engineMeta = {
          idName: evalRes.engine.identity.idName,
          version: evalRes.engine.identity.version,
          runtimeKind: evalRes.engine.identity.runtimeKind,
          flavor: budget.flavor,
        };
        return snapshot;
      }

      // PGN Full Batch Pipeline: Validation -> Stockfish 19 WASM -> Scoring -> AnalysisReportV9[] + IntegrityGate
      const pgnCheck = validatePgnStrict(content);
      const games = pgnCheck.games;
      const totalPositions = games.reduce((acc, g) => acc + g.moves.length + 1, 0);
      let completedPositions = 0;

      snapshot.progress = {
        completedPositions: 0,
        totalPositions,
        percent: 0,
        currentPly: 0,
        currentGameIndex: 1,
        totalGames: games.length,
      };

      const batchReports: V9BatchGameReport[] = [];
      let lastEngineRecord: EngineRecordV9 = adapter.getEngineRecord();
      let completedGames = 0;
      let partialFailedGames = 0;
      let invalidGames = 0;

      for (const game of games) {
        snapshot.progress.currentGameIndex = game.gameIndex;
        const evalByIndex = new Map<number, PositionEvaluationV9 | null>();
        const errors: ErrorRecordV9[] = [];

        const positions: Array<{ index: number; fen: string; isLast: boolean }> = [
          { index: 0, fen: game.initialFen, isLast: game.moves.length === 0 },
          ...game.moves.map((m, idx) => ({
            index: idx + 1,
            fen: m.fenAfter,
            isLast: idx === game.moves.length - 1,
          })),
        ];

        for (const pos of positions) {
          if (abortController.signal.aborted) {
            errors.push({
              code: 'CANCELLED',
              message: 'Analysis cancelled by user before completion.',
              ply: pos.index > 0 ? pos.index : null,
            });
            break;
          }

          snapshot.progress.currentPly = pos.index;
          const checkPos = validateFenStrict(pos.fen);
          const actualSide = checkPos.fields?.sideToMove ?? extractSideToMoveFromFen(pos.fen);

          if (pos.isLast && game.terminal) {
            const term = buildTerminalEvaluation(game.terminal, actualSide);
            if (term.evaluation) {
              evalByIndex.set(pos.index, term.evaluation);
            } else {
              evalByIndex.set(pos.index, null);
              errors.push({
                code: 'TERMINAL_SIDE_TO_MOVE_UNKNOWN',
                message: 'Could not extract sideToMove for terminal position without guessing.',
                ply: pos.index > 0 ? pos.index : 1,
              });
            }
          } else if (checkPos.terminal) {
            const term = buildTerminalEvaluation(checkPos.terminal, actualSide);
            if (term.evaluation) {
              evalByIndex.set(pos.index, term.evaluation);
            } else {
              evalByIndex.set(pos.index, null);
              errors.push({
                code: 'TERMINAL_SIDE_TO_MOVE_UNKNOWN',
                message: 'Could not extract sideToMove for terminal position without guessing.',
                ply: pos.index > 0 ? pos.index : 1,
              });
            }
          } else {
            const res = await adapter.analyzeFen(pos.fen, engineBudget);
            lastEngineRecord = res.engine;
            if (abortController.signal.aborted) {
              errors.push({
                code: 'CANCELLED',
                message: 'Analysis cancelled by user before completion.',
                ply: pos.index > 0 ? pos.index : null,
              });
              break;
            }
            if (!res.ok || !res.evaluation) {
              evalByIndex.set(pos.index, null);
              errors.push({
                code: res.error?.code ?? 'ENGINE_ERROR',
                message: res.error?.message ?? `Engine failed at game #${game.gameIndex} position index ${pos.index}.`,
                ply: pos.index > 0 ? pos.index : 1,
              });
            } else {
              evalByIndex.set(pos.index, res.evaluation);
            }
          }

          completedPositions += 1;
          snapshot.progress.completedPositions = completedPositions;
          snapshot.progress.percent = totalPositions > 0 ? Math.round((completedPositions / totalPositions) * 100) : 100;
        }

        const moves: MoveRecordV9[] = [];
        const failedPlies: number[] = [];

        for (let i = 0; i < game.moves.length; i += 1) {
          const mv = game.moves[i];
          const evalBefore = evalByIndex.get(i) ?? null;
          const evalAfter = evalByIndex.get(i + 1) ?? null;
          const rec = buildMoveRecordV9({
            ply: mv.ply,
            sideToMove: mv.sideToMove,
            uci: mv.uci,
            san: mv.san,
            fenBefore: mv.fenBefore,
            fenAfter: mv.fenAfter,
            evalBefore,
            evalAfter,
            isPromotion: mv.isPromotion,
          });
          moves.push(rec);
          if (evalBefore === null || evalAfter === null) {
            failedPlies.push(mv.ply);
          }
        }

        const report = buildAnalysisReportV9({
          engine: lastEngineRecord,
          validated: true,
          pgnSha256: inputSha256,
          initialFen: game.initialFen,
          expectedPlyCount: game.expectedPlyCount,
          moves,
          failedPlies,
          errors,
          source: games.length > 1
            ? `chesslab-v9-backend-api:${budget.flavor}:batch#${game.gameIndex}/${games.length}`
            : `chesslab-v9-backend-api:${budget.flavor}`,
        });
        const gate = validateReportIntegrity(report);
        const batchEntry: V9BatchGameReport = {
          gameIndex: game.gameIndex,
          headers: game.headers,
          initialFen: game.initialFen,
          expectedPlyCount: game.expectedPlyCount,
          status: report.status,
          report,
          integrityCheck: {
            ok: gate.ok,
            violationCount: gate.violations.length,
            violations: gate.violations,
          },
        };
        batchReports.push(batchEntry);

        if (report.status === 'complete' && gate.ok) completedGames += 1;
        else if (report.status === 'invalid_input') invalidGames += 1;
        else partialFailedGames += 1;

        if (abortController.signal.aborted) break;
      }

      const firstEntry = batchReports[0] ?? null;
      snapshot.report = firstEntry?.report ?? null;
      snapshot.integrityCheck = firstEntry?.integrityCheck ?? null;
      snapshot.batchReports = batchReports;
      snapshot.batchSummary = {
        totalGames: games.length,
        completedGames,
        partialFailedGames,
        invalidGames,
        allComplete: completedGames === games.length && partialFailedGames === 0 && invalidGames === 0,
      };
      snapshot.engineMeta = {
        idName: lastEngineRecord.identity.idName,
        version: lastEngineRecord.identity.version,
        runtimeKind: lastEngineRecord.identity.runtimeKind,
        flavor: budget.flavor,
      };

      if (abortController.signal.aborted) {
        snapshot.status = 'cancelled';
        snapshot.errorMessage = 'تم إلغاء التحليل من قِبل المستخدم قبل الاكتمال.';
      } else if (snapshot.batchSummary.allComplete) {
        snapshot.status = 'completed';
      } else {
        snapshot.status = 'partial_failed';
        const firstErr = batchReports.flatMap((b) => b.report.errors)[0];
        snapshot.errorMessage =
          firstErr?.message ??
          `اكتملت ${completedGames} من أصل ${games.length} مباراة مع وجود نقلات متعذرة أو مخالفات سلامة.`;
      }
      return snapshot;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (abortController.signal.aborted) {
        snapshot.status = 'cancelled';
        snapshot.errorMessage = 'تم إلغاء التحليل من قِبل المستخدم.';
      } else {
        snapshot.status = 'failed';
        snapshot.errorMessage = msg;
      }
      return snapshot;
    } finally {
      const doneMs = this.nowFn();
      if (internalJob) {
        internalJob.activeAdapter = null;
        internalJob.finishedAtMs = doneMs;
      }
      if (this.activeJobId === snapshot.jobId) {
        this.activeJobId = null;
      }
      if (snapshot.status !== 'completed') {
        this.removeDedupPointersForJob(snapshot.jobId);
      }
      snapshot.elapsedMs = doneMs - startMs;
      snapshot.finishedAtUtc = new Date(doneMs).toISOString();
      try {
        await adapter.close();
      } catch {
        // Ignore cleanup errors
      }
      this.pruneExpiredEntries(doneMs);
    }
  }
}

export const defaultV9AnalysisService = new V9AnalysisService();
