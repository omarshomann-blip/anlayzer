import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  cancelActiveSyncJob,
  executeAtomicPush,
  executeSafePull,
  getActiveSyncJob,
  getSyncStatus,
  listCheckpoints,
  planSync,
  redactSecrets,
  rollbackToCheckpoint,
  type ConflictResolutionChoice,
  type SyncComparisonMode,
} from './server/githubSyncEngine.ts';
import {
  defaultV9AnalysisService,
  type V9BudgetRequest,
  type V9InputKind,
} from './server/v9AnalysisService.ts';
import { evaluateSameOriginRequest } from './server/originAndRepoGuards.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname);

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT) || 3000;

function checkSameOrigin(req: express.Request, res: express.Response): boolean {
  const verdict = evaluateSameOriginRequest({
    secFetchSite: req.get('sec-fetch-site'),
    origin: req.get('origin'),
    host: req.get('host'),
    xForwardedHost: req.get('x-forwarded-host'),
    xForwardedProto: req.get('x-forwarded-proto'),
    appUrl: process.env.APP_URL,
    allowedHostsEnv: process.env.NG_ALLOWED_HOSTS,
    remoteAddress: req.socket?.remoteAddress,
    trustedProxyIpsEnv: process.env.TRUSTED_PROXY_IPS,
  });
  if (!verdict.allowed) {
    res.status(403).json({
      ok: false,
      error: verdict.error,
      ...(verdict.originHost ? { originHost: verdict.originHost } : {}),
      ...(verdict.expectedHosts.length > 0 ? { expectedHosts: verdict.expectedHosts } : {}),
    });
    return false;
  }
  return true;
}

function resolveGitHubAuth(req: express.Request): {
  token: string;
  authSource: 'server_env' | 'request_header' | 'none';
} {
  const envToken = (process.env.GITHUB_TOKEN || process.env.GH_PAT || '').trim();
  if (envToken) {
    return { token: envToken, authSource: 'server_env' };
  }
  const authHeader = String(req.get('authorization') || '').trim();
  if (/^Bearer\s+\S+/i.test(authHeader)) {
    return {
      token: authHeader.replace(/^Bearer\s+/i, '').trim(),
      authSource: 'request_header',
    };
  }
  return { token: '', authSource: 'none' };
}

function mapSyncHttpStatus(result: { ok: boolean; status?: string; error?: string }): number {
  if (result.ok) return 200;
  if (result.status === 'conflict') return 409;
  if (result.status === 'blocked_secret') return 403;
  if (result.error === 'MAIN_DIRECT_PUSH_BLOCKED') return 403;
  if (result.error === 'CHECKPOINT_NOT_FOUND') return 404;
  if (result.error === 'INVALID_CHECKPOINT_ID') return 400;
  if (result.status === 'cancelled') return 499;
  if (result.status === 'partial') return 207;
  return 502;
}

function mapThrownSyncError(err: unknown, token: string): { status: number; code: string; message: string } {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const safeMsg = redactSecrets(rawMsg, token);
  const errCode = (err as { code?: string })?.code || '';
  if (errCode === 'SYNC_ALREADY_RUNNING' || safeMsg.startsWith('SYNC_ALREADY_RUNNING')) {
    return { status: 409, code: 'SYNC_ALREADY_RUNNING', message: 'توجد عملية مزامنة جارية حالياً. انتظر اكتمالها أو ألغها أولاً.' };
  }
  if (
    safeMsg.startsWith('INVALID_OWNER') ||
    safeMsg.startsWith('INVALID_REPO') ||
    safeMsg.startsWith('INVALID_REMOTE_HOST') ||
    safeMsg.startsWith('INVALID_BRANCH') ||
    safeMsg.startsWith('INVALID_PATH') ||
    safeMsg.startsWith('INVALID_SNAPSHOT_TARGET') ||
    safeMsg.startsWith('INVALID_SYNC_MODE')
  ) {
    return { status: 400, code: safeMsg.split(':')[0], message: safeMsg };
  }
  return { status: 500, code: 'SYNC_INTERNAL_ERROR', message: safeMsg };
}

interface ExplainMoveBody {
  fen: string;
  moveSan: string;
  bestMoveSan: string | null;
  classification: string;
  evalBeforeText: string;
  evalAfterText: string;
  winLoss: number;
  pvSan: string[];
  tacticalTags: string[];
  color: 'w' | 'b';
}

const CLASSIFICATION_AR: Record<string, string> = {
  book: 'كتابية',
  brilliant: 'رائعة (!!)',
  great: 'عظيمة (!)',
  best: 'الأفضل',
  excellent: 'ممتازة',
  good: 'جيدة',
  inaccuracy: 'غير دقيقة (?!) ',
  mistake: 'خطأ (?)',
  miss: 'فرصة ضائعة',
  blunder: 'خطأ فادح (??)',
};

let cachedAiClient: GoogleGenAI | null = null;
function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (!cachedAiClient) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedAiClient;
}

app.post('/api/explain-move', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({ error: 'GEMINI_NOT_CONFIGURED' });
    return;
  }

  const body = req.body as Partial<ExplainMoveBody>;
  if (!body || typeof body.fen !== 'string' || typeof body.moveSan !== 'string') {
    res.status(400).json({ error: 'INVALID_PAYLOAD' });
    return;
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const playerAr = body.color === 'w' ? 'الأبيض' : 'الأسود';
    const clsAr = CLASSIFICATION_AR[body.classification ?? 'good'] ?? body.classification;
    const pvList = Array.isArray(body.pvSan) ? body.pvSan.slice(0, 6).join(' ') : '';
    const tagsList = Array.isArray(body.tacticalTags) && body.tacticalTags.length > 0
      ? body.tacticalTags.join('، ')
      : 'لا توجد وسوم إضافية';

    const prompt = [
      `وضعية FEN: ${body.fen}`,
      `اللاعب: ${playerAr}`,
      `النقلة الملعوبة: ${body.moveSan}`,
      `تصنيف النقلة: ${clsAr}`,
      `التقييم قبل النقلة: ${body.evalBeforeText ?? '0.0'}`,
      `التقييم بعد النقلة: ${body.evalAfterText ?? '0.0'}`,
      `خسارة احتمال الفوز: ${Number(body.winLoss ?? 0).toFixed(1)}%`,
      `أفضل نقلة من Stockfish: ${body.bestMoveSan ?? 'غير متوفرة'}`,
      `أفضل خط PV من Stockfish: ${pvList || 'غير متوفر'}`,
      `الوسوم التكتيكية المستخرجة: ${tagsList}`,
    ].join('\n');

    const interactionPromise = ai.interactions.create({
      model: 'gemini-3.5-flash-lite',
      system_instruction:
        'أنت مدرب شطرنج محترف تشرح باللغة العربية الفصحى الواضحة والمختصرة (من جملتين إلى أربع جمل فقط). ' +
        'قواعد صارمة: اشرح سبب تصنيف النقلة بالاعتماد الحصري على بيانات Stockfish والوسوم التكتيكية الممررة لك. ' +
        'يُمنع منعاً باتاً اختراع أو ذكر أي نقلة شطرنجية ليست موجودة نصاً في النقلة الملعوبة أو أفضل نقلة أو خط PV الممرر في الرسالة. ' +
        'اذكر النقلات الجبرية بالصيغة اللاتينية كما وردت تماماً.',
      input: prompt,
      generation_config: {
        thinking_level: 'minimal',
      },
      store: false,
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('GEMINI_TIMEOUT')), 20000);
    });

    const interaction = await Promise.race([interactionPromise, timeoutPromise]);

    const text = interaction.output_text?.trim();
    if (!text) {
      res.status(502).json({ error: 'EMPTY_GEMINI_RESPONSE' });
      return;
    }

    res.json({ text, source: 'gemini' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'GEMINI_UPSTREAM_FAILED';
    res.status(502).json({ error: msg });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
});

// ---------- Live Atomic GitHub Sync API ----------

function parseConflictResolutions(raw: unknown): Record<string, ConflictResolutionChoice> {
  const out: Record<string, ConflictResolutionChoice> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === 'use_local' || v === 'use_remote' || v === 'skip') {
      out[k] = v;
    }
  }
  return out;
}

app.get('/api/github-sync/active', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  res.json({ ok: true, active: getActiveSyncJob() });
});

app.get('/api/github-sync/checkpoints', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  try {
    const items = listCheckpoints(REPO_ROOT).map((c) => ({
      checkpointId: c.checkpointId,
      operation: c.operation,
      createdAtUtc: c.createdAtUtc,
      repoKey: c.repoKey,
      branch: c.branch,
      baseCommitSha: c.baseCommitSha ?? null,
      fileCount: c.fileCount,
      note: c.note,
    }));
    res.json({ ok: true, checkpoints: items });
  } catch (err) {
    const mapped = mapThrownSyncError(err, '');
    res.status(mapped.status).json({ ok: false, error: mapped.code, message: mapped.message });
  }
});

app.post('/api/github-sync/status', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const auth = resolveGitHubAuth(req);
  try {
    const body = (req.body || {}) as { owner?: unknown; repo?: unknown; branch?: unknown };
    const status = await getSyncStatus({
      owner: String(body.owner || ''),
      repo: String(body.repo || ''),
      branch: String(body.branch || 'main'),
      token: auth.token,
      authSource: auth.authSource,
    });
    res.status(status.ok ? 200 : auth.token ? 502 : 200).json(status);
  } catch (err) {
    const mapped = mapThrownSyncError(err, auth.token);
    res.status(mapped.status).json({ ok: false, error: mapped.code, message: mapped.message });
  }
});

app.post('/api/github-sync/plan', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const auth = resolveGitHubAuth(req);
  if (!auth.token) {
    res.status(401).json({ ok: false, error: 'MISSING_TOKEN', message: 'أدخل توكن GitHub أو اضبط GITHUB_TOKEN على الخادم.' });
    return;
  }
  try {
    const body = (req.body || {}) as {
      owner?: unknown;
      repo?: unknown;
      branch?: unknown;
      baseBranchForNew?: unknown;
      syncMode?: unknown;
      onlyPaths?: unknown;
    };
    let syncMode: SyncComparisonMode | undefined;
    if (body.syncMode !== undefined && body.syncMode !== null && String(body.syncMode).trim() !== '') {
      const rawMode = String(body.syncMode).trim();
      if (rawMode !== 'three_way' && rawMode !== 'INITIAL_BRANCH_SNAPSHOT') {
        res.status(400).json({
          ok: false,
          error: 'INVALID_SYNC_MODE',
          message: 'قيمة syncMode غير مدعومة. المسموح: three_way أو INITIAL_BRANCH_SNAPSHOT.',
        });
        return;
      }
      syncMode = rawMode;
    }
    const onlyPaths = Array.isArray(body.onlyPaths)
      ? body.onlyPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    const plan = await planSync({
      repoRoot: REPO_ROOT,
      owner: String(body.owner || ''),
      repo: String(body.repo || ''),
      branch: String(body.branch || 'main'),
      baseBranchForNew: typeof body.baseBranchForNew === 'string' && body.baseBranchForNew.trim()
        ? body.baseBranchForNew.trim()
        : undefined,
      syncMode,
      onlyPaths: onlyPaths && onlyPaths.length > 0 ? onlyPaths : undefined,
      token: auth.token,
    });
    res.status(plan.ok ? 200 : 502).json(plan);
  } catch (err) {
    const mapped = mapThrownSyncError(err, auth.token);
    res.status(mapped.status).json({ ok: false, error: mapped.code, message: mapped.message });
  }
});

app.post('/api/github-sync/push', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const auth = resolveGitHubAuth(req);
  if (!auth.token) {
    res.status(401).json({ ok: false, status: 'failed', error: 'MISSING_TOKEN', summaryAr: 'لا يوجد توكن GitHub متاح.' });
    return;
  }
  try {
    const body = (req.body || {}) as {
      owner?: unknown;
      repo?: unknown;
      branch?: unknown;
      commitMessage?: unknown;
      createBranchFrom?: unknown;
      allowMainDirectPush?: unknown;
      includeDeletes?: unknown;
      confirmConflicts?: unknown;
      conflictResolutions?: unknown;
      syncMode?: unknown;
      expectedBaseCommitSha?: unknown;
      extraExactPaths?: unknown;
      onlyPaths?: unknown;
    };
    let syncMode: SyncComparisonMode | undefined;
    if (body.syncMode !== undefined && body.syncMode !== null && String(body.syncMode).trim() !== '') {
      const rawMode = String(body.syncMode).trim();
      if (rawMode !== 'three_way' && rawMode !== 'INITIAL_BRANCH_SNAPSHOT') {
        res.status(400).json({
          ok: false,
          status: 'failed',
          error: 'INVALID_SYNC_MODE',
          summaryAr: 'قيمة syncMode غير مدعومة. المسموح: three_way أو INITIAL_BRANCH_SNAPSHOT.',
        });
        return;
      }
      syncMode = rawMode;
    }
    const onlyPaths = Array.isArray(body.onlyPaths)
      ? body.onlyPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    const extraExactPaths = Array.isArray(body.extraExactPaths)
      ? body.extraExactPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    const expectedBaseCommitSha =
      typeof body.expectedBaseCommitSha === 'string' && /^[0-9a-f]{40}$/.test(body.expectedBaseCommitSha.trim())
        ? body.expectedBaseCommitSha.trim()
        : undefined;
    const result = await executeAtomicPush({
      repoRoot: REPO_ROOT,
      owner: String(body.owner || ''),
      repo: String(body.repo || ''),
      branch: String(body.branch || 'main'),
      token: auth.token,
      commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage.slice(0, 240) : undefined,
      createBranchFrom: typeof body.createBranchFrom === 'string' && body.createBranchFrom.trim()
        ? body.createBranchFrom.trim()
        : undefined,
      allowMainDirectPush: body.allowMainDirectPush === true,
      includeDeletes: body.includeDeletes === true,
      confirmConflicts: body.confirmConflicts === true,
      conflictResolutions: parseConflictResolutions(body.conflictResolutions),
      syncMode,
      expectedBaseCommitSha,
      extraExactPaths: extraExactPaths && extraExactPaths.length > 0 ? extraExactPaths : undefined,
      onlyPaths: onlyPaths && onlyPaths.length > 0 ? onlyPaths : undefined,
    });
    res.status(mapSyncHttpStatus(result)).json(result);
  } catch (err) {
    const mapped = mapThrownSyncError(err, auth.token);
    res.status(mapped.status).json({ ok: false, status: 'failed', error: mapped.code, summaryAr: mapped.message });
  }
});

app.post('/api/github-sync/pull', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const auth = resolveGitHubAuth(req);
  if (!auth.token) {
    res.status(401).json({ ok: false, status: 'failed', error: 'MISSING_TOKEN', summaryAr: 'لا يوجد توكن GitHub متاح.' });
    return;
  }
  try {
    const body = (req.body || {}) as {
      owner?: unknown;
      repo?: unknown;
      branch?: unknown;
      confirmConflicts?: unknown;
      applyRemoteDeletes?: unknown;
      conflictResolutions?: unknown;
    };
    const result = await executeSafePull({
      repoRoot: REPO_ROOT,
      owner: String(body.owner || ''),
      repo: String(body.repo || ''),
      branch: String(body.branch || 'main'),
      token: auth.token,
      confirmConflicts: body.confirmConflicts === true,
      applyRemoteDeletes: body.applyRemoteDeletes === true,
      conflictResolutions: parseConflictResolutions(body.conflictResolutions),
    });
    res.status(mapSyncHttpStatus(result)).json(result);
  } catch (err) {
    const mapped = mapThrownSyncError(err, auth.token);
    res.status(mapped.status).json({ ok: false, status: 'failed', error: mapped.code, summaryAr: mapped.message });
  }
});

app.post('/api/github-sync/cancel', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as { jobId?: unknown };
  const jobId = typeof body.jobId === 'string' && body.jobId.trim() ? body.jobId.trim() : undefined;
  const outcome = cancelActiveSyncJob(jobId);
  res.json({ ok: true, ...outcome });
});

app.post('/api/github-sync/rollback', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as { checkpointId?: unknown };
  const checkpointId = typeof body.checkpointId === 'string' ? body.checkpointId.trim() : '';
  if (!checkpointId) {
    res.status(400).json({ ok: false, status: 'failed', error: 'MISSING_CHECKPOINT_ID', summaryAr: 'حدّد معرّف نقطة الاسترجاع.' });
    return;
  }
  try {
    const result = rollbackToCheckpoint(REPO_ROOT, checkpointId);
    res.status(mapSyncHttpStatus(result)).json(result);
  } catch (err) {
    const mapped = mapThrownSyncError(err, '');
    res.status(mapped.status).json({ ok: false, status: 'failed', error: mapped.code, summaryAr: mapped.message });
  }
});

// ---------------------------------------------------------------------------
// ChessLab V9 — Phase 5 Backend Integration API (Validation / Engine / Report)
// ---------------------------------------------------------------------------

app.get('/api/v9/status', (_req, res) => {
  res.json(defaultV9AnalysisService.getSystemStatus());
});

app.post('/api/v9/validate', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as { kind?: unknown; content?: unknown };
  const kind: V9InputKind = body.kind === 'fen' ? 'fen' : 'pgn';
  const content = typeof body.content === 'string' ? body.content : '';
  if (content.length > 200_000) {
    res.status(413).json({ ok: false, error: 'INPUT_TOO_LARGE', message: 'المدخل يتجاوز الحد الأقصى المسموح (200 KB).' });
    return;
  }
  const result = defaultV9AnalysisService.validateInput(kind, content);
  res.json(result);
});

app.post('/api/v9/analyze', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as {
    kind?: unknown;
    content?: unknown;
    budget?: V9BudgetRequest;
  };
  const kind: V9InputKind = body.kind === 'fen' ? 'fen' : 'pgn';
  const content = typeof body.content === 'string' ? body.content : '';
  if (content.length > 200_000) {
    res.status(413).json({ ok: false, error: 'INPUT_TOO_LARGE', message: 'المدخل يتجاوز الحد الأقصى المسموح (200 KB).' });
    return;
  }
  const outcome = defaultV9AnalysisService.startOrGetAnalysisJob({
    kind,
    content,
    budget: body.budget && typeof body.budget === 'object' ? body.budget : undefined,
  });
  if (!outcome.ok) {
    res.status(outcome.statusCode).json({
      ok: false,
      error: outcome.errorCode ?? 'V9_ANALYZE_REJECTED',
      message: outcome.errorMessage ?? 'تعذر بدء تحليل V9.',
    });
    return;
  }
  res.status(outcome.statusCode).json({ ok: true, job: outcome.job });
});

app.get('/api/v9/jobs/:jobId', (req, res) => {
  const jobId = typeof req.params.jobId === 'string' ? req.params.jobId.trim() : '';
  if (!jobId) {
    res.status(400).json({ ok: false, error: 'MISSING_JOB_ID', message: 'معرّف المهمة مفقود.' });
    return;
  }
  const job = defaultV9AnalysisService.getJob(jobId);
  if (!job) {
    res.status(404).json({ ok: false, error: 'JOB_NOT_FOUND', message: 'مهمة التحليل غير موجودة أو انتهت مدة حفظها.' });
    return;
  }
  res.json({ ok: true, job });
});

app.post('/api/v9/jobs/:jobId/cancel', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const jobId = typeof req.params.jobId === 'string' ? req.params.jobId.trim() : '';
  const result = await defaultV9AnalysisService.cancelJob(jobId || undefined);
  res.status(result.ok ? 200 : 404).json(result);
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
