import React, { Suspense, lazy, useEffect, useState } from 'react';
import type { DiagnosticEntry, HybridSettings } from '../types/chess';
import { runAllConnectivityDiagnostics } from '../engine/cloudRouter';
import type { ActiveGitHubJob } from '../review/activeJobsStore';

const LazyBenchmarkLabModal = lazy(() =>
  import('./BenchmarkLabModal').then((m) => ({ default: m.BenchmarkLabModal })),
);
import {
  loadCustomFirebaseConfigJson,
  resolveFirebaseConfig,
  saveCustomFirebaseConfigJson,
  type CloudSyncStateLabel,
} from '../services/cloudSync';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  CloudOff,
  Copy,
  Download,
  FileCode2,
  FlaskConical,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';

export interface CloudAccountSummary {
  uid: string;
  displayName: string | null;
  email: string | null;
  photoURL: string | null;
}

interface SettingsModalProps {
  open: boolean;
  settings: HybridSettings;
  cloudUser?: CloudAccountSummary | null;
  cloudSyncStatus?: CloudSyncStateLabel;
  cloudSyncError?: string | null;
  cloudSyncErrorDetail?: { code: string; message: string } | null;
  cloudSyncMessage?: string | null;
  onSignInGoogle?: () => Promise<void>;
  onSignOutGoogle?: () => Promise<void>;
  onSyncCloudNow?: () => Promise<void>;
  onBenchmarkJobChange?: (job: ActiveGitHubJob) => void;
  onOpenBenchmarkLab?: () => void;
  onClose: () => void;
  onSave: (next: HybridSettings) => void;
  onDiagnosticsUpdated?: (entries: DiagnosticEntry[]) => void;
}

type CopyFileId =
  | 'config'
  | 'py'
  | 'golden-py'
  | 'benchmark-py'
  | 'yml'
  | 'golden-yml'
  | 'benchmark-yml';

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  cloudUser = null,
  cloudSyncStatus = 'signed_out',
  cloudSyncError = null,
  cloudSyncErrorDetail = null,
  cloudSyncMessage = null,
  onSignInGoogle,
  onSignOutGoogle,
  onSyncCloudNow,
  onBenchmarkJobChange,
  onOpenBenchmarkLab,
  onClose,
  onSave,
  onDiagnosticsUpdated,
}) => {
  const [form, setForm] = useState<HybridSettings>(settings);
  const [runningDiag, setRunningDiag] = useState(false);
  const [diagResults, setDiagResults] = useState<DiagnosticEntry[]>([]);
  const [copiedTarget, setCopiedTarget] = useState<CopyFileId | null>(null);
  const [benchmarkOpen, setBenchmarkOpen] = useState(false);
  const [showCustomFirebase, setShowCustomFirebase] = useState(false);
  const [customFirebaseJson, setCustomFirebaseJson] = useState('');
  const [customFirebaseFeedback, setCustomFirebaseFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [localSyncErrorDetail, setLocalSyncErrorDetail] = useState<{
    code: string;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (open) {
      setForm(settings);
      setCopiedTarget(null);
      setCustomFirebaseJson(loadCustomFirebaseConfigJson());
      setCustomFirebaseFeedback(null);
    }
  }, [open, settings]);

  if (!open) return null;

  const handleRunDiagnostics = async () => {
    setRunningDiag(true);
    try {
      const list = await runAllConnectivityDiagnostics(form);
      setDiagResults(list);
      onDiagnosticsUpdated?.(list);
    } finally {
      setRunningDiag(false);
    }
  };

  const handleCopyFile = async (target: CopyFileId) => {
    const bundle = await import('../review/backendBundle');
    const map: Record<CopyFileId, string> = {
      config: bundle.REVIEW_CONFIG_JSON,
      py: bundle.ANALYZE_PGN_PY,
      'golden-py': bundle.GOLDEN_TEST_PY,
      'benchmark-py': bundle.BENCHMARK_RUNNER_PY,
      yml: bundle.ANALYZE_CHESS_YML,
      'golden-yml': bundle.GOLDEN_TEST_YML,
      'benchmark-yml': bundle.BENCHMARK_SUITE_YML,
    };
    const ok = await copyTextSafe(map[target]);
    if (ok) {
      setCopiedTarget(target);
      window.setTimeout(() => {
        setCopiedTarget((curr) => (curr === target ? null : curr));
      }, 2500);
    }
  };

  const handleDownloadBundleFile = async (
    filename: string,
    key:
      | 'ANALYZE_PGN_PY'
      | 'REVIEW_CONFIG_JSON'
      | 'ANALYZE_CHESS_YML'
      | 'GOLDEN_TEST_PY'
      | 'BENCHMARK_RUNNER_PY'
      | 'BENCHMARK_SUITE_YML',
  ) => {
    const [bundle, sync] = await Promise.all([
      import('../review/backendBundle'),
      import('../review/githubSync'),
    ]);
    sync.downloadBackendFile(filename, bundle[key]);
  };

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave(form);
    onClose();
  };

  const copyItems: Array<{
    id: CopyFileId;
    testId: string;
    label: string;
    copiedLabel: string;
  }> = [
    {
      id: 'config',
      testId: 'copy-review-config-btn',
      label: 'نسخ review_config.json',
      copiedLabel: 'تم نسخ review_config.json!',
    },
    {
      id: 'py',
      testId: 'copy-analyze-pgn-btn',
      label: 'نسخ scripts/analyze_pgn.py',
      copiedLabel: 'تم نسخ analyze_pgn.py!',
    },
    {
      id: 'golden-py',
      testId: 'copy-golden-test-btn',
      label: 'نسخ scripts/golden_test.py',
      copiedLabel: 'تم نسخ golden_test.py!',
    },
    {
      id: 'benchmark-py',
      testId: 'copy-benchmark-runner-btn',
      label: 'نسخ scripts/benchmark_runner.py',
      copiedLabel: 'تم نسخ benchmark_runner.py!',
    },
    {
      id: 'yml',
      testId: 'copy-workflow-yml-btn',
      label: 'نسخ analyze-chess.yml',
      copiedLabel: 'تم نسخ analyze-chess.yml!',
    },
    {
      id: 'golden-yml',
      testId: 'copy-golden-workflow-btn',
      label: 'نسخ golden-test.yml',
      copiedLabel: 'تم نسخ golden-test.yml!',
    },
    {
      id: 'benchmark-yml',
      testId: 'copy-benchmark-workflow-btn',
      label: 'نسخ benchmark-suite.yml',
      copiedLabel: 'تم نسخ benchmark-suite.yml!',
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-[#253240] shrink-0">
          <h2 id="settings-modal-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
            إعدادات GitHub Actions وفحص الاتصال
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق الإعدادات"
            className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSaveSubmit} className="p-4 space-y-5 overflow-y-auto flex-1">
          {/* Google Account & Cloud Firestore Sync Section */}
          <div
            className="space-y-2.5 pb-4 border-b border-slate-200 dark:border-[#253240]"
            data-testid="settings-cloud-sync-section"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
                <Cloud className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
                <span>حساب جوجل والمزامنة السحابية (Firestore)</span>
              </div>
              <span
                data-testid="cloud-sync-status-label"
                className={`text-[11px] font-semibold px-2 py-0.5 rounded-[2px] border inline-flex items-center gap-1 ${
                  cloudSyncStatus === 'synced'
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                    : cloudSyncStatus === 'syncing'
                      ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                      : cloudSyncStatus === 'error'
                        ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                        : 'bg-[#F6F7F4] dark:bg-[#121A23] border-slate-200 dark:border-[#253240] text-slate-600 dark:text-slate-300'
                }`}
              >
                {cloudSyncStatus === 'syncing' && <Loader2 className="w-3 h-3 animate-spin" />}
                {cloudSyncStatus === 'synced' && <CheckCircle2 className="w-3 h-3" />}
                {(cloudSyncStatus === 'offline_local' || cloudSyncStatus === 'signed_out') && (
                  <CloudOff className="w-3 h-3" />
                )}
                {cloudSyncStatus === 'error' && <AlertTriangle className="w-3 h-3" />}
                <span>
                  {cloudSyncStatus === 'synced'
                    ? 'متزامن'
                    : cloudSyncStatus === 'syncing'
                      ? 'جارٍ الحفظ…'
                      : cloudSyncStatus === 'error'
                        ? 'خطأ مزامنة — محفوظ محلياً'
                        : 'غير متصل — محفوظ محلياً'}
                </span>
              </span>
            </div>

            {cloudUser ? (
              <div className="p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-emerald-200 dark:border-emerald-800/60 rounded-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  {cloudUser.photoURL ? (
                    <img
                      src={cloudUser.photoURL}
                      alt={cloudUser.displayName || 'صورة الحساب'}
                      className="w-8 h-8 rounded-full border border-emerald-300 dark:border-emerald-700 shrink-0 object-cover"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <div className="w-8 h-8 rounded-full bg-emerald-700 text-white text-xs font-bold flex items-center justify-center shrink-0">
                      {(cloudUser.displayName || cloudUser.email || 'G').slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                      {cloudUser.displayName || 'حساب جوجل'}
                    </div>
                    <div className="text-[11px] font-mono-ltr text-slate-500 dark:text-slate-400 truncate" dir="ltr">
                      {cloudUser.email}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {onSyncCloudNow && (
                    <button
                      type="button"
                      disabled={syncBusy || cloudSyncStatus === 'syncing' || authBusy}
                      data-testid="cloud-sync-now-btn"
                      onClick={() => {
                        if (syncBusy) return;
                        setSyncBusy(true);
                        setLocalSyncErrorDetail(null);
                        void (async () => {
                          try {
                            await onSyncCloudNow();
                          } catch (err) {
                            const code =
                              err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
                                ? String((err as { code: string }).code)
                                : 'unknown';
                            const message = err instanceof Error ? err.message : String(err);
                            setLocalSyncErrorDetail({ code, message });
                          } finally {
                            setSyncBusy(false);
                          }
                        })();
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px]"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${syncBusy || cloudSyncStatus === 'syncing' ? 'animate-spin' : ''}`}
                      />
                      <span>{syncBusy || cloudSyncStatus === 'syncing' ? 'جارٍ المزامنة…' : 'مزامنة الآن'}</span>
                    </button>
                  )}
                  {onSignOutGoogle && (
                    <button
                      type="button"
                      disabled={authBusy}
                      data-testid="google-signout-btn"
                      onClick={() => {
                        setAuthBusy(true);
                        void onSignOutGoogle().finally(() => setAuthBusy(false));
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold bg-white dark:bg-[#18222D] hover:bg-rose-50 dark:hover:bg-rose-950/30 border border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 rounded-[3px]"
                    >
                      <LogOut className="w-3 h-3" />
                      <span>تسجيل الخروج</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                  احفظ مبارياتك المحلّلة والألغاز وإعداداتك والمهام النشطة عبر جميع أجهزتك تلقائياً باستخدام حساب جوجل.
                </p>
                {onSignInGoogle && (
                  <button
                    type="button"
                    disabled={authBusy}
                    data-testid="google-signin-btn"
                    onClick={() => {
                      setAuthBusy(true);
                      void onSignInGoogle().finally(() => setAuthBusy(false));
                    }}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px] shrink-0 whitespace-nowrap"
                  >
                    {authBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <LogIn className="w-3.5 h-3.5" />
                    )}
                    <span>تسجيل الدخول بحساب جوجل</span>
                  </button>
                )}
              </div>
            )}

            {(cloudSyncMessage || cloudSyncError || cloudSyncErrorDetail || localSyncErrorDetail) && (
              <div
                data-testid="cloud-sync-feedback"
                className={`text-[11px] px-2.5 py-1.5 rounded-[2px] border space-y-1 ${
                  cloudSyncError || cloudSyncErrorDetail || localSyncErrorDetail
                    ? 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                    : 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                }`}
              >
                <div>{cloudSyncError || cloudSyncMessage || 'حدث خطأ أثناء المزامنة السحابية.'}</div>
                {(localSyncErrorDetail || cloudSyncErrorDetail) && (
                  <div
                    dir="ltr"
                    data-testid="cloud-sync-error-detail"
                    className="font-mono-ltr text-[10px] leading-snug bg-white/70 dark:bg-[#121A23]/80 border border-rose-200/80 dark:border-rose-900 rounded-[2px] px-2 py-1 break-words"
                  >
                    <span className="font-bold">
                      {(localSyncErrorDetail || cloudSyncErrorDetail)!.code}
                    </span>
                    {': '}
                    <span>{(localSyncErrorDetail || cloudSyncErrorDetail)!.message}</span>
                  </div>
                )}
              </div>
            )}

            <p className="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>
                خصوصية وأمان: توكن GitHub (PAT) يبقى محلياً على هذا الجهاز فقط ولا يُرسل إلى Firestore أبداً، ومباريات المختبر المرجعي معزولة عن السحابة.
              </span>
            </p>

            {/* Optional collapsible custom Firebase JSON override */}
            <div className="pt-1">
              <button
                type="button"
                data-testid="toggle-custom-firebase-btn"
                onClick={() => setShowCustomFirebase((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-emerald-700 dark:hover:text-emerald-400"
              >
                {showCustomFirebase ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
                <span>
                  إعدادات Firebase مخصصة (اختياري · المصدر الحالي:{' '}
                  {resolveFirebaseConfig().source === 'env'
                    ? 'ENV'
                    : resolveFirebaseConfig().source === 'custom_local'
                      ? 'JSON مخصص'
                      : resolveFirebaseConfig().source === 'applet_provisioned'
                        ? 'مُجهّز تلقائياً'
                        : 'غير متوفر'}
                  )
                </span>
              </button>
              {showCustomFirebase && (
                <div className="mt-2 p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] space-y-2">
                  <textarea
                    rows={4}
                    dir="ltr"
                    value={customFirebaseJson}
                    onChange={(e) => setCustomFirebaseJson(e.target.value)}
                    placeholder='{"apiKey":"...","authDomain":"...","projectId":"...","appId":"..."}'
                    className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                  />
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      اتركه فارغاً لاستخدام قاعدة Firebase المُجهّزة تلقائياً.
                    </span>
                    <button
                      type="button"
                      data-testid="save-custom-firebase-btn"
                      onClick={() => {
                        const res = saveCustomFirebaseConfigJson(customFirebaseJson);
                        setCustomFirebaseFeedback({
                          ok: res.ok,
                          text: res.ok
                            ? customFirebaseJson.trim()
                              ? 'تم حفظ إعدادات Firebase المخصصة. أعد تحميل الصفحة لتطبيقها.'
                              : 'تم مسح الإعدادات المخصصة والعودة للإعدادات التلقائية.'
                            : res.errorAr || 'تعذر الحفظ.',
                        });
                      }}
                      className="px-2.5 py-1 text-[11px] font-bold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
                    >
                      حفظ إعدادات Firebase
                    </button>
                  </div>
                  {customFirebaseFeedback && (
                    <div
                      className={`text-[10px] ${
                        customFirebaseFeedback.ok
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {customFirebaseFeedback.text}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* GitHub Actions Background Section */}
          <div className="space-y-3 pb-4 border-b border-slate-200 dark:border-[#253240]">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
              <KeyRound className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
              <span>مسار الخلفية المضمون — GitHub Actions</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  المالك (Owner)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={form.githubOwner}
                  onChange={(e) => setForm({ ...form, githubOwner: e.target.value })}
                  placeholder="omarshomann-blip"
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  اسم المستودع (Repository)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={form.githubRepo}
                  onChange={(e) => setForm({ ...form, githubRepo: e.target.value })}
                  placeholder="anlayzer"
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  الفرع (Branch)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={form.githubBranch}
                  onChange={(e) => setForm({ ...form, githubBranch: e.target.value })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  ملف التدفق (Workflow File)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={form.githubWorkflow}
                  onChange={(e) => setForm({ ...form, githubWorkflow: e.target.value })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                Personal Access Token (محدود الصلاحية: Actions & Contents Read/Write)
              </label>
              <input
                type="password"
                dir="ltr"
                value={form.githubToken}
                onChange={(e) => setForm({ ...form, githubToken: e.target.value })}
                placeholder="ghp_... أو github_pat_..."
                className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
              />
              <p className="mt-1.5 text-[11px] text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                <span>تحذير: يُحفظ هذا المفتاح محلياً في متصفحك (localStorage) فقط ولا يُكتب داخل الكود مطلقاً.</span>
              </p>
            </div>

            {/* Lab Sync Info & Read-Only Emergency Copy/Download */}
            <div className="pt-2.5 mt-2 border-t border-slate-100 dark:border-[#23303E] space-y-2.5" data-testid="github-files-copy-section">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                  <FileCode2 className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                  <span>مزامنة المستودع تتم حصراً من داخل المختبر (ChessLab v8.0 · rev 800)</span>
                </div>
              </div>

              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                تم تعطيل المزامنة التلقائية القديمة خارج المختبر نهائياً لحماية ملفات{' '}
                <span className="font-mono-ltr font-semibold" dir="ltr">omarshomann-blip/anlayzer</span>{' '}
                ومنع الكتابة فوق إصدار{' '}
                <span className="font-mono-ltr font-semibold" dir="ltr">ChessLab v8.0 (rev 800)</span>.
                تتوفر أدوات التنزيل والنسخ أدناه للقراءة والطوارئ فقط:
              </p>

              {/* Isolated Benchmark Lab Launcher */}
              <div className="p-2.5 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-[3px] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="text-[11px] text-emerald-950 dark:text-emerald-100">
                  <div className="font-bold">مختبر الاختبار المرجعي من الصفر</div>
                  <div className="text-[10px] opacity-85">معزول كلياً عن السجل والذاكرة والألغاز — صفر نت</div>
                </div>
                <button
                  type="button"
                  data-testid="open-benchmark-lab-btn"
                  onClick={() => {
                    if (onOpenBenchmarkLab) {
                      onOpenBenchmarkLab();
                    } else {
                      setBenchmarkOpen(true);
                    }
                  }}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px] shrink-0"
                >
                  <FlaskConical className="w-3.5 h-3.5 shrink-0" />
                  <span>فتح خانة الاختبار المرجعي (8 مباريات + 5 وضعيات)</span>
                </button>
              </div>

              {/* Emergency direct file download buttons */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="download-analyze-pgn-btn"
                  onClick={() => void handleDownloadBundleFile('analyze_pgn.py', 'ANALYZE_PGN_PY')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                  <span className="truncate">تحميل scripts/analyze_pgn.py</span>
                </button>
                <button
                  type="button"
                  data-testid="download-review-config-btn"
                  onClick={() => void handleDownloadBundleFile('review_config.json', 'REVIEW_CONFIG_JSON')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                  <span className="truncate">تحميل review_config.json</span>
                </button>
                <button
                  type="button"
                  data-testid="download-workflow-yml-btn"
                  onClick={() => void handleDownloadBundleFile('analyze-chess.yml', 'ANALYZE_CHESS_YML')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                  <span className="truncate">تحميل analyze-chess.yml</span>
                </button>
                <button
                  type="button"
                  data-testid="download-golden-test-btn"
                  onClick={() => void handleDownloadBundleFile('golden_test.py', 'GOLDEN_TEST_PY')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                  <span className="truncate">تحميل golden_test.py</span>
                </button>
                <button
                  type="button"
                  data-testid="download-benchmark-runner-btn"
                  onClick={() => void handleDownloadBundleFile('benchmark_runner.py', 'BENCHMARK_RUNNER_PY')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                  <span className="truncate">تحميل benchmark_runner.py</span>
                </button>
                <button
                  type="button"
                  data-testid="download-benchmark-workflow-btn"
                  onClick={() => void handleDownloadBundleFile('benchmark-suite.yml', 'BENCHMARK_SUITE_YML')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                  <span className="truncate">تحميل benchmark-suite.yml</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {copyItems.map((item) => {
                  const isCopied = copiedTarget === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleCopyFile(item.id)}
                      data-testid={item.testId}
                      className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#F6F7F4] dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span className="text-emerald-700 dark:text-emerald-400">{item.copiedLabel}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>

            </div>
          </div>

          {/* Connectivity Diagnostics Section */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
                <Activity className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
                <span>تشخيص المسارات المتاحة (فحص الاتصال)</span>
              </div>
              <button
                type="button"
                disabled={runningDiag}
                onClick={handleRunDiagnostics}
                className="px-3 py-1.5 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px] whitespace-nowrap"
              >
                {runningDiag ? 'جاري الفحص...' : 'فحص الاتصال'}
              </button>
            </div>

            {diagResults.length > 0 && (
              <div className="space-y-1.5" data-testid="diagnostics-list">
                {diagResults.map((entry) => (
                  <div
                    key={entry.source}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 px-2.5 py-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[2px] text-[11px]"
                  >
                    <div className="flex items-center gap-2 font-semibold text-slate-800 dark:text-slate-100">
                      {entry.ok ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                      )}
                      <span>{entry.labelAr}</span>
                    </div>
                    <div className="flex items-center gap-3 font-mono-ltr text-slate-600 dark:text-slate-300">
                      <span>{String(entry.statusCode ?? '—')}</span>
                      <span>{entry.latencyMs !== null ? `${entry.latencyMs} ms` : '—'}</span>
                    </div>
                    {entry.lastError && (
                      <div className="text-rose-700 dark:text-rose-400 sm:text-left truncate max-w-[260px]">
                        {entry.lastError}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-2 flex items-center justify-end gap-2 border-t border-slate-200 dark:border-[#253240]">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 text-xs font-medium border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-700 dark:text-slate-200"
            >
              إلغاء
            </button>
            <button
              type="submit"
              data-testid="save-settings-btn"
              className="px-4 py-2 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
            >
              حفظ الإعدادات
            </button>
          </div>
        </form>
      </div>
      {!onOpenBenchmarkLab && benchmarkOpen && (
        <Suspense fallback={null}>
          <LazyBenchmarkLabModal
            open={benchmarkOpen}
            settings={form}
            onClose={() => setBenchmarkOpen(false)}
            onBenchmarkJobChange={onBenchmarkJobChange}
          />
        </Suspense>
      )}
    </div>
  );
};
