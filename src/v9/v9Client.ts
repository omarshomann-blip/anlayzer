/**
 * ChessLab V9 — Release Hardening: Browser-Safe V9 Client
 *
 * Strictly zero Node.js imports and zero direct imports of server-side v9/ modules.
 * Communicates solely with the backend Express API (/api/v9/*) and treats
 * AnalysisReportV9 as the single authoritative source of truth (no recalculation!).
 */

export type V9RuntimeKind = 'native' | 'wasm' | 'remote_api' | 'unknown';
export type V9AnalysisStatus = 'complete' | 'partial_failed' | 'invalid_input';
export type V9JobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial_failed'
  | 'invalid_input'
  | 'cancelled'
  | 'failed';

export interface V9ValidationIssue {
  code: string;
  message: string;
  ply: number | null;
  gameIndex: number | null;
  line: number | null;
  column: number | null;
  token: string | null;
}

export interface V9WdlPermille {
  win: number;
  draw: number;
  loss: number;
}

export type V9PositionScore =
  | { kind: 'cp'; cpWhite: number }
  | { kind: 'mate'; mateInWhite: number }
  | { kind: 'terminal'; outcome: 'white_wins' | 'black_wins' | 'draw'; reason: string };

export interface V9PositionEvaluation {
  score: V9PositionScore;
  wdlWhite: V9WdlPermille | null;
  expectedScorePctWhite: number | null;
  expectedScoreSource: 'wdl_exact' | 'mate_exact' | 'terminal_exact' | 'unavailable';
  depth: number;
  nodes: number | null;
  pv: string[];
  stockfishEvaluated: boolean;
}

export interface V9TerminalMeta {
  outcome: 'white_wins' | 'black_wins' | 'draw';
  reason: string;
  sideToMove: 'w' | 'b' | null;
  sideToMoveAvailable: boolean;
  source: 'fen_field' | 'explicit_arg' | 'unavailable';
}

export interface V9MoveRecord {
  ply: number;
  sideToMove: 'w' | 'b';
  uci: string;
  san: string;
  fenBefore: string;
  fenAfter: string;
  evalBefore: V9PositionEvaluation | null;
  evalAfter: V9PositionEvaluation | null;
  lossTransitionKind: string;
  rawMoverExpectedScoreDeltaPct: number | null;
  expectedScoreLossPct: number | null;
  cpLoss: number | null;
  classification: null;
  isPromotion: boolean;
}

export interface V9EngineRecord {
  identity: {
    idName: string | null;
    version: string | null;
    runtimeKind: V9RuntimeKind;
    uciShowWdlSupported: boolean | null;
  };
  binaryFingerprint: {
    sha256: string | null;
    artifactName: string | null;
    sizeBytes: number | null;
    verified: boolean;
  };
  runtimeSettings: {
    threadsActual: number | null;
    hashMbActual: number | null;
    multiPvActual: number | null;
    uciShowWdlEnabled: boolean | null;
    syzygyEnabled: boolean | null;
    searchLimitType: string | null;
    searchLimitValue: number | null;
    settingsFingerprintSha256: string | null;
  };
}

export interface V9AnalysisReport {
  contractVersion: '9.0.0';
  status: V9AnalysisStatus;
  engine: V9EngineRecord;
  input: {
    validated: boolean;
    pgnSha256: string | null;
    initialFen: string | null;
    expectedPlyCount: number | null;
  };
  completeness: {
    analyzedPlyCount: number;
    expectedPlyCount: number | null;
    failedPlies: number[];
  };
  moves: V9MoveRecord[];
  summary: {
    analysisComplete: boolean;
    accuracyStatus: 'PENDING_SPEC_AND_VALIDATION' | 'APPROVED';
    whiteAccuracyPct: number | null;
    blackAccuracyPct: number | null;
    moveCountByStatus: {
      analyzed: number;
      failed: number;
    };
  };
  errors: Array<{
    code: string;
    message: string;
    ply: number | null;
  }>;
  provenance: {
    paramsVersion: string;
    paramsSha256: string;
    analyzedAtUtc: string;
    source: string;
  };
}

export interface V9BatchGameReport {
  gameIndex: number;
  headers: Record<string, string>;
  initialFen: string;
  expectedPlyCount: number;
  status: V9AnalysisStatus;
  report: V9AnalysisReport;
  integrityCheck: {
    ok: boolean;
    violationCount: number;
    violations: Array<{ ruleId: string; path: string; message: string }>;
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
  kind: 'pgn' | 'fen';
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
  validationIssues: V9ValidationIssue[];
  fenSideToMove: 'w' | 'b' | null;
  fenTerminalMeta: V9TerminalMeta | null;
  fenEvaluation: V9PositionEvaluation | null;
  fenBestMoveUci: string | null;
  report: V9AnalysisReport | null;
  batchReports: V9BatchGameReport[] | null;
  batchSummary: V9BatchSummary | null;
  integrityCheck: {
    ok: boolean;
    violationCount: number;
    violations: Array<{ ruleId: string; path: string; message: string }>;
  } | null;
  engineMeta: {
    idName: string | null;
    version: string | null;
    runtimeKind: V9RuntimeKind;
    flavor: string;
  } | null;
}

export interface V9ValidationResponse {
  kind: 'pgn' | 'fen';
  ok: boolean;
  rawSha256: string;
  fenResult?: {
    valid: boolean;
    fen: string | null;
    fields: {
      piecePlacement: string;
      sideToMove: 'w' | 'b';
      castling: string;
      enPassant: string;
      halfmoveClock: number;
      fullmoveNumber: number;
    } | null;
    inCheck: boolean;
    terminal: { outcome: 'white_wins' | 'black_wins' | 'draw'; reason: string } | null;
    errors: V9ValidationIssue[];
  };
  pgnResult?: {
    status: 'valid' | 'partial_invalid' | 'invalid_input';
    gameCount: number;
    validGameCount: number;
    invalidGameCount: number;
    errors: V9ValidationIssue[];
  };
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
    wasmFlavors: string[];
    defaultWasmFlavor: string;
    nativeAvailable: boolean;
    nativeReason: string;
  };
  activeJobId: string | null;
  storedJobCount: number;
  dedupKeyCount?: number;
  retentionPolicy?: {
    maxStoredJobs: number;
    maxDedupKeys: number;
    dedupWindowMs: number;
    jobRetentionMs: number;
    maxPgnPlies: number;
    maxBatchGames: number;
    maxBatchTotalPlies: number;
  };
}

export interface V9SavedReportEntry {
  id: string;
  savedAtUtc: string;
  label: string;
  contractVersion: '9.0.0';
  engineFingerprint: string | null;
  settingsFingerprint: string | null;
  report: V9AnalysisReport;
}

export interface V9SaveResult {
  ok: boolean;
  error: string | null;
  quotaExceeded: boolean;
  reports: V9SavedReportEntry[];
}

export interface V9ImportResult {
  ok: boolean;
  error: string | null;
  report: V9AnalysisReport | null;
}

export interface V9BudgetRequest {
  maxDepth?: number;
  moveTimeMs?: number;
  maxNodes?: number;
  wallTimeoutMs?: number;
  multiPv?: number;
  flavor?: string;
}

const V9_SAVED_REPORTS_KEY = 'chesslab_v9_saved_reports_v1';
const MAX_SAVED_REPORTS = 15;

export async function fetchV9Status(signal?: AbortSignal): Promise<V9SystemStatus> {
  const res = await fetch('/api/v9/status', { signal });
  if (!res.ok) {
    throw new Error(`تعذر قراءة حالة V9 (HTTP ${res.status}).`);
  }
  return (await res.json()) as V9SystemStatus;
}

export async function validateV9Input(
  kind: 'pgn' | 'fen',
  content: string,
  signal?: AbortSignal,
): Promise<V9ValidationResponse> {
  const res = await fetch('/api/v9/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, content }),
    signal,
  });
  const payload = (await res.json().catch(() => ({}))) as V9ValidationResponse & {
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.message || payload.error || `تعذر التحقق من المدخل (HTTP ${res.status}).`);
  }
  return payload;
}

export async function startV9Analysis(params: {
  kind: 'pgn' | 'fen';
  content: string;
  budget?: V9BudgetRequest;
  signal?: AbortSignal;
}): Promise<V9JobSnapshot> {
  const res = await fetch('/api/v9/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: params.kind,
      content: params.content,
      budget: params.budget,
    }),
    signal: params.signal,
  });
  const payload = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    job?: V9JobSnapshot;
    message?: string;
    error?: string;
  };
  if (!res.ok || !payload.job) {
    throw new Error(payload.message || payload.error || `تعذر بدء تحليل V9 (HTTP ${res.status}).`);
  }
  return payload.job;
}

export async function fetchV9Job(jobId: string, signal?: AbortSignal): Promise<V9JobSnapshot> {
  const res = await fetch(`/api/v9/jobs/${encodeURIComponent(jobId)}`, { signal });
  const payload = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    job?: V9JobSnapshot;
    message?: string;
  };
  if (!res.ok || !payload.job) {
    throw new Error(payload.message || `تعذر جلب حالة المهمة ${jobId} (HTTP ${res.status}).`);
  }
  return payload.job;
}

export async function cancelV9Job(jobId: string): Promise<{ ok: boolean; cancelled: boolean }> {
  const res = await fetch(`/api/v9/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const payload = (await res.json().catch(() => ({ ok: false, cancelled: false }))) as {
    ok?: boolean;
    cancelled?: boolean;
  };
  return { ok: Boolean(payload.ok), cancelled: Boolean(payload.cancelled) };
}

export async function pollV9JobUntilDone(params: {
  jobId: string;
  onUpdate: (job: V9JobSnapshot) => void;
  signal?: AbortSignal;
  intervalMs?: number;
}): Promise<V9JobSnapshot> {
  const intervalMs = params.intervalMs ?? 350;
  for (;;) {
    if (params.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const snap = await fetchV9Job(params.jobId, params.signal);
    params.onUpdate(snap);
    if (snap.status !== 'queued' && snap.status !== 'running') {
      return snap;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, intervalMs);
      const onAbort = () => {
        window.clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      params.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

// ---------------------------------------------------------------------------
// Pure display formatters (zero mathematical recalculation!)
// ---------------------------------------------------------------------------

export function formatScoreV9(evaluation: V9PositionEvaluation | null): string {
  if (!evaluation) return '—';
  const s = evaluation.score;
  if (s.kind === 'cp') {
    const sign = s.cpWhite > 0 ? '+' : '';
    return `${sign}${s.cpWhite} cp`;
  }
  if (s.kind === 'mate') {
    const sign = s.mateInWhite > 0 ? '+' : '';
    return `M${sign}${s.mateInWhite}`;
  }
  if (s.outcome === 'white_wins') return '1-0 (نهائية)';
  if (s.outcome === 'black_wins') return '0-1 (نهائية)';
  return '½-½ (تعادل)';
}

export function formatWdlWhite(evaluation: V9PositionEvaluation | null): string {
  if (!evaluation || !evaluation.wdlWhite) return '—';
  const { win, draw, loss } = evaluation.wdlWhite;
  return `${win}/${draw}/${loss}`;
}

export function formatPct(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return `${val.toFixed(1)}%`;
}

export function formatCpLoss(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return `${val} cp`;
}

export function formatValidationIssueAr(issue: V9ValidationIssue): string {
  const loc: string[] = [];
  if (issue.gameIndex !== null) loc.push(`مباراة #${issue.gameIndex}`);
  if (issue.line !== null) loc.push(`سطر ${issue.line}`);
  if (issue.column !== null) loc.push(`عمود ${issue.column}`);
  if (issue.ply !== null) loc.push(`نقلة ${issue.ply}`);
  const locStr = loc.length > 0 ? ` [${loc.join('، ')}]` : '';
  return `${issue.code}${locStr}: ${issue.message}`;
}

const TRANSITION_LABELS_AR: Record<string, string> = {
  cp_to_cp: 'CP→CP',
  cp_to_mate_for: 'CP→مات لصالحك',
  cp_to_mate_against: 'CP→مات ضدك',
  mate_for_to_cp: 'مات لصالحك→CP',
  mate_for_to_mate_for: 'مات→مات',
  mate_for_to_mate_against: 'انقلاب مات',
  mate_against_to_cp: 'نجاة من مات',
  mate_against_to_mate_for: 'انقلاب لصالحك',
  mate_against_to_mate_against: 'مات ضدك',
  to_terminal: 'نهاية',
  from_terminal: 'من نهاية',
  unavailable: 'غير متاح',
};

export function formatTransitionKindAr(kind: string): string {
  return TRANSITION_LABELS_AR[kind] ?? kind;
}

// ---------------------------------------------------------------------------
// Strict Report Validation, Quota-Safe Local Save, Export & Import
// (Isolated local-only storage — NO fake cross-device cloud sync claims!)
// ---------------------------------------------------------------------------

export function isValidV9ReportShape(val: unknown): val is V9AnalysisReport {
  if (!val || typeof val !== 'object') return false;
  const r = val as Partial<V9AnalysisReport>;
  if (r.contractVersion !== '9.0.0') return false;
  if (r.status !== 'complete' && r.status !== 'partial_failed' && r.status !== 'invalid_input') return false;
  if (!r.engine || !r.engine.identity || !r.engine.binaryFingerprint || !r.engine.runtimeSettings) return false;
  if (!r.input || typeof r.input.validated !== 'boolean') return false;
  if (!r.completeness || typeof r.completeness.analyzedPlyCount !== 'number' || !Array.isArray(r.completeness.failedPlies)) {
    return false;
  }
  if (!Array.isArray(r.moves)) return false;
  if (!r.summary || typeof r.summary.analysisComplete !== 'boolean') return false;
  if (!Array.isArray(r.errors)) return false;
  if (!r.provenance || typeof r.provenance.paramsSha256 !== 'string' || typeof r.provenance.analyzedAtUtc !== 'string') {
    return false;
  }
  return true;
}

export function parseImportedV9ReportJson(rawText: string): V9ImportResult {
  if (!rawText || !rawText.trim()) {
    return { ok: false, error: 'الملف المستورد فارغ.', report: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'تعذر قراءة الملف: صيغة JSON غير صالحة.', report: null };
  }
  // Support wrapped saved entry OR raw AnalysisReportV9
  const candidate =
    parsed && typeof parsed === 'object' && 'report' in parsed
      ? (parsed as { report: unknown }).report
      : parsed;

  if (!isValidV9ReportShape(candidate)) {
    return {
      ok: false,
      error: 'الملف لا يطابق عقد AnalysisReportV9 (contractVersion 9.0.0 أو الحقول الأساسية مفقودة).',
      report: null,
    };
  }
  return { ok: true, error: null, report: candidate };
}

function reportDedupSignature(r: V9AnalysisReport): string {
  return [
    r.input.pgnSha256 ?? 'no-pgn',
    r.engine.binaryFingerprint.sha256 ?? 'no-bin',
    r.engine.runtimeSettings.settingsFingerprintSha256 ?? 'no-settings',
    r.provenance.paramsSha256,
    r.provenance.analyzedAtUtc,
  ].join('|');
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number };
  return e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22 || e.code === 1014;
}

export function listSavedV9Reports(): V9SavedReportEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(V9_SAVED_REPORTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is V9SavedReportEntry =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as V9SavedReportEntry).id === 'string' &&
        isValidV9ReportShape((item as V9SavedReportEntry).report),
    );
  } catch {
    return [];
  }
}

export function saveV9ReportLocally(label: string, report: V9AnalysisReport): V9SaveResult {
  if (!isValidV9ReportShape(report)) {
    return {
      ok: false,
      error: 'لا يمكن حفظ تقرير لا يطابق عقد AnalysisReportV9.',
      quotaExceeded: false,
      reports: listSavedV9Reports(),
    };
  }

  const existing = listSavedV9Reports();
  const id = `v9r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const entry: V9SavedReportEntry = {
    id,
    savedAtUtc: new Date().toISOString(),
    label: label.trim() || 'تقرير V9',
    contractVersion: report.contractVersion,
    engineFingerprint: report.engine.binaryFingerprint.sha256,
    settingsFingerprint: report.engine.runtimeSettings.settingsFingerprintSha256,
    report,
  };

  const targetSig = reportDedupSignature(report);
  const candidate = [entry, ...existing.filter((e) => reportDedupSignature(e.report) !== targetSig)].slice(
    0,
    MAX_SAVED_REPORTS,
  );

  if (typeof window === 'undefined') {
    return { ok: true, error: null, quotaExceeded: false, reports: candidate };
  }

  // Try saving full list; on QuotaExceededError, never corrupt existing entries silently!
  try {
    window.localStorage.setItem(V9_SAVED_REPORTS_KEY, JSON.stringify(candidate));
    return { ok: true, error: null, quotaExceeded: false, reports: candidate };
  } catch (err) {
    if (isQuotaError(err)) {
      return {
        ok: false,
        error: 'مساحة التخزين المحلي (localStorage) ممتلئة. صدّر التقارير القديمة كملفات JSON أو احذف بعضها ثم أعد المحاولة.',
        quotaExceeded: true,
        reports: existing,
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'تعذر حفظ التقرير محليًا.',
      quotaExceeded: false,
      reports: existing,
    };
  }
}

export function deleteSavedV9Report(id: string): V9SavedReportEntry[] {
  const next = listSavedV9Reports().filter((e) => e.id !== id);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(V9_SAVED_REPORTS_KEY, JSON.stringify(next));
    } catch {
      // Preserve UI list cleanly if storage write is blocked
    }
  }
  return next;
}

export function downloadV9ReportJson(report: V9AnalysisReport, label = 'chesslab-v9-report'): void {
  const safeName = label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'chesslab-v9-report';
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
