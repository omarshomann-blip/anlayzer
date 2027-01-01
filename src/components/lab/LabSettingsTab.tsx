import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  DownloadCloud,
  History,
  Loader2,
  RotateCcw,
  Search,
  Send,
  Shield,
  Square,
  UploadCloud,
} from 'lucide-react';
import {
  cancelLiveGitHubSync,
  checkTokenScopes,
  copyTextSafely,
  dispatchLabMode,
  ensureRequiredFilesBeforeModeDispatch,
  executeLiveGitHubPull,
  executeLiveGitHubPush,
  fetchServerSyncStatus,
  isLabConfigured,
  listSyncCheckpoints,
  planLiveGitHubSync,
  rollbackSyncCheckpoint,
  type ConflictResolutionChoice,
  type LabAllFilesSyncResult,
  type LabGitHubSettings,
  type LiveSyncCheckpointSummary,
  type LiveSyncExecutionResult,
  type LiveSyncPlan,
  type LiveSyncStatus,
} from './githubSyncService';
import { LAB_GITHUB_SECRETS_CHECKLIST, LAB_SCHEMA_VERSION, LAB_SCRIPT_REV } from './labConfig';
import type { LabTokenScopeReport } from './labTypes';

interface LabSettingsTabProps {
  settings: LabGitHubSettings;
  branch: string;
  onBranchChange: (next: string) => void;
  protectedPathsText: string;
  lastSyncResult?: LabAllFilesSyncResult | null;
  onSyncComplete?: (result: LabAllFilesSyncResult) => void;
}

const STATUS_BADGE_MAP: Record<
  LiveSyncExecutionResult['status'],
  { label: string; boxCls: string; textCls: string }
> = {
  synced_verified: {
    label: 'متزامن ومحقّق بالكامل',
    boxCls: 'border-emerald-300 bg-emerald-50/60',
    textCls: 'text-[#059669]',
  },
  partial: {
    label: 'مزامنة جزئية (تحتاج مراجعة)',
    boxCls: 'border-amber-400 bg-amber-50',
    textCls: 'text-amber-900',
  },
  conflict: {
    label: 'تعارض — تم الإيقاف لحماية التعديلات',
    boxCls: 'border-amber-500 bg-amber-50',
    textCls: 'text-amber-950',
  },
  blocked_secret: {
    label: 'محظور أمنياً (نمط سر محتمل)',
    boxCls: 'border-rose-400 bg-rose-50',
    textCls: 'text-rose-900',
  },
  cancelled: {
    label: 'ملغى بواسطة المستخدم',
    boxCls: 'border-slate-300 bg-slate-50',
    textCls: 'text-slate-700',
  },
  failed: {
    label: 'فشل — لم يُعدّل الفرع البعيد',
    boxCls: 'border-rose-400 bg-rose-50',
    textCls: 'text-rose-900',
  },
};

export const LabSettingsTab: React.FC<LabSettingsTabProps> = ({
  settings,
  branch,
  onBranchChange,
  protectedPathsText,
  onSyncComplete,
}) => {
  const [scopeBusy, setScopeBusy] = useState(false);
  const [scopeReport, setScopeReport] = useState<LabTokenScopeReport | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgFeedback, setTgFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [syncBusy, setSyncBusy] = useState(false);
  const [activePhase, setActivePhase] = useState<string>('');
  const [repoStatus, setRepoStatus] = useState<LiveSyncStatus | null>(null);
  const [plan, setPlan] = useState<LiveSyncPlan | null>(null);
  const [planSavedAtMs, setPlanSavedAtMs] = useState<number | null>(null);
  const [execResult, setExecResult] = useState<LiveSyncExecutionResult | null>(null);
  const [commitMessage, setCommitMessage] = useState<string>('');
  const [baseBranchForNew, setBaseBranchForNew] = useState<string>('main');
  const [allowMainConfirm, setAllowMainConfirm] = useState(false);
  const [confirmConflicts, setConfirmConflicts] = useState(false);
  const [conflictChoices, setConflictChoices] = useState<Record<string, ConflictResolutionChoice>>({});
  const [showAllEntries, setShowAllEntries] = useState(false);

  const [checkpoints, setCheckpoints] = useState<LiveSyncCheckpointSummary[]>([]);
  const [selectedCheckpoint, setSelectedCheckpoint] = useState<string>('');
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [fallbackProtectedPaths, setFallbackProtectedPaths] = useState<string>('');

  const cleanBranch = branch.trim() || 'main';
  const isMainBranch = cleanBranch === 'main' || cleanBranch === 'master';
  const hasCoords = Boolean(settings.githubOwner.trim() && settings.githubRepo.trim());
  const canAuthenticate = isLabConfigured(settings) || Boolean(repoStatus?.serverTokenConfigured);
  const planCacheKey = hasCoords
    ? `chesslab_last_sync_plan_v1::${settings.githubOwner.trim()}/${settings.githubRepo.trim()}@${cleanBranch}`
    : null;

  useEffect(() => {
    if (!planCacheKey) return;
    try {
      const raw = window.localStorage.getItem(planCacheKey);
      if (!raw) {
        setPlan(null);
        setPlanSavedAtMs(null);
        return;
      }
      const parsed = JSON.parse(raw) as {
        savedAtMs?: number;
        plan?: LiveSyncPlan;
        repoStatus?: LiveSyncStatus;
      };
      if (parsed?.plan && typeof parsed.plan === 'object' && Array.isArray(parsed.plan.entries)) {
        setPlan(parsed.plan);
        setPlanSavedAtMs(typeof parsed.savedAtMs === 'number' ? parsed.savedAtMs : null);
        if (parsed.repoStatus && typeof parsed.repoStatus === 'object') {
          setRepoStatus(parsed.repoStatus);
        }
        const nextChoices: Record<string, ConflictResolutionChoice> = {};
        for (const e of parsed.plan.entries) {
          if (e.kind === 'conflict') nextChoices[e.path] = 'skip';
        }
        setConflictChoices(nextChoices);
      }
    } catch {
      // Ignore corrupt local cache silently without crashing UI
    }
  }, [planCacheKey]);

  const refreshCheckpoints = useCallback(async () => {
    const res = await listSyncCheckpoints();
    if (res.ok) {
      setCheckpoints(res.checkpoints);
      if (!selectedCheckpoint && res.checkpoints.length > 0) {
        setSelectedCheckpoint(res.checkpoints[0].checkpointId);
      }
    }
  }, [selectedCheckpoint]);

  useEffect(() => {
    void refreshCheckpoints();
  }, [refreshCheckpoints]);

  useEffect(() => {
    if (protectedPathsText || fallbackProtectedPaths) return;
    let active = true;
    void import('./workflowTemplates').then((m) => {
      if (active) setFallbackProtectedPaths(m.PROTECTED_PATHS_V6);
    });
    return () => {
      active = false;
    };
  }, [protectedPathsText, fallbackProtectedPaths]);

  const emitLegacyCompletion = (res: LiveSyncExecutionResult) => {
    const fileResults = Array.isArray(res.fileResults) ? res.fileResults : [];
    const failedFiles = Array.isArray(res.failedFiles) ? res.failedFiles : [];
    const uploaded = fileResults.filter((f) => f.action === 'uploaded' && f.verified).length;
    onSyncComplete?.({
      ok: res.ok && res.status === 'synced_verified',
      status: res.status,
      branch: res.branch,
      skippedSessionCache: false,
      createdCount: uploaded,
      updatedCount: 0,
      unchangedCount: Math.max(0, (res.filesVerified ?? 0) - uploaded),
      skippedProtectedCount: Array.isArray(res.protectedDriftFiles) ? res.protectedDriftFiles.length : 0,
      skippedModifiedScripts: Array.isArray(res.skippedFiles) ? res.skippedFiles : [],
      unverifiedFiles: Array.isArray(res.unverifiedFiles) ? res.unverifiedFiles : [],
      conflictedFiles: Array.isArray(res.conflictedFiles) ? res.conflictedFiles : [],
      newCommitSha: res.newCommitSha ?? null,
      checkpointId: res.checkpointId ?? null,
      failedFiles: failedFiles.map((f) => ({
        path: f.path,
        status: f.status,
        reasonAr: f.reason,
        content: '',
        isWorkflow: f.path.startsWith('.github/workflows/'),
      })),
      bundleHash: `rev-${LAB_SCRIPT_REV}`,
      timestampMs: Date.now(),
      summaryAr: res.summaryAr,
    });
  };

  const handlePlan = async () => {
    setSyncBusy(true);
    setActivePhase('جاري فحص حالة المستودع وحساب الفروقات الثلاثية من الملفات الحية…');
    try {
      const [statusRes, planRes] = await Promise.all([
        fetchServerSyncStatus(settings, cleanBranch),
        planLiveGitHubSync(settings, cleanBranch, baseBranchForNew.trim() || undefined),
      ]);
      setRepoStatus(statusRes);
      setPlan(planRes);
      const nowMs = Date.now();
      setPlanSavedAtMs(nowMs);
      setConfirmConflicts(false);
      if (planRes.ok) {
        const nextChoices: Record<string, ConflictResolutionChoice> = {};
        for (const e of Array.isArray(planRes.entries) ? planRes.entries : []) {
          if (e.kind === 'conflict') nextChoices[e.path] = 'skip';
        }
        setConflictChoices(nextChoices);
      }
      if (planCacheKey) {
        try {
          window.localStorage.setItem(
            planCacheKey,
            JSON.stringify({ savedAtMs: nowMs, plan: planRes, repoStatus: statusRes }),
          );
        } catch {
          // Ignore storage quota errors gracefully
        }
      }
    } finally {
      setSyncBusy(false);
      setActivePhase('');
    }
  };

  const handleAtomicPush = async () => {
    setSyncBusy(true);
    setActivePhase('جاري إنشاء نقطة استرجاع ورفع الملفات المعدّلة في Commit ذري واحد…');
    try {
      const res = await executeLiveGitHubPush({
        settings,
        branch: cleanBranch,
        commitMessage: commitMessage.trim() || undefined,
        createBranchFrom: plan && !plan.branchExists && baseBranchForNew.trim()
          ? baseBranchForNew.trim()
          : undefined,
        allowMainDirectPush: isMainBranch ? allowMainConfirm : false,
        confirmConflicts,
        conflictResolutions: conflictChoices,
      });
      setExecResult(res);
      emitLegacyCompletion(res);
      await refreshCheckpoints();
    } finally {
      setSyncBusy(false);
      setActivePhase('');
    }
  };

  const handleSafePull = async () => {
    setSyncBusy(true);
    setActivePhase('جاري إنشاء نسخة احتياطية وسحب الملفات عبر Git Blobs API مع تحقق SHA-1…');
    try {
      const res = await executeLiveGitHubPull({
        settings,
        branch: cleanBranch,
        confirmConflicts,
        conflictResolutions: conflictChoices,
      });
      setExecResult(res);
      emitLegacyCompletion(res);
      await refreshCheckpoints();
    } finally {
      setSyncBusy(false);
      setActivePhase('');
    }
  };

  const handleCancel = async () => {
    await cancelLiveGitHubSync();
    setActivePhase('تم إرسال طلب الإلغاء…');
  };

  const handleRollback = async () => {
    if (!selectedCheckpoint || !confirmRollback) return;
    setSyncBusy(true);
    setActivePhase(`جاري استرجاع نقطة الحفظ ${selectedCheckpoint}…`);
    try {
      const res = await rollbackSyncCheckpoint(selectedCheckpoint);
      setExecResult(res);
      setConfirmRollback(false);
    } finally {
      setSyncBusy(false);
      setActivePhase('');
    }
  };

  const handleCheckScopes = async () => {
    setScopeBusy(true);
    try {
      const res = await checkTokenScopes(settings, cleanBranch);
      setScopeReport(res);
    } finally {
      setScopeBusy(false);
    }
  };

  const handleTestTelegram = async () => {
    setTgBusy(true);
    setTgFeedback(null);
    try {
      const pre = await ensureRequiredFilesBeforeModeDispatch({
        settings,
        branch: cleanBranch,
        suiteMode: 'test_telegram',
      });
      if (!pre.ok) {
        setTgFeedback({ ok: false, text: pre.messageAr });
        return;
      }
      const res = await dispatchLabMode(settings, cleanBranch, 'test_telegram');
      setTgFeedback({
        ok: res.ok,
        text: pre.uploadedPaths.length > 0 ? `${pre.messageAr} ${res.messageAr}` : res.messageAr,
      });
    } finally {
      setTgBusy(false);
    }
  };

  const handleCopyWorkflowKey = async (key: 'loop' | 'deploy' | 'bench') => {
    const wf = await import('./workflowTemplates');
    const content =
      key === 'loop'
        ? wf.CHESSLAB_LOOP_YML_V6
        : key === 'deploy'
          ? wf.DEPLOY_WORKER_YML_V6
          : wf.BENCHMARK_SUITE_YML_V6;
    const ok = await copyTextSafely(content);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2200);
    }
  };

  const planEntries = Array.isArray(plan?.entries) ? plan.entries : [];
  const conflictEntries = planEntries.filter((e) => e.kind === 'conflict');
  const changedEntries = planEntries.filter((e) => e.kind !== 'unchanged');
  const displayEntries = showAllEntries ? changedEntries : changedEntries.slice(0, 25);
  const pushBlockedForMain = isMainBranch && !allowMainConfirm;
  const pushDisabled = syncBusy || !hasCoords || !canAuthenticate || pushBlockedForMain;
  const pullDisabled = syncBusy || !hasCoords || !canAuthenticate;
  const badge = execResult ? STATUS_BADGE_MAP[execResult.status] : null;

  return (
    <div className="space-y-4">
      {/* Live Atomic Git Data API Sync Center */}
      <div className="border border-[#059669] bg-white p-3 rounded-[2px] space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-bold text-[#0F172A]">
            مركز المزامنة الذرية الحية (Git Data API)
          </div>
          <span className="text-[11px] font-mono text-slate-500">v9 · live disk</span>
        </div>
        <div className="text-xs text-slate-600 leading-relaxed">
          تتم المزامنة مباشرة من ملفات المشروع الحالية على القرص (دون الاعتماد على لقطات قديمة)، عبر رفع ذري واحد (<span dir="ltr" className="font-mono">blobs → tree → commit → ref</span>) مع فحص ثلاثي للتعارضات وتحقق <span dir="ltr" className="font-mono">SHA-1</span> بعد الرفع.
        </div>

        {/* Branch & PR base controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          <label className="block">
            <span className="block font-bold text-[#0F172A] mb-1">الفرع المستهدف (يُفضّل فرع PR)</span>
            <input
              type="text"
              dir="ltr"
              value={branch}
              onChange={(e) => {
                onBranchChange(e.target.value);
                setAllowMainConfirm(false);
              }}
              className="w-full min-h-[42px] px-2.5 border border-slate-300 rounded-[2px] font-mono text-[#0F172A]"
            />
          </label>
          <label className="block">
            <span className="block font-bold text-[#0F172A] mb-1">فرع الأساس (عند إنشاء فرع جديد)</span>
            <input
              type="text"
              dir="ltr"
              value={baseBranchForNew}
              onChange={(e) => setBaseBranchForNew(e.target.value)}
              className="w-full min-h-[42px] px-2.5 border border-slate-300 rounded-[2px] font-mono text-[#0F172A]"
            />
          </label>
        </div>

        <label className="block text-xs">
          <span className="block font-bold text-[#0F172A] mb-1">رسالة الـ Commit (اختياري)</span>
          <input
            type="text"
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            placeholder="chore(sync): update ChessLab files"
            className="w-full min-h-[40px] px-2.5 border border-slate-300 rounded-[2px] text-[#0F172A]"
          />
        </label>

        {isMainBranch && (
          <label className="flex items-start gap-2 border border-amber-400 bg-amber-50 p-2 rounded-[2px] text-xs text-amber-950">
            <input
              type="checkbox"
              checked={allowMainConfirm}
              onChange={(e) => setAllowMainConfirm(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              تحذير: الفرع <span dir="ltr" className="font-mono font-bold">{cleanBranch}</span> محمي/أساسي. يُنصح بالرفع إلى فرع Pull Request معزول. فعّل هذا الخيار فقط إذا كنت تقصد الدفع المباشر صراحةً.
            </span>
          </label>
        )}

        {/* Explicit Action Buttons */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="lab-plan-sync-btn"
            onClick={() => void handlePlan()}
            disabled={syncBusy || !hasCoords || !canAuthenticate}
            className="min-h-[44px] px-3 border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
          >
            {syncBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            <span>فحص التغييرات (Plan)</span>
          </button>

          <button
            type="button"
            data-testid="lab-pull-btn"
            onClick={() => void handleSafePull()}
            disabled={pullDisabled}
            className="min-h-[44px] px-3 border border-slate-400 text-[#0F172A] font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
          >
            <DownloadCloud className="w-4 h-4" />
            <span>سحب آمن (Pull)</span>
          </button>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            data-testid="lab-sync-all-btn"
            onClick={() => void handleAtomicPush()}
            disabled={pushDisabled}
            className="flex-1 min-h-[46px] bg-[#059669] text-white font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-2 active:bg-emerald-800 disabled:opacity-50"
          >
            {syncBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />}
            <span>رفع ذري (Push)</span>
          </button>
          {syncBusy && (
            <button
              type="button"
              onClick={() => void handleCancel()}
              className="min-h-[46px] px-3 border border-rose-500 text-rose-700 font-bold text-xs rounded-[2px] inline-flex items-center gap-1"
            >
              <Square className="w-3.5 h-3.5" />
              <span>إلغاء</span>
            </button>
          )}
        </div>

        {syncBusy && activePhase && (
          <div className="text-[11px] text-slate-700 font-mono bg-slate-50 border border-slate-200 p-2 rounded-[2px]">
            {activePhase}
          </div>
        )}

        {/* Repo Status & Non-Secret Diagnostics */}
        {repoStatus && (
          <div className="text-[11px] space-y-1 border-t border-slate-100 pt-2">
            <div className="text-slate-700">
              مصدر التوكن:{' '}
              <span className="font-bold">
                {repoStatus.errorCode === 'ORIGIN_MISMATCH' || repoStatus.errorCode === 'CROSS_SITE_BLOCKED'
                  ? `تعذر الفحص (${repoStatus.errorCode} · HTTP ${repoStatus.httpStatus ?? 403})`
                  : !repoStatus.ok && repoStatus.errorCode && repoStatus.errorCode !== 'MISSING_TOKEN'
                    ? `تعذر الفحص (${repoStatus.errorCode}${repoStatus.httpStatus ? ` · HTTP ${repoStatus.httpStatus}` : ''})`
                    : repoStatus.authSource === 'server_env'
                      ? 'خادم (GITHUB_TOKEN)'
                      : repoStatus.authSource === 'request_header'
                        ? 'ترويسة مؤقتة من المتصفح (غير محفوظة على الخادم)'
                        : 'غير مضبوط'}
              </span>
              {repoStatus.tokenKind && repoStatus.tokenKind !== 'unknown'
                ? ` · النوع: ${repoStatus.tokenKind === 'fine_grained' ? 'Fine-grained PAT' : 'Classic PAT'}`
                : ''}
              {repoStatus.rateLimitRemaining !== null && repoStatus.rateLimitRemaining !== undefined
                ? ` · المتبقي من حصة GitHub: ${repoStatus.rateLimitRemaining}`
                : ''}
            </div>
            <div dir="ltr" className="font-mono text-[10px] text-slate-500">
              host=github.com · owner={repoStatus.owner || '-'} · repo={repoStatus.repo || '-'} · branch={repoStatus.branch || cleanBranch}
              {repoStatus.headSha ? ` · head=${repoStatus.headSha.slice(0, 7)}` : ''}
            </div>
            {!repoStatus.ok && repoStatus.error && (
              <div className="text-rose-800">
                • خطأ الحالة: <span dir="ltr" className="font-mono">{repoStatus.error}</span>
                {repoStatus.originHost ? ` (origin=${repoStatus.originHost})` : ''}
              </div>
            )}
            {(Array.isArray(repoStatus.warnings) ? repoStatus.warnings : []).map((w, i) => (
              <div key={i} className="text-amber-800">• {w}</div>
            ))}
          </div>
        )}

        {/* Plan Diff Summary */}
        {plan && (
          <div className="space-y-2 border-t border-slate-200 pt-2.5 text-xs">
            {!plan.ok ? (
              <div className="border border-rose-300 bg-rose-50 p-2 rounded-[2px] text-rose-900">
                فشل الفحص: {plan.error}
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
                  <span>
                    آخر فحص محفوظ:{' '}
                    {planSavedAtMs ? new Date(planSavedAtMs).toLocaleString('ar-EG') : 'الآن'}
                    {' · '}
                    اضغط <span className="font-mono">Plan</span> للتحديث الحي
                  </span>
                  {planCacheKey && (
                    <button
                      type="button"
                      onClick={() => {
                        try {
                          window.localStorage.removeItem(planCacheKey);
                        } catch {
                          // ignore
                        }
                        setPlan(null);
                        setPlanSavedAtMs(null);
                      }}
                      className="text-slate-500 hover:text-slate-800 underline shrink-0"
                    >
                      مسح
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-1 text-center text-[11px]">
                  <div className="border border-slate-200 p-1.5 rounded-[2px]">
                    <div className="text-slate-500">مكتشف محلياً</div>
                    <div className="font-bold font-mono">{plan.summary.totalDiscoveredLocal}</div>
                  </div>
                  <div className="border border-slate-200 p-1.5 rounded-[2px]">
                    <div className="text-slate-500">جديد/معدّل</div>
                    <div className="font-bold font-mono text-[#059669]">
                      {plan.summary.localAdded + plan.summary.localModified}
                    </div>
                  </div>
                  <div className="border border-slate-200 p-1.5 rounded-[2px]">
                    <div className="text-slate-500">بعيد فقط/متقدم</div>
                    <div className="font-bold font-mono text-sky-700">
                      {plan.summary.remoteAdded + plan.summary.remoteModified}
                    </div>
                    <div className="text-[9px] text-slate-500 leading-tight">
                      {plan.summary.remoteAdded} فقط · {plan.summary.remoteModified} معدّل
                    </div>
                  </div>
                  <div className="border border-slate-200 p-1.5 rounded-[2px]">
                    <div className="text-slate-500">تعارضات</div>
                    <div className={`font-bold font-mono ${plan.summary.conflicts > 0 ? 'text-rose-700' : 'text-slate-700'}`}>
                      {plan.summary.conflicts}
                    </div>
                  </div>
                </div>

                {(plan.summary.protectedDrift > 0 || plan.summary.secretBlocked > 0) && (
                  <div className="text-[11px] space-y-0.5 text-amber-900">
                    {plan.summary.protectedDrift > 0 && (
                      <div>• ملفات محمية مختلفة عن GitHub (لن يُكتب فوقها تلقائياً): {plan.summary.protectedDrift}</div>
                    )}
                    {plan.summary.secretBlocked > 0 && (
                      <div className="text-rose-800 font-bold">
                        • ملفات محظورة أمنياً لوجود أنماط أسرار: {plan.summary.secretBlocked}
                      </div>
                    )}
                  </div>
                )}

                {conflictEntries.length > 0 && (
                  <div className="border border-amber-400 bg-amber-50 p-2 rounded-[2px] space-y-2">
                    <div className="font-bold text-amber-950">
                      قرار حل التعارضات ({conflictEntries.length} ملف):
                    </div>
                    {conflictEntries.map((c) => (
                      <div key={c.path} className="flex items-center justify-between gap-2 text-[11px]">
                        <span dir="ltr" className="font-mono truncate">{c.path}</span>
                        <select
                          value={conflictChoices[c.path] || 'skip'}
                          onChange={(e) =>
                            setConflictChoices((prev) => ({
                              ...prev,
                              [c.path]: e.target.value as ConflictResolutionChoice,
                            }))
                          }
                          className="border border-amber-400 bg-white px-1.5 py-1 rounded-[2px]"
                        >
                          <option value="skip">تخطّي</option>
                          <option value="use_local">اعتماد المحلي (عند الرفع)</option>
                          <option value="use_remote">اعتماد البعيد (عند السحب)</option>
                        </select>
                      </div>
                    ))}
                    <label className="flex items-start gap-2 text-[11px] text-amber-950">
                      <input
                        type="checkbox"
                        checked={confirmConflicts}
                        onChange={(e) => setConfirmConflicts(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>أؤكد مراجعة كل تعارض أعلاه وأسمح بتطبيق الخيارات المحددة صراحةً.</span>
                    </label>
                  </div>
                )}

                {changedEntries.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-bold text-slate-700">
                      الملفات المختلفة ({changedEntries.length}):
                    </div>
                    <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-[2px] divide-y divide-slate-100">
                      {displayEntries.map((e) => (
                        <div key={e.path} className="px-2 py-1 flex items-center justify-between gap-2 text-[11px]">
                          <span dir="ltr" className="font-mono truncate">{e.path}</span>
                          <span className="font-mono shrink-0 text-slate-600">{e.kind}</span>
                        </div>
                      ))}
                    </div>
                    {changedEntries.length > 25 && (
                      <button
                        type="button"
                        onClick={() => setShowAllEntries((v) => !v)}
                        className="text-[11px] font-bold text-[#059669]"
                      >
                        {showAllEntries ? 'عرض أول 25 فقط' : `عرض الكل (${changedEntries.length})`}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Execution Result — Strictly Honest Status */}
        {execResult && badge && (
          <div className={`border p-2.5 rounded-[2px] space-y-1.5 text-xs ${badge.boxCls}`}>
            <div className={`font-bold ${badge.textCls}`}>{badge.label}</div>
            <div className="text-[#0F172A]">{execResult.summaryAr}</div>
            <div className="text-[11px] font-mono text-slate-700">
              commits={execResult.commitsCreated} · blobs={execResult.blobsUploaded} · verified={execResult.filesVerified}
              {execResult.newCommitSha ? ` · sha=${execResult.newCommitSha.slice(0, 7)}` : ''}
            </div>
            {execResult.checkpointId && (
              <div className="text-[11px] text-slate-600">
                نقطة الاسترجاع: <span dir="ltr" className="font-mono">{execResult.checkpointId}</span>
              </div>
            )}
            {Array.isArray(execResult.failedFiles) && execResult.failedFiles.length > 0 && (
              <div className="space-y-1 pt-1">
                {execResult.failedFiles.slice(0, 10).map((f) => (
                  <div key={f.path} className="text-[11px] text-rose-900">
                    <span dir="ltr" className="font-mono font-bold">{f.path}</span>: {f.reason}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Checkpoints & Safe Rollback */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2 text-xs">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 font-bold text-[#0F172A]">
            <History className="w-4 h-4 text-[#059669]" />
            <span>نقاط الاسترجاع المحلية ({checkpoints.length})</span>
          </div>
          <button
            type="button"
            onClick={() => void refreshCheckpoints()}
            className="text-[11px] font-bold text-[#059669]"
          >
            تحديث
          </button>
        </div>
        {checkpoints.length === 0 ? (
          <div className="text-slate-500">لا توجد نقاط استرجاع مسجلة بعد.</div>
        ) : (
          <>
            <select
              value={selectedCheckpoint}
              onChange={(e) => setSelectedCheckpoint(e.target.value)}
              className="w-full min-h-[40px] px-2 border border-slate-300 rounded-[2px] font-mono text-[11px]"
            >
              {checkpoints.map((c) => (
                <option key={c.checkpointId} value={c.checkpointId}>
                  {c.checkpointId} ({c.operation} · {c.fileCount} ملف)
                </option>
              ))}
            </select>
            <label className="flex items-start gap-2 text-[11px] text-slate-700">
              <input
                type="checkbox"
                checked={confirmRollback}
                onChange={(e) => setConfirmRollback(e.target.checked)}
                className="mt-0.5"
              />
              <span>أؤكد استرجاع الملفات غير المحمية من هذه النقطة (تُستثنى الملفات المحمية دائماً).</span>
            </label>
            <button
              type="button"
              onClick={() => void handleRollback()}
              disabled={syncBusy || !selectedCheckpoint || !confirmRollback}
              className="w-full min-h-[42px] border border-slate-400 text-[#0F172A] font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>استرجاع النقطة المحددة</span>
            </button>
          </>
        )}
      </div>

      {/* GitHub Connection summary */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-1.5 text-xs">
        <div className="text-sm font-bold text-[#0F172A]">إعدادات الربط مع GitHub</div>
        <div>المالك: <span dir="ltr" className="font-mono">{settings.githubOwner || 'غير مضبوط'}</span></div>
        <div>المستودع: <span dir="ltr" className="font-mono">{settings.githubRepo || 'غير مضبوط'}</span></div>
        <div>التوكن: <span className="font-bold text-[#059669]">{settings.githubToken ? 'مضبوط (لا يُسجّل في الخادم)' : 'غير مضبوط محلياً'}</span></div>
      </div>

      {/* Token Scope Checker */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
        <button
          type="button"
          onClick={() => void handleCheckScopes()}
          disabled={scopeBusy}
          className="w-full min-h-[44px] border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {scopeBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Shield className="w-4 h-4" />}
          <span>فحص صلاحيات التوكن (repo + workflow)</span>
        </button>

        {scopeReport && (
          <div
            className={`border p-2.5 text-xs rounded-[2px] flex items-start gap-2 ${
              scopeReport.ok
                ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                : 'border-amber-400 bg-amber-50 text-amber-950'
            }`}
          >
            {scopeReport.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#059669]" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
            )}
            <span>{scopeReport.messageAr}</span>
          </div>
        )}

        <div className="space-y-1.5 pt-1">
          <div className="text-xs font-bold text-[#0F172A]">نسخ يدوي لملفات .github/workflows</div>
          {([
            { key: 'loop', label: `نسخ chesslab-loop.yml (v${LAB_SCHEMA_VERSION})` },
            { key: 'deploy', label: 'نسخ deploy-worker.yml' },
            { key: 'bench', label: 'نسخ benchmark-suite.yml' },
          ] as const).map((wf) => (
            <button
              key={wf.key}
              type="button"
              onClick={() => void handleCopyWorkflowKey(wf.key)}
              className="w-full min-h-[42px] px-3 border border-slate-300 text-xs font-bold text-[#0F172A] rounded-[2px] flex items-center justify-between"
            >
              <span>{copiedKey === wf.key ? 'تم النسخ ✓' : wf.label}</span>
              <Copy className="w-3.5 h-3.5 text-[#059669]" />
            </button>
          ))}
        </div>
      </div>

      {/* Instant Telegram Test */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
        <button
          type="button"
          onClick={() => void handleTestTelegram()}
          disabled={tgBusy}
          className="w-full min-h-[44px] border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {tgBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          <span>اختبار تليجرام فوري (test_telegram)</span>
        </button>
        {tgFeedback && (
          <div className={`text-xs font-semibold ${tgFeedback.ok ? 'text-[#059669]' : 'text-rose-700'}`}>
            {tgFeedback.text}
          </div>
        )}
      </div>

      {/* GitHub Secrets & Variables Checklist */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
        <div className="text-sm font-bold text-[#0F172A]">قائمة تحقق أسرار ومتغيرات GitHub</div>
        <div className="space-y-1.5 text-xs">
          {LAB_GITHUB_SECRETS_CHECKLIST.map((item) => (
            <div key={item.key} className="border-b border-slate-100 pb-1.5">
              <div className="flex items-center justify-between">
                <span dir="ltr" className="font-mono font-bold text-[#0F172A]">{item.key}</span>
                <span className="text-slate-500">{item.kind} · {item.required ? 'مطلوب' : 'اختياري'}</span>
              </div>
              <div className="text-slate-600 mt-0.5">{item.note}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Read-only PROTECTED_PATHS.txt viewer */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-1.5">
        <div className="text-sm font-bold text-[#0F172A]">عارض PROTECTED_PATHS.txt (للقراءة فقط)</div>
        <pre dir="ltr" className="text-[11px] font-mono bg-slate-50 border border-slate-200 p-2 rounded-[2px] overflow-x-auto text-[#0F172A]">
          {(protectedPathsText || fallbackProtectedPaths || 'جاري التحميل…').trim()}
        </pre>
      </div>
    </div>
  );
};
