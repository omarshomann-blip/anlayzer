export type ActiveJobKind = 'review' | 'benchmark';
export type ActiveJobStatus =
  | 'queued'
  | 'in_progress'
  | 'pending'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ActiveGitHubJob {
  jobId: string;
  runId: number | string | null;
  workflowFile: string;
  kind: ActiveJobKind;
  singleGameId: string | null;
  label: string;
  startedAt: number;
  status: ActiveJobStatus;
  lastCheckedAt: number;
  lastStepName: string | null;
  completedJobsCount?: number;
  totalJobsCount?: number;
  commitSha: string | null;
  pgnHashOrPreview: string;
  runUrl?: string | null;
  errorAr?: string | null;
  targetBranch?: string | null;
  fetchAttempts?: number;
  updatedAt: number;
}

export const ACTIVE_JOBS_STORAGE_KEY = 'chess_active_github_jobs_v1';
const MAX_STORED_JOBS = 25;

type JobsListener = (jobs: ActiveGitHubJob[]) => void;
const listeners = new Set<JobsListener>();

function emit(jobs: ActiveGitHubJob[]): void {
  for (const fn of listeners) {
    try {
      fn(jobs);
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeActiveJobs(listener: JobsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isJobActiveStatus(status: ActiveJobStatus): boolean {
  return status === 'queued' || status === 'in_progress' || status === 'pending';
}

export function loadActiveJobs(): ActiveGitHubJob[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(ACTIVE_JOBS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ActiveGitHubJob => Boolean(item && typeof item.jobId === 'string'))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, MAX_STORED_JOBS);
  } catch {
    return [];
  }
}

export function saveActiveJobs(jobs: ActiveGitHubJob[]): ActiveGitHubJob[] {
  const dedup = new Map<string, ActiveGitHubJob>();
  for (const job of jobs) {
    if (!job || !job.jobId) continue;
    const prev = dedup.get(job.jobId);
    if (!prev || (job.updatedAt || job.lastCheckedAt || 0) >= (prev.updatedAt || prev.lastCheckedAt || 0)) {
      dedup.set(job.jobId, job);
    }
  }
  const sorted = Array.from(dedup.values())
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    .slice(0, MAX_STORED_JOBS);

  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(ACTIVE_JOBS_STORAGE_KEY, JSON.stringify(sorted));
    } catch {
      // ignore quota errors
    }
  }
  emit(sorted);
  return sorted;
}

export function upsertActiveJob(job: ActiveGitHubJob): ActiveGitHubJob[] {
  const existing = loadActiveJobs();
  const idx = existing.findIndex((j) => j.jobId === job.jobId);
  const now = Date.now();
  const nextJob: ActiveGitHubJob = {
    ...job,
    // Strict invariant: NEVER reset startedAt once recorded!
    startedAt: idx >= 0 ? Math.min(existing[idx].startedAt, job.startedAt || now) : job.startedAt || now,
    updatedAt: job.updatedAt || now,
  };
  if (idx >= 0) {
    existing[idx] = nextJob;
  } else {
    existing.unshift(nextJob);
  }
  return saveActiveJobs(existing);
}

export function patchActiveJob(
  jobId: string,
  patch: Partial<Omit<ActiveGitHubJob, 'jobId' | 'startedAt'>>,
): ActiveGitHubJob[] {
  const existing = loadActiveJobs();
  const idx = existing.findIndex((j) => j.jobId === jobId);
  if (idx < 0) return existing;
  existing[idx] = {
    ...existing[idx],
    ...patch,
    jobId,
    startedAt: existing[idx].startedAt, // preserve true elapsed timer
    updatedAt: Date.now(),
  };
  return saveActiveJobs(existing);
}

export function removeActiveJob(jobId: string): ActiveGitHubJob[] {
  const next = loadActiveJobs().filter((j) => j.jobId !== jobId);
  return saveActiveJobs(next);
}

export function mergeActiveJobs(
  localJobs: ActiveGitHubJob[],
  remoteJobs: ActiveGitHubJob[],
): ActiveGitHubJob[] {
  const map = new Map<string, ActiveGitHubJob>();
  for (const job of [...localJobs, ...remoteJobs]) {
    if (!job || !job.jobId) continue;
    const prev = map.get(job.jobId);
    if (!prev) {
      map.set(job.jobId, job);
      continue;
    }
    const jobTime = job.updatedAt || job.lastCheckedAt || job.startedAt || 0;
    const prevTime = prev.updatedAt || prev.lastCheckedAt || prev.startedAt || 0;
    const winner = jobTime >= prevTime ? job : prev;
    map.set(job.jobId, {
      ...winner,
      startedAt: Math.min(prev.startedAt || winner.startedAt, job.startedAt || winner.startedAt),
    });
  }
  return Array.from(map.values())
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    .slice(0, MAX_STORED_JOBS);
}

export function formatElapsedDurationAr(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}س ${String(remMins).padStart(2, '0')}د`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function computePgnPreview(pgn: string): string {
  const clean = pgn.replace(/\[[^\]]*\]\s*/g, '').replace(/\s+/g, ' ').trim();
  return clean.slice(0, 80);
}
