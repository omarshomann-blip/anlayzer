import type {
  GameAnalysisResult,
  GameHeaders,
  HybridSettings,
  PendingBackgroundJob,
} from '../types/chess';
import { parsePgnGame } from './chessLogic';
import {
  ExternalServerAnalysisPayload,
  parseExternalServerPositions,
} from './cloudParsers';
import { savePendingJob, saveCachedPositionEval } from '../storage/gameStorage';
import {
  adaptReportToLegacyGameResult,
  loadAccuracyPreferences,
  loadClassificationPreset,
  runComprehensiveReview,
} from '../review/reviewPipeline';
import type { GitHubSyncState } from '../review/githubSync';

function decodeBase64Utf8(base64: string): string {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export async function dispatchGitHubActionsJob(
  settings: HybridSettings,
  pgn: string,
  initialFen: string,
  headers: GameHeaders,
  depth = 20,
  options?: {
    onSyncStatusChange?: (state: GitHubSyncState) => void;
    fetchImpl?: typeof fetch;
    workflowWaitMs?: number;
  },
): Promise<PendingBackgroundJob> {
  if (!settings.githubOwner || !settings.githubRepo || !settings.githubToken) {
    throw new Error('بيانات GitHub Actions غير مكتملة (المالك، المستودع، أو رمز PAT).');
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const url = `https://api.github.com/repos/${encodeURIComponent(settings.githubOwner)}/${encodeURIComponent(settings.githubRepo)}/actions/workflows/${encodeURIComponent(settings.githubWorkflow)}/dispatches`;

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${settings.githubToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ref: settings.githubBranch || 'main',
      inputs: {
        pgn,
        job_id: jobId,
        depth: String(depth),
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`فشل تشغيل GitHub Actions (HTTP ${res.status}): ${errText.slice(0, 140)}`);
  }

  const job: PendingBackgroundJob = {
    jobId,
    owner: settings.githubOwner,
    repo: settings.githubRepo,
    branch: settings.githubBranch || 'main',
    workflow: settings.githubWorkflow || 'analyze-chess.yml',
    pgn,
    initialFen,
    headers,
    depth,
    createdAt: Date.now(),
    status: 'queued',
  };

  await savePendingJob(job);
  return job;
}

export interface GitHubPollOutcome {
  job: PendingBackgroundJob;
  payload?: ExternalServerAnalysisPayload;
}

export async function pollGitHubActionsJob(
  job: PendingBackgroundJob,
  token?: string,
  signal?: AbortSignal,
): Promise<GitHubPollOutcome> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  // 1. Check results/{jobId}.json directly first (raw+json handles >1MB files cleanly)
  const resultUrl = `https://api.github.com/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/contents/results/${encodeURIComponent(job.jobId)}.json?ref=${encodeURIComponent(job.branch)}`;
  const rawHeaders: Record<string, string> = {
    Accept: 'application/vnd.github.raw+json',
  };
  if (token) rawHeaders.Authorization = `Bearer ${token}`;
  const res = await fetch(resultUrl, { method: 'GET', cache: 'no-store', headers: rawHeaders, signal });

  if (res.ok) {
    const rawText = await res.text();
    let jsonText = '';
    try {
      const maybeWrapper = JSON.parse(rawText) as {
        type?: string;
        sha?: string;
        encoding?: string;
        content?: string;
        download_url?: string;
      };
      if (maybeWrapper && maybeWrapper.type === 'file' && maybeWrapper.sha && (maybeWrapper.encoding === 'none' || !maybeWrapper.content)) {
        if (maybeWrapper.content) {
          jsonText = decodeBase64Utf8(maybeWrapper.content);
        } else {
          const blobRes = await fetch(
            `https://api.github.com/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/git/blobs/${encodeURIComponent(maybeWrapper.sha)}`,
            { method: 'GET', cache: 'no-store', headers, signal },
          );
          if (blobRes.ok) {
            const blobJson = (await blobRes.json()) as { content?: string };
            if (blobJson.content) jsonText = decodeBase64Utf8(blobJson.content);
          } else if (maybeWrapper.download_url) {
            const dlRes = await fetch(maybeWrapper.download_url, { cache: 'no-store', signal });
            if (dlRes.ok) jsonText = await dlRes.text();
          }
        }
      } else {
        jsonText = rawText;
      }
    } catch {
      jsonText = rawText;
    }

    if (jsonText) {
      const parsedPayload = JSON.parse(jsonText) as ExternalServerAnalysisPayload;
      const completedJob: PendingBackgroundJob = {
        ...job,
        status: 'completed',
      };
      await savePendingJob(completedJob);
      return { job: completedJob, payload: parsedPayload };
    }
  }

  // 2. Otherwise inspect workflow runs status filtered by branch, following Link pagination (up to 3 pages)
  let nextRunsUrl: string | null = `https://api.github.com/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/actions/workflows/${encodeURIComponent(job.workflow)}/runs?per_page=15&branch=${encodeURIComponent(job.branch || 'main')}`;
  const allRuns: Array<{
    status: string;
    conclusion: string | null;
    created_at: string;
    html_url: string;
  }> = [];

  for (let page = 0; page < 3 && nextRunsUrl; page++) {
    const runsRes: Response = await fetch(nextRunsUrl, { method: 'GET', cache: 'no-store', headers, signal });
    if (!runsRes.ok) break;
    const runsJson = (await runsRes.json()) as {
      workflow_runs?: Array<{
        status: string;
        conclusion: string | null;
        created_at: string;
        html_url: string;
      }>;
    };
    if (Array.isArray(runsJson.workflow_runs)) {
      allRuns.push(...runsJson.workflow_runs);
    }
    const link: string = runsRes.headers.get('link') || '';
    const nextMatch: RegExpMatchArray | null = link.match(/<([^>]+)>;\s*rel="next"/);
    nextRunsUrl = nextMatch && nextMatch[1].startsWith('https://api.github.com/') ? nextMatch[1] : null;
  }

  if (allRuns.length > 0) {
    // Match closest run created near or after job.createdAt - 20s
    const candidate = allRuns.find(
      (r) => new Date(r.created_at).getTime() >= job.createdAt - 20_000,
    );
    if (candidate) {
      let status = job.status;
      let error = job.error;
      if (candidate.status === 'in_progress') status = 'in_progress';
      else if (candidate.status === 'queued') status = 'queued';
      else if (candidate.status === 'completed' && candidate.conclusion && candidate.conclusion !== 'success') {
        status = 'failed';
        error = `انتهت مهمة GitHub Actions بحالة: ${candidate.conclusion}`;
      }

      const updated: PendingBackgroundJob = {
        ...job,
        status,
        runUrl: candidate.html_url,
        error,
      };
      await savePendingJob(updated);
      return { job: updated };
    }
  }

  return { job };
}

export async function hydrateCompletedGitHubJob(
  job: PendingBackgroundJob,
  payload: ExternalServerAnalysisPayload,
  _buildGameResultFn?: (
    pgn: string,
    evals: ReturnType<typeof parseExternalServerPositions>,
    depth: number,
    routeUsed: 'github',
    elapsedMs: number,
  ) => GameAnalysisResult | null,
): Promise<GameAnalysisResult> {
  const parsed = parsePgnGame(job.pgn);
  const fens = [parsed.initialFen, ...parsed.steps.map((s) => s.fenAfter)];
  const rawRecord = payload as Record<string, unknown>;
  const hasServerV4Report =
    (rawRecord.schemaVersion === '4.2' ||
      rawRecord.schemaVersion === '4.1' ||
      rawRecord.schemaVersion === '4.0') &&
    typeof rawRecord.report === 'object' &&
    rawRecord.report !== null;

  const evals = parseExternalServerPositions(fens, payload, 'github-actions');
  if (!evals && !hasServerV4Report) {
    throw new Error('صيغة ملف النتائج المستلم من GitHub Actions غير مكتملة.');
  }

  if (evals) {
    for (const ev of evals) {
      if (ev.score.cp !== null || ev.score.mate !== null) {
        void saveCachedPositionEval(ev);
      }
    }
  }

  const report = runComprehensiveReview({
    game: parsed,
    rawServerPayload: rawRecord,
    defaultProvider: 'github-actions',
    defaultUrl: `https://github.com/${job.owner}/${job.repo}/actions`,
    targetDepth: job.depth || 17,
    multiPVRequested: hasServerV4Report ? 4 : 3,
    jobId: job.jobId,
    durationMs: Date.now() - job.createdAt,
    presetId: loadClassificationPreset(),
    accuracyPreferences: loadAccuracyPreferences(),
  });

  return adaptReportToLegacyGameResult(report, 'github');
}
