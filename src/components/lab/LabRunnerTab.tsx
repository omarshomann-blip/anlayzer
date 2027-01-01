import React, { useState } from 'react';
import { Download, Loader2, Play, RefreshCw, Square, XCircle } from 'lucide-react';
import {
  cancelWorkflowRun,
  dispatchLabMode,
  ensureRequiredFilesBeforeModeDispatch,
  fetchDigestFromRunArtifact,
  fetchLatestRuns,
  setEmergencyStopAutoLoop,
  type LabGitHubSettings,
} from './githubSyncService';
import { LAB_SUITE_MODES } from './labConfig';
import type { LabDigest, LabSuiteMode, LabWorkflowRun } from './labTypes';

interface LabRunnerTabProps {
  settings: LabGitHubSettings;
  branch: string;
  runs: LabWorkflowRun[];
  onRunsUpdated: (runs: LabWorkflowRun[]) => void;
  onDigestLoaded: (digest: LabDigest) => void;
}

export const LabRunnerTab: React.FC<LabRunnerTabProps> = ({
  settings,
  branch,
  runs,
  onRunsUpdated,
  onDigestLoaded,
}) => {
  const [busyMode, setBusyMode] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [runsLoading, setRunsLoading] = useState(false);
  const [cancelBusyId, setCancelBusyId] = useState<number | null>(null);
  const [emergencyBusy, setEmergencyBusy] = useState(false);
  const [runIdInput, setRunIdInput] = useState('');
  const [artifactFilter, setArtifactFilter] = useState('');
  const [pullBusy, setPullBusy] = useState(false);

  const refreshRuns = async () => {
    setRunsLoading(true);
    const res = await fetchLatestRuns(settings, branch);
    setRunsLoading(false);
    if (res.ok) {
      onRunsUpdated(res.runs);
    } else if (res.errorAr) {
      setFeedback({ ok: false, text: res.errorAr });
    }
  };

  const handleDispatch = async (mode: LabSuiteMode) => {
    setBusyMode(mode);
    setFeedback({ ok: true, text: 'جاري التحقق من وجود السكربتات المطلوبة على الفرع…' });
    const preCheck = await ensureRequiredFilesBeforeModeDispatch({
      settings,
      branch,
      suiteMode: mode,
    });
    if (!preCheck.ok) {
      setBusyMode(null);
      setFeedback({ ok: false, text: preCheck.messageAr });
      return;
    }
    const res = await dispatchLabMode(settings, branch, mode);
    setBusyMode(null);
    const prefix = preCheck.uploadedPaths.length > 0 ? `${preCheck.messageAr} ` : '';
    setFeedback({ ok: res.ok, text: `${prefix}${res.messageAr}` });
    if (res.ok) {
      setTimeout(() => void refreshRuns(), 2000);
    }
  };

  const handleEmergencyStop = async () => {
    setEmergencyBusy(true);
    setFeedback(null);
    const res = await setEmergencyStopAutoLoop(settings, false);
    setEmergencyBusy(false);
    setFeedback({ ok: res.ok, text: `إيقاف طوارئ: ${res.messageAr}` });
  };

  const handleCancel = async (runId: number) => {
    setCancelBusyId(runId);
    const res = await cancelWorkflowRun(settings, runId);
    setCancelBusyId(null);
    setFeedback({ ok: res.ok, text: res.messageAr });
    void refreshRuns();
  };

  const handlePullArtifact = async () => {
    setPullBusy(true);
    setFeedback(null);
    const res = await fetchDigestFromRunArtifact(settings, runIdInput, artifactFilter);
    setPullBusy(false);
    if (res.ok && res.digest) {
      onDigestLoaded(res.digest);
      setFeedback({ ok: true, text: 'تم جلب وفحص digest.json بنجاح. افتح تبويب النتائج للاطلاع.' });
    } else {
      setFeedback({ ok: false, text: res.errorAr || 'تعذر سحب digest.json.' });
    }
  };

  const activeRun = runs.find((r) => r.status === 'in_progress' || r.status === 'queued') || null;

  return (
    <div className="space-y-4">
      {/* Emergency Stop */}
      <button
        type="button"
        onClick={() => void handleEmergencyStop()}
        disabled={emergencyBusy}
        className="w-full min-h-[48px] bg-rose-700 text-white font-bold text-sm rounded-[2px] inline-flex items-center justify-center gap-2 active:bg-rose-800 disabled:opacity-50"
      >
        <Square className="w-4 h-4" />
        <span>{emergencyBusy ? 'جارٍ إيقاف التشغيل التلقائي…' : 'إيقاف طوارئ فوري (AUTO_LOOP_ENABLED = false)'}</span>
      </button>

      {feedback && (
        <div
          className={`border p-3 text-xs font-semibold rounded-[2px] ${
            feedback.ok
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : 'border-rose-300 bg-rose-50 text-rose-900'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Unified Touch Launch Buttons (internal 8/32/83 splits hidden) */}
      <div className="space-y-2">
        <div className="text-sm font-bold text-[#0F172A]">أوضاع التشغيل المعتمدة</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {LAB_SUITE_MODES.filter((m) => !['core8', 'anchor83', 'all_ready', 'holdout_verify'].includes(m.id)).map((m) => (
            <button
              key={m.id}
              type="button"
              disabled={busyMode !== null}
              onClick={() => void handleDispatch(m.id)}
              className={`min-h-[52px] p-3 border text-right rounded-[2px] flex items-center justify-between gap-2 disabled:opacity-50 ${
                m.id === 'continuous_batch' || m.id === 'test_telegram'
                  ? 'border-[#059669] bg-emerald-50/40 active:bg-emerald-100'
                  : 'border-slate-200 bg-white active:bg-slate-50'
              }`}
            >
              <div className="min-w-0">
                <div className="text-sm font-bold text-[#0F172A]">{m.labelAr}</div>
                <div className="text-xs text-slate-600 mt-0.5">{m.descAr}</div>
              </div>
              {busyMode === m.id ? (
                <Loader2 className="w-4 h-4 text-[#059669] animate-spin shrink-0" />
              ) : (
                <Play className="w-4 h-4 text-[#059669] shrink-0" />
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Live Runs Tracker */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-sm font-bold text-[#0F172A]">متابعة التشغيلات الأخيرة</div>
          <button
            type="button"
            onClick={() => void refreshRuns()}
            disabled={runsLoading}
            className="min-h-[40px] px-2.5 border border-slate-300 text-xs font-bold text-[#0F172A] rounded-[2px] inline-flex items-center gap-1"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${runsLoading ? 'animate-spin' : ''}`} />
            <span>تحديث</span>
          </button>
        </div>

        {activeRun && (
          <button
            type="button"
            onClick={() => void handleCancel(activeRun.id)}
            disabled={cancelBusyId === activeRun.id}
            className="w-full min-h-[44px] border border-rose-600 text-rose-700 font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-2"
          >
            <XCircle className="w-4 h-4" />
            <span>إلغاء التشغيل الحالي (#{activeRun.id})</span>
          </button>
        )}

        <div className="space-y-1.5">
          {runs.length === 0 ? (
            <div className="text-xs text-slate-500">لا توجد تشغيلات محملة بعد.</div>
          ) : (
            runs.slice(0, 5).map((r) => (
              <div key={r.id} className="border-t border-slate-100 pt-2 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-mono text-[#0F172A]">#{r.id} · {r.head_branch || branch}</div>
                  <div className="text-slate-600">{r.status}{r.conclusion ? ` / ${r.conclusion}` : ''}</div>
                </div>
                {r.status === 'in_progress' || r.status === 'queued' ? (
                  <button
                    type="button"
                    onClick={() => void handleCancel(r.id)}
                    className="min-h-[36px] px-2 border border-rose-300 text-rose-700 font-bold rounded-[2px]"
                  >
                    إلغاء
                  </button>
                ) : (
                  r.html_url && (
                    <a
                      href={r.html_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[#059669] font-bold underline"
                    >
                      عرض
                    </a>
                  )
                )}
              </div>
            ))
          )}
        </div>
      </div>

      {/* Safe Artifact / Run ID Puller */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
        <div className="text-sm font-bold text-[#0F172A]">سحب digest.json من Run ID</div>
        <div className="text-xs text-slate-600">يفحص حجم الأرشيف وسلامة JSON قبل القراءة لحماية الهاتف.</div>
        <input
          type="text"
          dir="ltr"
          value={runIdInput}
          onChange={(e) => setRunIdInput(e.target.value)}
          placeholder="Run ID (أرقام فقط)"
          className="w-full min-h-[44px] px-3 border border-slate-300 rounded-[2px] text-sm font-mono text-[#0F172A]"
        />
        <input
          type="text"
          dir="ltr"
          value={artifactFilter}
          onChange={(e) => setArtifactFilter(e.target.value)}
          placeholder="اسم Artifact (اختياري)"
          className="w-full min-h-[44px] px-3 border border-slate-300 rounded-[2px] text-sm font-mono text-[#0F172A]"
        />
        <button
          type="button"
          onClick={() => void handlePullArtifact()}
          disabled={pullBusy || !runIdInput.trim()}
          className="w-full min-h-[44px] bg-[#059669] text-white font-bold text-sm rounded-[2px] inline-flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {pullBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
          <span>سحب وفحص digest.json</span>
        </button>
      </div>
    </div>
  );
};
