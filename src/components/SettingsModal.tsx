import React, { useEffect, useState } from 'react';
import type { DiagnosticEntry, HybridSettings } from '../types/chess';
import type {
  ClassificationPresetId,
  ReviewAccuracyPreferences,
} from '../review/types';
import { CLASSIFICATION_PRESETS } from '../review/classifier';
import { runAllConnectivityDiagnostics } from '../engine/cloudRouter';
import analyzePgnPyRaw from '../../scripts/analyze_pgn.py?raw';
import analyzeWorkflowYmlRaw from '../../.github/workflows/analyze-chess.yml?raw';
import leapcellMainPyRaw from '../../backend/leapcell/main.py?raw';
import leapcellDockerfileRaw from '../../backend/leapcell/Dockerfile?raw';
import leapcellRequirementsRaw from '../../backend/leapcell/requirements.txt?raw';
import {
  Activity,
  Calculator,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  KeyRound,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  X,
  XCircle,
} from 'lucide-react';

interface SettingsModalProps {
  open: boolean;
  settings: HybridSettings;
  presetId: ClassificationPresetId;
  accuracyPrefs: ReviewAccuracyPreferences;
  onClose: () => void;
  onSave: (
    next: HybridSettings,
    nextPreset: ClassificationPresetId,
    nextAccuracyPrefs: ReviewAccuracyPreferences,
  ) => void;
  onDiagnosticsUpdated?: (entries: DiagnosticEntry[]) => void;
}

type CopyFileId = 'py' | 'yml' | 'leapcell-main' | 'leapcell-docker' | 'leapcell-req';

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
  presetId,
  accuracyPrefs,
  onClose,
  onSave,
  onDiagnosticsUpdated,
}) => {
  const [form, setForm] = useState<HybridSettings>(settings);
  const [selectedPreset, setSelectedPreset] = useState<ClassificationPresetId>(presetId);
  const [selectedAccPrefs, setSelectedAccPrefs] =
    useState<ReviewAccuracyPreferences>(accuracyPrefs);
  const [testingLeapcell, setTestingLeapcell] = useState(false);
  const [leapcellTestResult, setLeapcellTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [runningDiag, setRunningDiag] = useState(false);
  const [diagResults, setDiagResults] = useState<DiagnosticEntry[]>([]);
  const [copiedTarget, setCopiedTarget] = useState<CopyFileId | null>(null);

  useEffect(() => {
    if (open) {
      setForm(settings);
      setSelectedPreset(presetId);
      setSelectedAccPrefs(accuracyPrefs);
      setLeapcellTestResult(null);
      setCopiedTarget(null);
    }
  }, [open, settings, presetId, accuracyPrefs]);

  if (!open) return null;

  const handleTestLeapcell = async () => {
    const cleanUrl = form.leapcellUrl.trim().replace(/\/+$/, '');
    if (!cleanUrl) {
      setLeapcellTestResult({ ok: false, message: 'أدخل رابط خادم Leapcell أولاً.' });
      return;
    }
    setTestingLeapcell(true);
    setLeapcellTestResult(null);
    const t0 = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch(`${cleanUrl}/health`, { method: 'GET', signal: ctrl.signal });
      const ms = Math.round(performance.now() - t0);
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as {
          threads?: number;
          engineName?: string | null;
          architecture?: string | null;
        };
        setLeapcellTestResult({
          ok: true,
          message: `متصل (${res.status}) · ${ms} ms${json.threads ? ` · ${json.threads} أنوية` : ''}${json.architecture ? ` (${json.architecture})` : ''}${json.engineName ? ` · ${json.engineName}` : ''}`,
        });
      } else {
        setLeapcellTestResult({
          ok: false,
          message: `استجابة غير صالحة (${res.status}) · ${ms} ms`,
        });
      }
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      setLeapcellTestResult({
        ok: false,
        message: `تعذر الاتصال (${ms} ms): ${err instanceof Error ? err.message : 'مهلة أو خطأ شبكة'}`,
      });
    } finally {
      clearTimeout(timer);
      setTestingLeapcell(false);
    }
  };

  const handleRunDiagnostics = async () => {
    setRunningDiag(true);
    try {
      const list = await runAllConnectivityDiagnostics({
        ...form,
        leapcellUrl: form.leapcellUrl.trim().replace(/\/+$/, ''),
      });
      setDiagResults(list);
      onDiagnosticsUpdated?.(list);
    } finally {
      setRunningDiag(false);
    }
  };

  const handleCopyFile = async (target: CopyFileId) => {
    const map: Record<CopyFileId, string> = {
      py: analyzePgnPyRaw,
      yml: analyzeWorkflowYmlRaw,
      'leapcell-main': leapcellMainPyRaw,
      'leapcell-docker': leapcellDockerfileRaw,
      'leapcell-req': leapcellRequirementsRaw,
    };
    const ok = await copyTextSafe(map[target]);
    if (ok) {
      setCopiedTarget(target);
      window.setTimeout(() => {
        setCopiedTarget((curr) => (curr === target ? null : curr));
      }, 2500);
    }
  };

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave(form, selectedPreset, selectedAccPrefs);
    onClose();
  };

  const presetOrder: ClassificationPresetId[] = ['standard', 'strict', 'lenient'];

  const copyItems: Array<{
    id: CopyFileId;
    testId: string;
    label: string;
    copiedLabel: string;
  }> = [
    {
      id: 'py',
      testId: 'copy-analyze-pgn-btn',
      label: 'نسخ scripts/analyze_pgn.py',
      copiedLabel: 'تم نسخ analyze_pgn.py!',
    },
    {
      id: 'yml',
      testId: 'copy-workflow-yml-btn',
      label: 'نسخ analyze-chess.yml',
      copiedLabel: 'تم نسخ analyze-chess.yml!',
    },
    {
      id: 'leapcell-main',
      testId: 'copy-leapcell-main-btn',
      label: 'نسخ backend/leapcell/main.py',
      copiedLabel: 'تم نسخ main.py!',
    },
    {
      id: 'leapcell-docker',
      testId: 'copy-leapcell-docker-btn',
      label: 'نسخ backend/leapcell/Dockerfile',
      copiedLabel: 'تم نسخ Dockerfile!',
    },
    {
      id: 'leapcell-req',
      testId: 'copy-leapcell-req-btn',
      label: 'نسخ requirements.txt',
      copiedLabel: 'تم نسخ requirements.txt!',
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
            إعدادات التوجيه الهجين، الدقة، وفحص الاتصال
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
          {/* Classification Sensitivity Preset */}
          <div className="space-y-2 pb-4 border-b border-slate-200 dark:border-[#253240]">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
              <SlidersHorizontal className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
              <span>حساسية تصنيف النقلات</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" data-testid="preset-selector">
              {presetOrder.map((pid) => {
                const preset = CLASSIFICATION_PRESETS[pid];
                const active = selectedPreset === pid;
                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => setSelectedPreset(pid)}
                    className={`text-right p-2.5 border rounded-[3px] transition-colors ${
                      active
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-600 text-emerald-950 dark:text-emerald-100'
                        : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 hover:border-emerald-500'
                    }`}
                  >
                    <div className="text-xs font-bold">{preset.labelAr}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-1 font-mono-ltr" dir="ltr">
                      Best ≤{preset.bestMaxWinLoss}% · Blunder ≥{preset.blunderMinWinLoss}%
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Accuracy Formula & Book Exclusion (v2.1) */}
          <div className="space-y-3 pb-4 border-b border-slate-200 dark:border-[#253240]" data-testid="accuracy-prefs-section">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
              <Calculator className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
              <span>معادلة حساب الدقة ونقلات الكتاب (إصدار 2.1)</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="accuracy-formula-selector">
              <button
                type="button"
                data-testid="formula-calibrated-btn"
                onClick={() =>
                  setSelectedAccPrefs((p) => ({ ...p, accuracyFormula: 'calibrated' }))
                }
                className={`text-right p-2.5 border rounded-[3px] transition-colors ${
                  selectedAccPrefs.accuracyFormula === 'calibrated'
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-600 text-emerald-950 dark:text-emerald-100'
                    : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 hover:border-emerald-500'
                }`}
              >
                <div className="text-xs font-bold">الدقة المعايرة CAPS-Calibrated (موصى به)</div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                  تدمج خسارة الفوز مع السنتي بون لمنع التضخم في الوضعيات الرابحة.
                </div>
              </button>

              <button
                type="button"
                data-testid="formula-lichess-btn"
                onClick={() =>
                  setSelectedAccPrefs((p) => ({ ...p, accuracyFormula: 'lichess' }))
                }
                className={`text-right p-2.5 border rounded-[3px] transition-colors ${
                  selectedAccPrefs.accuracyFormula === 'lichess'
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-600 text-emerald-950 dark:text-emerald-100'
                    : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 hover:border-emerald-500'
                }`}
              >
                <div className="text-xs font-bold">معادلة Lichess Win% الخالصة</div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                  تعتمد فقط على منحنى تغيّر نسبة الفوز دون عقوبة إضافية للسنتي بون.
                </div>
              </button>
            </div>

            <label className="flex items-center justify-between gap-3 px-3 py-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] cursor-pointer">
              <div>
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  استبعاد نقلات الكتاب من الدقة الإجمالية
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                  لا تمنح نقلات الافتتاح النظرية 100% مجانية في الدقة (مع إبقاء خيار المقارنة متاحاً).
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="exclude-book-checkbox"
                checked={selectedAccPrefs.excludeBookFromAccuracy}
                onChange={(e) =>
                  setSelectedAccPrefs((p) => ({
                    ...p,
                    excludeBookFromAccuracy: e.target.checked,
                  }))
                }
                className="w-4 h-4 accent-emerald-700 shrink-0"
              />
            </label>
          </div>

          {/* Leapcell Fast Server Section */}
          <div className="space-y-2 pb-4 border-b border-slate-200 dark:border-[#253240]">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
              <Server className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
              <span>المسار السريع — خادم Leapcell (FastAPI + Stockfish)</span>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="url"
                dir="ltr"
                value={form.leapcellUrl}
                onChange={(e) => setForm({ ...form, leapcellUrl: e.target.value })}
                placeholder="https://your-chess-engine.leapcell.dev"
                className="flex-1 px-2.5 py-2 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600"
              />
              <button
                type="button"
                disabled={testingLeapcell}
                onClick={handleTestLeapcell}
                className="px-3 py-2 text-xs font-semibold bg-slate-100 dark:bg-[#222F3D] hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100 whitespace-nowrap"
              >
                {testingLeapcell ? 'جاري الاختبار...' : 'اختبار الخادم'}
              </button>
            </div>
            {leapcellTestResult && (
              <p
                className={`text-[11px] font-medium ${
                  leapcellTestResult.ok
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {leapcellTestResult.message}
              </p>
            )}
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

            {/* 1-Click File Copy Helper for Mobile Browsers (v2.1: GitHub + Leapcell) */}
            <div className="pt-2.5 mt-2 border-t border-slate-100 dark:border-[#23303E] space-y-2" data-testid="github-files-copy-section">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                <FileCode2 className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                <span>تحديث ملفات GitHub و Leapcell (إصدار 2.1)</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                انسخ ملفات المحرك بضغطة واحدة ولصقها في مستودع{' '}
                <span className="font-mono-ltr font-semibold" dir="ltr">omarshomann-blip/anlayzer</span>{' '}
                لتفعيل الفحص المتماثل (عمق 14→18) و{' '}
                <span className="font-mono-ltr font-semibold" dir="ltr">MultiPV=3</span>{' '}
                وتقييم <span className="font-mono-ltr font-semibold" dir="ltr">root_moves</span> المباشر.
              </p>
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
    </div>
  );
};
