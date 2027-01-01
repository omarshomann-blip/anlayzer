import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  ExternalLink,
  Loader2,
  X,
  XCircle,
} from 'lucide-react';
import {
  formatElapsedDurationAr,
  isJobActiveStatus,
  removeActiveJob,
  type ActiveGitHubJob,
} from '../review/activeJobsStore';

interface ActiveJobsBannerProps {
  jobs: ActiveGitHubJob[];
  cancellingJobId: string | null;
  onCancelJob: (job: ActiveGitHubJob) => Promise<void>;
  onRemoveJob: (jobId: string) => void;
  onOpenBenchmarkLab?: () => void;
}

export const ActiveJobsBanner: React.FC<ActiveJobsBannerProps> = ({
  jobs,
  cancellingJobId,
  onCancelJob,
  onRemoveJob,
  onOpenBenchmarkLab,
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);

  const visibleJobs = jobs.filter(
    (j) =>
      isJobActiveStatus(j.status) ||
      j.status === 'failed' ||
      j.status === 'cancelled',
  );

  const hasActive = visibleJobs.some((j) => isJobActiveStatus(j.status));

  useEffect(() => {
    if (!hasActive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [hasActive]);

  if (visibleJobs.length === 0) return null;

  return (
    <div
      className="bg-[#F6F7F4] dark:bg-[#121A23] border-b border-slate-200 dark:border-[#24313F] [overflow-anchor:none]"
      data-testid="active-jobs-banner"
    >
      <div className="max-w-[1440px] mx-auto px-3 sm:px-6 py-2 space-y-2">
        {visibleJobs.slice(0, 3).map((job) => {
          const active = isJobActiveStatus(job.status);
          const isCancelled = job.status === 'cancelled';
          const elapsedText = formatElapsedDurationAr(Math.max(0, nowMs - (job.startedAt || nowMs)));
          const isConfirming = confirmCancelId === job.jobId;
          const isCancelling = cancellingJobId === job.jobId;
          const hasMatrixCounts =
            typeof job.totalJobsCount === 'number' && job.totalJobsCount > 0;

          if (active) {
            return (
              <div
                key={job.jobId}
                data-testid={`active-job-item-${job.jobId}`}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/80 rounded-[3px] text-xs text-emerald-950 dark:text-emerald-100"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <Loader2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 animate-spin shrink-0 mt-0.5" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-bold leading-snug">
                      مهمة قيد التنفيذ على GitHub (الوقت المنقضي{' '}
                      <span className="font-mono-ltr" dir="ltr">
                        {elapsedText}
                      </span>
                      ) — يمكنك إغلاق التطبيق بأمان
                    </div>
                    <div className="text-[11px] text-emerald-900/80 dark:text-emerald-200/85 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-semibold truncate">{job.label}</span>
                      {job.lastStepName && (
                        <span className="truncate opacity-85">· {job.lastStepName}</span>
                      )}
                      {hasMatrixCounts && (
                        <span className="font-mono-ltr font-semibold" dir="ltr">
                          · {job.completedJobsCount ?? 0}/{job.totalJobsCount} jobs
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center flex-wrap gap-1.5 shrink-0">
                  {job.kind === 'benchmark' && onOpenBenchmarkLab && (
                    <button
                      type="button"
                      onClick={onOpenBenchmarkLab}
                      className="px-2.5 py-1 text-[11px] font-semibold bg-white dark:bg-[#18222D] hover:bg-emerald-100 dark:hover:bg-emerald-900/40 border border-emerald-300 dark:border-emerald-700 rounded-[2px] text-emerald-800 dark:text-emerald-200"
                    >
                      عرض المختبر
                    </button>
                  )}

                  {job.runUrl && (
                    <a
                      href={job.runUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-white dark:bg-[#18222D] hover:bg-emerald-100 dark:hover:bg-emerald-900/40 border border-emerald-300 dark:border-emerald-700 rounded-[2px] text-emerald-800 dark:text-emerald-200"
                    >
                      <span>GitHub</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}

                  {isConfirming ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={isCancelling}
                        data-testid={`confirm-cancel-job-${job.jobId}`}
                        onClick={() => {
                          setConfirmCancelId(null);
                          void onCancelJob(job);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white rounded-[2px]"
                      >
                        <Ban className="w-3 h-3" />
                        <span>تأكيد الإلغاء</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmCancelId(null)}
                        className="px-2 py-1 text-[11px] font-semibold border border-slate-300 dark:border-[#2C3B4B] bg-white dark:bg-[#18222D] rounded-[2px] text-slate-700 dark:text-slate-200"
                      >
                        تراجع
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isCancelling}
                      data-testid={`cancel-job-btn-${job.jobId}`}
                      onClick={() => setConfirmCancelId(job.jobId)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-white dark:bg-[#18222D] hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[2px] text-rose-700 dark:text-rose-300"
                    >
                      {isCancelling ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Ban className="w-3 h-3" />
                      )}
                      <span>إلغاء المهمة على GitHub</span>
                    </button>
                  )}
                </div>
              </div>
            );
          }

          return (
            <div
              key={job.jobId}
              data-testid={`failed-job-item-${job.jobId}`}
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-[3px] text-xs text-rose-950 dark:text-rose-100"
            >
              <div className="flex items-start gap-2 min-w-0">
                {isCancelled ? (
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                ) : (
                  <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 space-y-0.5">
                  <div className="font-bold truncate">
                    {isCancelled ? 'تم إلغاء المهمة على GitHub' : 'تعذر إكمال المهمة على GitHub'} ·{' '}
                    {job.label}
                  </div>
                  {job.errorAr && (
                    <div className="text-[11px] text-rose-800 dark:text-rose-200/90">
                      {job.errorAr}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {job.runUrl && (
                  <a
                    href={job.runUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-white dark:bg-[#18222D] border border-rose-300 dark:border-rose-800 rounded-[2px] text-rose-700 dark:text-rose-200"
                  >
                    <span>فتح السجل</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
                <button
                  type="button"
                  data-testid={`dismiss-job-btn-${job.jobId}`}
                  onClick={() => {
                    removeActiveJob(job.jobId);
                    onRemoveJob(job.jobId);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-white dark:bg-[#18222D] hover:bg-rose-100 dark:hover:bg-rose-900/40 border border-rose-300 dark:border-rose-800 rounded-[2px] text-rose-800 dark:text-rose-200"
                >
                  <X className="w-3 h-3" />
                  <span>إزالة الإشعار</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
