import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  evaluateTokenScopeRequirement,
  normalizeGitHubRemoteCoords,
} from './originAndRepoGuards.ts';

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const SYNC_STATE_DIR_NAME = '.chesslab-sync';
const BASELINE_FILE_NAME = 'baseline.json';
const CHECKPOINTS_DIR_NAME = 'checkpoints';
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_BLOB_CONCURRENCY = 3;
const MAX_RETRY_ATTEMPTS = 4;
const MAX_RETRY_AFTER_MS = 30_000;

export type SyncFileChangeKind =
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

export type SyncOperationStatus =
  | 'synced_verified'
  | 'partial'
  | 'conflict'
  | 'blocked_secret'
  | 'cancelled'
  | 'failed';

export type ConflictResolutionChoice = 'use_local' | 'use_remote' | 'skip';

export interface CanonicalSyncManifest {
  version: string;
  includeRoots: string[];
  includeRootFiles: string[];
  excludeDirs: string[];
  excludeExtensions: string[];
  excludeExact: string[];
  excludePrefix: string[];
  protectedExact: string[];
  protectedPrefixes: string[];
  createIfMissingPrefixes: string[];
  createIfMissingExact: string[];
  generatedBundles: string[];
  maxFileBytes: number;
  maxFilesPerBatch: number;
}

export interface DiscoveredFile {
  path: string;
  sha: string;
  size: number;
  protected: boolean;
  createIfMissingOnly: boolean;
  secretBlocked: boolean;
  secretReason?: string;
}

export interface SyncBaselineRecord {
  repoKey: string;
  branch: string;
  lastCommitSha: string;
  updatedAtUtc: string;
  files: Record<string, { sha: string; syncedAtUtc: string }>;
}

export type SyncComparisonMode = 'three_way' | 'INITIAL_BRANCH_SNAPSHOT';

export type SyncSemanticClassification =
  | 'IDENTICAL'
  | 'WORKSPACE_ONLY'
  | 'MODIFIED'
  | 'WORKSPACE_OVERLAY'
  | 'REMOTE_ONLY'
  | 'TRUE_CONFLICT'
  | 'PROTECTED_DRIFT'
  | 'SECRET_BLOCKED';

export interface SyncDiffEntry {
  path: string;
  kind: SyncFileChangeKind;
  classification?: SyncSemanticClassification;
  overlay?: boolean;
  localSha: string | null;
  remoteSha: string | null;
  baselineSha: string | null;
  protected: boolean;
  createIfMissingOnly: boolean;
  reason?: string;
}

export interface SyncPlanSummary {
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
}

export interface SyncSemanticSummary {
  IDENTICAL: number;
  WORKSPACE_ONLY: number;
  MODIFIED: number;
  WORKSPACE_OVERLAY: number;
  REMOTE_ONLY: number;
  TRUE_CONFLICT: number;
  PROTECTED_DRIFT: number;
  SECRET_BLOCKED: number;
}

export interface SyncPlan {
  ok: boolean;
  repoKey: string;
  owner: string;
  repo: string;
  branch: string;
  branchExists: boolean;
  comparisonMode?: SyncComparisonMode;
  baselinePresent?: boolean;
  baseRef?: string | null;
  overlayCount?: number;
  baseCommitSha: string | null;
  baseTreeSha: string | null;
  treeTruncated: boolean;
  entries: SyncDiffEntry[];
  summary: SyncPlanSummary;
  semanticSummary?: SyncSemanticSummary;
  warnings: string[];
  error?: string;
}

export interface SyncCheckpointMeta {
  checkpointId: string;
  operation: 'push' | 'pull' | 'rollback' | 'pre_migration_backup';
  createdAtUtc: string;
  repoKey?: string;
  branch: string;
  baseCommitSha?: string | null;
  fileCount: number;
  note?: string;
  files: Record<string, { existed: boolean; sha1?: string; size?: number }>;
}

export interface SyncRepoStatus {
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
}

export interface SyncFileResult {
  path: string;
  action: 'uploaded' | 'pulled' | 'deleted_local' | 'unchanged' | 'skipped' | 'protected' | 'conflict' | 'failed';
  expectedSha?: string | null;
  verifiedSha?: string | null;
  verified: boolean;
  reason?: string;
}

export interface SyncExecutionResult {
  ok: boolean;
  status: SyncOperationStatus;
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
  fileResults: SyncFileResult[];
  summaryAr: string;
  error?: string;
  rateLimitRemaining?: number | null;
}

export interface RepoCoords {
  owner: string;
  repo: string;
  branch: string;
}

const OWNER_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const SAFE_CHECKPOINT_RE = /^[A-Za-z0-9_-]{3,80}$/;
const SECRET_CONTENT_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'github_classic_pat', re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { name: 'github_fine_grained_pat', re: /\bgithub_pat_[A-Za-z0-9_]{25,}\b/ },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{32,}\b/ },
  { name: 'private_key_pem', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'telegram_bot_token', re: /\b\d{8,12}:AA[A-Za-z0-9_-]{30,}\b/ },
];

export function redactSecrets(text: string, token = ''): string {
  let out = String(text || '');
  if (token && token.length >= 6) {
    out = out.split(token).join('[REDACTED]');
  }
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9_.-]{10,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
  return out;
}

export function validateRepoCoords(ownerRaw: string, repoRaw: string, branchRaw: string): RepoCoords {
  const norm = normalizeGitHubRemoteCoords(ownerRaw, repoRaw, branchRaw);
  return { owner: norm.owner, repo: norm.repo, branch: norm.branch };
}

export function normalizeSafeRelPath(relRaw: string): string {
  const normalized = String(relRaw || '').replace(/\\/g, '/').trim();
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) {
    throw new Error(`INVALID_PATH: ${relRaw}`);
  }
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`INVALID_PATH_TRAVERSAL: ${relRaw}`);
  }
  return parts.join('/');
}

export function resolveConfinedPath(repoRoot: string, relPath: string): string {
  const base = path.resolve(repoRoot);
  const safeRel = normalizeSafeRelPath(relPath);
  const resolved = path.resolve(base, safeRel);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`PATH_ESCAPE_BLOCKED: ${relPath}`);
  }
  // Check existing ancestor symlinks do not escape repoRoot
  let cur = path.dirname(resolved);
  while (cur.length >= base.length) {
    if (fs.existsSync(cur)) {
      const realCur = fs.realpathSync(cur);
      const realBase = fs.realpathSync(base);
      if (realCur !== realBase && !realCur.startsWith(realBase + path.sep)) {
        throw new Error(`SYMLINK_ESCAPE_BLOCKED: ${relPath}`);
      }
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolved;
}

export function computeGitBlobSha1Bytes(buf: Buffer): string {
  const header = Buffer.from(`blob ${buf.byteLength}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

export function computeGitBlobSha1Text(text: string): string {
  return computeGitBlobSha1Bytes(Buffer.from(text, 'utf8'));
}

export function isSecretPath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (base === '.env.example') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}

export function scanContentForSecrets(relPath: string, buf: Buffer): string | null {
  if (isSecretPath(relPath)) return 'secret_filename';
  // Allow test fixtures to contain regex meta-patterns, skip binary buffers > 2MB
  if (buf.byteLength > 2 * 1024 * 1024) return null;
  if (buf.includes(0)) return null; // binary
  const text = buf.toString('utf8');
  for (const pat of SECRET_CONTENT_PATTERNS) {
    if (pat.re.test(text)) {
      return pat.name;
    }
  }
  return null;
}

export function loadCanonicalManifest(repoRoot: string): CanonicalSyncManifest {
  const manifestPath = resolveConfinedPath(repoRoot, 'sync/manifest.json');
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw) as CanonicalSyncManifest;
  if (!parsed || !Array.isArray(parsed.includeRoots) || !Array.isArray(parsed.protectedPrefixes)) {
    throw new Error('INVALID_CANONICAL_MANIFEST');
  }
  return parsed;
}

export function isProtectedPath(relPath: string, manifest: CanonicalSyncManifest): boolean {
  const p = normalizeSafeRelPath(relPath);
  if (manifest.protectedExact.includes(p)) return true;
  return manifest.protectedPrefixes.some((prefix) => p.startsWith(prefix));
}

export function isCreateIfMissingPath(relPath: string, manifest: CanonicalSyncManifest): boolean {
  const p = normalizeSafeRelPath(relPath);
  if (manifest.createIfMissingExact.includes(p)) return true;
  return manifest.createIfMissingPrefixes.some((prefix) => p.startsWith(prefix));
}

function isExcludedPath(relPath: string, manifest: CanonicalSyncManifest): boolean {
  const parts = relPath.split('/');
  if (parts.some((seg) => manifest.excludeDirs.includes(seg))) return true;
  if (manifest.excludeExact.includes(relPath)) return true;
  if (manifest.excludePrefix.some((prefix) => relPath.startsWith(prefix))) return true;
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext && manifest.excludeExtensions.includes(ext)) return true;
  return false;
}

export function discoverEligibleFiles(
  repoRoot: string,
  manifest: CanonicalSyncManifest = loadCanonicalManifest(repoRoot),
): DiscoveredFile[] {
  const base = path.resolve(repoRoot);
  const seen = new Set<string>();
  const results: DiscoveredFile[] = [];

  const registerFile = (relRaw: string) => {
    const rel = normalizeSafeRelPath(relRaw);
    if (seen.has(rel) || isExcludedPath(rel, manifest)) return;
    const abs = resolveConfinedPath(base, rel);
    if (!fs.existsSync(abs)) return;
    const lst = fs.lstatSync(abs);
    if (!lst.isFile() || lst.isSymbolicLink()) return;
    if (lst.size > manifest.maxFileBytes) return;
    const buf = fs.readFileSync(abs);
    const sha = computeGitBlobSha1Bytes(buf);
    const secretReason = scanContentForSecrets(rel, buf);
    seen.add(rel);
    results.push({
      path: rel,
      sha,
      size: buf.byteLength,
      protected: isProtectedPath(rel, manifest),
      createIfMissingOnly: isCreateIfMissingPath(rel, manifest),
      secretBlocked: secretReason !== null,
      ...(secretReason ? { secretReason } : {}),
    });
  };

  const walkDir = (absDir: string) => {
    if (!fs.existsSync(absDir)) return;
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (manifest.excludeDirs.includes(ent.name)) continue;
      const full = path.join(absDir, ent.name);
      const rel = path.relative(base, full).replace(/\\/g, '/');
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (isExcludedPath(`${rel}/`, manifest)) continue;
        walkDir(full);
      } else if (ent.isFile()) {
        registerFile(rel);
      }
    }
  };

  for (const rootRel of manifest.includeRoots) {
    walkDir(path.join(base, rootRel));
  }
  for (const rootFile of manifest.includeRootFiles) {
    registerFile(rootFile);
  }

  return results.sort((a, b) => a.path.localeCompare(b.path));
}

function writeFileAtomic(absPath: string, data: Buffer | string): void {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

function syncDirPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), SYNC_STATE_DIR_NAME);
}

function baselineFilePath(repoRoot: string): string {
  return path.join(syncDirPath(repoRoot), BASELINE_FILE_NAME);
}

export function loadSyncBaseline(repoRoot: string, repoKey: string): SyncBaselineRecord | null {
  const fp = baselineFilePath(repoRoot);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<string, SyncBaselineRecord>;
    return parsed?.[repoKey] ?? null;
  } catch {
    return null;
  }
}

export function saveSyncBaseline(repoRoot: string, record: SyncBaselineRecord): void {
  const fp = baselineFilePath(repoRoot);
  let all: Record<string, SyncBaselineRecord> = {};
  if (fs.existsSync(fp)) {
    try {
      all = JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<string, SyncBaselineRecord>;
    } catch {
      all = {};
    }
  }
  all[record.repoKey] = record;
  writeFileAtomic(fp, JSON.stringify(all, null, 2) + '\n');
}

export function createCheckpoint(params: {
  repoRoot: string;
  operation: SyncCheckpointMeta['operation'];
  branch: string;
  repoKey?: string;
  baseCommitSha?: string | null;
  relPaths: string[];
  note?: string;
}): SyncCheckpointMeta {
  const { repoRoot, operation, branch, repoKey, baseCommitSha, relPaths, note } = params;
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const checkpointId = `${operation}_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
  const ckptDir = path.join(syncDirPath(repoRoot), CHECKPOINTS_DIR_NAME, checkpointId);
  const filesDir = path.join(ckptDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const filesMeta: SyncCheckpointMeta['files'] = {};
  for (const rawRel of relPaths) {
    const rel = normalizeSafeRelPath(rawRel);
    const abs = resolveConfinedPath(repoRoot, rel);
    if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
      const raw = fs.readFileSync(abs);
      const dst = path.join(filesDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, raw);
      filesMeta[rel] = {
        existed: true,
        sha1: computeGitBlobSha1Bytes(raw),
        size: raw.byteLength,
      };
    } else {
      filesMeta[rel] = { existed: false };
    }
  }

  const meta: SyncCheckpointMeta = {
    checkpointId,
    operation,
    createdAtUtc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ...(repoKey ? { repoKey } : {}),
    branch,
    baseCommitSha: baseCommitSha ?? null,
    fileCount: Object.keys(filesMeta).length,
    ...(note ? { note } : {}),
    files: filesMeta,
  };
  writeFileAtomic(path.join(ckptDir, 'manifest.json'), JSON.stringify(meta, null, 2) + '\n');
  return meta;
}

export function listCheckpoints(repoRoot: string): SyncCheckpointMeta[] {
  const dir = path.join(syncDirPath(repoRoot), CHECKPOINTS_DIR_NAME);
  if (!fs.existsSync(dir)) return [];
  const items: SyncCheckpointMeta[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_CHECKPOINT_RE.test(ent.name)) continue;
    const mp = path.join(dir, ent.name, 'manifest.json');
    if (!fs.existsSync(mp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(mp, 'utf8')) as SyncCheckpointMeta;
      items.push(parsed);
    } catch {
      // skip corrupt manifest
    }
  }
  return items.sort((a, b) => b.createdAtUtc.localeCompare(a.createdAtUtc));
}

export function rollbackToCheckpoint(repoRoot: string, checkpointId: string): SyncExecutionResult {
  const jobId = `rollback_${Date.now()}`;
  if (!SAFE_CHECKPOINT_RE.test(checkpointId)) {
    return {
      ok: false,
      status: 'failed',
      operation: 'rollback',
      jobId,
      repoKey: 'local',
      branch: 'local',
      commitsCreated: 0,
      blobsUploaded: 0,
      filesVerified: 0,
      filesChanged: 0,
      skippedFiles: [],
      protectedDriftFiles: [],
      conflictedFiles: [],
      missingFiles: [],
      failedFiles: [{ path: checkpointId, status: 400, reason: 'معرّف نقطة الاسترجاع غير صالح.' }],
      unverifiedFiles: [],
      fileResults: [],
      summaryAr: 'فشل الاسترجاع: معرّف نقطة الاسترجاع غير صالح.',
      error: 'INVALID_CHECKPOINT_ID',
    };
  }

  const ckptDir = path.join(syncDirPath(repoRoot), CHECKPOINTS_DIR_NAME, checkpointId);
  const manifestPath = path.join(ckptDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      status: 'failed',
      operation: 'rollback',
      jobId,
      repoKey: 'local',
      branch: 'local',
      commitsCreated: 0,
      blobsUploaded: 0,
      filesVerified: 0,
      filesChanged: 0,
      skippedFiles: [],
      protectedDriftFiles: [],
      conflictedFiles: [],
      missingFiles: [],
      failedFiles: [{ path: checkpointId, status: 404, reason: 'نقطة الاسترجاع غير موجودة.' }],
      unverifiedFiles: [],
      fileResults: [],
      summaryAr: 'فشل الاسترجاع: نقطة الاسترجاع غير موجودة.',
      error: 'CHECKPOINT_NOT_FOUND',
    };
  }

  const meta = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SyncCheckpointMeta;
  const manifest = loadCanonicalManifest(repoRoot);
  const fileResults: SyncFileResult[] = [];
  const failedFiles: Array<{ path: string; status: number; reason: string }> = [];
  let verifiedCount = 0;
  let changedCount = 0;

  for (const [rel, entry] of Object.entries(meta.files)) {
    try {
      const safeRel = normalizeSafeRelPath(rel);
      if (isProtectedPath(safeRel, manifest)) {
        fileResults.push({ path: safeRel, action: 'protected', verified: true, reason: 'مسار محمي لم يُسترجع تلقائياً.' });
        continue;
      }
      const abs = resolveConfinedPath(repoRoot, safeRel);
      if (entry.existed) {
        const src = path.join(ckptDir, 'files', safeRel);
        if (!fs.existsSync(src)) {
          failedFiles.push({ path: safeRel, status: 404, reason: 'النسخة الاحتياطية مفقودة داخل نقطة الاسترجاع.' });
          continue;
        }
        const raw = fs.readFileSync(src);
        writeFileAtomic(abs, raw);
        const actualSha = computeGitBlobSha1Bytes(fs.readFileSync(abs));
        if (entry.sha1 && actualSha !== entry.sha1) {
          failedFiles.push({ path: safeRel, status: 500, reason: `فشل تحقق SHA بعد الاسترجاع: ${actualSha}` });
          continue;
        }
        verifiedCount += 1;
        changedCount += 1;
        fileResults.push({ path: safeRel, action: 'pulled', expectedSha: entry.sha1 ?? null, verifiedSha: actualSha, verified: true });
      } else if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        verifiedCount += 1;
        changedCount += 1;
        fileResults.push({ path: safeRel, action: 'deleted_local', verified: true });
      }
    } catch (err) {
      failedFiles.push({
        path: rel,
        status: 500,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const ok = failedFiles.length === 0;
  return {
    ok,
    status: ok ? 'synced_verified' : 'partial',
    operation: 'rollback',
    jobId,
    repoKey: meta.repoKey || 'local',
    branch: meta.branch,
    commitsCreated: 0,
    blobsUploaded: 0,
    filesVerified: verifiedCount,
    filesChanged: changedCount,
    skippedFiles: [],
    protectedDriftFiles: [],
    conflictedFiles: [],
    missingFiles: [],
    failedFiles,
    unverifiedFiles: [],
    checkpointId,
    fileResults,
    summaryAr: ok
      ? `تم استرجاع ${changedCount} ملفاً من النقطة ${checkpointId} مع التحقق الكامل من البصمات.`
      : `استرجاع جزئي: نجح ${changedCount} وفشل ${failedFiles.length}.`,
  };
}

// ---------- Resilient GitHub HTTP Client ----------

export interface GitHubRequestOptions {
  method?: string;
  body?: unknown;
  accept?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface GitHubHttpResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  rawText: string;
  headers: Headers;
  rateLimitRemaining: number | null;
  rateLimitResetUtc: string | null;
  errorText?: string;
}

function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(250, Math.round(secs * 1000)));
    }
    const dt = Date.parse(retryAfter);
    if (Number.isFinite(dt)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(250, dt - Date.now()));
    }
  }
  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  if (remaining === '0' && reset) {
    const resetMs = Number(reset) * 1000;
    if (Number.isFinite(resetMs)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(500, resetMs - Date.now()));
    }
  }
  return null;
}

function isSecondaryRateLimit(status: number, bodyText: string, headers: Headers): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('retry-after')) return true;
  if (headers.get('x-ratelimit-remaining') === '0') return true;
  const low = bodyText.toLowerCase();
  return low.includes('secondary rate limit') || low.includes('rate limit exceeded') || low.includes('abuse detection');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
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

export async function githubApiRequest<T = unknown>(
  token: string,
  apiPath: string,
  options: GitHubRequestOptions = {},
): Promise<GitHubHttpResult<T>> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const method = options.method || 'GET';
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_RETRY_ATTEMPTS);
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const isAbsoluteLike = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(apiPath) || apiPath.startsWith('//');
  const url = isAbsoluteLike
    ? apiPath
    : `${GITHUB_API_ORIGIN}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;

  // Hard origin guard against accidental SSRF
  const parsedUrl = new URL(url, GITHUB_API_ORIGIN);
  if (parsedUrl.origin !== GITHUB_API_ORIGIN) {
    throw new Error('DISALLOWED_GITHUB_ORIGIN');
  }

  let lastErrText = '';
  let lastStatus = 0;
  let lastHeaders = new Headers();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new Error('SYNC_CANCELLED');
    }
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
    const onParentAbort = () => timeoutCtrl.abort();
    options.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        Accept: options.accept || 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (token) headers.Authorization = `Bearer ${token.trim()}`;
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';

      const res = await fetchFn(parsedUrl.toString(), {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        cache: 'no-store',
        signal: timeoutCtrl.signal,
      });

      const remRaw = res.headers.get('x-ratelimit-remaining');
      const resetRaw = res.headers.get('x-ratelimit-reset');
      const rateLimitRemaining = remRaw !== null && /^\d+$/.test(remRaw) ? Number(remRaw) : null;
      const rateLimitResetUtc =
        resetRaw !== null && /^\d+$/.test(resetRaw)
          ? new Date(Number(resetRaw) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
          : null;

      lastStatus = res.status;
      lastHeaders = res.headers;

      if (res.ok) {
        const rawText = res.status === 204 ? '' : await res.text();
        let data: T | null = null;
        if (rawText && (options.accept || 'application/vnd.github+json').includes('json') && !options.accept?.includes('raw')) {
          try {
            data = JSON.parse(rawText) as T;
          } catch {
            data = null;
          }
        }
        return {
          ok: true,
          status: res.status,
          data,
          rawText,
          headers: res.headers,
          rateLimitRemaining,
          rateLimitResetUtc,
        };
      }

      const rawText = await res.text().catch(() => '');
      lastErrText = redactSecrets(rawText.slice(0, 300), token);
      const transient = res.status === 502 || res.status === 503 || res.status === 504;
      const rateLimited = isSecondaryRateLimit(res.status, rawText, res.headers);

      if ((transient || rateLimited) && attempt < maxAttempts) {
        const headerDelay = parseRetryAfterMs(res.headers);
        const expDelay = Math.min(MAX_RETRY_AFTER_MS, 400 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250));
        await sleepAbortable(headerDelay ?? expDelay, options.signal);
        continue;
      }

      return {
        ok: false,
        status: res.status,
        data: null,
        rawText,
        headers: res.headers,
        rateLimitRemaining,
        rateLimitResetUtc,
        errorText: lastErrText,
      };
    } catch (err) {
      if (options.signal?.aborted) {
        throw new Error('SYNC_CANCELLED');
      }
      lastErrText = redactSecrets(
        err instanceof Error ? (err.name === 'AbortError' ? `REQUEST_TIMEOUT_${timeoutMs}ms` : err.message) : String(err),
        token,
      );
      if (attempt < maxAttempts) {
        const expDelay = Math.min(MAX_RETRY_AFTER_MS, 400 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 200));
        await sleepAbortable(expDelay, options.signal);
        continue;
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  return {
    ok: false,
    status: lastStatus,
    data: null,
    rawText: '',
    headers: lastHeaders,
    rateLimitRemaining: null,
    rateLimitResetUtc: null,
    errorText: lastErrText || 'NETWORK_ERROR',
  };
}

export async function fetchAllPaginated<T>(
  token: string,
  initialApiPath: string,
  extractItems: (data: unknown) => T[],
  options: GitHubRequestOptions = {},
  maxPages = 10,
): Promise<{ ok: boolean; items: T[]; status: number; errorText?: string }> {
  const items: T[] = [];
  let nextUrl: string | null = initialApiPath;
  let lastStatus = 0;

  for (let page = 0; page < maxPages && nextUrl; page++) {
    const res: GitHubHttpResult<unknown> = await githubApiRequest<unknown>(token, nextUrl, options);
    lastStatus = res.status;
    if (!res.ok) {
      return { ok: false, items, status: res.status, errorText: res.errorText };
    }
    items.push(...extractItems(res.data));
    const linkHeader: string = res.headers.get('link') || '';
    const nextMatch: RegExpMatchArray | null = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
    nextUrl = nextMatch ? nextMatch[1] : null;
    if (nextUrl && new URL(nextUrl).origin !== GITHUB_API_ORIGIN) {
      nextUrl = null;
    }
  }
  return { ok: true, items, status: lastStatus };
}

// ---------- In-Process Sync Mutex & Cancellation ----------

interface ActiveSyncJob {
  jobId: string;
  operation: 'push' | 'pull' | 'rollback';
  controller: AbortController;
  startedAtMs: number;
}

let activeSyncJob: ActiveSyncJob | null = null;

export function getActiveSyncJob(): { jobId: string; operation: string; startedAtMs: number } | null {
  if (!activeSyncJob) return null;
  return {
    jobId: activeSyncJob.jobId,
    operation: activeSyncJob.operation,
    startedAtMs: activeSyncJob.startedAtMs,
  };
}

export function cancelActiveSyncJob(jobId?: string): { cancelled: boolean; jobId: string | null } {
  if (!activeSyncJob) return { cancelled: false, jobId: null };
  if (jobId && activeSyncJob.jobId !== jobId) return { cancelled: false, jobId: activeSyncJob.jobId };
  const id = activeSyncJob.jobId;
  activeSyncJob.controller.abort();
  return { cancelled: true, jobId: id };
}

function acquireMutex(operation: 'push' | 'pull' | 'rollback'): ActiveSyncJob {
  if (activeSyncJob) {
    const err = new Error(`SYNC_ALREADY_RUNNING:${activeSyncJob.operation}:${activeSyncJob.jobId}`) as Error & { code?: string };
    err.code = 'SYNC_ALREADY_RUNNING';
    throw err;
  }
  const job: ActiveSyncJob = {
    jobId: `${operation}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    operation,
    controller: new AbortController(),
    startedAtMs: Date.now(),
  };
  activeSyncJob = job;
  return job;
}

function releaseMutex(job: ActiveSyncJob): void {
  if (activeSyncJob?.jobId === job.jobId) {
    activeSyncJob = null;
  }
}

// ---------- Core Git Data API Operations ----------

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

interface RemoteTreeMap {
  branchExists: boolean;
  commitSha: string | null;
  treeSha: string | null;
  truncated: boolean;
  blobs: Map<string, string>;
  rateLimitRemaining: number | null;
  errorStatus?: number;
  errorText?: string;
}

async function fetchRemoteBranchTree(
  owner: string,
  repo: string,
  branch: string,
  token: string,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<RemoteTreeMap> {
  const refPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
  const refRes = await githubApiRequest<{ object?: { sha?: string } }>(token, refPath, opts);
  if (refRes.status === 404) {
    return {
      branchExists: false,
      commitSha: null,
      treeSha: null,
      truncated: false,
      blobs: new Map(),
      rateLimitRemaining: refRes.rateLimitRemaining,
    };
  }
  if (!refRes.ok || !refRes.data?.object?.sha) {
    return {
      branchExists: false,
      commitSha: null,
      treeSha: null,
      truncated: false,
      blobs: new Map(),
      rateLimitRemaining: refRes.rateLimitRemaining,
      errorStatus: refRes.status,
      errorText: refRes.errorText || 'FAILED_TO_READ_BRANCH_REF',
    };
  }
  const commitSha = refRes.data.object.sha;
  const commitRes = await githubApiRequest<{ tree?: { sha?: string } }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(commitSha)}`,
    opts,
  );
  if (!commitRes.ok || !commitRes.data?.tree?.sha) {
    return {
      branchExists: true,
      commitSha,
      treeSha: null,
      truncated: false,
      blobs: new Map(),
      rateLimitRemaining: commitRes.rateLimitRemaining,
      errorStatus: commitRes.status,
      errorText: commitRes.errorText || 'FAILED_TO_READ_COMMIT',
    };
  }
  const treeSha = commitRes.data.tree.sha;
  const treeRes = await githubApiRequest<{
    truncated?: boolean;
    tree?: Array<{ path?: string; type?: string; sha?: string }>;
  }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    opts,
  );
  if (!treeRes.ok || !Array.isArray(treeRes.data?.tree)) {
    return {
      branchExists: true,
      commitSha,
      treeSha,
      truncated: false,
      blobs: new Map(),
      rateLimitRemaining: treeRes.rateLimitRemaining,
      errorStatus: treeRes.status,
      errorText: treeRes.errorText || 'FAILED_TO_READ_TREE',
    };
  }
  const blobs = new Map<string, string>();
  for (const item of treeRes.data.tree) {
    if (item.type === 'blob' && item.path && item.sha) {
      blobs.set(item.path, item.sha);
    }
  }
  return {
    branchExists: true,
    commitSha,
    treeSha,
    truncated: Boolean(treeRes.data.truncated),
    blobs,
    rateLimitRemaining: treeRes.rateLimitRemaining,
  };
}

export async function getSyncStatus(params: {
  owner: string;
  repo: string;
  branch: string;
  token: string;
  authSource: 'server_env' | 'request_header' | 'none';
  fetchImpl?: typeof fetch;
}): Promise<SyncRepoStatus> {
  const coords = validateRepoCoords(params.owner, params.repo, params.branch);
  const warnings: string[] = [];
  if (!params.token.trim()) {
    return {
      ok: false,
      serverTokenConfigured: params.authSource === 'server_env',
      authSource: params.authSource,
      owner: coords.owner,
      repo: coords.repo,
      branch: coords.branch,
      repoAccessible: false,
      canPush: false,
      branchExists: false,
      branchProtected: false,
      tokenKind: 'unknown',
      scopes: [],
      warnings: ['لا يوجد توكن GitHub مضبوط (يفضّل ضبط GITHUB_TOKEN على الخادم أو تمرير PAT).'],
      error: 'MISSING_TOKEN',
    };
  }

  const userRes = await githubApiRequest<{ login?: string }>(params.token, '/user', {
    fetchImpl: params.fetchImpl,
  });
  if (!userRes.ok) {
    return {
      ok: false,
      serverTokenConfigured: params.authSource === 'server_env',
      authSource: params.authSource,
      owner: coords.owner,
      repo: coords.repo,
      branch: coords.branch,
      repoAccessible: false,
      canPush: false,
      branchExists: false,
      branchProtected: false,
      tokenKind: 'unknown',
      scopes: [],
      rateLimitRemaining: userRes.rateLimitRemaining,
      rateLimitResetUtc: userRes.rateLimitResetUtc,
      warnings,
      error: `TOKEN_INVALID_HTTP_${userRes.status}: ${userRes.errorText || ''}`,
    };
  }

  const oauthHeader = userRes.headers.get('x-oauth-scopes') || '';
  const scopes = oauthHeader.split(',').map((s) => s.trim()).filter(Boolean);
  const tokenKind: SyncRepoStatus['tokenKind'] = scopes.length > 0 ? 'classic' : 'fine_grained';
  if (tokenKind === 'classic' && !scopes.includes('workflow')) {
    warnings.push('التوكن لا يحتوي صلاحية workflow — لن يمكن تحديث ملفات .github/workflows/*.yml.');
  }

  const repoRes = await githubApiRequest<{
    default_branch?: string;
    permissions?: { push?: boolean; admin?: boolean };
  }>(params.token, `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}`, {
    fetchImpl: params.fetchImpl,
  });
  if (!repoRes.ok) {
    return {
      ok: false,
      serverTokenConfigured: params.authSource === 'server_env',
      authSource: params.authSource,
      owner: coords.owner,
      repo: coords.repo,
      branch: coords.branch,
      repoAccessible: false,
      canPush: false,
      branchExists: false,
      branchProtected: false,
      tokenKind,
      scopes,
      rateLimitRemaining: repoRes.rateLimitRemaining,
      rateLimitResetUtc: repoRes.rateLimitResetUtc,
      warnings,
      error: `REPO_ACCESS_HTTP_${repoRes.status}: ${repoRes.errorText || ''}`,
    };
  }

  const canPush = Boolean(repoRes.data?.permissions?.push || repoRes.data?.permissions?.admin);
  const permCheck = evaluateTokenScopeRequirement({
    tokenKind,
    scopes,
    canPush,
    touchesWorkflows: false,
  });
  for (const w of permCheck.warnings) {
    if (!warnings.includes(w)) warnings.push(w);
  }
  if (tokenKind === 'fine_grained' && canPush) {
    warnings.push('Fine-grained PAT مقبول (لا يُشترط X-OAuth-Scopes). تُطلب صلاحية Workflows فقط عند تعديل ملفات .github/workflows/*.yml.');
  }

  const branchRes = await githubApiRequest<{
    protected?: boolean;
    commit?: { sha?: string };
  }>(
    params.token,
    `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/branches/${coords.branch.split('/').map(encodeURIComponent).join('/')}`,
    { fetchImpl: params.fetchImpl },
  );

  const branchExists = branchRes.ok;
  const branchProtected = Boolean(branchRes.data?.protected);
  if (branchProtected) {
    warnings.push(`الفرع ${coords.branch} محمي — يُنصح بالرفع إلى فرع Pull Request معزول.`);
  }

  return {
    ok: true,
    serverTokenConfigured: params.authSource === 'server_env',
    authSource: params.authSource,
    owner: coords.owner,
    repo: coords.repo,
    branch: coords.branch,
    defaultBranch: repoRes.data?.default_branch,
    repoAccessible: true,
    canPush,
    branchExists,
    branchProtected,
    headSha: branchRes.data?.commit?.sha ?? null,
    tokenKind,
    scopes,
    rateLimitRemaining: branchRes.rateLimitRemaining ?? repoRes.rateLimitRemaining,
    rateLimitResetUtc: branchRes.rateLimitResetUtc ?? repoRes.rateLimitResetUtc,
    warnings,
  };
}

export async function planSync(params: {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  token: string;
  baseBranchForNew?: string;
  syncMode?: SyncComparisonMode;
  onlyPaths?: string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<SyncPlan> {
  const coords = validateRepoCoords(params.owner, params.repo, params.branch);
  const requestedMode: SyncComparisonMode =
    params.syncMode === 'INITIAL_BRANCH_SNAPSHOT' ? 'INITIAL_BRANCH_SNAPSHOT' : 'three_way';
  if (
    requestedMode === 'INITIAL_BRANCH_SNAPSHOT' &&
    (coords.branch === 'main' || coords.branch === 'master')
  ) {
    throw new Error(
      `INVALID_SNAPSHOT_TARGET: يُمنع استخدام نمط INITIAL_BRANCH_SNAPSHOT على الفرع الرئيسي (${coords.branch}). استخدم فرع حفظ مستقل مبني على main.`,
    );
  }

  const repoKey = `${coords.owner}/${coords.repo}@${coords.branch}`;
  const manifest = loadCanonicalManifest(params.repoRoot);
  const onlySet = params.onlyPaths && params.onlyPaths.length > 0
    ? new Set(params.onlyPaths.map((p) => normalizeSafeRelPath(p)))
    : null;
  const discoveredAll = discoverEligibleFiles(params.repoRoot, manifest);
  const localFiles = onlySet ? discoveredAll.filter((f) => onlySet.has(f.path)) : discoveredAll;
  const localMap = new Map(localFiles.map((f) => [f.path, f]));
  const baseline = loadSyncBaseline(params.repoRoot, repoKey);
  const baselinePresent = Boolean(baseline);
  const effectiveComparisonMode: SyncComparisonMode =
    requestedMode === 'INITIAL_BRANCH_SNAPSHOT' && !baselinePresent
      ? 'INITIAL_BRANCH_SNAPSHOT'
      : 'three_way';
  const warnings: string[] = [];

  let remote = await fetchRemoteBranchTree(coords.owner, coords.repo, coords.branch, params.token, {
    fetchImpl: params.fetchImpl,
    signal: params.signal,
  });
  let branchExists = remote.branchExists;
  let comparedBranchName = coords.branch;

  if (!remote.branchExists && !remote.errorStatus && params.baseBranchForNew) {
    const baseCoords = validateRepoCoords(coords.owner, coords.repo, params.baseBranchForNew);
    comparedBranchName = baseCoords.branch;
    remote = await fetchRemoteBranchTree(coords.owner, coords.repo, baseCoords.branch, params.token, {
      fetchImpl: params.fetchImpl,
      signal: params.signal,
    });
    warnings.push(`الفرع ${coords.branch} غير موجود بعد؛ المقارنة تستند إلى ${baseCoords.branch}.`);
  }

  if (remote.errorStatus) {
    return {
      ok: false,
      repoKey,
      owner: coords.owner,
      repo: coords.repo,
      branch: coords.branch,
      branchExists: false,
      comparisonMode: effectiveComparisonMode,
      baselinePresent,
      baseRef: null,
      overlayCount: 0,
      baseCommitSha: null,
      baseTreeSha: null,
      treeTruncated: false,
      entries: [],
      summary: {
        totalDiscoveredLocal: localFiles.length,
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
      },
      warnings,
      error: `HTTP ${remote.errorStatus}: ${remote.errorText || 'تعذر قراءة شجرة GitHub.'}`,
    };
  }

  const baseRef = remote.commitSha ? `${comparedBranchName}@${remote.commitSha}` : null;
  if (effectiveComparisonMode === 'INITIAL_BRANCH_SNAPSHOT') {
    warnings.push(
      `نمط المزامنة: INITIAL_BRANCH_SNAPSHOT (بدون .chesslab-sync/baseline.json) مرتبط بالمرجع الحي ${baseRef ?? comparedBranchName}. لا توجد مقارنة ثلاثية؛ الملفات المشتركة المختلفة داخل Manifest تُصنّف WORKSPACE_OVERLAY على الفرع المستقل فقط مع الحفاظ على جميع ملفات REMOTE_ONLY وعدم لمس main.`,
    );
  } else if (requestedMode === 'INITIAL_BRANCH_SNAPSHOT' && baselinePresent) {
    warnings.push(
      'توجد نقطة أساس موثوقة (.chesslab-sync/baseline.json) — تم استخدام المقارنة الثلاثية الصارمة (three_way) بدلاً من INITIAL_BRANCH_SNAPSHOT.',
    );
  }

  if (remote.truncated) {
    warnings.push('شجرة GitHub مُقتطعة (truncated=true) بسبب حجم المستودع الكبير.');
  }

  const allPaths = new Set<string>();
  for (const p of localMap.keys()) allPaths.add(p);
  for (const p of remote.blobs.keys()) {
    if ((!onlySet || onlySet.has(p)) && !isExcludedPath(p, manifest) && !isSecretPath(p)) {
      allPaths.add(p);
    }
  }
  if (baseline) {
    for (const p of Object.keys(baseline.files)) {
      if ((!onlySet || onlySet.has(p)) && !isExcludedPath(p, manifest)) allPaths.add(p);
    }
  }

  const entries: SyncDiffEntry[] = [];
  const summary: SyncPlanSummary = {
    totalDiscoveredLocal: localFiles.length,
    totalRemoteFiles: remote.blobs.size,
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

  for (const p of Array.from(allPaths).sort()) {
    let loc = localMap.get(p) ?? null;
    const remSha = remote.blobs.get(p) ?? null;
    const baseSha = baseline?.files[p]?.sha ?? null;
    const prot = isProtectedPath(p, manifest);
    const createOnly = isCreateIfMissingPath(p, manifest);

    // Prevent false local_deleted / remote_added for files that live on disk outside
    // manifest includeRoots/includeRootFiles (e.g. bun.lock pushed via extraExactPaths
    // or public/stockfish/* already present on disk).
    if (!loc && !isExcludedPath(p, manifest) && !isSecretPath(p)) {
      try {
        const abs = resolveConfinedPath(params.repoRoot, p);
        if (fs.existsSync(abs)) {
          const lst = fs.lstatSync(abs);
          if (lst.isFile() && !lst.isSymbolicLink() && lst.size <= manifest.maxFileBytes) {
            const buf = fs.readFileSync(abs);
            const secretReason = scanContentForSecrets(p, buf);
            loc = {
              path: p,
              sha: computeGitBlobSha1Bytes(buf),
              size: buf.byteLength,
              protected: prot,
              createIfMissingOnly: createOnly,
              secretBlocked: secretReason !== null,
              ...(secretReason ? { secretReason } : {}),
            };
          }
        }
      } catch {
        // Invalid/escaping path stays treated as absent locally
      }
    }

    if (loc?.secretBlocked) {
      summary.secretBlocked += 1;
      entries.push({
        path: p,
        kind: 'secret_blocked',
        localSha: loc.sha,
        remoteSha: remSha,
        baselineSha: baseSha,
        protected: prot,
        createIfMissingOnly: createOnly,
        reason: `محظور أمنياً (${loc.secretReason}).`,
      });
      continue;
    }

    if (prot) {
      summary.protectedTotal += 1;
      if (loc && !remSha && createOnly) {
        summary.localAdded += 1;
        entries.push({
          path: p,
          kind: 'local_added',
          localSha: loc.sha,
          remoteSha: null,
          baselineSha: baseSha,
          protected: true,
          createIfMissingOnly: true,
          reason: 'ملف حالة مفقود بعيداً — مسموح بإنشائه مرة واحدة فقط.',
        });
      } else if (loc && remSha && loc.sha !== remSha) {
        summary.protectedDrift += 1;
        entries.push({
          path: p,
          kind: 'protected',
          localSha: loc.sha,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: true,
          createIfMissingOnly: createOnly,
          reason: 'ملف محمي مختلف عن GitHub — ممنوع استبداله تلقائياً.',
        });
      } else {
        summary.unchanged += 1;
        entries.push({
          path: p,
          kind: 'unchanged',
          localSha: loc?.sha ?? null,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: true,
          createIfMissingOnly: createOnly,
        });
      }
      continue;
    }

    // Standard 3-way comparison
    if (loc && remSha && loc.sha === remSha) {
      summary.unchanged += 1;
      entries.push({
        path: p,
        kind: 'unchanged',
        localSha: loc.sha,
        remoteSha: remSha,
        baselineSha: baseSha,
        protected: false,
        createIfMissingOnly: false,
      });
    } else if (loc && !remSha) {
      if (baseSha && baseSha === loc.sha) {
        summary.remoteDeleted += 1;
        entries.push({
          path: p,
          kind: 'remote_deleted',
          localSha: loc.sha,
          remoteSha: null,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
        });
      } else if (baseSha && baseSha !== loc.sha) {
        summary.conflicts += 1;
        entries.push({
          path: p,
          kind: 'conflict',
          localSha: loc.sha,
          remoteSha: null,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
          reason: 'حُذف بعيداً بينما عُدّل محلياً بعد آخر مزامنة.',
        });
      } else {
        summary.localAdded += 1;
        entries.push({
          path: p,
          kind: 'local_added',
          localSha: loc.sha,
          remoteSha: null,
          baselineSha: null,
          protected: false,
          createIfMissingOnly: false,
        });
      }
    } else if (!loc && remSha) {
      if (baseSha && baseSha === remSha) {
        summary.localDeleted += 1;
        entries.push({
          path: p,
          kind: 'local_deleted',
          localSha: null,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
        });
      } else if (baseSha && baseSha !== remSha) {
        summary.conflicts += 1;
        entries.push({
          path: p,
          kind: 'conflict',
          localSha: null,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
          reason: 'حُذف محلياً بينما عُدّل بعيداً بعد آخر مزامنة.',
        });
      } else {
        summary.remoteAdded += 1;
        entries.push({
          path: p,
          kind: 'remote_added',
          localSha: null,
          remoteSha: remSha,
          baselineSha: null,
          protected: false,
          createIfMissingOnly: false,
        });
      }
    } else if (loc && remSha && loc.sha !== remSha) {
      if (baseSha && baseSha === remSha) {
        summary.localModified += 1;
        entries.push({
          path: p,
          kind: 'local_modified',
          localSha: loc.sha,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
        });
      } else if (baseSha && baseSha === loc.sha) {
        summary.remoteModified += 1;
        entries.push({
          path: p,
          kind: 'remote_modified',
          localSha: loc.sha,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
        });
      } else if (effectiveComparisonMode === 'INITIAL_BRANCH_SNAPSHOT') {
        summary.localModified += 1;
        entries.push({
          path: p,
          kind: 'local_modified',
          overlay: true,
          localSha: loc.sha,
          remoteSha: remSha,
          baselineSha: null,
          protected: false,
          createIfMissingOnly: false,
          reason: `تراكب مقصود من Workspace (INITIAL_BRANCH_SNAPSHOT) على الفرع المستقل فقط — بدون نقطة أساس ثلاثية، مرجع الأساس الحي: ${baseRef ?? comparedBranchName}.`,
        });
      } else {
        summary.conflicts += 1;
        entries.push({
          path: p,
          kind: 'conflict',
          localSha: loc.sha,
          remoteSha: remSha,
          baselineSha: baseSha,
          protected: false,
          createIfMissingOnly: false,
          reason: baseSha
            ? 'تعدّل الملف محلياً وبعيداً منذ آخر نقطة تزامن.'
            : 'تعارض: الملف مختلف بين المحلي والبعيد ولا توجد نقطة أساس سابقة.',
        });
      }
    }
  }

  const semanticSummary: SyncSemanticSummary = {
    IDENTICAL: 0,
    WORKSPACE_ONLY: 0,
    MODIFIED: 0,
    WORKSPACE_OVERLAY: 0,
    REMOTE_ONLY: 0,
    TRUE_CONFLICT: 0,
    PROTECTED_DRIFT: 0,
    SECRET_BLOCKED: 0,
  };
  for (const e of entries) {
    let cls: SyncSemanticClassification;
    if (e.overlay) {
      cls = 'WORKSPACE_OVERLAY';
    } else {
      switch (e.kind) {
        case 'unchanged':
          cls = 'IDENTICAL';
          break;
        case 'local_added':
          cls = 'WORKSPACE_ONLY';
          break;
        case 'local_modified':
        case 'remote_deleted':
          cls = 'MODIFIED';
          break;
        case 'remote_added':
        case 'remote_modified':
        case 'local_deleted':
          cls = 'REMOTE_ONLY';
          break;
        case 'protected':
          cls = 'PROTECTED_DRIFT';
          break;
        case 'secret_blocked':
          cls = 'SECRET_BLOCKED';
          break;
        case 'conflict':
        default:
          cls = 'TRUE_CONFLICT';
          break;
      }
    }
    e.classification = cls;
    semanticSummary[cls] += 1;
  }

  return {
    ok: true,
    repoKey,
    owner: coords.owner,
    repo: coords.repo,
    branch: coords.branch,
    branchExists,
    comparisonMode: effectiveComparisonMode,
    baselinePresent,
    baseRef,
    overlayCount: semanticSummary.WORKSPACE_OVERLAY,
    baseCommitSha: remote.commitSha,
    baseTreeSha: remote.treeSha,
    treeTruncated: remote.truncated,
    entries,
    summary,
    semanticSummary,
    warnings,
  };
}

export async function executeAtomicPush(params: {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  token: string;
  commitMessage?: string;
  createBranchFrom?: string;
  allowMainDirectPush?: boolean;
  includeDeletes?: boolean;
  confirmConflicts?: boolean;
  conflictResolutions?: Record<string, ConflictResolutionChoice>;
  syncMode?: SyncComparisonMode;
  expectedBaseCommitSha?: string;
  extraExactPaths?: string[];
  onlyPaths?: string[];
  fetchImpl?: typeof fetch;
}): Promise<SyncExecutionResult> {
  const job = acquireMutex('push');
  const coords = validateRepoCoords(params.owner, params.repo, params.branch);
  const repoKey = `${coords.owner}/${coords.repo}@${coords.branch}`;

  try {
    if ((coords.branch === 'main' || coords.branch === 'master') && !params.allowMainDirectPush) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles: [],
        protectedDriftFiles: [],
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: `تم حظر الدفع المباشر للفرع ${coords.branch}. اختر فرع Pull Request معزول أو فعّل التأكيد الصريح.`,
        error: 'MAIN_DIRECT_PUSH_BLOCKED',
      };
    }

    const plan = await planSync({
      repoRoot: params.repoRoot,
      owner: coords.owner,
      repo: coords.repo,
      branch: coords.branch,
      token: params.token,
      baseBranchForNew: params.createBranchFrom,
      syncMode: params.syncMode,
      onlyPaths: params.onlyPaths,
      fetchImpl: params.fetchImpl,
      signal: job.controller.signal,
    });

    if (
      params.expectedBaseCommitSha &&
      plan.ok &&
      plan.baseCommitSha &&
      plan.baseCommitSha !== params.expectedBaseCommitSha
    ) {
      return {
        ok: false,
        status: 'conflict',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles: [],
        protectedDriftFiles: [],
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: `تغيّر HEAD الفرع الأساسي أثناء التنفيذ (المتوقع ${params.expectedBaseCommitSha}، الحي ${plan.baseCommitSha}). تم الإيقاف الآمن قبل الرفع.`,
        error: 'BASE_COMMIT_SHA_MISMATCH',
      };
    }

    if (!plan.ok || !plan.baseCommitSha || !plan.baseTreeSha) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles: [],
        protectedDriftFiles: [],
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: plan.error || 'تعذر بناء خطة الرفع من GitHub.',
        error: plan.error || 'PLAN_FAILED',
      };
    }

    if (plan.treeTruncated) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles: [],
        protectedDriftFiles: [],
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: 'تم إيقاف الرفع لأن شجرة GitHub مُقتطعة (truncated) ولا يمكن التحقق الكامل من كل الملفات.',
        error: 'REMOTE_TREE_TRUNCATED',
      };
    }

    // Hard block secret leaks before sending a single blob
    const secretEntries = plan.entries.filter((e) => e.kind === 'secret_blocked');
    if (secretEntries.length > 0) {
      return {
        ok: false,
        status: 'blocked_secret',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles: [],
        protectedDriftFiles: [],
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: secretEntries.map((s) => ({
          path: s.path,
          status: 400,
          reason: s.reason || 'secret_blocked',
        })),
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: `تم إيقاف الرفع أمنياً لوجود ${secretEntries.length} ملف يحتوي نمط سر/توكن محتمل.`,
        error: 'SECRET_DETECTED',
      };
    }

    const resolutions = params.conflictResolutions || {};
    const unresolvedConflicts: string[] = [];
    const protectedDriftFiles: string[] = [];
    const skippedFiles: string[] = [];
    const uploadQueue: SyncDiffEntry[] = [];
    const deleteQueue: SyncDiffEntry[] = [];

    for (const e of plan.entries) {
      if (e.kind === 'protected') {
        protectedDriftFiles.push(e.path);
        continue;
      }
      if (e.kind === 'local_added' || e.kind === 'local_modified') {
        uploadQueue.push(e);
      } else if (e.kind === 'local_deleted' && params.includeDeletes) {
        deleteQueue.push(e);
      } else if (e.kind === 'conflict') {
        const choice = resolutions[e.path];
        if (choice === 'use_local' && params.confirmConflicts && e.localSha) {
          uploadQueue.push(e);
        } else if (choice === 'skip') {
          skippedFiles.push(e.path);
        } else {
          unresolvedConflicts.push(e.path);
        }
      }
    }

    // Explicitly requested non-protected, non-secret extras (e.g., bun.lock paired with package.json)
    if (Array.isArray(params.extraExactPaths) && params.extraExactPaths.length > 0) {
      const manifestForExtras = loadCanonicalManifest(params.repoRoot);
      const queuedSet = new Set(uploadQueue.map((u) => u.path));
      for (const rawExtra of params.extraExactPaths) {
        const rel = normalizeSafeRelPath(rawExtra);
        if (queuedSet.has(rel)) continue;
        if (isProtectedPath(rel, manifestForExtras)) {
          protectedDriftFiles.push(rel);
          continue;
        }
        const abs = resolveConfinedPath(params.repoRoot, rel);
        if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile() || fs.lstatSync(abs).isSymbolicLink()) {
          throw new Error(`INVALID_EXTRA_PATH: الملف غير موجود أو غير صالح: ${rel}`);
        }
        const buf = fs.readFileSync(abs);
        if (buf.byteLength > manifestForExtras.maxFileBytes) {
          throw new Error(`INVALID_EXTRA_PATH: حجم الملف يتجاوز الحد الأقصى: ${rel}`);
        }
        const secretHit = scanContentForSecrets(rel, buf);
        if (secretHit) {
          return {
            ok: false,
            status: 'blocked_secret',
            operation: 'push',
            jobId: job.jobId,
            repoKey,
            branch: coords.branch,
            commitsCreated: 0,
            blobsUploaded: 0,
            filesVerified: 0,
            filesChanged: 0,
            skippedFiles,
            protectedDriftFiles,
            conflictedFiles: [],
            missingFiles: [],
            failedFiles: [{ path: rel, status: 400, reason: `SECRET_BLOCKED:${secretHit}` }],
            unverifiedFiles: [],
            fileResults: [],
            summaryAr: `تم إيقاف الرفع أمنياً: الملف الإضافي ${rel} يحتوي نمط سر/توكن محتمل.`,
            error: 'SECRET_DETECTED',
          };
        }
        queuedSet.add(rel);
        uploadQueue.push({
          path: rel,
          kind: 'local_added',
          localSha: computeGitBlobSha1Bytes(buf),
          remoteSha: null,
          baselineSha: null,
          protected: false,
          createIfMissingOnly: false,
          reason: 'إدراج صريح كجزء من زوج ذري معتمد.',
        });
      }
    }

    if (unresolvedConflicts.length > 0) {
      return {
        ok: false,
        status: 'conflict',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: unresolvedConflicts,
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: unresolvedConflicts.map((p) => ({
          path: p,
          action: 'conflict',
          verified: false,
          reason: 'يتطلب قراراً صريحاً قبل الكتابة فوق النسخة البعيدة.',
        })),
        summaryAr: `تم إيقاف الرفع لحماية العمل: يوجد ${unresolvedConflicts.length} ملف متعارض يتطلب مراجعة صريحة.`,
        error: 'CONFLICTS_REQUIRE_RESOLUTION',
      };
    }

    // No changes to commit — still report honest status (protectedDrift prevents full success!)
    if (uploadQueue.length === 0 && deleteQueue.length === 0) {
      const hasIncomplete = skippedFiles.length > 0 || protectedDriftFiles.length > 0;
      return {
        ok: !hasIncomplete,
        status: hasIncomplete ? 'partial' : 'synced_verified',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        newCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: plan.summary.unchanged,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: hasIncomplete
          ? `لا توجد ملفات مرفوعة، لكن يوجد ${skippedFiles.length} متخطّى و${protectedDriftFiles.length} محمي مختلف عن GitHub.`
          : `جميع الملفات المؤهلة (${plan.summary.unchanged}) متطابقة ومحقّقة على ${coords.branch}.`,
      };
    }

    const manifest = loadCanonicalManifest(params.repoRoot);
    if (uploadQueue.length + deleteQueue.length > manifest.maxFilesPerBatch) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: `حجم الدفعة (${uploadQueue.length + deleteQueue.length}) يتجاوز الحد الآمن (${manifest.maxFilesPerBatch}).`,
        error: 'BATCH_TOO_LARGE',
      };
    }

    // Create recoverable checkpoint of current baseline/touched files before pushing
    const ckpt = createCheckpoint({
      repoRoot: params.repoRoot,
      operation: 'push',
      branch: coords.branch,
      repoKey,
      baseCommitSha: plan.baseCommitSha,
      relPaths: uploadQueue.map((u) => u.path),
      note: `Pre-push atomic snapshot (${uploadQueue.length} uploads, ${deleteQueue.length} deletes)`,
    });

    // Step 1: Upload ONLY changed/added blobs with bounded concurrency
    const failedFiles: Array<{ path: string; status: number; reason: string }> = [];
    let lastRateLimit: number | null = null;
    const blobResults = await runWithConcurrency(uploadQueue, DEFAULT_BLOB_CONCURRENCY, async (entry) => {
      const abs = resolveConfinedPath(params.repoRoot, entry.path);
      if (!fs.existsSync(abs)) {
        return { path: entry.path, ok: false, status: 404, sha: null, reason: 'MISSING_LOCAL_FILE' };
      }
      const raw = fs.readFileSync(abs);
      const localSha = computeGitBlobSha1Bytes(raw);
      const secretHit = scanContentForSecrets(entry.path, raw);
      if (secretHit) {
        return { path: entry.path, ok: false, status: 400, sha: null, reason: `SECRET_BLOCKED:${secretHit}` };
      }
      const res = await githubApiRequest<{ sha?: string }>(
        params.token,
        `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/git/blobs`,
        {
          method: 'POST',
          body: {
            content: raw.toString('base64'),
            encoding: 'base64',
          },
          fetchImpl: params.fetchImpl,
          signal: job.controller.signal,
        },
      );
      if (res.rateLimitRemaining !== null) lastRateLimit = res.rateLimitRemaining;
      if (!res.ok || !res.data?.sha) {
        return {
          path: entry.path,
          ok: false,
          status: res.status,
          sha: null,
          reason: res.errorText || `HTTP_${res.status}`,
        };
      }
      if (res.data.sha !== localSha) {
        return {
          path: entry.path,
          ok: false,
          status: 500,
          sha: res.data.sha,
          reason: `BLOB_SHA_MISMATCH: local=${localSha.slice(0, 7)} remote=${res.data.sha.slice(0, 7)}`,
        };
      }
      return { path: entry.path, ok: true, status: res.status, sha: res.data.sha, reason: '' };
    });

    for (const br of blobResults) {
      if (!br.ok || !br.sha) {
        failedFiles.push({ path: br.path, status: br.status, reason: br.reason });
      }
    }

    // Abort atomically BEFORE creating tree/commit/ref update if ANY blob failed!
    if (failedFiles.length > 0) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: blobResults.filter((b) => b.ok).length,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: failedFiles.filter((f) => f.status === 404).map((f) => f.path),
        failedFiles,
        unverifiedFiles: [],
        checkpointId: ckpt.checkpointId,
        fileResults: [],
        summaryAr: `تم إلغاء الرفع الذري قبل إنشاء أي Commit لأن ${failedFiles.length} ملفاً فشل رفعه. الفرع البعيد لم يتغيّر.`,
        error: 'BLOB_UPLOAD_FAILED_ABORTED_ATOMIC',
        rateLimitRemaining: lastRateLimit,
      };
    }

    // Step 2: Build ONE tree on top of baseTreeSha
    const treeEntries: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string | null }> = [
      ...blobResults.map((b) => ({
        path: b.path,
        mode: '100644' as const,
        type: 'blob' as const,
        sha: b.sha as string,
      })),
      ...deleteQueue.map((d) => ({
        path: d.path,
        mode: '100644' as const,
        type: 'blob' as const,
        sha: null,
      })),
    ];

    const treeRes = await githubApiRequest<{ sha?: string }>(
      params.token,
      `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/git/trees`,
      {
        method: 'POST',
        body: {
          base_tree: plan.baseTreeSha,
          tree: treeEntries,
        },
        fetchImpl: params.fetchImpl,
        signal: job.controller.signal,
      },
    );
    if (!treeRes.ok || !treeRes.data?.sha) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: blobResults.length,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [{ path: '<git/trees>', status: treeRes.status, reason: treeRes.errorText || 'TREE_CREATE_FAILED' }],
        unverifiedFiles: [],
        checkpointId: ckpt.checkpointId,
        fileResults: [],
        summaryAr: `فشل إنشاء شجرة Git الذرية (HTTP ${treeRes.status}). الفرع البعيد لم يتغيّر.`,
        error: treeRes.errorText || 'TREE_CREATE_FAILED',
      };
    }

    // Step 3: Create ONE commit for the entire batch
    const commitMsg =
      (params.commitMessage || '').trim() ||
      `chore(sync): atomic ChessLab batch (${blobResults.length} updated, ${deleteQueue.length} deleted)`;
    const commitRes = await githubApiRequest<{ sha?: string }>(
      params.token,
      `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/git/commits`,
      {
        method: 'POST',
        body: {
          message: commitMsg,
          tree: treeRes.data.sha,
          parents: [plan.baseCommitSha],
        },
        fetchImpl: params.fetchImpl,
        signal: job.controller.signal,
      },
    );
    if (!commitRes.ok || !commitRes.data?.sha) {
      return {
        ok: false,
        status: 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: blobResults.length,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [{ path: '<git/commits>', status: commitRes.status, reason: commitRes.errorText || 'COMMIT_CREATE_FAILED' }],
        unverifiedFiles: [],
        checkpointId: ckpt.checkpointId,
        fileResults: [],
        summaryAr: `فشل إنشاء الـ Commit الذري (HTTP ${commitRes.status}). الفرع البعيد لم يتغيّر.`,
        error: commitRes.errorText || 'COMMIT_CREATE_FAILED',
      };
    }
    const newCommitSha = commitRes.data.sha;

    // Step 4: Atomically create or fast-forward branch ref (NEVER force: true!)
    const refEndpoint = plan.branchExists
      ? `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/git/refs/heads/${coords.branch.split('/').map(encodeURIComponent).join('/')}`
      : `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/git/refs`;
    const refRes = await githubApiRequest<{ object?: { sha?: string } }>(
      params.token,
      refEndpoint,
      {
        method: plan.branchExists ? 'PATCH' : 'POST',
        body: plan.branchExists
          ? { sha: newCommitSha, force: false }
          : { ref: `refs/heads/${coords.branch}`, sha: newCommitSha },
        fetchImpl: params.fetchImpl,
        signal: job.controller.signal,
      },
    );
    if (!refRes.ok) {
      const isConflict = refRes.status === 409 || refRes.status === 422;
      return {
        ok: false,
        status: isConflict ? 'conflict' : 'failed',
        operation: 'push',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: blobResults.length,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: isConflict ? uploadQueue.map((u) => u.path) : [],
        missingFiles: [],
        failedFiles: [{ path: `refs/heads/${coords.branch}`, status: refRes.status, reason: refRes.errorText || 'REF_UPDATE_FAILED' }],
        unverifiedFiles: [],
        checkpointId: ckpt.checkpointId,
        fileResults: [],
        summaryAr: isConflict
          ? `تعارض في مرجع الفرع ${coords.branch} (HTTP ${refRes.status}): وصلت تعديلات جديدة على GitHub أثناء الرفع. لم يتم استخدام force-push.`
          : `فشل تحديث مرجع الفرع ${coords.branch} (HTTP ${refRes.status}).`,
        error: refRes.errorText || (isConflict ? 'NON_FAST_FORWARD_CONFLICT' : 'REF_UPDATE_FAILED'),
      };
    }

    // Step 5: Mandatory post-push verification directly against remote commit tree!
    const verifyTree = await fetchRemoteBranchTree(coords.owner, coords.repo, coords.branch, params.token, {
      fetchImpl: params.fetchImpl,
      signal: job.controller.signal,
    });
    const unverifiedFiles: string[] = [];
    const fileResults: SyncFileResult[] = [];
    const verifiedBaselineFiles: Record<string, { sha: string; syncedAtUtc: string }> = {};
    const nowUtc = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

    if (verifyTree.errorStatus || !verifyTree.branchExists) {
      unverifiedFiles.push(...uploadQueue.map((u) => u.path));
    } else {
      for (const b of blobResults) {
        const remSha = verifyTree.blobs.get(b.path) ?? null;
        if (remSha === b.sha) {
          verifiedBaselineFiles[b.path] = { sha: remSha!, syncedAtUtc: nowUtc };
          fileResults.push({
            path: b.path,
            action: 'uploaded',
            expectedSha: b.sha,
            verifiedSha: remSha,
            verified: true,
          });
        } else {
          unverifiedFiles.push(b.path);
          fileResults.push({
            path: b.path,
            action: 'failed',
            expectedSha: b.sha,
            verifiedSha: remSha,
            verified: false,
            reason: `POST_PUSH_SHA_MISMATCH: expected=${b.sha} remote=${remSha ?? 'MISSING'}`,
          });
        }
      }
      for (const d of deleteQueue) {
        const stillThere = verifyTree.blobs.has(d.path);
        if (stillThere) {
          unverifiedFiles.push(d.path);
        }
      }
      // Keep baseline synced for unchanged verified entries too
      for (const e of plan.entries) {
        if (e.kind === 'unchanged' && e.localSha && verifyTree.blobs.get(e.path) === e.localSha) {
          verifiedBaselineFiles[e.path] = { sha: e.localSha, syncedAtUtc: nowUtc };
        }
      }
    }

    // Save baseline ONLY for verified files, preserving untouched entries during scoped pushes!
    if (Object.keys(verifiedBaselineFiles).length > 0 && unverifiedFiles.length === 0) {
      const existing = params.onlyPaths && params.onlyPaths.length > 0
        ? loadSyncBaseline(params.repoRoot, repoKey)
        : null;
      const mergedFiles: Record<string, { sha: string; syncedAtUtc: string }> = {
        ...(existing?.files || {}),
        ...verifiedBaselineFiles,
      };
      for (const d of deleteQueue) {
        delete mergedFiles[d.path];
      }
      saveSyncBaseline(params.repoRoot, {
        repoKey,
        branch: coords.branch,
        lastCommitSha: verifyTree.commitSha || newCommitSha,
        updatedAtUtc: nowUtc,
        files: mergedFiles,
      });
    }

    const fullyVerified =
      unverifiedFiles.length === 0 &&
      skippedFiles.length === 0 &&
      protectedDriftFiles.length === 0 &&
      failedFiles.length === 0;

    return {
      ok: fullyVerified,
      status: fullyVerified ? 'synced_verified' : 'partial',
      operation: 'push',
      jobId: job.jobId,
      repoKey,
      branch: coords.branch,
      baseCommitSha: plan.baseCommitSha,
      newCommitSha,
      commitsCreated: 1,
      blobsUploaded: blobResults.length,
      filesVerified: fileResults.filter((r) => r.verified).length,
      filesChanged: blobResults.length + deleteQueue.length,
      skippedFiles,
      protectedDriftFiles,
      conflictedFiles: [],
      missingFiles: [],
      failedFiles,
      unverifiedFiles,
      checkpointId: ckpt.checkpointId,
      fileResults,
      rateLimitRemaining: verifyTree.rateLimitRemaining ?? lastRateLimit,
      summaryAr: fullyVerified
        ? `تم الرفع الذري والتحقق من ${blobResults.length} ملفاً في Commit واحد (${newCommitSha.slice(0, 7)}) على ${coords.branch}.`
        : `رفع غير مكتمل التحقق: رُفع ${blobResults.length} | غير محقّق ${unverifiedFiles.length} | متخطّى ${skippedFiles.length} | محمي مختلف ${protectedDriftFiles.length}.`,
    };
  } catch (err) {
    const cancelled = err instanceof Error && err.message === 'SYNC_CANCELLED';
    return {
      ok: false,
      status: cancelled ? 'cancelled' : 'failed',
      operation: 'push',
      jobId: job.jobId,
      repoKey,
      branch: coords.branch,
      commitsCreated: 0,
      blobsUploaded: 0,
      filesVerified: 0,
      filesChanged: 0,
      skippedFiles: [],
      protectedDriftFiles: [],
      conflictedFiles: [],
      missingFiles: [],
      failedFiles: [],
      unverifiedFiles: [],
      fileResults: [],
      summaryAr: cancelled
        ? 'تم إلغاء عملية الرفع بناءً على طلب المستخدم.'
        : `فشل الرفع: ${redactSecrets(err instanceof Error ? err.message : String(err), params.token)}`,
      error: redactSecrets(err instanceof Error ? err.message : String(err), params.token),
    };
  } finally {
    releaseMutex(job);
  }
}

export async function executeSafePull(params: {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  token: string;
  confirmConflicts?: boolean;
  conflictResolutions?: Record<string, ConflictResolutionChoice>;
  applyRemoteDeletes?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SyncExecutionResult> {
  const job = acquireMutex('pull');
  const coords = validateRepoCoords(params.owner, params.repo, params.branch);
  const repoKey = `${coords.owner}/${coords.repo}@${coords.branch}`;

  try {
    const plan = await planSync({
      repoRoot: params.repoRoot,
      owner: coords.owner,
      repo: coords.repo,
      branch: coords.branch,
      token: params.token,
      fetchImpl: params.fetchImpl,
      signal: job.controller.signal,
    });

    if (!plan.ok || !plan.branchExists || !plan.baseCommitSha) {
      return {
        ok: false,
        status: 'failed',
        operation: 'pull',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles: [],
        protectedDriftFiles: [],
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: plan.error || `الفرع ${coords.branch} غير موجود على GitHub.`,
        error: plan.error || 'BRANCH_NOT_FOUND',
      };
    }

    const resolutions = params.conflictResolutions || {};
    const unresolvedConflicts: string[] = [];
    const protectedDriftFiles: string[] = [];
    const skippedFiles: string[] = [];
    const pullQueue: SyncDiffEntry[] = [];
    const deleteLocalQueue: SyncDiffEntry[] = [];

    for (const e of plan.entries) {
      if (e.kind === 'protected') {
        protectedDriftFiles.push(e.path);
        continue;
      }
      if (e.kind === 'remote_added' || e.kind === 'remote_modified') {
        if (e.remoteSha) pullQueue.push(e);
      } else if (e.kind === 'remote_deleted' && params.applyRemoteDeletes) {
        deleteLocalQueue.push(e);
      } else if (e.kind === 'conflict') {
        const choice = resolutions[e.path];
        if (choice === 'use_remote' && params.confirmConflicts && e.remoteSha) {
          pullQueue.push(e);
        } else if (choice === 'use_local' || choice === 'skip') {
          skippedFiles.push(e.path);
        } else {
          unresolvedConflicts.push(e.path);
        }
      }
    }

    if (unresolvedConflicts.length > 0) {
      return {
        ok: false,
        status: 'conflict',
        operation: 'pull',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: unresolvedConflicts,
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: unresolvedConflicts.map((p) => ({
          path: p,
          action: 'conflict',
          verified: false,
          reason: 'يوجد تعديل محلي أو اختلاف بلا أساس — لم يُكتب فوق الملف.',
        })),
        summaryAr: `تم إيقاف السحب لحماية التعديلات المحلية: يوجد ${unresolvedConflicts.length} ملف متعارض.`,
        error: 'PULL_CONFLICTS_REQUIRE_RESOLUTION',
      };
    }

    if (pullQueue.length === 0 && deleteLocalQueue.length === 0) {
      const hasIncomplete = skippedFiles.length > 0 || protectedDriftFiles.length > 0;
      return {
        ok: !hasIncomplete,
        status: hasIncomplete ? 'partial' : 'synced_verified',
        operation: 'pull',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: plan.summary.unchanged,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [],
        unverifiedFiles: [],
        fileResults: [],
        summaryAr: hasIncomplete
          ? `لا توجد ملفات مسحوبة، مع وجود ${skippedFiles.length} متخطّى و${protectedDriftFiles.length} محمي مختلف.`
          : `النسخة المحلية مطابقة ومحقّقة بالكامل مع ${coords.branch}.`,
      };
    }

    // Create full local backup checkpoint BEFORE touching a single file!
    const ckpt = createCheckpoint({
      repoRoot: params.repoRoot,
      operation: 'pull',
      branch: coords.branch,
      repoKey,
      baseCommitSha: plan.baseCommitSha,
      relPaths: [...pullQueue.map((p) => p.path), ...deleteLocalQueue.map((d) => d.path)],
      note: `Pre-pull local backup (${pullQueue.length} downloads, ${deleteLocalQueue.length} deletes)`,
    });

    // Fetch blobs via Git Blobs API (no 1 MB Contents API limit!)
    const fetchedBlobs = await runWithConcurrency(pullQueue, DEFAULT_BLOB_CONCURRENCY, async (entry) => {
      const blobRes = await githubApiRequest<{ content?: string; encoding?: string; sha?: string }>(
        params.token,
        `/repos/${encodeURIComponent(coords.owner)}/${encodeURIComponent(coords.repo)}/git/blobs/${encodeURIComponent(entry.remoteSha!)}`,
        { fetchImpl: params.fetchImpl, signal: job.controller.signal },
      );
      if (!blobRes.ok || !blobRes.data || typeof blobRes.data.content !== 'string') {
        return {
          path: entry.path,
          ok: false,
          status: blobRes.status,
          sha: entry.remoteSha!,
          buf: null as Buffer | null,
          reason: blobRes.errorText || `BLOB_FETCH_HTTP_${blobRes.status}`,
        };
      }
      const cleanB64 = blobRes.data.content.replace(/\s+/g, '');
      const buf = Buffer.from(cleanB64, 'base64');
      const actualSha = computeGitBlobSha1Bytes(buf);
      if (actualSha !== entry.remoteSha) {
        return {
          path: entry.path,
          ok: false,
          status: 500,
          sha: entry.remoteSha!,
          buf: null as Buffer | null,
          reason: `PULL_SHA_MISMATCH: expected=${entry.remoteSha} got=${actualSha}`,
        };
      }
      return { path: entry.path, ok: true, status: blobRes.status, sha: actualSha, buf, reason: '' };
    });

    const failedFiles = fetchedBlobs
      .filter((f) => !f.ok || !f.buf)
      .map((f) => ({ path: f.path, status: f.status, reason: f.reason }));

    // If ANY download failed verification, abort cleanly WITHOUT modifying a single local file!
    if (failedFiles.length > 0) {
      return {
        ok: false,
        status: 'failed',
        operation: 'pull',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles,
        unverifiedFiles: [],
        checkpointId: ckpt.checkpointId,
        fileResults: [],
        summaryAr: `تم إلغاء السحب قبل تعديل القرص لأن ${failedFiles.length} ملفاً فشل تحميله أو التحقق من بصمته.`,
        error: 'PULL_BLOB_FETCH_FAILED',
      };
    }

    const fileResults: SyncFileResult[] = [];
    const nowUtc = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const newBaselineFiles: Record<string, { sha: string; syncedAtUtc: string }> = {};
    const prevBaseline = loadSyncBaseline(params.repoRoot, repoKey);
    if (prevBaseline) {
      Object.assign(newBaselineFiles, prevBaseline.files);
    }

    try {
      for (const fb of fetchedBlobs) {
        const abs = resolveConfinedPath(params.repoRoot, fb.path);
        writeFileAtomic(abs, fb.buf!);
        const diskSha = computeGitBlobSha1Bytes(fs.readFileSync(abs));
        if (diskSha !== fb.sha) {
          throw new Error(`DISK_VERIFY_MISMATCH:${fb.path}`);
        }
        newBaselineFiles[fb.path] = { sha: diskSha, syncedAtUtc: nowUtc };
        fileResults.push({
          path: fb.path,
          action: 'pulled',
          expectedSha: fb.sha,
          verifiedSha: diskSha,
          verified: true,
        });
      }
      for (const d of deleteLocalQueue) {
        const abs = resolveConfinedPath(params.repoRoot, d.path);
        if (fs.existsSync(abs)) {
          fs.unlinkSync(abs);
        }
        delete newBaselineFiles[d.path];
        fileResults.push({ path: d.path, action: 'deleted_local', verified: true });
      }
    } catch (writeErr) {
      // Automatic safe rollback from checkpoint on any write/verify error!
      rollbackToCheckpoint(params.repoRoot, ckpt.checkpointId);
      const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
      return {
        ok: false,
        status: 'failed',
        operation: 'pull',
        jobId: job.jobId,
        repoKey,
        branch: coords.branch,
        baseCommitSha: plan.baseCommitSha,
        commitsCreated: 0,
        blobsUploaded: 0,
        filesVerified: 0,
        filesChanged: 0,
        skippedFiles,
        protectedDriftFiles,
        conflictedFiles: [],
        missingFiles: [],
        failedFiles: [{ path: '<local_write>', status: 500, reason: msg }],
        unverifiedFiles: [],
        checkpointId: ckpt.checkpointId,
        fileResults: [],
        summaryAr: `فشل تطبيق السحب (${msg}) وتم الاسترجاع التلقائي الكامل من النقطة ${ckpt.checkpointId}.`,
        error: msg,
      };
    }

    for (const e of plan.entries) {
      if (e.kind === 'unchanged' && e.localSha) {
        newBaselineFiles[e.path] = { sha: e.localSha, syncedAtUtc: nowUtc };
      }
    }

    saveSyncBaseline(params.repoRoot, {
      repoKey,
      branch: coords.branch,
      lastCommitSha: plan.baseCommitSha,
      updatedAtUtc: nowUtc,
      files: newBaselineFiles,
    });

    const fullyVerified = skippedFiles.length === 0 && protectedDriftFiles.length === 0;
    return {
      ok: fullyVerified,
      status: fullyVerified ? 'synced_verified' : 'partial',
      operation: 'pull',
      jobId: job.jobId,
      repoKey,
      branch: coords.branch,
      baseCommitSha: plan.baseCommitSha,
      commitsCreated: 0,
      blobsUploaded: 0,
      filesVerified: fileResults.filter((r) => r.verified).length,
      filesChanged: fileResults.length,
      skippedFiles,
      protectedDriftFiles,
      conflictedFiles: [],
      missingFiles: [],
      failedFiles: [],
      unverifiedFiles: [],
      checkpointId: ckpt.checkpointId,
      fileResults,
      summaryAr: fullyVerified
        ? `تم سحب والتحقق من ${fileResults.length} ملفاً من ${coords.branch} (نقطة استرجاع: ${ckpt.checkpointId}).`
        : `سحب جزئي: حُدّث ${fileResults.length} | متخطّى ${skippedFiles.length} | محمي مختلف ${protectedDriftFiles.length}.`,
    };
  } catch (err) {
    const cancelled = err instanceof Error && err.message === 'SYNC_CANCELLED';
    return {
      ok: false,
      status: cancelled ? 'cancelled' : 'failed',
      operation: 'pull',
      jobId: job.jobId,
      repoKey,
      branch: coords.branch,
      commitsCreated: 0,
      blobsUploaded: 0,
      filesVerified: 0,
      filesChanged: 0,
      skippedFiles: [],
      protectedDriftFiles: [],
      conflictedFiles: [],
      missingFiles: [],
      failedFiles: [],
      unverifiedFiles: [],
      fileResults: [],
      summaryAr: cancelled
        ? 'تم إلغاء السحب بناءً على طلب المستخدم.'
        : `فشل السحب: ${redactSecrets(err instanceof Error ? err.message : String(err), params.token)}`,
      error: redactSecrets(err instanceof Error ? err.message : String(err), params.token),
    };
  } finally {
    releaseMutex(job);
  }
}
