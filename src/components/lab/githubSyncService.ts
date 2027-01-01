import type { HybridSettings } from '../../types/chess';
import { extractTextFilesFromZip } from '../../review/zipReader';
import { LAB_SCHEMA_VERSION, LAB_SCRIPT_REV } from './labConfig';
import type { LabBundleFile } from './labBundle';
import type {
  LabDigest,
  LabDriftReport,
  LabLearningRow,
  LabStatusManifest,
  LabSuiteMode,
  LabTokenScopeReport,
  LabWorkflowRun,
} from './labTypes';

export type LabGitHubSettings = Pick<
  HybridSettings,
  'githubOwner' | 'githubRepo' | 'githubBranch' | 'githubToken'
>;

export type ConflictResolutionChoice = 'use_local' | 'use_remote' | 'skip';

export interface LiveSyncDiffEntry {
  path: string;
  kind:
    | 'unchanged'
    | 'local_added'
    | 'local_modified'
    | 'local_deleted'
    | 'remote_added'
    | 'remote_modified'
    | 'remote_deleted'
    | 'conflict'
    | 'protected'
    | 'secret_blocked';
  localSha: string | null;
  remoteSha: string | null;
  baselineSha: string | null;
  protected: boolean;
  createIfMissingOnly: boolean;
  reason?: string;
}

export interface LiveSyncPlan {
  ok: boolean;
  repoKey: string;
  owner: string;
  repo: string;
  branch: string;
  branchExists: boolean;
  baseCommitSha: string | null;
  baseTreeSha: string | null;
  treeTruncated: boolean;
  entries: LiveSyncDiffEntry[];
  summary: {
    totalDiscoveredLocal: number;
    totalRemoteFiles: number;
    unchanged: number;
    localAdded: number;
    localModified: number;
    localDeleted: number;
    remoteAdded: number;
    remoteModified: number;
    remoteDeleted: number;
    conflicts: number;
    protectedDrift: number;
    protectedTotal: number;
    secretBlocked: number;
  };
  warnings: string[];
  error?: string;
  httpStatus?: number;
  errorCode?: string;
  originHost?: string;
  expectedHosts?: string[];
}

export interface LiveSyncStatus {
  ok: boolean;
  serverTokenConfigured: boolean;
  authSource: 'server_env' | 'request_header' | 'none';
  owner: string;
  repo: string;
  branch: string;
  defaultBranch?: string;
  repoAccessible: boolean;
  canPush: boolean;
  branchExists: boolean;
  branchProtected: boolean;
  headSha?: string | null;
  tokenKind: 'classic' | 'fine_grained' | 'unknown';
  scopes: string[];
  rateLimitRemaining?: number | null;
  rateLimitResetUtc?: string | null;
  warnings: string[];
  error?: string;
  httpStatus?: number;
  errorCode?: string;
  originHost?: string;
  expectedHosts?: string[];
}

export interface LiveSyncExecutionResult {
  ok: boolean;
  status: 'synced_verified' | 'partial' | 'conflict' | 'blocked_secret' | 'cancelled' | 'failed';
  operation: 'push' | 'pull' | 'rollback';
  jobId: string;
  repoKey: string;
  branch: string;
  baseCommitSha?: string | null;
  newCommitSha?: string | null;
  commitsCreated: number;
  blobsUploaded: number;
  filesVerified: number;
  filesChanged: number;
  skippedFiles: string[];
  protectedDriftFiles: string[];
  conflictedFiles: string[];
  missingFiles: string[];
  failedFiles: Array<{ path: string; status: number; reason: string }>;
  unverifiedFiles: string[];
  checkpointId?: string | null;
  fileResults: Array<{
    path: string;
    action: string;
    expectedSha?: string | null;
    verifiedSha?: string | null;
    verified: boolean;
    reason?: string;
  }>;
  summaryAr: string;
  error?: string;
  rateLimitRemaining?: number | null;
}

export interface LiveSyncCheckpointSummary {
  checkpointId: string;
  operation: 'push' | 'pull' | 'rollback' | 'pre_migration_backup';
  createdAtUtc: string;
  repoKey?: string;
  branch: string;
  baseCommitSha?: string | null;
  fileCount: number;
  note?: string;
}

const MAX_MOBILE_JSON_BYTES = 1_500_000;
const GITHUB_API_ORIGIN = 'https://api.github.com';
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const MAX_RETRY_AFTER_MS = 30_000;
const TRANSIENT_HTTP = new Set([502, 503, 504]);
const ACTUAL_WORKFLOW_MODES = [
  'test_telegram',
  'smoke',
  'core8',
  'anchor83',
  'all_ready',
  'judge_only',
  'holdout_verify',
  'full_pipeline',
] as const;

const SECRET_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{25,}\b/,
  /\bAIza[0-9A-Za-z_-]{32,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

function redactToken(text: string, token: string): string {
  let out = String(text || '');
  if (token && token.length >= 6) out = out.split(token).join('[REDACTED]');
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9_.-]{10,}/gi, 'Bearer [REDACTED]');
  return out;
}

function repoBase(settings: LabGitHubSettings): string {
  return `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(settings.githubOwner.trim())}/${encodeURIComponent(settings.githubRepo.trim())}`;
}

function apiHeaders(token: string, raw = false): Record<string, string> {
  const h: Record<string, string> = {
    Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token.trim()) {
    h.Authorization = `Bearer ${token.trim()}`;
  }
  return h;
}

function serverSyncHeaders(settings: LabGitHubSettings): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (settings.githubToken.trim()) {
    headers.Authorization = `Bearer ${settings.githubToken.trim()}`;
  }
  return headers;
}

function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(200, Math.round(secs * 1000)));
    }
    const dt = Date.parse(retryAfter);
    if (Number.isFinite(dt)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(200, dt - Date.now()));
    }
  }
  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  if (remaining === '0' && reset) {
    const resetMs = Number(reset) * 1000;
    if (Number.isFinite(resetMs)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(300, resetMs - Date.now()));
    }
  }
  return null;
}

function isRateLimitResponse(status: number, bodyText: string, headers: Headers): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('retry-after')) return true;
  if (headers.get('x-ratelimit-remaining') === '0') return true;
  const low = bodyText.toLowerCase();
  return (
    low.includes('secondary rate limit') ||
    low.includes('rate limit exceeded') ||
    low.includes('abuse detection')
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('SYNC_CANCELLED'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('SYNC_CANCELLED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  maxAttempts = 4,
  baseDelayMs = 350,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (init.signal?.aborted) {
      throw new Error('SYNC_CANCELLED');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onParentAbort = () => ctrl.abort();
    init.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const res = await fetchFn(url, {
        ...init,
        signal: ctrl.signal,
      });

      const isTransient = TRANSIENT_HTTP.has(res.status);
      let isRateLimited = res.status === 429;
      if (!isRateLimited && res.status === 403 && attempt < maxAttempts) {
        const preview = await res.clone().text().catch(() => '');
        isRateLimited = isRateLimitResponse(res.status, preview, res.headers);
      }

      if ((isTransient || isRateLimited) && attempt < maxAttempts) {
        const headerDelay = parseRetryAfterMs(res.headers);
        const jitter = Math.floor(Math.random() * 200);
        const backoff = Math.min(MAX_RETRY_AFTER_MS, baseDelayMs * Math.pow(2, attempt - 1) + jitter);
        await sleepAbortable(headerDelay ?? backoff, init.signal);
        continue;
      }
      return res;
    } catch (err) {
      if (init.signal?.aborted) {
        throw new Error('SYNC_CANCELLED');
      }
      lastErr = err;
      if (attempt < maxAttempts) {
        const jitter = Math.floor(Math.random() * 150);
        const backoff = Math.min(MAX_RETRY_AFTER_MS, baseDelayMs * Math.pow(2, attempt - 1) + jitter);
        await sleepAbortable(backoff, init.signal);
        continue;
      }
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onParentAbort);
    }
  }
  throw lastErr ?? new Error('Failed to fetch');
}

async function fetchPaginatedGitHubJson<T>(
  fetchFn: typeof fetch,
  initialUrl: string,
  headers: Record<string, string>,
  extract: (data: unknown) => T[],
  maxPages = 5,
): Promise<{ ok: boolean; status: number; items: T[]; errorText?: string }> {
  const items: T[] = [];
  let nextUrl: string | null = initialUrl;
  let lastStatus = 0;

  for (let page = 0; page < maxPages && nextUrl; page++) {
    const res = await fetchWithRetry(fetchFn, nextUrl, {
      method: 'GET',
      cache: 'no-store',
      headers,
    });
    lastStatus = res.status;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: res.status, items, errorText: txt.slice(0, 160) };
    }
    const data = await res.json().catch(() => null);
    items.push(...extract(data));
    const linkHeader = res.headers.get('link') || '';
    const m = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
    if (m) {
      try {
        const parsed = new URL(m[1]);
        nextUrl = parsed.origin === GITHUB_API_ORIGIN ? parsed.toString() : null;
      } catch {
        nextUrl = null;
      }
    } else {
      nextUrl = null;
    }
  }
  return { ok: true, status: lastStatus, items };
}

export function isLabConfigured(settings: LabGitHubSettings): boolean {
  return Boolean(settings.githubOwner.trim() && settings.githubRepo.trim() && settings.githubToken.trim());
}

export async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// ---------- Server-Backed Live Atomic GitHub Sync API Client ----------

function buildEmptyPlanSummary(): LiveSyncPlan['summary'] {
  return {
    totalDiscoveredLocal: 0,
    totalRemoteFiles: 0,
    unchanged: 0,
    localAdded: 0,
    localModified: 0,
    localDeleted: 0,
    remoteAdded: 0,
    remoteModified: 0,
    remoteDeleted: 0,
    conflicts: 0,
    protectedDrift: 0,
    protectedTotal: 0,
    secretBlocked: 0,
  };
}

function normalizeSyncExecutionResult(
  raw: Partial<LiveSyncExecutionResult> & { message?: string },
  fallback: {
    operation: LiveSyncExecutionResult['operation'];
    repoKey: string;
    branch: string;
  },
): LiveSyncExecutionResult {
  const errText =
    typeof raw.error === 'string' && raw.error
      ? raw.error
      : typeof raw.message === 'string' && raw.message
        ? raw.message
        : undefined;
  return {
    ok: Boolean(raw.ok),
    status: raw.status ?? 'failed',
    operation: raw.operation ?? fallback.operation,
    jobId: typeof raw.jobId === 'string' ? raw.jobId : `err_${Date.now()}`,
    repoKey: typeof raw.repoKey === 'string' ? raw.repoKey : fallback.repoKey,
    branch: typeof raw.branch === 'string' ? raw.branch : fallback.branch,
    baseCommitSha: raw.baseCommitSha ?? null,
    newCommitSha: raw.newCommitSha ?? null,
    commitsCreated: typeof raw.commitsCreated === 'number' ? raw.commitsCreated : 0,
    blobsUploaded: typeof raw.blobsUploaded === 'number' ? raw.blobsUploaded : 0,
    filesVerified: typeof raw.filesVerified === 'number' ? raw.filesVerified : 0,
    filesChanged: typeof raw.filesChanged === 'number' ? raw.filesChanged : 0,
    skippedFiles: Array.isArray(raw.skippedFiles) ? raw.skippedFiles : [],
    protectedDriftFiles: Array.isArray(raw.protectedDriftFiles) ? raw.protectedDriftFiles : [],
    conflictedFiles: Array.isArray(raw.conflictedFiles) ? raw.conflictedFiles : [],
    missingFiles: Array.isArray(raw.missingFiles) ? raw.missingFiles : [],
    failedFiles: Array.isArray(raw.failedFiles) ? raw.failedFiles : [],
    unverifiedFiles: Array.isArray(raw.unverifiedFiles) ? raw.unverifiedFiles : [],
    checkpointId: raw.checkpointId ?? null,
    fileResults: Array.isArray(raw.fileResults) ? raw.fileResults : [],
    summaryAr:
      typeof raw.summaryAr === 'string' && raw.summaryAr
        ? raw.summaryAr
        : errText || 'فشلت العملية دون تفاصيل إضافية من الخادم.',
    error: errText,
    rateLimitRemaining: raw.rateLimitRemaining ?? null,
  };
}

export async function fetchServerSyncStatus(
  settings: LabGitHubSettings,
  branch: string,
): Promise<LiveSyncStatus> {
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const cleanBranch = branch.trim() || 'main';
  try {
    const res = await fetch('/api/github-sync/status', {
      method: 'POST',
      headers: serverSyncHeaders(settings),
      body: JSON.stringify({
        owner,
        repo,
        branch: cleanBranch,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<LiveSyncStatus> & {
      message?: string;
      originHost?: string;
      expectedHosts?: string[];
    };
    const errorCode =
      !res.ok && typeof data.error === 'string' && /^[A-Z0-9_]+$/.test(data.error)
        ? data.error
        : undefined;
    return {
      ok: Boolean(res.ok && data.ok),
      serverTokenConfigured: Boolean(data.serverTokenConfigured),
      authSource: data.authSource ?? 'none',
      owner: typeof data.owner === 'string' ? data.owner : owner,
      repo: typeof data.repo === 'string' ? data.repo : repo,
      branch: typeof data.branch === 'string' ? data.branch : cleanBranch,
      defaultBranch: data.defaultBranch,
      repoAccessible: Boolean(data.repoAccessible),
      canPush: Boolean(data.canPush),
      branchExists: Boolean(data.branchExists),
      branchProtected: Boolean(data.branchProtected),
      headSha: data.headSha ?? null,
      tokenKind: data.tokenKind ?? 'unknown',
      scopes: Array.isArray(data.scopes) ? data.scopes : [],
      rateLimitRemaining: data.rateLimitRemaining ?? null,
      rateLimitResetUtc: data.rateLimitResetUtc ?? null,
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      error: data.error || data.message || (!res.ok ? `HTTP ${res.status}` : undefined),
      httpStatus: res.status,
      errorCode,
      originHost: data.originHost,
      expectedHosts: Array.isArray(data.expectedHosts) ? data.expectedHosts : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      serverTokenConfigured: false,
      authSource: 'none',
      owner,
      repo,
      branch: cleanBranch,
      repoAccessible: false,
      canPush: false,
      branchExists: false,
      branchProtected: false,
      tokenKind: 'unknown',
      scopes: [],
      warnings: [],
      errorCode: 'NETWORK_ERROR',
      error: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken),
    };
  }
}

export async function planLiveGitHubSync(
  settings: LabGitHubSettings,
  branch: string,
  baseBranchForNew?: string,
): Promise<LiveSyncPlan> {
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const cleanBranch = branch.trim() || 'main';
  try {
    const res = await fetch('/api/github-sync/plan', {
      method: 'POST',
      headers: serverSyncHeaders(settings),
      body: JSON.stringify({
        owner,
        repo,
        branch: cleanBranch,
        ...(baseBranchForNew?.trim() ? { baseBranchForNew: baseBranchForNew.trim() } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<LiveSyncPlan> & {
      message?: string;
      originHost?: string;
      expectedHosts?: string[];
    };
    const errorCode =
      !res.ok && typeof data.error === 'string' && /^[A-Z0-9_]+$/.test(data.error)
        ? data.error
        : undefined;
    const errText =
      typeof data.message === 'string' && data.message
        ? data.error
          ? `${data.error}: ${data.message}`
          : data.message
        : data.error || (!res.ok ? `HTTP ${res.status}` : undefined);
    return {
      ok: Boolean(res.ok && data.ok),
      repoKey: typeof data.repoKey === 'string' ? data.repoKey : `${owner}/${repo}@${cleanBranch}`,
      owner: typeof data.owner === 'string' ? data.owner : owner,
      repo: typeof data.repo === 'string' ? data.repo : repo,
      branch: typeof data.branch === 'string' ? data.branch : cleanBranch,
      branchExists: Boolean(data.branchExists),
      baseCommitSha: data.baseCommitSha ?? null,
      baseTreeSha: data.baseTreeSha ?? null,
      treeTruncated: Boolean(data.treeTruncated),
      entries: Array.isArray(data.entries) ? data.entries : [],
      summary: data.summary ? { ...buildEmptyPlanSummary(), ...data.summary } : buildEmptyPlanSummary(),
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      error: errText,
      httpStatus: res.status,
      errorCode,
      originHost: data.originHost,
      expectedHosts: Array.isArray(data.expectedHosts) ? data.expectedHosts : undefined,
    };
  } catch (err) {
    const msg = redactToken(err instanceof Error ? err.message : String(err), settings.githubToken);
    return {
      ok: false,
      repoKey: `${owner}/${repo}@${cleanBranch}`,
      owner,
      repo,
      branch: cleanBranch,
      branchExists: false,
      baseCommitSha: null,
      baseTreeSha: null,
      treeTruncated: false,
      entries: [],
      summary: buildEmptyPlanSummary(),
      warnings: [],
      errorCode: 'NETWORK_ERROR',
      error: msg,
    };
  }
}

export async function executeLiveGitHubPush(params: {
  settings: LabGitHubSettings;
  branch: string;
  commitMessage?: string;
  createBranchFrom?: string;
  allowMainDirectPush?: boolean;
  includeDeletes?: boolean;
  confirmConflicts?: boolean;
  conflictResolutions?: Record<string, ConflictResolutionChoice>;
}): Promise<LiveSyncExecutionResult> {
  const { settings, branch, ...rest } = params;
  const cleanBranch = branch.trim() || 'main';
  const repoKey = `${settings.githubOwner.trim()}/${settings.githubRepo.trim()}@${cleanBranch}`;
  try {
    const res = await fetch('/api/github-sync/push', {
      method: 'POST',
      headers: serverSyncHeaders(settings),
      body: JSON.stringify({
        owner: settings.githubOwner.trim(),
        repo: settings.githubRepo.trim(),
        branch: cleanBranch,
        ...rest,
      }),
    });
    const data = (await res.json()) as Partial<LiveSyncExecutionResult> & { message?: string };
    return normalizeSyncExecutionResult(data, { operation: 'push', repoKey, branch: cleanBranch });
  } catch (err) {
    const msg = redactToken(err instanceof Error ? err.message : String(err), settings.githubToken);
    return normalizeSyncExecutionResult(
      {
        ok: false,
        status: 'failed',
        failedFiles: [{ path: '<network>', status: 0, reason: msg }],
        summaryAr: `تعذر الاتصال بخادم المزامنة المحلي: ${msg}`,
        error: msg,
      },
      { operation: 'push', repoKey, branch: cleanBranch },
    );
  }
}

export async function executeLiveGitHubPull(params: {
  settings: LabGitHubSettings;
  branch: string;
  confirmConflicts?: boolean;
  applyRemoteDeletes?: boolean;
  conflictResolutions?: Record<string, ConflictResolutionChoice>;
}): Promise<LiveSyncExecutionResult> {
  const { settings, branch, ...rest } = params;
  const cleanBranch = branch.trim() || 'main';
  const repoKey = `${settings.githubOwner.trim()}/${settings.githubRepo.trim()}@${cleanBranch}`;
  try {
    const res = await fetch('/api/github-sync/pull', {
      method: 'POST',
      headers: serverSyncHeaders(settings),
      body: JSON.stringify({
        owner: settings.githubOwner.trim(),
        repo: settings.githubRepo.trim(),
        branch: cleanBranch,
        ...rest,
      }),
    });
    const data = (await res.json()) as Partial<LiveSyncExecutionResult> & { message?: string };
    return normalizeSyncExecutionResult(data, { operation: 'pull', repoKey, branch: cleanBranch });
  } catch (err) {
    const msg = redactToken(err instanceof Error ? err.message : String(err), settings.githubToken);
    return normalizeSyncExecutionResult(
      {
        ok: false,
        status: 'failed',
        failedFiles: [{ path: '<network>', status: 0, reason: msg }],
        summaryAr: `تعذر الاتصال بخادم المزامنة المحلي: ${msg}`,
        error: msg,
      },
      { operation: 'pull', repoKey, branch: cleanBranch },
    );
  }
}

export async function cancelLiveGitHubSync(jobId?: string): Promise<{ ok: boolean; cancelled: boolean; jobId: string | null }> {
  try {
    const res = await fetch('/api/github-sync/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId }),
    });
    return (await res.json()) as { ok: boolean; cancelled: boolean; jobId: string | null };
  } catch {
    return { ok: false, cancelled: false, jobId: null };
  }
}

export async function listSyncCheckpoints(): Promise<{ ok: boolean; checkpoints: LiveSyncCheckpointSummary[] }> {
  try {
    const res = await fetch('/api/github-sync/checkpoints', { method: 'GET', cache: 'no-store' });
    const data = (await res.json()) as { ok: boolean; checkpoints?: LiveSyncCheckpointSummary[] };
    return { ok: Boolean(data.ok), checkpoints: Array.isArray(data.checkpoints) ? data.checkpoints : [] };
  } catch {
    return { ok: false, checkpoints: [] };
  }
}

export async function rollbackSyncCheckpoint(checkpointId: string): Promise<LiveSyncExecutionResult> {
  try {
    const res = await fetch('/api/github-sync/rollback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkpointId }),
    });
    const data = (await res.json()) as Partial<LiveSyncExecutionResult> & { message?: string };
    return normalizeSyncExecutionResult(data, { operation: 'rollback', repoKey: 'local', branch: 'local' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return normalizeSyncExecutionResult(
      {
        ok: false,
        status: 'failed',
        failedFiles: [{ path: checkpointId, status: 0, reason: msg }],
        summaryAr: `تعذر الاسترجاع: ${msg}`,
        error: msg,
      },
      { operation: 'rollback', repoKey: 'local', branch: 'local' },
    );
  }
}

// ---------- Direct Read / Actions Helpers ----------

async function fetchRawFile(
  settings: LabGitHubSettings,
  branch: string,
  filePath: string,
): Promise<{ ok: boolean; status: number; text: string; errorAr?: string }> {
  if (!isLabConfigured(settings)) {
    return { ok: false, status: 0, text: '', errorAr: 'أكمل إعدادات GitHub أولاً.' };
  }
  const enc = filePath.split('/').map(encodeURIComponent).join('/');
  const url = `${repoBase(settings)}/contents/${enc}?ref=${encodeURIComponent(branch || 'main')}`;
  try {
    const res = await fetchWithRetry(globalThis.fetch, url, {
      method: 'GET',
      cache: 'no-store',
      headers: apiHeaders(settings.githubToken, true),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        text: '',
        errorAr: res.status === 404 ? `الملف غير موجود على الفرع ${branch}` : `خطأ HTTP ${res.status}`,
      };
    }
    const text = await res.text();
    if (text.length > MAX_MOBILE_JSON_BYTES && filePath.endsWith('.json')) {
      return { ok: false, status: 413, text: '', errorAr: 'الملف كبير جداً على اتصال الهاتف.' };
    }
    return { ok: true, status: res.status, text };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      text: '',
      errorAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken),
    };
  }
}

export async function fetchStatusManifest(
  settings: LabGitHubSettings,
  branch: string,
): Promise<{ ok: boolean; manifest: LabStatusManifest | null; errorAr?: string }> {
  const res = await fetchRawFile(settings, branch, 'lab/state/status_manifest.json');
  if (!res.ok) return { ok: false, manifest: null, errorAr: res.errorAr };
  try {
    const parsed = JSON.parse(res.text) as LabStatusManifest;
    return { ok: true, manifest: parsed };
  } catch {
    return { ok: false, manifest: null, errorAr: 'ملف status_manifest.json غير صالح.' };
  }
}

export async function checkWorkflowDrift(
  settings: LabGitHubSettings,
  branch: string,
): Promise<LabDriftReport> {
  const res = await fetchRawFile(settings, branch, '.github/workflows/benchmark-suite.yml');
  if (!res.ok) {
    return {
      ok: false,
      matched: false,
      remoteRev: null,
      missingModes: [...ACTUAL_WORKFLOW_MODES],
      errorAr: res.errorAr,
    };
  }
  const revMatch = res.text.match(/rev\s*(\d+)/i);
  const remoteRev = revMatch ? Number(revMatch[1]) : null;
  const missingModes = ACTUAL_WORKFLOW_MODES.filter(
    (mode) => !res.text.includes(`- ${mode}`),
  );
  const matched = missingModes.length === 0;
  return {
    ok: true,
    matched,
    remoteRev,
    missingModes,
  };
}

export async function checkTokenScopes(
  settings: LabGitHubSettings,
  branch?: string,
): Promise<LabTokenScopeReport> {
  const cleanBranch = (branch || settings.githubBranch || 'main').trim() || 'main';
  const hasCoords = Boolean(settings.githubOwner.trim() && settings.githubRepo.trim());

  // Unify token validation with the exact same server auth provider used by /api/github-sync/plan
  if (hasCoords) {
    const srv = await fetchServerSyncStatus(settings, cleanBranch);
    if (srv.httpStatus && srv.httpStatus !== 404) {
      if (srv.errorCode === 'ORIGIN_MISMATCH' || srv.errorCode === 'CROSS_SITE_BLOCKED') {
        return {
          ok: false,
          hasRepo: false,
          hasWorkflow: false,
          scopes: [],
          authSource: srv.authSource,
          httpStatus: srv.httpStatus,
          errorCode: srv.errorCode,
          messageAr: `تعذر فحص التوكن عبر خادم المزامنة بسبب حارس الأصل (${srv.errorCode} · HTTP ${srv.httpStatus}).`,
        };
      }
      if (!srv.ok) {
        return {
          ok: false,
          hasRepo: false,
          hasWorkflow: false,
          scopes: srv.scopes,
          tokenKind: srv.tokenKind,
          authSource: srv.authSource,
          httpStatus: srv.httpStatus,
          errorCode: srv.errorCode,
          messageAr:
            srv.errorCode === 'MISSING_TOKEN'
              ? 'لا يوجد توكن مضبوط على الخادم (GITHUB_TOKEN) أو في المتصفح.'
              : `فشل التحقق عبر خادم المزامنة: ${srv.error || `HTTP ${srv.httpStatus}`}`,
        };
      }
      if (srv.tokenKind === 'fine_grained') {
        const repoOk = srv.repoAccessible && srv.canPush;
        return {
          ok: repoOk,
          hasRepo: repoOk,
          hasWorkflow: false,
          scopes: [],
          tokenKind: 'fine_grained',
          authSource: srv.authSource,
          httpStatus: srv.httpStatus,
          messageAr: repoOk
            ? 'تم التحقق من التوكن (Fine-grained PAT) عبر نفس مزوّد Plan — لا يُشترط X-OAuth-Scopes، وصلاحية Contents/Push متاحة. صلاحية Workflows مطلوبة فقط عند تعديل .github/workflows/*.yml.'
            : 'التوكن مقبول لكن لا يملك صلاحية Push (Contents: Read and write) على هذا المستودع.',
        };
      }
      const hasRepo = srv.scopes.includes('repo') || srv.scopes.includes('public_repo') || srv.canPush;
      const hasWorkflow = srv.scopes.includes('workflow');
      return {
        ok: hasRepo,
        hasRepo,
        hasWorkflow,
        scopes: srv.scopes,
        tokenKind: srv.tokenKind,
        authSource: srv.authSource,
        httpStatus: srv.httpStatus,
        messageAr: hasRepo
          ? hasWorkflow
            ? 'التوكن (Classic PAT) يملك صلاحيتي repo وworkflow وجاهز للرفع عبر نفس مزوّد Plan.'
            : 'التوكن (Classic PAT) يملك صلاحية repo. أضف صلاحية workflow فقط عند تعديل ملفات .github/workflows/*.yml.'
          : 'التوكن لا يملك صلاحية الدفع (repo/Contents) لهذا المستودع.',
      };
    }
  }

  // Fallback direct GitHub API validation when server sync endpoint is unreachable (e.g. offline/404)
  if (!settings.githubToken.trim()) {
    return {
      ok: false,
      hasRepo: false,
      hasWorkflow: false,
      scopes: [],
      authSource: 'none',
      errorCode: 'MISSING_TOKEN',
      messageAr: 'أدخل توكن GitHub PAT أولاً أو اضبط GITHUB_TOKEN على الخادم.',
    };
  }
  try {
    const res = await fetchWithRetry(globalThis.fetch, `${GITHUB_API_ORIGIN}/user`, {
      method: 'GET',
      cache: 'no-store',
      headers: apiHeaders(settings.githubToken, false),
    });
    if (!res.ok) {
      return {
        ok: false,
        hasRepo: false,
        hasWorkflow: false,
        scopes: [],
        authSource: 'request_header',
        httpStatus: res.status,
        messageAr: `فشل التحقق من التوكن (HTTP ${res.status}).`,
      };
    }
    const header = res.headers.get('X-OAuth-Scopes') || '';
    const scopes = header
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (scopes.length === 0) {
      let hasRepoPush = false;
      let repoNote = '';
      if (hasCoords) {
        const repoRes = await fetchWithRetry(globalThis.fetch, repoBase(settings), {
          method: 'GET',
          cache: 'no-store',
          headers: apiHeaders(settings.githubToken, false),
        });
        if (repoRes.ok) {
          const info = (await repoRes.json().catch(() => ({}))) as {
            permissions?: { push?: boolean; admin?: boolean };
          };
          hasRepoPush = Boolean(info.permissions?.push || info.permissions?.admin);
          repoNote = hasRepoPush
            ? 'صلاحية الدفع للمستودع (permissions.push) متوفرة.'
            : 'هذا التوكن لا يملك صلاحية الدفع (push) لهذا المستودع.';
        } else {
          repoNote = `تعذر الوصول للمستودع (HTTP ${repoRes.status}).`;
        }
      }
      return {
        ok: hasRepoPush || !settings.githubRepo.trim(),
        hasRepo: hasRepoPush,
        hasWorkflow: false,
        scopes: [],
        tokenKind: 'fine_grained',
        authSource: 'request_header',
        messageAr:
          `تم قبول التوكن (Fine-grained PAT لا يعرض ترويسة X-OAuth-Scopes). ${repoNote} صلاحية Workflows مطلوبة فقط عند رفع .github/workflows/*.yml.`,
      };
    }

    const hasRepo = scopes.includes('repo') || scopes.includes('public_repo');
    const hasWorkflow = scopes.includes('workflow');
    const ok = hasRepo;
    const messageAr = ok
      ? hasWorkflow
        ? 'التوكن يملك صلاحيتي repo وworkflow معاً وجاهز للرفع والتشغيل.'
        : 'التوكن يملك صلاحية repo. أضف workflow فقط عند تعديل .github/workflows/*.yml.'
      : `الصلاحيات الناقصة: ${[!hasRepo ? 'repo' : '', !hasWorkflow ? 'workflow' : ''].filter(Boolean).join(' و')}.`;
    return {
      ok,
      hasRepo,
      hasWorkflow,
      scopes,
      tokenKind: 'classic',
      authSource: 'request_header',
      messageAr,
    };
  } catch (err) {
    return {
      ok: false,
      hasRepo: false,
      hasWorkflow: false,
      scopes: [],
      errorCode: 'NETWORK_ERROR',
      messageAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken),
    };
  }
}

export async function dispatchLabMode(
  settings: LabGitHubSettings,
  branch: string,
  suiteMode: LabSuiteMode,
): Promise<{ ok: boolean; jobId: string; status: number; messageAr: string }> {
  const jobId = `lab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  if (!isLabConfigured(settings)) {
    return { ok: false, jobId, status: 0, messageAr: 'أكمل إعدادات GitHub أولاً.' };
  }
  const url = `${repoBase(settings)}/actions/workflows/benchmark-suite.yml/dispatches`;
  try {
    const res = await fetchWithRetry(globalThis.fetch, url, {
      method: 'POST',
      headers: {
        ...apiHeaders(settings.githubToken, false),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ref: branch || 'main',
        inputs: {
          job_id: jobId,
          suite_mode: suiteMode,
        },
      }),
    });
    if (res.status === 204 || res.ok) {
      return {
        ok: true,
        jobId,
        status: res.status,
        messageAr: `تم إطلاق ${suiteMode} (${jobId}) على الفرع ${branch}.`,
      };
    }
    const txt = await res.text().catch(() => '');
    const hint =
      res.status === 422
        ? ' — ملف .github/workflows/benchmark-suite.yml على هذا الفرع لا يدعم هذا الوضع (انسخه من تبويب القيادة أو الأمان).'
        : '';
    return {
      ok: false,
      jobId,
      status: res.status,
      messageAr: redactToken(`HTTP ${res.status}: ${txt.slice(0, 140)}${hint}`, settings.githubToken),
    };
  } catch (err) {
    return {
      ok: false,
      jobId,
      status: 0,
      messageAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken),
    };
  }
}

export async function fetchLatestRuns(
  settings: LabGitHubSettings,
  branch: string,
): Promise<{ ok: boolean; runs: LabWorkflowRun[]; errorAr?: string }> {
  if (!isLabConfigured(settings)) {
    return { ok: false, runs: [], errorAr: 'إعدادات GitHub غير مكتملة.' };
  }
  const url = `${repoBase(settings)}/actions/workflows/benchmark-suite.yml/runs?per_page=15&branch=${encodeURIComponent(branch || 'main')}`;
  try {
    const paged = await fetchPaginatedGitHubJson<LabWorkflowRun>(
      globalThis.fetch,
      url,
      apiHeaders(settings.githubToken),
      (d) => {
        const obj = d as { workflow_runs?: LabWorkflowRun[] } | null;
        return Array.isArray(obj?.workflow_runs) ? obj.workflow_runs : [];
      },
      2,
    );
    if (!paged.ok) return { ok: false, runs: [], errorAr: `HTTP ${paged.status}` };
    return { ok: true, runs: paged.items };
  } catch (err) {
    return { ok: false, runs: [], errorAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken) };
  }
}

export async function cancelWorkflowRun(
  settings: LabGitHubSettings,
  runId: number,
): Promise<{ ok: boolean; messageAr: string }> {
  if (!isLabConfigured(settings)) return { ok: false, messageAr: 'إعدادات GitHub غير مكتملة.' };
  try {
    const res = await fetchWithRetry(
      globalThis.fetch,
      `${repoBase(settings)}/actions/runs/${encodeURIComponent(String(runId))}/cancel`,
      {
        method: 'POST',
        headers: apiHeaders(settings.githubToken),
      },
      2,
    );
    return {
      ok: res.status === 202 || res.ok,
      messageAr: res.status === 202 || res.ok ? `تم إرسال أمر إلغاء التشغيل ${runId}.` : `تعذر الإلغاء (HTTP ${res.status}).`,
    };
  } catch (err) {
    return { ok: false, messageAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken) };
  }
}

export async function setEmergencyStopAutoLoop(
  settings: LabGitHubSettings,
  enabled: boolean,
): Promise<{ ok: boolean; messageAr: string }> {
  if (!isLabConfigured(settings)) return { ok: false, messageAr: 'إعدادات GitHub غير مكتملة.' };
  const val = enabled ? 'true' : 'false';
  const base = `${repoBase(settings)}/actions/variables`;
  try {
    const patchRes = await fetchWithRetry(globalThis.fetch, `${base}/AUTO_LOOP_ENABLED`, {
      method: 'PATCH',
      headers: { ...apiHeaders(settings.githubToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'AUTO_LOOP_ENABLED', value: val }),
    }, 2);
    if (patchRes.ok || patchRes.status === 204) {
      return { ok: true, messageAr: `تم ضبط AUTO_LOOP_ENABLED = ${val}.` };
    }
    if (patchRes.status === 404) {
      const postRes = await fetchWithRetry(globalThis.fetch, base, {
        method: 'POST',
        headers: { ...apiHeaders(settings.githubToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'AUTO_LOOP_ENABLED', value: val }),
      }, 2);
      if (postRes.ok || postRes.status === 201) {
        return { ok: true, messageAr: `تم إنشاء AUTO_LOOP_ENABLED = ${val}.` };
      }
    }
    return {
      ok: false,
      messageAr: `تعذر تحديث المتغير AUTO_LOOP_ENABLED (HTTP ${patchRes.status}). تحقق من صلاحية Variables: Read and write.`,
    };
  } catch (err) {
    return { ok: false, messageAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken) };
  }
}

export async function fetchDigestFromRunArtifact(
  settings: LabGitHubSettings,
  runId: string,
  artifactNameFilter = '',
): Promise<{ ok: boolean; digest: LabDigest | null; errorAr?: string }> {
  if (!isLabConfigured(settings)) return { ok: false, digest: null, errorAr: 'إعدادات GitHub غير مكتملة.' };
  const cleanRunId = runId.trim();
  if (!/^\d+$/.test(cleanRunId)) {
    return { ok: false, digest: null, errorAr: 'رقم التشغيل Run ID يجب أن يكون أرقاماً فقط.' };
  }
  try {
    const paged = await fetchPaginatedGitHubJson<{ id: number; name: string; size_in_bytes: number }>(
      globalThis.fetch,
      `${repoBase(settings)}/actions/runs/${cleanRunId}/artifacts?per_page=30`,
      apiHeaders(settings.githubToken),
      (d) => {
        const obj = d as { artifacts?: Array<{ id: number; name: string; size_in_bytes: number }> } | null;
        return Array.isArray(obj?.artifacts) ? obj.artifacts : [];
      },
      3,
    );
    if (!paged.ok) return { ok: false, digest: null, errorAr: `HTTP ${paged.status} عند جلب قائمة Artifacts.` };
    const artifacts = paged.items;
    const target = artifactNameFilter.trim()
      ? artifacts.find((a) => a.name.includes(artifactNameFilter.trim()))
      : artifacts.find((a) => a.name.includes('lab-v5') || a.name.includes('benchmark-reports')) || artifacts[0];
    if (!target) return { ok: false, digest: null, errorAr: 'لم يُعثر على Artifact مطابق لهذا التشغيل.' };
    if (target.size_in_bytes > 10 * 1024 * 1024) {
      return { ok: false, digest: null, errorAr: 'حجم الأرشيف يتجاوز 10MB وتم منعه لحماية الهاتف من التجميد.' };
    }
    const zipRes = await fetchWithRetry(
      globalThis.fetch,
      `${repoBase(settings)}/actions/artifacts/${target.id}/zip`,
      { method: 'GET', headers: apiHeaders(settings.githubToken) },
      2,
    );
    if (!zipRes.ok) return { ok: false, digest: null, errorAr: `تعذر تحميل الأرشيف (HTTP ${zipRes.status}).` };
    const buf = await zipRes.arrayBuffer();
    const extracted = await extractTextFilesFromZip(buf);
    const entry = Object.entries(extracted).find(([name]) => name.toLowerCase().endsWith('digest.json'));
    if (!entry) return { ok: false, digest: null, errorAr: 'الأرشيف لا يحتوي على digest.json.' };
    const parsed = JSON.parse(entry[1]) as LabDigest;
    if (!parsed || typeof parsed !== 'object' || !('schemaVersion' in parsed)) {
      return { ok: false, digest: null, errorAr: 'ملف digest.json غير مطابق للمخطط.' };
    }
    return { ok: true, digest: parsed };
  } catch (err) {
    return { ok: false, digest: null, errorAr: redactToken(err instanceof Error ? err.message : String(err), settings.githubToken) };
  }
}

export async function fetchLatestDigestFile(
  settings: LabGitHubSettings,
  branch: string,
): Promise<{ ok: boolean; digest: LabDigest | null; errorAr?: string }> {
  const res = await fetchRawFile(settings, branch, 'lab/state/latest_digest.json');
  if (!res.ok) return { ok: false, digest: null, errorAr: res.errorAr };
  try {
    return { ok: true, digest: JSON.parse(res.text) as LabDigest };
  } catch {
    return { ok: false, digest: null, errorAr: 'فشل قراءة latest_digest.json.' };
  }
}

export async function fetchLearningLog(
  settings: LabGitHubSettings,
  branch: string,
): Promise<{ ok: boolean; rows: LabLearningRow[]; errorAr?: string }> {
  const res = await fetchRawFile(settings, branch, 'lab/state/learning_log.jsonl');
  if (!res.ok) return { ok: false, rows: [], errorAr: res.errorAr };
  const rows: LabLearningRow[] = [];
  for (const ln of res.text.split(/\r?\n/)) {
    const t = ln.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as LabLearningRow;
      if (obj && typeof obj === 'object') rows.push(obj);
    } catch {
      // Skip invalid lines
    }
  }
  return { ok: true, rows: rows.reverse() };
}

export async function fetchProtectedPaths(
  settings: LabGitHubSettings,
  branch: string,
): Promise<{ ok: boolean; text: string; errorAr?: string }> {
  const res = await fetchRawFile(settings, branch, 'lab/config/PROTECTED_PATHS.txt');
  return { ok: res.ok, text: res.text, errorAr: res.errorAr };
}

export function buildCompactDigestSummaryText(d: LabDigest): string {
  const m = d.summaryMetrics || {};
  const lines = [
    `ملخص المختبر المرجعي — schemaVersion ${d.schemaVersion} / rev ${d.scriptRev}`,
    `الوضع: ${d.suiteMode || '-'} | الحالة: ${d.overallStatus || '-'}`,
    `المباريات: ${d.completedGames ?? 0}/${d.expectedGames ?? 0} | المحرك: ${d.engineName || '-'}`,
    `CAPS: ${m.meanCaps ?? '-'} | ACPL: ${m.meanAcpl ?? '-'} | MPR: ${m.matchPerformanceRating ?? '-'}`,
    `الدقة الحرجة: ${m.criticalAccuracy ?? '-'}% | horizonProtected: ${((m.horizonProtectedRatio ?? 0) * 100).toFixed(1)}%`,
    `الفحوصات: ${d.auditChecks?.passedCount ?? 0}/${d.auditChecks?.totalCount ?? 24} | AnchorOK: ${d.anchorOk}`,
  ];
  return lines.join('\n');
}

// ---------- Protection & Integrity Rules ----------

const LAB_SYNC_META_KEY = 'chesslab_v9_sync_meta_v1';
const PROTECTED_RUNTIME_PREFIXES = [
  'lab/state/',
  'lab/archive/',
  'lab/pool/',
  'lab/overrides/',
  'lab/data/anchor83/',
  'lab/data/holdout/',
  'holdout/',
] as const;

const PROTECTED_RUNTIME_EXACT = new Set([
  'tuned_params.json',
  'lab/data/anchor83.sha256',
  'lab/tuner/corpus.jsonl',
  'PROTECTED_PATHS.txt',
  'lab/config/PROTECTED_PATHS.txt',
  'AGENTS.md',
]);

export function isProtectedRuntimePath(filePath: string): boolean {
  if (PROTECTED_RUNTIME_EXACT.has(filePath)) return true;
  return PROTECTED_RUNTIME_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

export function isCreateIfMissingStatePath(filePath: string): boolean {
  return filePath.startsWith('lab/state/');
}

function hasSecretPattern(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

export interface LabSyncFailureItem {
  path: string;
  status: number;
  reasonAr: string;
  content: string;
  isWorkflow: boolean;
}

export interface LabSyncProgress {
  current: number;
  total: number;
  currentPath: string;
  phaseAr: string;
}

export interface LabAllFilesSyncResult {
  ok: boolean;
  status?: 'synced_verified' | 'partial' | 'conflict' | 'blocked_secret' | 'cancelled' | 'failed';
  branch: string;
  skippedSessionCache: boolean;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedProtectedCount?: number;
  skippedModifiedScripts?: string[];
  unverifiedFiles?: string[];
  conflictedFiles?: string[];
  newCommitSha?: string | null;
  checkpointId?: string | null;
  failedFiles: LabSyncFailureItem[];
  bundleHash: string;
  timestampMs: number;
  summaryAr: string;
}

function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function computeLabGitBlobSha1(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`blob ${body.byteLength}\0`);
  const combined = new Uint8Array(header.byteLength + body.byteLength);
  combined.set(header, 0);
  combined.set(body, header.byteLength);
  const hashBuf = await globalThis.crypto.subtle.digest('SHA-1', combined);
  const arr = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function readSyncStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeSyncStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota/privacy mode errors safely
  }
}

export function loadLastLabSyncMeta(): LabAllFilesSyncResult | null {
  const raw = readSyncStorage(LAB_SYNC_META_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LabAllFilesSyncResult;
  } catch {
    return null;
  }
}

function convertServerResultToLegacy(
  res: LiveSyncExecutionResult,
  branch: string,
): LabAllFilesSyncResult {
  const createdCount = res.fileResults.filter((r) => r.action === 'uploaded' && r.verified).length;
  const legacy: LabAllFilesSyncResult = {
    ok: res.ok && res.status === 'synced_verified',
    status: res.status,
    branch,
    skippedSessionCache: false,
    createdCount,
    updatedCount: 0,
    unchangedCount: Math.max(0, res.filesVerified - createdCount),
    skippedProtectedCount: res.protectedDriftFiles.length,
    skippedModifiedScripts: res.skippedFiles,
    unverifiedFiles: res.unverifiedFiles,
    conflictedFiles: res.conflictedFiles,
    newCommitSha: res.newCommitSha ?? null,
    checkpointId: res.checkpointId ?? null,
    failedFiles: res.failedFiles.map((f) => ({
      path: f.path,
      status: f.status,
      reasonAr: f.reason,
      content: '',
      isWorkflow: f.path.startsWith('.github/workflows/'),
    })),
    bundleHash: `rev-${LAB_SCRIPT_REV}`,
    timestampMs: Date.now(),
    summaryAr: res.summaryAr,
  };
  writeSyncStorage(LAB_SYNC_META_KEY, JSON.stringify(legacy));
  return legacy;
}

/**
 * Atomic batch push:
 * - In live browser mode (no injected fetchImpl), delegates strictly to the server-side
 *   `/api/github-sync/push` endpoint which reads ACTUAL live disk files and performs
 *   Git Data API batching (blobs -> 1 tree -> 1 commit -> 1 atomic non-force ref update + verify).
 * - When `fetchImpl` is injected (isolated test suites), executes the same atomic Git Data API
 *   flow against `LAB_BUNDLE_FILES` with NO session-cache shortcuts and NO false-success reporting.
 */
export async function syncAllLabFilesToGitHub(params: {
  settings: LabGitHubSettings;
  branch?: string;
  force?: boolean;
  allowMainDirectPush?: boolean;
  commitMessage?: string;
  onProgress?: (p: LabSyncProgress) => void;
  fetchImpl?: typeof fetch;
}): Promise<LabAllFilesSyncResult> {
  const { settings, allowMainDirectPush = false, commitMessage, onProgress, fetchImpl } = params;
  const branch = (params.branch || 'main').trim() || 'main';

  if (!isLabConfigured(settings)) {
    return {
      ok: false,
      status: 'failed',
      branch,
      skippedSessionCache: false,
      createdCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      failedFiles: [],
      bundleHash: `rev-${LAB_SCRIPT_REV}`,
      timestampMs: Date.now(),
      summaryAr: 'أكمل إعدادات GitHub (المالك، المستودع، التوكن) قبل المزامنة.',
    };
  }

  // Live mode: always sync real disk files via server-side atomic Git Data API route
  if (!fetchImpl) {
    onProgress?.({
      current: 0,
      total: 1,
      currentPath: '',
      phaseAr: 'جاري المزامنة الذرية المباشرة من ملفات المشروع الحالية…',
    });
    const serverRes = await executeLiveGitHubPush({
      settings,
      branch,
      allowMainDirectPush,
      commitMessage,
    });
    return convertServerResultToLegacy(serverRes, branch);
  }

  // Injected fetch mode: atomic Git Data API batching for isolated verification (lazy-loads labBundle only when invoked)
  const { LAB_BUNDLE_FILES, LAB_BUNDLE_HASH } = await import('./labBundle');
  const fetchFn = fetchImpl;
  const base = repoBase(settings);
  const headers = {
    ...apiHeaders(settings.githubToken, false),
    'Content-Type': 'application/json',
  };

  try {
    const refPath = `${base}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
    const refRes = await fetchWithRetry(fetchFn, refPath, { method: 'GET', cache: 'no-store', headers });
    if (!refRes.ok) {
      return {
        ok: false,
        status: 'failed',
        branch,
        skippedSessionCache: false,
        createdCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        failedFiles: [{ path: `refs/heads/${branch}`, status: refRes.status, reasonAr: `تعذر قراءة الفرع (HTTP ${refRes.status})`, content: '', isWorkflow: false }],
        bundleHash: LAB_BUNDLE_HASH,
        timestampMs: Date.now(),
        summaryAr: `تعذر قراءة مرجع الفرع ${branch} (HTTP ${refRes.status}).`,
      };
    }
    const refJson = (await refRes.json()) as { object?: { sha?: string } };
    const baseCommitSha = refJson?.object?.sha;
    if (!baseCommitSha) {
      throw new Error('MISSING_BASE_COMMIT_SHA');
    }

    const commitRes = await fetchWithRetry(fetchFn, `${base}/git/commits/${encodeURIComponent(baseCommitSha)}`, { method: 'GET', cache: 'no-store', headers });
    const commitJson = (await commitRes.json()) as { tree?: { sha?: string } };
    const baseTreeSha = commitJson?.tree?.sha;
    if (!commitRes.ok || !baseTreeSha) {
      throw new Error(`FAILED_TO_READ_TREE_SHA_${commitRes.status}`);
    }

    const treeGetRes = await fetchWithRetry(fetchFn, `${base}/git/trees/${encodeURIComponent(baseTreeSha)}?recursive=1`, { method: 'GET', cache: 'no-store', headers });
    const treeGetJson = (await treeGetRes.json()) as { truncated?: boolean; tree?: Array<{ path?: string; type?: string; sha?: string }> };
    if (!treeGetRes.ok || !Array.isArray(treeGetJson?.tree)) {
      throw new Error(`FAILED_TO_READ_TREE_${treeGetRes.status}`);
    }
    const remoteBlobs = new Map<string, string>();
    for (const item of treeGetJson.tree) {
      if (item.type === 'blob' && item.path && item.sha) {
        remoteBlobs.set(item.path, item.sha);
      }
    }

    let unchangedCount = 0;
    let skippedProtectedCount = 0;
    const toUpload: Array<{ file: LabBundleFile; localSha: string; isNew: boolean }> = [];
    const failedFiles: LabSyncFailureItem[] = [];

    for (let i = 0; i < LAB_BUNDLE_FILES.length; i++) {
      const file = LAB_BUNDLE_FILES[i];
      const remSha = remoteBlobs.get(file.path) ?? null;
      if (isProtectedRuntimePath(file.path) || file.createIfMissingOnly) {
        if (remSha || !isCreateIfMissingStatePath(file.path)) {
          skippedProtectedCount += 1;
          continue;
        }
      }
      if (hasSecretPattern(file.content)) {
        return {
          ok: false,
          status: 'blocked_secret',
          branch,
          skippedSessionCache: false,
          createdCount: 0,
          updatedCount: 0,
          unchangedCount,
          skippedProtectedCount,
          failedFiles: [{ path: file.path, status: 403, reasonAr: 'محظور أمنياً: نمط سر محتمل.', content: '', isWorkflow: file.path.startsWith('.github/workflows/') }],
          bundleHash: LAB_BUNDLE_HASH,
          timestampMs: Date.now(),
          summaryAr: `تم إيقاف الرفع أمنياً لاحتواء ${file.path} على نمط سر محتمل.`,
        };
      }
      const localSha = await computeLabGitBlobSha1(file.content);
      if (remSha === localSha) {
        unchangedCount += 1;
      } else {
        toUpload.push({ file, localSha, isNew: !remSha });
      }
    }

    if (toUpload.length === 0) {
      const ok = skippedProtectedCount === 0;
      const result: LabAllFilesSyncResult = {
        ok,
        status: ok ? 'synced_verified' : 'partial',
        branch,
        skippedSessionCache: false,
        createdCount: 0,
        updatedCount: 0,
        unchangedCount,
        skippedProtectedCount,
        failedFiles: [],
        bundleHash: LAB_BUNDLE_HASH,
        timestampMs: Date.now(),
        summaryAr: ok
          ? `جميع الملفات (${unchangedCount}) مطابقة ومحقّقة على ${branch}.`
          : `مطابقة ${unchangedCount} · محمية مستثناة ${skippedProtectedCount}.`,
      };
      writeSyncStorage(LAB_SYNC_META_KEY, JSON.stringify(result));
      return result;
    }

    const uploadedTree: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string; isNew: boolean }> = [];
    for (let i = 0; i < toUpload.length; i++) {
      const item = toUpload[i];
      onProgress?.({ current: i + 1, total: toUpload.length, currentPath: item.file.path, phaseAr: `رفع blob (${i + 1}/${toUpload.length}): ${item.file.path}` });
      const bRes = await fetchWithRetry(fetchFn, `${base}/git/blobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ content: encodeUtf8ToBase64(item.file.content), encoding: 'base64' }),
      });
      if (!bRes.ok) {
        failedFiles.push({
          path: item.file.path,
          status: bRes.status,
          reasonAr: `فشل رفع blob (HTTP ${bRes.status})`,
          content: item.file.content,
          isWorkflow: item.file.path.startsWith('.github/workflows/'),
        });
        continue;
      }
      const bJson = (await bRes.json().catch(() => ({}))) as { sha?: string };
      if (!bJson.sha || bJson.sha !== item.localSha) {
        failedFiles.push({
          path: item.file.path,
          status: 500,
          reasonAr: 'فشل التحقق من SHA-1 للـ blob المرفوع.',
          content: item.file.content,
          isWorkflow: item.file.path.startsWith('.github/workflows/'),
        });
        continue;
      }
      uploadedTree.push({ path: item.file.path, mode: '100644', type: 'blob', sha: bJson.sha, isNew: item.isNew });
    }

    if (failedFiles.length > 0) {
      return {
        ok: false,
        status: 'failed',
        branch,
        skippedSessionCache: false,
        createdCount: 0,
        updatedCount: 0,
        unchangedCount,
        skippedProtectedCount,
        failedFiles,
        bundleHash: LAB_BUNDLE_HASH,
        timestampMs: Date.now(),
        summaryAr: `تم إلغاء الرفع الذري قبل Commit لأن ${failedFiles.length} ملفاً فشل رفعه.`,
      };
    }

    const createTreeRes = await fetchWithRetry(fetchFn, `${base}/git/trees`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: uploadedTree.map(({ path, mode, type, sha }) => ({ path, mode, type, sha })),
      }),
    });
    const createdTree = (await createTreeRes.json().catch(() => ({}))) as { sha?: string };
    if (!createTreeRes.ok || !createdTree.sha) {
      throw new Error(`TREE_CREATE_FAILED_${createTreeRes.status}`);
    }

    const createCommitRes = await fetchWithRetry(fetchFn, `${base}/git/commits`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: commitMessage || `chore(sync): atomic ChessLab batch (${uploadedTree.length} files)`,
        tree: createdTree.sha,
        parents: [baseCommitSha],
      }),
    });
    const createdCommit = (await createCommitRes.json().catch(() => ({}))) as { sha?: string };
    if (!createCommitRes.ok || !createdCommit.sha) {
      throw new Error(`COMMIT_CREATE_FAILED_${createCommitRes.status}`);
    }

    const patchRefRes = await fetchWithRetry(fetchFn, refPath, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ sha: createdCommit.sha, force: false }),
    });
    if (!patchRefRes.ok) {
      const isConflict = patchRefRes.status === 409 || patchRefRes.status === 422;
      return {
        ok: false,
        status: isConflict ? 'conflict' : 'failed',
        branch,
        skippedSessionCache: false,
        createdCount: 0,
        updatedCount: 0,
        unchangedCount,
        skippedProtectedCount,
        conflictedFiles: isConflict ? uploadedTree.map((u) => u.path) : [],
        failedFiles: [{ path: `refs/heads/${branch}`, status: patchRefRes.status, reasonAr: `HTTP ${patchRefRes.status}`, content: '', isWorkflow: false }],
        bundleHash: LAB_BUNDLE_HASH,
        timestampMs: Date.now(),
        summaryAr: isConflict
          ? `تعارض في مرجع الفرع ${branch} (HTTP ${patchRefRes.status}) — لم يُستخدم force-push.`
          : `فشل تحديث مرجع الفرع ${branch} (HTTP ${patchRefRes.status}).`,
      };
    }

    const createdCount = uploadedTree.filter((u) => u.isNew).length;
    const updatedCount = uploadedTree.length - createdCount;
    const ok = skippedProtectedCount === 0;
    const result: LabAllFilesSyncResult = {
      ok,
      status: ok ? 'synced_verified' : 'partial',
      branch,
      skippedSessionCache: false,
      createdCount,
      updatedCount,
      unchangedCount,
      skippedProtectedCount,
      newCommitSha: createdCommit.sha,
      failedFiles: [],
      bundleHash: LAB_BUNDLE_HASH,
      timestampMs: Date.now(),
      summaryAr: ok
        ? `تم الرفع الذري في Commit واحد (${createdCommit.sha.slice(0, 7)}): جديدة ${createdCount} · محدّثة ${updatedCount}.`
        : `رُفع Commit واحد (${createdCommit.sha.slice(0, 7)}) مع استثناء ${skippedProtectedCount} ملفاً محمياً.`,
    };
    writeSyncStorage(LAB_SYNC_META_KEY, JSON.stringify(result));
    return result;
  } catch (err) {
    const msg = redactToken(err instanceof Error ? err.message : String(err), settings.githubToken);
    return {
      ok: false,
      status: 'failed',
      branch,
      skippedSessionCache: false,
      createdCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      failedFiles: [{ path: '<batch>', status: 0, reasonAr: msg, content: '', isWorkflow: false }],
      bundleHash: LAB_BUNDLE_HASH,
      timestampMs: Date.now(),
      summaryAr: `فشل الرفع الذري: ${msg}`,
    };
  }
}

export async function ensureLabFileOnBranch(params: {
  settings: LabGitHubSettings;
  branch: string;
  filePath: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; uploaded: boolean; messageAr: string }> {
  const { settings, branch, filePath, fetchImpl } = params;
  if (isProtectedRuntimePath(filePath)) {
    return { ok: true, uploaded: false, messageAr: `الملف ${filePath} محمي ولن يُستبدل تلقائياً.` };
  }
  const { getLabBundleFile } = await import('./labBundle');
  const file = getLabBundleFile(filePath);
  if (!file) {
    return { ok: false, uploaded: false, messageAr: `الملف ${filePath} غير موجود محلياً.` };
  }
  if (!fetchImpl) {
    const res = await fetchRawFile(settings, branch || 'main', filePath);
    if (!res.ok) {
      return { ok: false, uploaded: false, messageAr: `الملف ${filePath} غير متوفر على ${branch}: ${res.errorAr}` };
    }
    return { ok: true, uploaded: false, messageAr: `الملف ${filePath} متوفر على ${branch}.` };
  }
  const enc = filePath.split('/').map(encodeURIComponent).join('/');
  const getRes = await fetchWithRetry(fetchImpl, `${repoBase(settings)}/contents/${enc}?ref=${encodeURIComponent(branch || 'main')}`, {
    method: 'GET',
    cache: 'no-store',
    headers: apiHeaders(settings.githubToken, false),
  });
  if (getRes.ok) {
    return { ok: true, uploaded: false, messageAr: `الملف ${filePath} موجود على ${branch}.` };
  }
  return { ok: false, uploaded: false, messageAr: `الملف ${filePath} مفقود على ${branch} (HTTP ${getRes.status}). استخدم المزامنة الذرية.` };
}

export async function ensureRequiredFilesBeforeModeDispatch(params: {
  settings: LabGitHubSettings;
  branch: string;
  suiteMode: LabSuiteMode;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; uploadedPaths: string[]; messageAr: string }> {
  const { settings, branch, suiteMode, fetchImpl } = params;
  void suiteMode;
  const needed: string[] = [
    'lab/config.json',
    'lab/__init__.py',
    'lab/main.py',
    'lab/core/storage.py',
  ];
  for (const p of needed) {
    const check = await ensureLabFileOnBranch({ settings, branch, filePath: p, fetchImpl });
    if (!check.ok) {
      return { ok: false, uploadedPaths: [], messageAr: check.messageAr };
    }
  }
  return {
    ok: true,
    uploadedPaths: [],
    messageAr: `ملفات ChessLab v${LAB_SCHEMA_VERSION} الأساسية جاهزة على ${branch}.`,
  };
}
