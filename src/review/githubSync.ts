/*
 * قاعدة إلزامية دائمة لكل التحديثات المستقبلية:
 * في كل تعديل مستقبلي يمس التحليل أو مخطط JSON أو الحقول أو عمق البحث أو منطق GitHub Actions:
 * يجب تحديث الملفات السبعة معاً (review_config.json, analyze_pgn.py, golden_test.py,
 * benchmark_runner.py, analyze-chess.yml, golden-test.yml, benchmark-suite.yml) والحزمة المضمّنة src/review/backendBundle.ts،
 * ورفع قيمة BACKEND_BUNDLE_REV و SCRIPT_REV (و SCHEMA_VERSION عند تغيّر البنية).
 * حماية SCRIPT_REV: إذا كانت قيمة SCRIPT_REV البعيدة >= المحلية (مع اختلاف SHA) يُحظر الاستبدال.
 */

import type { HybridSettings } from '../types/chess';

export type GitHubSyncSettings = Pick<
  HybridSettings,
  'githubOwner' | 'githubRepo' | 'githubBranch' | 'githubToken'
>;
import {
  ANALYZE_CHESS_YML,
  ANALYZE_PGN_PY,
  ANALYZER_CORE_FILES,
  BACKEND_BUNDLE_REV,
  BENCHMARK_RUNNER_PY,
  BENCHMARK_RUNNER_TARGET_PATH,
  BENCHMARK_SUITE_YML,
  BENCHMARK_WORKFLOW_TARGET_PATH,
  GOLDEN_TEST_PY,
  GOLDEN_TEST_TARGET_PATH,
  GOLDEN_TEST_YML,
  GOLDEN_WORKFLOW_TARGET_PATH,
  PYTHON_TARGET_PATH,
  REVIEW_CONFIG_JSON,
  REVIEW_CONFIG_TARGET_PATH,
  SCRIPT_REV,
  TARGET_SCHEMA_VERSION,
  WORKFLOW_TARGET_PATH,
  WRONG_WORKFLOW_SCRIPTS_DIR,
} from './backendBundle';
import { PHASE1_EXTRA_FILES } from './phase1Bundle';
import { extractTextFilesFromZip, listZipEntryNames } from './zipReader';

export const PHASE1_DEFAULT_BRANCH = 'phase1-integrity-and-guards';

const SYNC_STATE_STORAGE_KEY = 'chess_github_sync_state_v1';
const SYNC_LOGS_STORAGE_KEY = 'chess_github_sync_logs_v1';
const MAX_SYNC_LOGS = 20;

export type GitHubSyncBadgeStatus = 'idle' | 'syncing' | 'synced' | 'stopped';

export interface GitHubSyncLogEntry {
  id: string;
  filePath: string;
  schemaVersion: string;
  oldSha7: string | null;
  newSha7: string;
  timestamp: number;
  status: 'updated' | 'created' | 'skipped' | 'blocked' | 'error';
  detailAr: string;
}

export interface GitHubSyncState {
  status: GitHubSyncBadgeStatus;
  rev: number;
  schemaVersion: string;
  repoKey: string | null;
  pySha: string | null;
  ymlSha: string | null;
  configSha?: string | null;
  goldenPySha?: string | null;
  goldenYmlSha?: string | null;
  benchmarkPySha?: string | null;
  benchmarkYmlSha?: string | null;
  syncedAt: number | null;
  messageAr: string;
  errorReasonAr: string | null;
  wrongScriptsFolderDetected: boolean;
}

export interface TemplateValidationResult {
  ok: boolean;
  errors: string[];
  schemaVersion: string | null;
  scriptRev?: number | null;
}

export interface BundleGateResult {
  ok: boolean;
  errors: string[];
  schemaVersion: string | null;
  scriptRev: number | null;
}

export interface SingleFileSyncResult {
  filePath: string;
  action: 'updated' | 'created' | 'skipped' | 'blocked' | 'error';
  oldSha: string | null;
  newSha: string;
  errorAr?: string;
}

export interface GitHubSyncRunResult {
  ok: boolean;
  status: GitHubSyncBadgeStatus;
  schemaVersion: string;
  rev: number;
  workflowUpdated: boolean;
  wrongScriptsFolderDetected: boolean;
  messageAr: string;
  errorReasonAr: string | null;
  files: SingleFileSyncResult[];
}

export interface SyncExecutionOptions {
  fetchImpl?: typeof fetch;
  configContent?: string;
  pyContent?: string;
  goldenPyContent?: string;
  ymlContent?: string;
  goldenYmlContent?: string;
  benchmarkPyContent?: string;
  benchmarkYmlContent?: string;
  forceRemoteCheck?: boolean;
  onStatusChange?: (state: GitHubSyncState) => void;
}

const PYTHON_REQUIRED_TOKENS = [
  'SCHEMA_VERSION',
  'SCRIPT_REV',
  'PGN_INPUT',
  'JOB_ID',
  'DEPTH',
  'build_engine_position',
  'load_review_config',
  'if __name__ == "__main__":',
  'main()',
] as const;

const PYTHON_FORBIDDEN_TOKENS = ['--job-id', 'INPUT_PGN'] as const;

const WORKFLOW_REQUIRED_TOKENS = [
  'scripts/analyze_pgn.py',
  'workflow_dispatch',
  'PGN_INPUT',
  'contents: write',
  'chess-openings',
  'actions/cache',
] as const;

const GOLDEN_WORKFLOW_REQUIRED_TOKENS = [
  'scripts/golden_test.py',
  'workflow_dispatch',
  'ChessLab Auto Build Bundles',
] as const;

const BENCHMARK_WORKFLOW_REQUIRED_TOKENS = [
  'workflow_dispatch',
  'contents: write',
  'suite_mode',
  'test_telegram',
  'anchor83.sha256',
  'python3 -m lab.main',
] as const;

const BENCHMARK_RUNNER_REQUIRED_TOKENS = [
  'SCRIPT_REV',
  'BENCHMARK_GAMES',
  'MICRO_FENS',
  'JOB_ID',
  'crossGameAssertions',
  'expectationFlags',
  'allow_nan=False',
  'if __name__ == "__main__":',
] as const;

const BENCHMARK_FORBIDDEN_TOKENS = ['argparse', '--job-id', 'INPUT_PGN', '--mode', 'ghp_', 'github_pat_'] as const;

async function fetchWithRateLimitRetry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  maxAttempts = 3,
): Promise<Response> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetchFn(url, init);
    if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxAttempts) {
      const retryAfter = res.headers.get('retry-after');
      const delayMs = retryAfter && Number.isFinite(Number(retryAfter))
        ? Math.min(15_000, Math.max(200, Number(retryAfter) * 1000))
        : 350 * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }
    return res;
  }
  return fetchFn(url, init);
}

function sanitizeTokenLeaks(text: string): string {
  return text
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]');
}

function getRepoKey(settings: GitHubSyncSettings): string {
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const branch = (settings.githubBranch || 'main').trim();
  return `${owner}/${repo}@${branch}`;
}

export function isGitHubSyncConfigured(settings: GitHubSyncSettings): boolean {
  return Boolean(
    settings.githubToken.trim() &&
      settings.githubOwner.trim() &&
      settings.githubRepo.trim(),
  );
}

/**
 * Computes exact Git Blob SHA-1 hash via Web Crypto API:
 * sha1("blob " + utf8ByteLength + "\0" + fileContent)
 */
export async function computeGitBlobSha1(content: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('واجهة Web Crypto غير متوفرة لحساب بصمة Git SHA-1.');
  }
  const encoder = new TextEncoder();
  const bodyBytes = encoder.encode(content);
  const headerBytes = encoder.encode(`blob ${bodyBytes.length}\0`);
  const combined = new Uint8Array(headerBytes.length + bodyBytes.length);
  combined.set(headerBytes, 0);
  combined.set(bodyBytes, headerBytes.length);

  const digest = await subtle.digest('SHA-1', combined);
  const hashBytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < hashBytes.length; i++) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function encodeUtf8Base64(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeUtf8Base64(base64: string): string {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function extractPythonSchemaVersion(pyContent: string): string | null {
  const match = pyContent.match(/^\s*SCHEMA_VERSION\s*=\s*["']([0-9]+(?:\.[0-9]+)*)["']/m);
  return match ? match[1] : null;
}

export function extractPythonScriptRev(pyContent: string): number | null {
  const match = pyContent.match(/^\s*SCRIPT_REV\s*=\s*(\d+)\b/m);
  if (!match) return null;
  const parsed = parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function extractConfigScriptRev(jsonContent: string): number | null {
  try {
    const parsed = JSON.parse(jsonContent) as { scriptRev?: unknown };
    return typeof parsed.scriptRev === 'number' && Number.isFinite(parsed.scriptRev)
      ? Math.floor(parsed.scriptRev)
      : null;
  } catch {
    return null;
  }
}

export function compareSchemaVersions(a: string, b: string): number {
  const partsA = a.split('.').map((n) => parseInt(n, 10) || 0);
  const partsB = b.split('.').map((n) => parseInt(n, 10) || 0);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function validateReviewConfigTemplate(configContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!configContent || configContent.trim().length < 100) {
    errors.push('ملف scripts/review_config.json فارغ أو مقطوع.');
    return { ok: false, errors, schemaVersion: null, scriptRev: null };
  }
  try {
    const parsed = JSON.parse(configContent) as {
      schemaVersion?: unknown;
      scriptRev?: unknown;
      engine?: unknown;
      accuracy?: unknown;
      classificationPresets?: unknown;
      performanceRating?: unknown;
      translations?: unknown;
    };
    const schemaVersion = typeof parsed.schemaVersion === 'string' ? parsed.schemaVersion : null;
    const scriptRev =
      typeof parsed.scriptRev === 'number' && Number.isFinite(parsed.scriptRev)
        ? Math.floor(parsed.scriptRev)
        : null;

    if (!schemaVersion || compareSchemaVersions(schemaVersion, TARGET_SCHEMA_VERSION) < 0) {
      errors.push(
        `إصدار review_config.json (${schemaVersion ?? 'مفقود'}) أدنى من المعتمد (${TARGET_SCHEMA_VERSION}).`,
      );
    }
    if (scriptRev === null || scriptRev < SCRIPT_REV) {
      errors.push(
        `رقم SCRIPT_REV في review_config.json (${scriptRev ?? 'مفقود'}) أدنى من المعتمد (${SCRIPT_REV}).`,
      );
    }
    for (const key of ['engine', 'accuracy', 'classificationPresets', 'performanceRating', 'translations'] as const) {
      if (!parsed[key] || typeof parsed[key] !== 'object') {
        errors.push(`ملف review_config.json يفتقد القسم: ${key}`);
      }
    }
    return { ok: errors.length === 0, errors, schemaVersion, scriptRev };
  } catch {
    errors.push('ملف scripts/review_config.json يحتوي صيغة JSON غير صالحة.');
    return { ok: false, errors, schemaVersion: null, scriptRev: null };
  }
}

export function validatePythonBackendTemplate(pyContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!pyContent || pyContent.trim().length < 500) {
    errors.push('ملف scripts/analyze_pgn.py مقطوع أو أقصر من الحد الأدنى المطلوب.');
  }

  for (const token of PYTHON_REQUIRED_TOKENS) {
    if (!pyContent.includes(token)) {
      errors.push(`ملف بايثون يفتقد العنصر الإلزامي: ${token}`);
    }
  }

  for (const forbidden of PYTHON_FORBIDDEN_TOKENS) {
    if (pyContent.includes(forbidden)) {
      errors.push(`ملف بايثون يحتوي صيغة قديمة محظورة: ${forbidden}`);
    }
  }

  const schemaVersion = extractPythonSchemaVersion(pyContent);
  if (!schemaVersion) {
    errors.push('تعذر استخراج رقم SCHEMA_VERSION الصالح من ملف بايثون.');
  } else if (compareSchemaVersions(schemaVersion, TARGET_SCHEMA_VERSION) < 0) {
    errors.push(
      `إصدار ملف بايثون (${schemaVersion}) أدنى من الحد الأدنى المعتمد (${TARGET_SCHEMA_VERSION}).`,
    );
  }

  const scriptRev = extractPythonScriptRev(pyContent);
  if (scriptRev === null) {
    errors.push('تعذر استخراج رقم SCRIPT_REV الصالح من ملف بايثون.');
  } else if (scriptRev < SCRIPT_REV) {
    errors.push(
      `رقم مراجعة ملف بايثون (SCRIPT_REV=${scriptRev}) أدنى من المعتمد (${SCRIPT_REV}).`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    schemaVersion,
    scriptRev,
  };
}

export function validateGoldenTestTemplate(goldenPyContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!goldenPyContent || goldenPyContent.trim().length < 300) {
    errors.push('ملف scripts/golden_test.py مقطوع أو فارغ.');
  }
  for (const tok of ['analyze_pgn', 'Qg8#', 'lost_mate_to_position', 'if __name__ == "__main__":']) {
    if (!goldenPyContent.includes(tok)) {
      errors.push(`ملف golden_test.py يفتقد العنصر: ${tok}`);
    }
  }
  return { ok: errors.length === 0, errors, schemaVersion: null, scriptRev: null };
}

export function validateWorkflowTemplate(ymlContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!ymlContent || ymlContent.trim().length < 150) {
    errors.push('ملف .github/workflows/analyze-chess.yml مقطوع أو فارغ.');
  }

  for (const token of WORKFLOW_REQUIRED_TOKENS) {
    if (!ymlContent.includes(token)) {
      errors.push(`ملف YAML يفتقد العنصر الإلزامي: ${token}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    schemaVersion: null,
  };
}

export function validateGoldenWorkflowTemplate(goldenYmlContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!goldenYmlContent || goldenYmlContent.trim().length < 100) {
    errors.push('ملف .github/workflows/golden-test.yml مقطوع أو فارغ.');
  }
  for (const token of GOLDEN_WORKFLOW_REQUIRED_TOKENS) {
    if (!goldenYmlContent.includes(token)) {
      errors.push(`ملف golden-test.yml يفتقد العنصر الإلزامي: ${token}`);
    }
  }
  return { ok: errors.length === 0, errors, schemaVersion: null };
}

export function validateBenchmarkRunnerTemplate(runnerPyContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!runnerPyContent || runnerPyContent.trim().length < 400) {
    errors.push('ملف scripts/benchmark_runner.py مقطوع أو فارغ.');
  }
  for (const token of BENCHMARK_RUNNER_REQUIRED_TOKENS) {
    if (!runnerPyContent.includes(token)) {
      errors.push(`ملف benchmark_runner.py يفتقد العنصر الإلزامي: ${token}`);
    }
  }
  for (const forbidden of BENCHMARK_FORBIDDEN_TOKENS) {
    if (runnerPyContent.includes(forbidden)) {
      errors.push(`ملف benchmark_runner.py يحتوي صيغة محظورة: ${forbidden}`);
    }
  }
  const scriptRev = extractPythonScriptRev(runnerPyContent);
  if (scriptRev === null || scriptRev < SCRIPT_REV) {
    errors.push(`رقم SCRIPT_REV في benchmark_runner.py (${scriptRev ?? 'مفقود'}) أدنى من المعتمد (${SCRIPT_REV}).`);
  }
  return { ok: errors.length === 0, errors, schemaVersion: extractPythonSchemaVersion(runnerPyContent), scriptRev };
}

export function validateBenchmarkWorkflowTemplate(benchYmlContent: string): TemplateValidationResult {
  const errors: string[] = [];
  if (!benchYmlContent || benchYmlContent.trim().length < 150) {
    errors.push('ملف .github/workflows/benchmark-suite.yml مقطوع أو فارغ.');
  }
  for (const token of BENCHMARK_WORKFLOW_REQUIRED_TOKENS) {
    if (!benchYmlContent.includes(token)) {
      errors.push(`ملف benchmark-suite.yml يفتقد العنصر الإلزامي: ${token}`);
    }
  }
  for (const forbidden of BENCHMARK_FORBIDDEN_TOKENS) {
    if (benchYmlContent.includes(forbidden)) {
      errors.push(`ملف benchmark-suite.yml يحتوي صيغة محظورة: ${forbidden}`);
    }
  }
  return { ok: errors.length === 0, errors, schemaVersion: null };
}

export function validateBackendBundleForPush(
  pyContent: string = ANALYZE_PGN_PY,
  ymlContent: string = ANALYZE_CHESS_YML,
  configContent: string = REVIEW_CONFIG_JSON,
  goldenPyContent: string = GOLDEN_TEST_PY,
  goldenYmlContent: string = GOLDEN_TEST_YML,
  benchmarkPyContent: string = BENCHMARK_RUNNER_PY,
  benchmarkYmlContent: string = BENCHMARK_SUITE_YML,
): BundleGateResult {
  const pyCheck = validatePythonBackendTemplate(pyContent);
  const ymlCheck = validateWorkflowTemplate(ymlContent);
  const cfgCheck = validateReviewConfigTemplate(configContent);
  const gPyCheck = validateGoldenTestTemplate(goldenPyContent);
  const gYmlCheck = validateGoldenWorkflowTemplate(goldenYmlContent);
  const bPyCheck = validateBenchmarkRunnerTemplate(benchmarkPyContent);
  const bYmlCheck = validateBenchmarkWorkflowTemplate(benchmarkYmlContent);
  const errors = [
    ...pyCheck.errors,
    ...ymlCheck.errors,
    ...cfgCheck.errors,
    ...gPyCheck.errors,
    ...gYmlCheck.errors,
    ...bPyCheck.errors,
    ...bYmlCheck.errors,
  ];
  return {
    ok: errors.length === 0,
    errors,
    schemaVersion: pyCheck.schemaVersion,
    scriptRev: pyCheck.scriptRev ?? null,
  };
}

export function clearLegacyAutoSyncStorage(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(SYNC_STATE_STORAGE_KEY);
    localStorage.removeItem(SYNC_LOGS_STORAGE_KEY);
  } catch {
    // ignore storage access errors
  }
}

export function loadGitHubSyncState(): GitHubSyncState {
  clearLegacyAutoSyncStorage();
  const fallback: GitHubSyncState = {
    status: 'idle',
    rev: BACKEND_BUNDLE_REV,
    schemaVersion: TARGET_SCHEMA_VERSION,
    repoKey: null,
    pySha: null,
    ymlSha: null,
    configSha: null,
    goldenPySha: null,
    goldenYmlSha: null,
    benchmarkPySha: null,
    benchmarkYmlSha: null,
    syncedAt: null,
    messageAr: 'المزامنة التلقائية القديمة معطّلة — المزامنة تتم من داخل المختبر (rev 800)',
    errorReasonAr: null,
    wrongScriptsFolderDetected: false,
  };
  return fallback;
}

export function saveGitHubSyncState(state: GitHubSyncState): GitHubSyncState {
  const clean: GitHubSyncState = {
    ...state,
    messageAr: sanitizeTokenLeaks(state.messageAr),
    errorReasonAr: state.errorReasonAr ? sanitizeTokenLeaks(state.errorReasonAr) : null,
  };
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(SYNC_STATE_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // ignore storage quota
    }
  }
  return clean;
}

export function loadGitHubSyncLogs(): GitHubSyncLogEntry[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(SYNC_LOGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as GitHubSyncLogEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function appendGitHubSyncLogs(entries: GitHubSyncLogEntry[]): void {
  if (typeof localStorage === 'undefined' || entries.length === 0) return;
  try {
    const prev = loadGitHubSyncLogs();
    const sanitized = entries.map((e) => ({
      ...e,
      detailAr: sanitizeTokenLeaks(e.detailAr),
    }));
    const next = [...sanitized, ...prev].slice(0, MAX_SYNC_LOGS);
    localStorage.setItem(SYNC_LOGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota
  }
}

interface RemoteContentMeta {
  exists: boolean;
  sha: string | null;
  contentText: string | null;
  statusCode: number;
  errorText?: string;
}

async function fetchRemoteContent(
  fetchFn: typeof fetch,
  owner: string,
  repo: string,
  path: string,
  branch: string,
  token: string,
): Promise<RemoteContentMeta> {
  const encodedPath = path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;

  const res = await fetchWithRateLimitRetry(fetchFn, url, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.status === 404) {
    return { exists: false, sha: null, contentText: null, statusCode: 404 };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return {
      exists: false,
      sha: null,
      contentText: null,
      statusCode: res.status,
      errorText: errText.slice(0, 160),
    };
  }

  const data = (await res.json().catch(() => null)) as
    | { sha?: string; content?: string; encoding?: string }
    | Array<unknown>
    | null;

  if (Array.isArray(data)) {
    return { exists: true, sha: null, contentText: null, statusCode: res.status };
  }

  let decodedText: string | null = null;
  if (data?.content && (!data.encoding || data.encoding === 'base64')) {
    try {
      decodedText = decodeUtf8Base64(data.content);
    } catch {
      decodedText = null;
    }
  }

  return {
    exists: true,
    sha: typeof data?.sha === 'string' ? data.sha : null,
    contentText: decodedText,
    statusCode: res.status,
  };
}

async function putRemoteContent(
  fetchFn: typeof fetch,
  owner: string,
  repo: string,
  path: string,
  branch: string,
  token: string,
  content: string,
  message: string,
  sha: string | null,
): Promise<{ ok: boolean; status: number; newSha: string | null; errorText?: string }> {
  const encodedPath = path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
  const bodyObj: Record<string, string> = {
    message,
    content: encodeUtf8Base64(content),
    branch,
  };
  if (sha) {
    bodyObj.sha = sha;
  }

  const res = await fetchWithRateLimitRetry(fetchFn, url, {
    method: 'PUT',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(bodyObj),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      newSha: null,
      errorText: errText.slice(0, 160),
    };
  }

  const json = (await res.json().catch(() => null)) as
    | { content?: { sha?: string } }
    | null;
  return {
    ok: true,
    status: res.status,
    newSha: typeof json?.content?.sha === 'string' ? json.content.sha : null,
  };
}

async function checkWrongWorkflowScriptsDir(
  fetchFn: typeof fetch,
  owner: string,
  repo: string,
  branch: string,
  token: string,
): Promise<boolean> {
  try {
    const remote = await fetchRemoteContent(
      fetchFn,
      owner,
      repo,
      WRONG_WORKFLOW_SCRIPTS_DIR,
      branch,
      token,
    );
    return remote.exists;
  } catch {
    return false;
  }
}

function evaluateAntiDowngradeBlock(
  mode: 'python' | 'config' | 'none',
  remoteContent: string | null,
  localSchemaVersion: string,
  localScriptRev: number,
): string | null {
  if (mode === 'none' || !remoteContent) return null;
  if (mode === 'python') {
    const remoteRev = extractPythonScriptRev(remoteContent);
    if (remoteRev !== null && remoteRev >= localScriptRev) {
      return `حماية التعديلات المباشرة: قيمة SCRIPT_REV على GitHub (${remoteRev}) أكبر من أو تساوي المحلية (${localScriptRev})؛ تم منع الكتابة فوق الملف.`;
    }
    const remoteVersion = extractPythonSchemaVersion(remoteContent);
    if (remoteVersion && compareSchemaVersions(remoteVersion, localSchemaVersion) > 0) {
      return `منع الرجوع للوراء: النسخة البعيدة (${remoteVersion}) أحدث رقمياً من النسخة المحلية (${localSchemaVersion}).`;
    }
    return null;
  }
  if (mode === 'config') {
    const remoteRev = extractConfigScriptRev(remoteContent);
    if (remoteRev !== null && remoteRev >= localScriptRev) {
      return `حماية التعديلات المباشرة: قيمة scriptRev في review_config.json على GitHub (${remoteRev}) أكبر من أو تساوي المحلية (${localScriptRev})؛ تم منع الاستبدال.`;
    }
  }
  return null;
}

async function syncSingleFileSequentially(params: {
  fetchFn: typeof fetch;
  owner: string;
  repo: string;
  branch: string;
  token: string;
  filePath: string;
  content: string;
  localSha: string;
  localSchemaVersion: string;
  localScriptRev: number;
  commitMessage: string;
  antiDowngradeMode: 'python' | 'config' | 'none';
}): Promise<SingleFileSyncResult> {
  const {
    fetchFn,
    owner,
    repo,
    branch,
    token,
    filePath,
    content,
    localSha,
    localSchemaVersion,
    localScriptRev,
    commitMessage,
    antiDowngradeMode,
  } = params;

  const remote = await fetchRemoteContent(fetchFn, owner, repo, filePath, branch, token);
  if (!remote.exists && remote.statusCode !== 404) {
    const authHint =
      remote.statusCode === 401 || remote.statusCode === 403
        ? `صلاحية التوكن غير كافية أو منتهية لملف ${filePath} (HTTP ${remote.statusCode}).`
        : `تعذر فحص الملف ${filePath} في GitHub (HTTP ${remote.statusCode}).`;
    return {
      filePath,
      action: 'error',
      oldSha: null,
      newSha: localSha,
      errorAr: authHint,
    };
  }

  // Exact match skips cleanly without touching GitHub
  if (remote.exists && remote.sha === localSha) {
    return {
      filePath,
      action: 'skipped',
      oldSha: remote.sha,
      newSha: localSha,
    };
  }

  // Anti-Downgrade check (blocks overwrite whenever remote SCRIPT_REV >= local even if SHA differs)
  if (remote.exists && antiDowngradeMode !== 'none') {
    const blockReason = evaluateAntiDowngradeBlock(
      antiDowngradeMode,
      remote.contentText,
      localSchemaVersion,
      localScriptRev,
    );
    if (blockReason) {
      return {
        filePath,
        action: 'blocked',
        oldSha: remote.sha,
        newSha: localSha,
        errorAr: blockReason,
      };
    }
  }

  const firstAttempt = await putRemoteContent(
    fetchFn,
    owner,
    repo,
    filePath,
    branch,
    token,
    content,
    commitMessage,
    remote.exists ? remote.sha : null,
  );

  if (firstAttempt.ok) {
    return {
      filePath,
      action: remote.exists ? 'updated' : 'created',
      oldSha: remote.sha,
      newSha: firstAttempt.newSha ?? localSha,
    };
  }

  // On 409 Conflict, re-fetch SHA once and retry PUT once only
  if (firstAttempt.status === 409) {
    const fresh = await fetchRemoteContent(fetchFn, owner, repo, filePath, branch, token);
    if (fresh.exists && fresh.sha === localSha) {
      return {
        filePath,
        action: 'skipped',
        oldSha: fresh.sha,
        newSha: localSha,
      };
    }
    if (fresh.exists && antiDowngradeMode !== 'none') {
      const blockReason = evaluateAntiDowngradeBlock(
        antiDowngradeMode,
        fresh.contentText,
        localSchemaVersion,
        localScriptRev,
      );
      if (blockReason) {
        return {
          filePath,
          action: 'blocked',
          oldSha: fresh.sha,
          newSha: localSha,
          errorAr: blockReason,
        };
      }
    }
    const retry = await putRemoteContent(
      fetchFn,
      owner,
      repo,
      filePath,
      branch,
      token,
      content,
      commitMessage,
      fresh.exists ? fresh.sha : null,
    );
    if (retry.ok) {
      return {
        filePath,
        action: fresh.exists ? 'updated' : 'created',
        oldSha: fresh.sha,
        newSha: retry.newSha ?? localSha,
      };
    }
    return {
      filePath,
      action: 'error',
      oldSha: fresh.sha,
      newSha: localSha,
      errorAr: `تعارض مستمر عند تحديث ${filePath} (HTTP ${retry.status}).`,
    };
  }

  const errReason =
    firstAttempt.status === 401 || firstAttempt.status === 403 || firstAttempt.status === 404
      ? `فشل رفع ${filePath}: تحقق من صلاحيات Contents/Workflow للتوكن واسم الفرع (HTTP ${firstAttempt.status}).`
      : `فشل رفع ${filePath} إلى GitHub (HTTP ${firstAttempt.status}).`;

  return {
    filePath,
    action: 'error',
    oldSha: remote.sha,
    newSha: localSha,
    errorAr: errReason,
  };
}

async function runSyncInternal(
  settings: GitHubSyncSettings,
  options: SyncExecutionOptions = {},
): Promise<GitHubSyncRunResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const configContent = options.configContent ?? REVIEW_CONFIG_JSON;
  const pyContent = options.pyContent ?? ANALYZE_PGN_PY;
  const goldenPyContent = options.goldenPyContent ?? GOLDEN_TEST_PY;
  const ymlContent = options.ymlContent ?? ANALYZE_CHESS_YML;
  const goldenYmlContent = options.goldenYmlContent ?? GOLDEN_TEST_YML;
  const benchmarkPyContent = options.benchmarkPyContent ?? BENCHMARK_RUNNER_PY;
  const benchmarkYmlContent = options.benchmarkYmlContent ?? BENCHMARK_SUITE_YML;

  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const branch = (settings.githubBranch || 'main').trim();
  const token = settings.githubToken.trim();
  const repoKey = getRepoKey(settings);

  const emitState = (state: GitHubSyncState) => {
    const saved = saveGitHubSyncState(state);
    options.onStatusChange?.(saved);
  };

  if (!owner || !repo || !token) {
    const idleState = saveGitHubSyncState({
      status: 'idle',
      rev: BACKEND_BUNDLE_REV,
      schemaVersion: TARGET_SCHEMA_VERSION,
      repoKey: owner && repo ? repoKey : null,
      pySha: null,
      ymlSha: null,
      configSha: null,
      goldenPySha: null,
      goldenYmlSha: null,
      benchmarkPySha: null,
      benchmarkYmlSha: null,
      syncedAt: null,
      messageAr: 'في انتظار إدخال اسم المستودع والتوكن',
      errorReasonAr: null,
      wrongScriptsFolderDetected: false,
    });
    options.onStatusChange?.(idleState);
    return {
      ok: false,
      status: 'idle',
      schemaVersion: TARGET_SCHEMA_VERSION,
      rev: BACKEND_BUNDLE_REV,
      workflowUpdated: false,
      wrongScriptsFolderDetected: false,
      messageAr: idleState.messageAr,
      errorReasonAr: 'بيانات الربط غير مكتملة.',
      files: [],
    };
  }

  // Pre-Push Gate BEFORE any GitHub write (validates all 7 files)
  const gate = validateBackendBundleForPush(
    pyContent,
    ymlContent,
    configContent,
    goldenPyContent,
    goldenYmlContent,
    benchmarkPyContent,
    benchmarkYmlContent,
  );
  const effectiveSchema = gate.schemaVersion ?? TARGET_SCHEMA_VERSION;
  const effectiveScriptRev = gate.scriptRev ?? SCRIPT_REV;
  if (!gate.ok) {
    const reason = gate.errors[0] || 'فشلت بوابة الأمان قبل الدفع.';
    appendGitHubSyncLogs([
      {
        id: `log_${Date.now()}_gate`,
        filePath: PYTHON_TARGET_PATH,
        schemaVersion: effectiveSchema,
        oldSha7: null,
        newSha7: 'blocked',
        timestamp: Date.now(),
        status: 'blocked',
        detailAr: reason,
      },
    ]);
    emitState({
      status: 'stopped',
      rev: BACKEND_BUNDLE_REV,
      schemaVersion: effectiveSchema,
      repoKey,
      pySha: null,
      ymlSha: null,
      configSha: null,
      goldenPySha: null,
      goldenYmlSha: null,
      benchmarkPySha: null,
      benchmarkYmlSha: null,
      syncedAt: null,
      messageAr: 'توقفت المزامنة',
      errorReasonAr: reason,
      wrongScriptsFolderDetected: false,
    });
    return {
      ok: false,
      status: 'stopped',
      schemaVersion: effectiveSchema,
      rev: BACKEND_BUNDLE_REV,
      workflowUpdated: false,
      wrongScriptsFolderDetected: false,
      messageAr: 'توقفت المزامنة',
      errorReasonAr: reason,
      files: [],
    };
  }

  emitState({
    ...loadGitHubSyncState(),
    status: 'syncing',
    rev: BACKEND_BUNDLE_REV,
    schemaVersion: effectiveSchema,
    repoKey,
    messageAr: 'تم تعطيل مزامنة الملفات القديمة خارج المختبر',
    errorReasonAr: null,
  });

  try {
    const [
      localPySha,
      localConfigSha,
      localGoldenPySha,
      localBenchmarkPySha,
      localYmlSha,
      localGoldenYmlSha,
      localBenchmarkYmlSha,
    ] = await Promise.all([
      computeGitBlobSha1(pyContent),
      computeGitBlobSha1(configContent),
      computeGitBlobSha1(goldenPyContent),
      computeGitBlobSha1(benchmarkPyContent),
      computeGitBlobSha1(ymlContent),
      computeGitBlobSha1(goldenYmlContent),
      computeGitBlobSha1(benchmarkYmlContent),
    ]);

    const wrongDirExists = await checkWrongWorkflowScriptsDir(
      fetchFn,
      owner,
      repo,
      branch,
      token,
    );

    const localCoreShas = await Promise.all(
      ANALYZER_CORE_FILES.map((item) => computeGitBlobSha1(item.content)),
    );

    const targets: Array<{
      filePath: string;
      content: string;
      localSha: string;
      antiDowngradeMode: 'python' | 'config' | 'none';
    }> = [
      // analyze_pgn.py MUST be checked first so a SCRIPT_REV block protects the whole bundle
      {
        filePath: PYTHON_TARGET_PATH,
        content: pyContent,
        localSha: localPySha,
        antiDowngradeMode: 'python',
      },
      ...ANALYZER_CORE_FILES.map((item, idx) => ({
        filePath: item.path,
        content: item.content,
        localSha: localCoreShas[idx],
        antiDowngradeMode: 'none' as const,
      })),
      {
        filePath: REVIEW_CONFIG_TARGET_PATH,
        content: configContent,
        localSha: localConfigSha,
        antiDowngradeMode: 'config',
      },
      {
        filePath: GOLDEN_TEST_TARGET_PATH,
        content: goldenPyContent,
        localSha: localGoldenPySha,
        antiDowngradeMode: 'none',
      },
      {
        filePath: BENCHMARK_RUNNER_TARGET_PATH,
        content: benchmarkPyContent,
        localSha: localBenchmarkPySha,
        antiDowngradeMode: 'python',
      },
      {
        filePath: WORKFLOW_TARGET_PATH,
        content: ymlContent,
        localSha: localYmlSha,
        antiDowngradeMode: 'none',
      },
      {
        filePath: GOLDEN_WORKFLOW_TARGET_PATH,
        content: goldenYmlContent,
        localSha: localGoldenYmlSha,
        antiDowngradeMode: 'none',
      },
      {
        filePath: BENCHMARK_WORKFLOW_TARGET_PATH,
        content: benchmarkYmlContent,
        localSha: localBenchmarkYmlSha,
        antiDowngradeMode: 'none',
      },
    ];

    // Push sequentially (ONE by ONE, never Promise.all) to prevent 409 head conflicts
    const allFiles: SingleFileSyncResult[] = [];
    for (const target of targets) {
      const res = await syncSingleFileSequentially({
        fetchFn,
        owner,
        repo,
        branch,
        token,
        filePath: target.filePath,
        content: target.content,
        localSha: target.localSha,
        localSchemaVersion: effectiveSchema,
        localScriptRev: effectiveScriptRev,
        commitMessage: `Update ${target.filePath}`,
        antiDowngradeMode: target.antiDowngradeMode,
      });
      allFiles.push(res);

      if (res.action === 'blocked' || res.action === 'error') {
        const reason = res.errorAr || `توقفت المزامنة عند ${target.filePath}`;
        const now = Date.now();
        appendGitHubSyncLogs(
          allFiles
            .filter((f) => f.action !== 'skipped')
            .map((f, idx) => ({
              id: `log_${now}_${idx}_${f.filePath}`,
              filePath: f.filePath,
              schemaVersion: effectiveSchema,
              oldSha7: f.oldSha ? f.oldSha.slice(0, 7) : null,
              newSha7: f.newSha.slice(0, 7),
              timestamp: now,
              status: f.action,
              detailAr:
                f.action === 'created'
                  ? 'إنشاء الملف على GitHub'
                  : f.action === 'updated'
                    ? 'تحديث تلقائي إلى أحدث إصدار'
                    : f.errorAr || 'توقفت المزامنة',
            })),
        );
        emitState({
          status: 'stopped',
          rev: BACKEND_BUNDLE_REV,
          schemaVersion: effectiveSchema,
          repoKey,
          pySha: null,
          ymlSha: null,
          configSha: null,
          goldenPySha: null,
          goldenYmlSha: null,
          benchmarkPySha: null,
          benchmarkYmlSha: null,
          syncedAt: null,
          messageAr: 'توقفت المزامنة',
          errorReasonAr: reason,
          wrongScriptsFolderDetected: wrongDirExists,
        });
        return {
          ok: false,
          status: 'stopped',
          schemaVersion: effectiveSchema,
          rev: BACKEND_BUNDLE_REV,
          workflowUpdated: false,
          wrongScriptsFolderDetected: wrongDirExists,
          messageAr: 'توقفت المزامنة',
          errorReasonAr: reason,
          files: allFiles,
        };
      }
    }

    const now = Date.now();
    const logEntries: GitHubSyncLogEntry[] = allFiles
      .filter((f) => f.action !== 'skipped')
      .map((f, idx) => ({
        id: `log_${now}_${idx}_${f.filePath}`,
        filePath: f.filePath,
        schemaVersion: effectiveSchema,
        oldSha7: f.oldSha ? f.oldSha.slice(0, 7) : null,
        newSha7: f.newSha.slice(0, 7),
        timestamp: now,
        status: f.action,
        detailAr:
          f.action === 'created'
            ? 'إنشاء الملف على GitHub'
            : f.action === 'updated'
              ? 'تحديث تلقائي إلى أحدث إصدار'
              : f.errorAr || 'فشل التحديث',
      }));

    if (logEntries.length > 0) {
      appendGitHubSyncLogs(logEntries);
    }

    const workflowUpdated = allFiles.some(
      (f) =>
        (f.filePath === WORKFLOW_TARGET_PATH ||
          f.filePath === GOLDEN_WORKFLOW_TARGET_PATH ||
          f.filePath === BENCHMARK_WORKFLOW_TARGET_PATH) &&
        (f.action === 'updated' || f.action === 'created'),
    );
    const messageAr = `GitHub: متزامن (${effectiveSchema} / #${effectiveScriptRev})`;
    emitState({
      status: 'synced',
      rev: BACKEND_BUNDLE_REV,
      schemaVersion: effectiveSchema,
      repoKey,
      pySha: localPySha,
      ymlSha: localYmlSha,
      configSha: localConfigSha,
      goldenPySha: localGoldenPySha,
      goldenYmlSha: localGoldenYmlSha,
      benchmarkPySha: localBenchmarkPySha,
      benchmarkYmlSha: localBenchmarkYmlSha,
      syncedAt: now,
      messageAr,
      errorReasonAr: null,
      wrongScriptsFolderDetected: wrongDirExists,
    });

    return {
      ok: true,
      status: 'synced',
      schemaVersion: effectiveSchema,
      rev: BACKEND_BUNDLE_REV,
      workflowUpdated,
      wrongScriptsFolderDetected: wrongDirExists,
      messageAr,
      errorReasonAr: null,
      files: allFiles,
    };
  } catch (err) {
    const reason = sanitizeTokenLeaks(
      err instanceof Error ? err.message : 'تعذر الاتصال بخادم GitHub أثناء المزامنة.',
    );
    emitState({
      status: 'stopped',
      rev: BACKEND_BUNDLE_REV,
      schemaVersion: effectiveSchema,
      repoKey,
      pySha: null,
      ymlSha: null,
      configSha: null,
      goldenPySha: null,
      goldenYmlSha: null,
      benchmarkPySha: null,
      benchmarkYmlSha: null,
      syncedAt: null,
      messageAr: 'توقفت المزامنة',
      errorReasonAr: reason,
      wrongScriptsFolderDetected: false,
    });
    return {
      ok: false,
      status: 'stopped',
      schemaVersion: effectiveSchema,
      rev: BACKEND_BUNDLE_REV,
      workflowUpdated: false,
      wrongScriptsFolderDetected: false,
      messageAr: 'توقفت المزامنة',
      errorReasonAr: reason,
      files: [],
    };
  }
}

const LEGACY_SYNC_DISABLED_REASON_AR =
  'تم تعطيل مزامنة الملفات القديمة خارج المختبر لحماية ملفات ChessLab v8.0 (rev 800). استخدم المزامنة داخل تبويب المختبر فقط.';

export async function syncGitHubBackendFiles(
  _settings: GitHubSyncSettings,
  options: SyncExecutionOptions = {},
): Promise<GitHubSyncRunResult> {
  clearLegacyAutoSyncStorage();
  const disabledState: GitHubSyncState = {
    status: 'stopped',
    rev: BACKEND_BUNDLE_REV,
    schemaVersion: TARGET_SCHEMA_VERSION,
    repoKey: null,
    pySha: null,
    ymlSha: null,
    configSha: null,
    goldenPySha: null,
    goldenYmlSha: null,
    benchmarkPySha: null,
    benchmarkYmlSha: null,
    syncedAt: null,
    messageAr: 'المزامنة القديمة معطّلة',
    errorReasonAr: LEGACY_SYNC_DISABLED_REASON_AR,
    wrongScriptsFolderDetected: false,
  };
  options.onStatusChange?.(disabledState);
  return {
    ok: false,
    status: 'stopped',
    schemaVersion: TARGET_SCHEMA_VERSION,
    rev: BACKEND_BUNDLE_REV,
    workflowUpdated: false,
    wrongScriptsFolderDetected: false,
    messageAr: 'المزامنة القديمة معطّلة',
    errorReasonAr: LEGACY_SYNC_DISABLED_REASON_AR,
    files: [],
  };
}

/**
 * Legacy startup auto-sync is permanently disabled so external legacy bundles
 * can never overwrite ChessLab v8.0 (rev 800) on GitHub.
 */
export async function maybeAutoSyncOnStartup(
  _settings: GitHubSyncSettings,
  _options: SyncExecutionOptions = {},
): Promise<GitHubSyncRunResult | null> {
  clearLegacyAutoSyncStorage();
  return null;
}

/**
 * Legacy pre-dispatch auto-sync is permanently disabled so dispatching jobs
 * never uploads legacy files over ChessLab v8.0 (rev 800).
 */
export async function ensureGitHubBackendSyncedBeforeDispatch(
  _settings: GitHubSyncSettings,
  _options: SyncExecutionOptions = {},
): Promise<GitHubSyncRunResult> {
  clearLegacyAutoSyncStorage();
  return {
    ok: true,
    status: 'idle',
    schemaVersion: TARGET_SCHEMA_VERSION,
    rev: BACKEND_BUNDLE_REV,
    workflowUpdated: false,
    wrongScriptsFolderDetected: false,
    messageAr: 'المزامنة القديمة معطّلة — المزامنة تتم من داخل المختبر فقط (rev 800).',
    errorReasonAr: null,
    files: [],
  };
}

export function forceResyncGitHubBackend(
  settings: GitHubSyncSettings,
  options: SyncExecutionOptions = {},
): Promise<GitHubSyncRunResult> {
  return syncGitHubBackendFiles(settings, options);
}

export function downloadBackendFile(filename: string, content: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Dispatches `.github/workflows/benchmark-suite.yml` after ensuring all 7 backend files
 * are synced on GitHub. Always uses a fresh unique jobId (bench_<ts>_<rand>).
 */
export async function dispatchBenchmarkSuiteJob(params: {
  settings: GitHubSyncSettings;
  jobId: string;
  singleGameId?: string | null;
  suiteMode?: 'core8' | 'mammoth63' | 'low_accuracy' | 'all_ready' | 'expanded30' | 'all38';
  slice?: string | null;
  targetBranch?: string | null;
  skipMainSync?: boolean;
  fetchImpl?: typeof fetch;
  onSyncStatusChange?: (state: GitHubSyncState) => void;
}): Promise<{ ok: boolean; errorAr?: string; workflowUpdated: boolean }> {
  const {
    settings,
    jobId,
    singleGameId,
    suiteMode,
    slice,
    targetBranch,
    skipMainSync,
    fetchImpl,
    onSyncStatusChange,
  } = params;
  if (!isGitHubSyncConfigured(settings)) {
    return {
      ok: false,
      workflowUpdated: false,
      errorAr: 'بيانات GitHub Actions غير مكتملة (المالك، المستودع، أو رمز PAT).',
    };
  }
  const branch = (targetBranch || settings.githubBranch || 'main').trim() || 'main';
  let workflowUpdated = false;
  if (!skipMainSync) {
    const syncResult = await ensureGitHubBackendSyncedBeforeDispatch(settings, {
      fetchImpl,
      onStatusChange: onSyncStatusChange,
    });
    if (!syncResult.ok) {
      return {
        ok: false,
        workflowUpdated: false,
        errorAr: syncResult.errorReasonAr || 'توقفت مزامنة ملفات GitHub قبل تشغيل الاختبار المرجعي.',
      };
    }
    workflowUpdated = syncResult.workflowUpdated;
    if (workflowUpdated) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/benchmark-suite.yml/dispatches`;

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ref: branch,
      inputs: {
        job_id: jobId,
        single_game_id: singleGameId ?? '',
        suite_mode: suiteMode ?? 'core8',
        slice: (slice ?? '').trim(),
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return {
      ok: false,
      workflowUpdated,
      errorAr: sanitizeTokenLeaks(
        `فشل تشغيل مهمة الاختبار المرجعي (HTTP ${res.status}): ${errText.slice(0, 140)}`,
      ),
    };
  }
  return { ok: true, workflowUpdated };
}

export interface ResultFetchResponse {
  ok: boolean;
  payload?: Record<string, unknown>;
  status: number;
  source?: 'contents_raw' | 'contents_base64' | 'git_blob' | 'raw_cdn';
  sizeBytes?: number;
  errorAr?: string;
}

/**
 * Fetches `results/${jobId}.json` from an explicit branch with NO caching.
 * Handles files > 1 MB (where GitHub Contents JSON API returns `encoding: "none"` and empty `content`):
 *  1) Contents API with `Accept: application/vnd.github.raw+json` (`cache: 'no-store'`)
 *  2) Contents metadata -> Git Blobs API (`/git/blobs/{sha}`)
 *  3) `raw.githubusercontent.com` fallback with cache-busting query (`cache: 'no-store'`)
 * Never swallows errors silently and never leaks tokens.
 */
export async function fetchResultJsonFromGitHub(params: {
  settings: GitHubSyncSettings;
  jobId: string;
  targetBranch?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ResultFetchResponse> {
  const { settings, jobId, targetBranch, fetchImpl, signal } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const branch = (targetBranch || settings.githubBranch || PHASE1_DEFAULT_BRANCH).trim() || PHASE1_DEFAULT_BRANCH;
  const token = settings.githubToken.trim();
  const cleanJobId = jobId.trim();
  if (!owner || !repo || !cleanJobId) {
    return {
      ok: false,
      status: 0,
      errorAr: 'بيانات المالك أو المستودع أو job_id غير مكتملة.',
    };
  }

  const authHeaders: Record<string, string> = {};
  if (token) authHeaders.Authorization = `Bearer ${token}`;

  const contentsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/results/${encodeURIComponent(cleanJobId)}.json?ref=${encodeURIComponent(branch)}`;
  const errors: string[] = [];
  let lastStatus = 0;

  const parseJsonPayload = (rawText: string, source: ResultFetchResponse['source']): ResultFetchResponse => {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          ok: false,
          status: 200,
          source,
          errorAr: `مخطط ملف النتيجة غير متوقع من (${source}).`,
        };
      }
      return {
        ok: true,
        payload: parsed as Record<string, unknown>,
        status: 200,
        source,
        sizeBytes: rawText.length,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        status: 200,
        source,
        errorAr: sanitizeTokenLeaks(`تعذر تحليل JSON من (${source}): ${msg.slice(0, 140)}`),
      };
    }
  };

  const isResultPayload = (obj: Record<string, unknown>): boolean =>
    'games' in obj || 'report' in obj || 'moves' in obj || 'schemaVersion' in obj || 'evals' in obj;

  const isContentsWrapper = (obj: Record<string, unknown>): boolean =>
    !isResultPayload(obj) &&
    typeof obj.sha === 'string' &&
    ('encoding' in obj || 'content' in obj || 'download_url' in obj);

  const isBlobWrapper = (obj: Record<string, unknown>): boolean =>
    !isResultPayload(obj) &&
    obj.encoding === 'base64' &&
    typeof obj.content === 'string';

  // Attempt 1: Contents API raw+json (works for files > 1 MB up to 100 MB)
  try {
    const rawRes = await fetchFn(contentsUrl, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        ...authHeaders,
        Accept: 'application/vnd.github.raw+json',
      },
      signal,
    });
    lastStatus = rawRes.status;
    if (rawRes.ok) {
      const text = await rawRes.text();
      if (text && text.trim().startsWith('{')) {
        const direct = parseJsonPayload(text, 'contents_raw');
        if (direct.ok && direct.payload && !isContentsWrapper(direct.payload)) {
          return direct;
        }
        // Guard: if API/proxy ignored Accept raw header and returned a Contents metadata wrapper
        const wrapper = (direct.ok && direct.payload ? direct.payload : null) as {
          content?: string;
          encoding?: string;
          sha?: string;
          download_url?: string;
        } | null;
        if (wrapper) {
          if (wrapper.content && wrapper.encoding !== 'none') {
            const decoded = decodeUtf8Base64(wrapper.content);
            const decParsed = parseJsonPayload(decoded, 'contents_base64');
            if (decParsed.ok) return decParsed;
          }
          if (wrapper.sha) {
            const blobUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(wrapper.sha)}`;
            const blobRes = await fetchFn(blobUrl, {
              method: 'GET',
              cache: 'no-store',
              headers: { ...authHeaders, Accept: 'application/vnd.github.raw+json' },
              signal,
            });
            if (blobRes.ok) {
              const bText = await blobRes.text();
              const parsedBlob = parseJsonPayload(bText, 'git_blob');
              if (parsedBlob.ok && parsedBlob.payload && !isBlobWrapper(parsedBlob.payload)) {
                return parsedBlob;
              }
              if (parsedBlob.ok && parsedBlob.payload && isBlobWrapper(parsedBlob.payload)) {
                const decodedBlob = decodeUtf8Base64(String(parsedBlob.payload.content || ''));
                const decB = parseJsonPayload(decodedBlob, 'git_blob');
                if (decB.ok) return decB;
              }
            } else {
              lastStatus = blobRes.status;
              errors.push(`blob HTTP ${blobRes.status}`);
            }
          }
        } else {
          errors.push(direct.errorAr || 'contents_raw invalid JSON');
        }
      } else {
        errors.push(`contents_raw فارغ (HTTP ${rawRes.status})`);
      }
    } else {
      const errBody = await rawRes.text().catch(() => '');
      errors.push(`contents_raw HTTP ${rawRes.status}${errBody ? `: ${errBody.slice(0, 90)}` : ''}`);
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    errors.push(`contents_raw network: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Attempt 2: Contents metadata -> Git Blobs API (explicit >1MB path)
  if (lastStatus !== 404) {
    try {
      const metaRes = await fetchFn(contentsUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: { ...authHeaders, Accept: 'application/vnd.github+json' },
        signal,
      });
      lastStatus = metaRes.status || lastStatus;
      if (metaRes.ok) {
        const meta = (await metaRes.json().catch(() => ({}))) as {
          content?: string;
          encoding?: string;
          sha?: string;
        };
        if (meta.content && meta.encoding !== 'none') {
          const parsed = parseJsonPayload(decodeUtf8Base64(meta.content), 'contents_base64');
          if (parsed.ok) return parsed;
        }
        if (meta.sha) {
          const blobUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(meta.sha)}`;
          const blobRes = await fetchFn(blobUrl, {
            method: 'GET',
            cache: 'no-store',
            headers: { ...authHeaders, Accept: 'application/vnd.github.raw+json' },
            signal,
          });
          lastStatus = blobRes.status;
          if (blobRes.ok) {
            const bText = await blobRes.text();
            const parsed = parseJsonPayload(bText, 'git_blob');
            if (parsed.ok && parsed.payload && !isBlobWrapper(parsed.payload)) {
              return parsed;
            }
            if (parsed.ok && parsed.payload && isBlobWrapper(parsed.payload)) {
              const parsedDec = parseJsonPayload(decodeUtf8Base64(String(parsed.payload.content || '')), 'git_blob');
              if (parsedDec.ok) return parsedDec;
            }
          } else {
            errors.push(`git_blob HTTP ${blobRes.status}`);
          }
        }
      } else {
        errors.push(`contents_meta HTTP ${metaRes.status}`);
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      errors.push(`git_blob network: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Attempt 3: raw.githubusercontent.com fallback with cache-busting query
  try {
    const rawCdnUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/results/${encodeURIComponent(cleanJobId)}.json?_cb=${Date.now()}`;
    const cdnRes = await fetchFn(rawCdnUrl, { method: 'GET', cache: 'no-store', signal });
    lastStatus = cdnRes.status || lastStatus;
    if (cdnRes.ok) {
      const text = await cdnRes.text();
      const parsed = parseJsonPayload(text, 'raw_cdn');
      if (parsed.ok) return parsed;
      errors.push(parsed.errorAr || 'raw_cdn invalid JSON');
    } else {
      const errBody = await cdnRes.text().catch(() => '');
      errors.push(`raw_cdn HTTP ${cdnRes.status}${errBody ? `: ${errBody.slice(0, 80)}` : ''}`);
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    errors.push(`raw_cdn network: ${e instanceof Error ? e.message : String(e)}`);
  }

  return {
    ok: false,
    status: lastStatus,
    errorAr: sanitizeTokenLeaks(
      `فشل سحب results/${cleanJobId}.json من الفرع ${branch} (HTTP ${lastStatus || 0}): ${errors.join(' | ').slice(0, 260)}`,
    ),
  };
}

export async function pollBenchmarkSuiteResult(params: {
  settings: GitHubSyncSettings;
  jobId: string;
  createdAtMs: number;
  targetBranch?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  payload?: Record<string, unknown>;
  runUrl?: string;
  errorAr?: string;
}> {
  const { settings, jobId, createdAtMs, targetBranch, fetchImpl, signal } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const branch = (targetBranch || settings.githubBranch || PHASE1_DEFAULT_BRANCH).trim() || PHASE1_DEFAULT_BRANCH;
  const token = settings.githubToken.trim();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
  };

  const fetched = await fetchResultJsonFromGitHub({
    settings,
    jobId,
    targetBranch: branch,
    fetchImpl: fetchFn,
    signal,
  });
  if (fetched.ok && fetched.payload) {
    return {
      status: 'completed',
      payload: fetched.payload,
    };
  }

  const runsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/benchmark-suite.yml/runs?per_page=8&branch=${encodeURIComponent(branch)}`;
  const runsRes = await fetchFn(runsUrl, { method: 'GET', cache: 'no-store', headers, signal });
  if (runsRes.ok) {
    const json = (await runsRes.json()) as {
      workflow_runs?: Array<{
        status: string;
        conclusion: string | null;
        created_at: string;
        html_url: string;
      }>;
    };
    const cand = (json.workflow_runs || []).find(
      (r) => new Date(r.created_at).getTime() >= createdAtMs - 20_000,
    );
    if (cand) {
      if (cand.status === 'completed' && cand.conclusion && cand.conclusion !== 'success') {
        return {
          status: 'failed',
          runUrl: cand.html_url,
          errorAr: `انتهت مهمة الاختبار المرجعي بحالة: ${cand.conclusion}`,
        };
      }
      if (cand.status === 'completed' && cand.conclusion === 'success') {
        return {
          status: 'failed',
          runUrl: cand.html_url,
          errorAr: fetched.errorAr || `اكتمل التشغيل على ${branch} لكن تعذر جلب ملف النتيجة.`,
        };
      }
      return {
        status: cand.status === 'in_progress' ? 'in_progress' : 'pending',
        runUrl: cand.html_url,
      };
    }
  }
  return { status: 'pending' };
}

export interface GitHubRunProgress {
  status: 'pending' | 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  runId: number | string | null;
  runUrl: string | null;
  lastStepName: string | null;
  completedJobsCount: number;
  totalJobsCount: number;
  commitSha: string | null;
  conclusion: string | null;
  payload?: Record<string, unknown>;
  errorAr?: string;
  fetchFailed?: boolean;
  fetchAttempts?: number;
}

/**
 * Discovers real GitHub Actions runId, inspects /actions/runs/{run_id}/jobs for live step/matrix progress,
 * and downloads results/{jobId}.json from `targetBranch` once completed.
 * Stops polling cleanly after 3 failed fetch attempts post-completion with literal HTTP error text.
 */
export async function pollGitHubJobProgressAndResult(params: {
  settings: GitHubSyncSettings;
  jobId: string;
  workflowFile: string;
  startedAtMs: number;
  knownRunId?: number | string | null;
  targetBranch?: string | null;
  priorFetchAttempts?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<GitHubRunProgress> {
  const {
    settings,
    jobId,
    workflowFile,
    startedAtMs,
    knownRunId,
    targetBranch,
    priorFetchAttempts = 0,
    fetchImpl,
    signal,
  } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const branch = (targetBranch || settings.githubBranch || 'main').trim() || 'main';
  const token = settings.githubToken.trim();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
  };

  // 1. Check if final result JSON is already committed on the exact targetBranch (handles > 1 MB!)
  const fetched = await fetchResultJsonFromGitHub({
    settings,
    jobId,
    targetBranch: branch,
    fetchImpl: fetchFn,
    signal,
  });
  if (fetched.ok && fetched.payload) {
    return {
      status: 'completed',
      runId: knownRunId ?? null,
      runUrl: null,
      lastStepName: `اكتمل وجاهز للعرض (${branch})`,
      completedJobsCount: 1,
      totalJobsCount: 1,
      commitSha: null,
      conclusion: 'success',
      payload: fetched.payload,
      fetchAttempts: 0,
    };
  }

  let runId: number | string | null = knownRunId ?? null;
  let runStatus = 'pending';
  let conclusion: string | null = null;
  let runUrl: string | null = null;
  let commitSha: string | null = null;

  // 2. Lookup run directly by knownRunId or search workflow runs near startedAtMs
  try {
    if (runId) {
      const singleUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(String(runId))}`;
      const rRes = await fetchFn(singleUrl, { method: 'GET', cache: 'no-store', headers, signal });
      if (rRes.ok) {
        const r = (await rRes.json()) as {
          id: number;
          status: string;
          conclusion: string | null;
          html_url: string;
          head_sha?: string;
        };
        runId = r.id;
        runStatus = r.status;
        conclusion = r.conclusion;
        runUrl = r.html_url;
        commitSha = r.head_sha ?? null;
      }
    } else {
      const wfName = workflowFile.trim() || 'analyze-chess.yml';
      const runsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(wfName)}/runs?per_page=10&branch=${encodeURIComponent(branch)}`;
      const runsRes = await fetchFn(runsUrl, { method: 'GET', cache: 'no-store', headers, signal });
      if (runsRes.ok) {
        const json = (await runsRes.json()) as {
          workflow_runs?: Array<{
            id: number;
            status: string;
            conclusion: string | null;
            created_at: string;
            html_url: string;
            head_sha?: string;
            display_title?: string;
          }>;
        };
        const list = json.workflow_runs || [];
        const cand =
          list.find((r) => (r.display_title || '').includes(jobId)) ??
          list.find((r) => new Date(r.created_at).getTime() >= startedAtMs - 25_000);
        if (cand) {
          runId = cand.id;
          runStatus = cand.status;
          conclusion = cand.conclusion;
          runUrl = cand.html_url;
          commitSha = cand.head_sha ?? null;
        }
      }
    }
  } catch {
    // keep current state
  }

  // 3. Query /actions/runs/{run_id}/jobs to surface active step / matrix completed count
  let lastStepName: string | null = null;
  let completedJobsCount = 0;
  let totalJobsCount = 0;
  if (runId) {
    try {
      const jobsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=20`;
      const jRes = await fetchFn(jobsUrl, { method: 'GET', cache: 'no-store', headers, signal });
      if (jRes.ok) {
        const jJson = (await jRes.json()) as {
          jobs?: Array<{
            name: string;
            status: string;
            conclusion: string | null;
            steps?: Array<{ name: string; status: string }>;
          }>;
        };
        const jobs = jJson.jobs || [];
        totalJobsCount = jobs.length;
        completedJobsCount = jobs.filter((j) => j.status === 'completed').length;
        const activeJob = jobs.find((j) => j.status === 'in_progress') ?? jobs[jobs.length - 1];
        if (activeJob) {
          const activeStep = activeJob.steps?.find((s) => s.status === 'in_progress');
          lastStepName = activeStep
            ? `${activeJob.name}: ${activeStep.name}`
            : activeJob.name;
        }
      }
    } catch {
      // ignore job details error
    }
  }

  if (runStatus === 'completed') {
    if (conclusion === 'cancelled') {
      return {
        status: 'cancelled',
        runId,
        runUrl,
        lastStepName: lastStepName || 'تم إلغاء المهمة',
        completedJobsCount,
        totalJobsCount,
        commitSha,
        conclusion,
        errorAr: 'تم إلغاء المهمة على GitHub Actions.',
      };
    }
    if (conclusion && conclusion !== 'success') {
      return {
        status: 'failed',
        runId,
        runUrl,
        lastStepName: lastStepName || `فشل (${conclusion})`,
        completedJobsCount,
        totalJobsCount,
        commitSha,
        conclusion,
        errorAr: `انتهت المهمة على GitHub بحالة: ${conclusion}`,
      };
    }
    // Completed successfully on Actions; cap result-fetch retries at 3 so it NEVER loops forever.
    const nextAttempts = priorFetchAttempts + 1;
    const literalErr =
      fetched.errorAr ||
      `تعذر العثور على results/${jobId}.json على الفرع ${branch} (HTTP ${fetched.status || 404}).`;
    if (nextAttempts >= 3) {
      return {
        status: 'failed',
        runId,
        runUrl,
        lastStepName: `توقف السحب بعد ${nextAttempts} محاولات`,
        completedJobsCount,
        totalJobsCount,
        commitSha,
        conclusion,
        fetchFailed: true,
        fetchAttempts: nextAttempts,
        errorAr: `${literalErr} (توقف السحب التلقائي بعد ${nextAttempts} محاولات — استخدم زر إعادة السحب يدوياً أو اسحب من Artifacts.)`,
      };
    }
    return {
      status: 'in_progress',
      runId,
      runUrl,
      lastStepName: `محاولة سحب النتيجة ${nextAttempts}/3 من ${branch}…`,
      completedJobsCount,
      totalJobsCount,
      commitSha,
      conclusion,
      fetchFailed: true,
      fetchAttempts: nextAttempts,
      errorAr: literalErr,
    };
  }

  const mappedStatus: GitHubRunProgress['status'] =
    runStatus === 'in_progress'
      ? 'in_progress'
      : runStatus === 'queued'
        ? 'queued'
        : 'pending';

  return {
    status: mappedStatus,
    runId,
    runUrl,
    lastStepName,
    completedJobsCount,
    totalJobsCount,
    commitSha,
    conclusion,
  };
}

export interface ArtifactJsonResult {
  ok: boolean;
  runId?: number | string | null;
  artifactId?: number;
  artifactName?: string;
  filesFound?: string[];
  digest?: Record<string, unknown> | null;
  benchmarkFull?: Record<string, unknown> | null;
  status: number;
  errorAr?: string;
}

/**
 * Downloads a GitHub Actions benchmark report artifact ZIP (using the token from localStorage),
 * unzips it in-browser with zero external dependencies (native DecompressionStream),
 * and extracts `digest.json` and `benchmark_full.json`.
 */
export async function fetchRunArtifactJsonFiles(params: {
  settings: GitHubSyncSettings;
  runId?: number | string | null;
  jobId?: string | null;
  targetBranch?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ArtifactJsonResult> {
  const { settings, jobId, targetBranch, fetchImpl, signal } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const branch = (targetBranch || settings.githubBranch || PHASE1_DEFAULT_BRANCH).trim() || PHASE1_DEFAULT_BRANCH;
  const token = settings.githubToken.trim();
  if (!owner || !repo || !token) {
    return {
      ok: false,
      status: 0,
      errorAr: 'سحب GitHub Actions Artifacts يتطلب المالك والمستودع والتوكن المحفوظ في localStorage.',
    };
  }
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
  };

  let runId: number | string | null = params.runId ?? null;
  if (!runId) {
    const runsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/benchmark-suite.yml/runs?per_page=15&branch=${encodeURIComponent(branch)}`;
    const rRes = await fetchFn(runsUrl, { method: 'GET', cache: 'no-store', headers, signal });
    if (!rRes.ok) {
      const txt = await rRes.text().catch(() => '');
      return {
        ok: false,
        status: rRes.status,
        errorAr: sanitizeTokenLeaks(`تعذر جلب تشغيلات الفرع ${branch} (HTTP ${rRes.status}): ${txt.slice(0, 140)}`),
      };
    }
    const rJson = (await rRes.json()) as {
      workflow_runs?: Array<{ id: number; display_title?: string; conclusion?: string | null }>;
    };
    const runs = rJson.workflow_runs || [];
    const matched =
      (jobId ? runs.find((r) => (r.display_title || '').includes(jobId)) : undefined) ??
      runs.find((r) => r.conclusion === 'success') ??
      runs[0];
    if (!matched) {
      return {
        ok: false,
        status: 404,
        errorAr: `لم يُعثر على أي تشغيل في Actions على الفرع ${branch}.`,
      };
    }
    runId = matched.id;
  }

  const artListUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(String(runId))}/artifacts?per_page=30`;
  const listRes = await fetchFn(artListUrl, { method: 'GET', cache: 'no-store', headers, signal });
  if (!listRes.ok) {
    const txt = await listRes.text().catch(() => '');
    return {
      ok: false,
      runId,
      status: listRes.status,
      errorAr: sanitizeTokenLeaks(`تعذر جلب قائمة Artifacts للتشغيل ${runId} (HTTP ${listRes.status}): ${txt.slice(0, 140)}`),
    };
  }
  const listJson = (await listRes.json()) as {
    artifacts?: Array<{ id: number; name: string; expired: boolean; size_in_bytes: number }>;
  };
  const artifacts = (listJson.artifacts || []).filter((a) => !a.expired);
  const chosen =
    (jobId ? artifacts.find((a) => a.name.includes(jobId)) : undefined) ??
    artifacts.find((a) => a.name.includes('benchmark-reports')) ??
    artifacts[0];
  if (!chosen) {
    return {
      ok: false,
      runId,
      status: 404,
      errorAr: `لا توجد Artifacts غير منتهية للتشغيل ${runId}.`,
    };
  }

  const zipUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${encodeURIComponent(String(chosen.id))}/zip`;
  const zipRes = await fetchFn(zipUrl, {
    method: 'GET',
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!zipRes.ok) {
    const txt = await zipRes.text().catch(() => '');
    return {
      ok: false,
      runId,
      artifactId: chosen.id,
      artifactName: chosen.name,
      status: zipRes.status,
      errorAr: sanitizeTokenLeaks(
        `فشل تحميل الأرشيف ${chosen.name} (HTTP ${zipRes.status}): ${txt.slice(0, 140)}`,
      ),
    };
  }

  try {
    const ab = await zipRes.arrayBuffer();
    const filesFound = await listZipEntryNames(ab);
    const extracted = await extractTextFilesFromZip(ab, ['digest.json', 'benchmark_full.json']);
    let digest: Record<string, unknown> | null = null;
    let benchmarkFull: Record<string, unknown> | null = null;
    if (extracted['digest.json']) {
      digest = JSON.parse(extracted['digest.json']) as Record<string, unknown>;
    }
    if (extracted['benchmark_full.json']) {
      benchmarkFull = JSON.parse(extracted['benchmark_full.json']) as Record<string, unknown>;
    }
    if (!digest && !benchmarkFull) {
      return {
        ok: false,
        runId,
        artifactId: chosen.id,
        artifactName: chosen.name,
        filesFound,
        status: 200,
        errorAr: `الأرشيف ${chosen.name} لا يحتوي digest.json أو benchmark_full.json (المحتويات: ${filesFound.join(', ') || 'فارغ'}).`,
      };
    }
    return {
      ok: true,
      runId,
      artifactId: chosen.id,
      artifactName: chosen.name,
      filesFound,
      digest,
      benchmarkFull,
      status: 200,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      runId,
      artifactId: chosen.id,
      artifactName: chosen.name,
      status: 500,
      errorAr: sanitizeTokenLeaks(`تعذر فك ضغط ${chosen.name}: ${msg.slice(0, 180)}`),
    };
  }
}

export async function cancelGitHubWorkflowRun(params: {
  settings: GitHubSyncSettings;
  runId: number | string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; errorAr?: string }> {
  const { settings, runId, fetchImpl } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  if (!owner || !repo || !token) {
    return { ok: false, errorAr: 'بيانات GitHub غير مكتملة لإلغاء التشغيل.' };
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(String(runId))}/cancel`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
    },
  });
  if (res.status === 202 || res.ok) {
    return { ok: true };
  }
  const txt = await res.text().catch(() => '');
  return {
    ok: false,
    errorAr: sanitizeTokenLeaks(`تعذر إلغاء المهمة (HTTP ${res.status}): ${txt.slice(0, 120)}`),
  };
}

export async function getGitHubAutoLoopVariable(params: {
  settings: GitHubSyncSettings;
  fetchImpl?: typeof fetch;
}): Promise<{
  ok: boolean;
  enabled: boolean | null;
  status: number;
  errorAr?: string;
}> {
  const { settings, fetchImpl } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  if (!owner || !repo || !token) {
    return {
      ok: false,
      enabled: null,
      status: 0,
      errorAr: 'بيانات GitHub (المالك، المستودع، أو التوكن في localStorage) غير مكتملة.',
    };
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables/AUTO_LOOP_ENABLED`;
  const res = await fetchFn(url, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
    },
  });
  if (res.status === 404) {
    return { ok: true, enabled: false, status: 404 };
  }
  if (res.status === 403 || res.status === 401) {
    return {
      ok: false,
      enabled: null,
      status: res.status,
      errorAr: `نقص صلاحية قراءة المتغير AUTO_LOOP_ENABLED (HTTP ${res.status}). امنح التوكن صلاحية Variables: Read and write.`,
    };
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return {
      ok: false,
      enabled: null,
      status: res.status,
      errorAr: sanitizeTokenLeaks(`تعذر قراءة AUTO_LOOP_ENABLED (HTTP ${res.status}): ${txt.slice(0, 120)}`),
    };
  }
  const data = (await res.json().catch(() => ({}))) as { value?: string };
  const val = String(data.value ?? '').trim().toLowerCase();
  return { ok: true, enabled: val === 'true', status: res.status };
}

export async function setGitHubAutoLoopVariable(params: {
  settings: GitHubSyncSettings;
  enabled: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{
  ok: boolean;
  enabled: boolean;
  status: number;
  errorAr?: string;
}> {
  const { settings, enabled, fetchImpl } = params;
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  if (!owner || !repo || !token) {
    return {
      ok: false,
      enabled,
      status: 0,
      errorAr: 'بيانات GitHub غير مكتملة (التوكن يُقرأ من localStorage فقط).',
    };
  }
  const value = enabled ? 'true' : 'false';
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const patchUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables/AUTO_LOOP_ENABLED`;
  let res = await fetchFn(patchUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ name: 'AUTO_LOOP_ENABLED', value }),
  });
  if (res.status === 404) {
    const createUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables`;
    res = await fetchFn(createUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'AUTO_LOOP_ENABLED', value }),
    });
  }
  if (res.status === 403 || res.status === 401) {
    return {
      ok: false,
      enabled,
      status: res.status,
      errorAr: `نقص صلاحية تعديل AUTO_LOOP_ENABLED (HTTP ${res.status}). امنح التوكن صلاحية Variables: Read and write في إعدادات GitHub.`,
    };
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return {
      ok: false,
      enabled,
      status: res.status,
      errorAr: sanitizeTokenLeaks(`تعذر تحديث AUTO_LOOP_ENABLED (HTTP ${res.status}): ${txt.slice(0, 120)}`),
    };
  }
  return { ok: true, enabled, status: res.status };
}

export async function ensureGitHubBranchExists(params: {
  fetchFn: typeof fetch;
  owner: string;
  repo: string;
  branch: string;
  baseBranch?: string;
  token: string;
}): Promise<{ ok: boolean; created: boolean; baseSha?: string; status: number; errorAr?: string }> {
  const { fetchFn, owner, repo, branch, baseBranch = 'main', token } = params;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const refUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`;
  const checkRes = await fetchFn(refUrl, { method: 'GET', headers });
  if (checkRes.ok) {
    const d = (await checkRes.json().catch(() => ({}))) as { object?: { sha?: string } };
    return { ok: true, created: false, baseSha: d.object?.sha, status: checkRes.status };
  }
  if (checkRes.status !== 404) {
    const txt = await checkRes.text().catch(() => '');
    return {
      ok: false,
      created: false,
      status: checkRes.status,
      errorAr: sanitizeTokenLeaks(`تعذر فحص الفرع ${branch} (HTTP ${checkRes.status}): ${txt.slice(0, 140)}`),
    };
  }
  const baseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(baseBranch)}`;
  const baseRes = await fetchFn(baseUrl, { method: 'GET', headers });
  if (!baseRes.ok) {
    const txt = await baseRes.text().catch(() => '');
    return {
      ok: false,
      created: false,
      status: baseRes.status,
      errorAr: sanitizeTokenLeaks(`تعذر قراءة مرجع الفرع ${baseBranch} (HTTP ${baseRes.status}): ${txt.slice(0, 140)}`),
    };
  }
  const baseData = (await baseRes.json().catch(() => ({}))) as { object?: { sha?: string } };
  const sha = baseData.object?.sha;
  if (!sha) {
    return { ok: false, created: false, status: 500, errorAr: `لم يُعثر على SHA للفرع ${baseBranch}.` };
  }
  const createUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`;
  const createRes = await fetchFn(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
  });
  if (!createRes.ok) {
    const txt = await createRes.text().catch(() => '');
    return {
      ok: false,
      created: false,
      status: createRes.status,
      errorAr: sanitizeTokenLeaks(
        `تعذر إنشاء الفرع ${branch} (HTTP ${createRes.status}): ${txt.slice(0, 140)}. تأكد من صلاحية Contents: Read and write.`,
      ),
    };
  }
  return { ok: true, created: true, baseSha: sha, status: createRes.status };
}

export interface Phase1BranchSyncResult {
  ok: boolean;
  branch: string;
  branchCreated: boolean;
  uploadedFiles: string[];
  skippedFiles: string[];
  failedFile?: string;
  failedStatus?: number;
  errorAr?: string;
}

/**
 * Safely creates (if absent) and pushes ONLY Phase 1 files sequentially to an isolated
 * branch (default: `phase1-integrity-and-guards`).
 * - HARD-BLOCKS `main` so main is never modified.
 * - Explicitly EXCLUDES `scripts/analyze_pgn.py` so main's rev 415 copy stays untouched.
 * - Never prints or logs the GitHub PAT.
 */
export async function syncPhase1BranchSafely(params: {
  settings: GitHubSyncSettings;
  targetBranch?: string;
  fetchImpl?: typeof fetch;
}): Promise<Phase1BranchSyncResult> {
  const { settings, fetchImpl } = params;
  const branch = (params.targetBranch || PHASE1_DEFAULT_BRANCH).trim() || PHASE1_DEFAULT_BRANCH;
  if (branch === 'main' || branch === 'master') {
    return {
      ok: false,
      branch,
      branchCreated: false,
      uploadedFiles: [],
      skippedFiles: [],
      errorAr: 'حماية أمان: يُمنع رفع تعديلات المرحلة الأولى مباشرة إلى الفرع main/master.',
    };
  }
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  if (!owner || !repo || !token) {
    return {
      ok: false,
      branch,
      branchCreated: false,
      uploadedFiles: [],
      skippedFiles: [],
      errorAr: 'أدخل المالك والمستودع والتوكن في الإعدادات (localStorage) أولاً.',
    };
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const branchRes = await ensureGitHubBranchExists({
    fetchFn,
    owner,
    repo,
    branch,
    baseBranch: 'main',
    token,
  });
  if (!branchRes.ok) {
    return {
      ok: false,
      branch,
      branchCreated: false,
      uploadedFiles: [],
      skippedFiles: [],
      failedStatus: branchRes.status,
      errorAr: branchRes.errorAr,
    };
  }

  // Exact Phase 1 files ONLY (explicitly excluding scripts/analyze_pgn.py to preserve main rev 415)
  const phase1Files: Array<{ filePath: string; content: string }> = [
    { filePath: BENCHMARK_WORKFLOW_TARGET_PATH, content: BENCHMARK_SUITE_YML },
    { filePath: BENCHMARK_RUNNER_TARGET_PATH, content: BENCHMARK_RUNNER_PY },
    { filePath: GOLDEN_TEST_TARGET_PATH, content: GOLDEN_TEST_PY },
    ...PHASE1_EXTRA_FILES,
  ];

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const uploadedFiles: string[] = [];
  const skippedFiles: string[] = [];

  for (const item of phase1Files) {
    if (item.filePath === PYTHON_TARGET_PATH) {
      skippedFiles.push(item.filePath);
      continue;
    }
    const localSha = await computeGitBlobSha1(item.content);
    const encPath = item.filePath.split('/').map(encodeURIComponent).join('/');
    const getUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encPath}?ref=${encodeURIComponent(branch)}`;
    let existingSha: string | undefined;
    const getRes = await fetchFn(getUrl, { method: 'GET', headers });
    if (getRes.ok) {
      const meta = (await getRes.json().catch(() => ({}))) as { sha?: string };
      existingSha = meta.sha;
      if (existingSha === localSha) {
        skippedFiles.push(item.filePath);
        continue;
      }
    } else if (getRes.status !== 404) {
      const txt = await getRes.text().catch(() => '');
      return {
        ok: false,
        branch,
        branchCreated: branchRes.created,
        uploadedFiles,
        skippedFiles,
        failedFile: item.filePath,
        failedStatus: getRes.status,
        errorAr: sanitizeTokenLeaks(
          `فشل فحص ${item.filePath} على ${branch} (HTTP ${getRes.status}): ${txt.slice(0, 140)}`,
        ),
      };
    }

    const putUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encPath}`;
    const body: Record<string, string> = {
      message: `Phase 1 integrity & guards: ${item.filePath}`,
      content: encodeUtf8Base64(item.content),
      branch,
    };
    if (existingSha) body.sha = existingSha;

    const putRes = await fetchFn(putUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });
    if (!putRes.ok) {
      const txt = await putRes.text().catch(() => '');
      const permHint =
        item.filePath.startsWith('.github/workflows/') && (putRes.status === 403 || putRes.status === 404)
          ? ' (تحقق من صلاحية Workflows: Read and write للتوكن)'
          : '';
      return {
        ok: false,
        branch,
        branchCreated: branchRes.created,
        uploadedFiles,
        skippedFiles,
        failedFile: item.filePath,
        failedStatus: putRes.status,
        errorAr: sanitizeTokenLeaks(
          `رفض رفع ${item.filePath} إلى ${branch} (HTTP ${putRes.status}): ${txt.slice(0, 140)}${permHint}`,
        ),
      };
    }
    uploadedFiles.push(item.filePath);
  }

  return {
    ok: true,
    branch,
    branchCreated: branchRes.created,
    uploadedFiles,
    skippedFiles,
  };
}

export interface LearningLogEntrySummary {
  timestampUtc?: string;
  kind?: string;
  scriptRev?: number | null;
  verdict?: string;
  accepted?: boolean;
  championFitness?: number;
  challengerFitness?: number;
  fitnessDelta?: number;
  challengerBranch?: string;
  fitnessScore?: number | null;
  hypothesis?: string;
  reasons?: string[];
  note?: string;
}

export async function dispatchTelegramTestJob(params: {
  settings: GitHubSyncSettings;
  targetBranch?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; jobId: string; branch: string; messageAr: string }> {
  const { settings, fetchImpl } = params;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  const branch = (params.targetBranch || settings.githubBranch || 'main').trim() || 'main';
  const jobId = `tg_test_${Date.now()}`;
  if (!owner || !repo || !token) {
    return {
      ok: false,
      jobId,
      branch,
      messageAr: 'أدخل المالك والمستودع والتوكن في الإعدادات أولاً.',
    };
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/benchmark-suite.yml/dispatches`;
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ref: branch,
        inputs: {
          job_id: jobId,
          suite_mode: 'test_telegram',
        },
      }),
    });
    if (res.status === 204 || res.ok) {
      return {
        ok: true,
        jobId,
        branch,
        messageAr: `تم إطلاق اختبار تليجرام (${jobId}) على الفرع ${branch}. تحقق من رسائل البوت خلال ثوانٍ أو من سجل GitHub Actions.`,
      };
    }
    const txt = await res.text().catch(() => '');
    const hint =
      res.status === 422
        ? ' (تأكد من تحديث benchmark-suite.yml على هذا الفرع أولاً ليظهر خيار test_telegram)'
        : '';
    return {
      ok: false,
      jobId,
      branch,
      messageAr: sanitizeTokenLeaks(`تعذر إطلاق اختبار تليجرام (HTTP ${res.status}): ${txt.slice(0, 140)}${hint}`),
    };
  } catch (err) {
    return {
      ok: false,
      jobId,
      branch,
      messageAr: sanitizeTokenLeaks(`خطأ شبكة أثناء اختبار تليجرام: ${err instanceof Error ? err.message : String(err)}`),
    };
  }
}

export async function fetchAnchorShaFromGitHub(params: {
  settings: GitHubSyncSettings;
  targetBranch?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; sha256: string | null; rawLine: string | null; errorAr?: string }> {
  const { settings, fetchImpl } = params;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  const branch = (params.targetBranch || settings.githubBranch || 'main').trim() || 'main';
  if (!owner || !repo || !token) {
    return { ok: false, sha256: null, rawLine: null, errorAr: 'إعدادات GitHub غير مكتملة.' };
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/scripts/anchor_83.sha256?ref=${encodeURIComponent(branch)}`;
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github.raw+json',
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        sha256: null,
        rawLine: null,
        errorAr: res.status === 404 ? `غير موجود على ${branch}` : `HTTP ${res.status}`,
      };
    }
    const text = (await res.text()).trim();
    const firstLine = text.split(/\r?\n/)[0]?.trim() || '';
    const match = firstLine.match(/^[0-9a-f]{64}/i);
    return { ok: true, sha256: match ? match[0].toLowerCase() : null, rawLine: firstLine || null };
  } catch (err) {
    return {
      ok: false,
      sha256: null,
      rawLine: null,
      errorAr: sanitizeTokenLeaks(err instanceof Error ? err.message : String(err)),
    };
  }
}

export async function fetchLatestLearningLogEntries(params: {
  settings: GitHubSyncSettings;
  targetBranch?: string;
  limit?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; entries: LearningLogEntrySummary[]; latestCvc: LearningLogEntrySummary | null; errorAr?: string }> {
  const { settings, fetchImpl } = params;
  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  const branch = (params.targetBranch || settings.githubBranch || 'main').trim() || 'main';
  const limit = Math.max(1, Math.min(30, params.limit ?? 8));
  if (!owner || !repo || !token) {
    return { ok: false, entries: [], latestCvc: null, errorAr: 'إعدادات GitHub غير مكتملة.' };
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/learning_log.jsonl?ref=${encodeURIComponent(branch)}`;
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github.raw+json',
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        entries: [],
        latestCvc: null,
        errorAr: res.status === 404 ? `غير موجود على ${branch}` : `HTTP ${res.status}`,
      };
    }
    const text = await res.text();
    const parsed: LearningLogEntrySummary[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as LearningLogEntrySummary;
        if (obj && typeof obj === 'object') parsed.push(obj);
      } catch {
        // Skip malformed lines safely
      }
    }
    const latestCvc =
      [...parsed].reverse().find((e) => e.kind === 'champion_vs_challenger') ?? null;
    return {
      ok: true,
      entries: parsed.slice(-limit).reverse(),
      latestCvc,
    };
  } catch (err) {
    return {
      ok: false,
      entries: [],
      latestCvc: null,
      errorAr: sanitizeTokenLeaks(err instanceof Error ? err.message : String(err)),
    };
  }
}



