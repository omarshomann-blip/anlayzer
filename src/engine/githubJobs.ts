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
  depth = 18,
): Promise<PendingBackgroundJob> {
  if (!settings.githubOwner || !settings.githubRepo || !settings.githubToken) {
    throw new Error('بيانات GitHub Actions غير مكتملة (المالك، المستودع، أو رمز PAT).');
  }

  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const url = `https://api.github.com/repos/${encodeURIComponent(settings.githubOwner)}/${encodeURIComponent(settings.githubRepo)}/actions/workflows/${encodeURIComponent(settings.githubWorkflow)}/dispatches`;

  const res = await fetch(url, {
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

  // 1. Check results/{jobId}.json directly first
  const resultUrl = `https://api.github.com/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/contents/results/${encodeURIComponent(job.jobId)}.json?ref=${encodeURIComponent(job.branch)}`;
  const res = await fetch(resultUrl, { method: 'GET', headers, signal });

  if (res.ok) {
    const fileData = (await res.json()) as { content?: string; download_url?: string };
    let jsonText = '';
    if (fileData.content) {
      jsonText = decodeBase64Utf8(fileData.content);
    } else if (fileData.download_url) {
      const rawRes = await fetch(fileData.download_url, { signal });
      if (rawRes.ok) jsonText = await rawRes.text();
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

  // 2. Otherwise inspect workflow runs status for queued / in_progress / failure
  const runsUrl = `https://api.github.com/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/actions/workflows/${encodeURIComponent(job.workflow)}/runs?per_page=8`;
  const runsRes = await fetch(runsUrl, { method: 'GET', headers, signal });

  if (runsRes.ok) {
    const runsJson = (await runsRes.json()) as {
      workflow_runs?: Array<{
        status: string;
        conclusion: string | null;
        created_at: string;
        html_url: string;
      }>;
    };
    const runs = runsJson.workflow_runs || [];
    // Match closest run created near or after job.createdAt - 15s
    const candidate = runs.find(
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
  const evals = parseExternalServerPositions(fens, payload, 'github-actions');
  if (!evals) {
    throw new Error('صيغة ملف النتائج المستلم من GitHub Actions غير مكتملة.');
  }

  for (const ev of evals) {
    if (ev.score.cp !== null || ev.score.mate !== null) {
      void saveCachedPositionEval(ev);
    }
  }

  const report = runComprehensiveReview({
    game: parsed,
    rawServerPayload: payload as Record<string, unknown>,
    defaultProvider: 'github-actions',
    defaultUrl: `https://github.com/${job.owner}/${job.repo}/actions`,
    targetDepth: job.depth,
    multiPVRequested: 3,
    jobId: job.jobId,
    durationMs: Date.now() - job.createdAt,
    presetId: loadClassificationPreset(),
    accuracyPreferences: loadAccuracyPreferences(),
  });

  return adaptReportToLegacyGameResult(report, 'github');
}
