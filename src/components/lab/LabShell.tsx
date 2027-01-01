import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, BookOpen, GitBranch, Loader2, Play, Settings, X } from 'lucide-react';
import type { HybridSettings } from '../../types/chess';
import {
  checkWorkflowDrift,
  fetchLatestDigestFile,
  fetchLatestRuns,
  fetchLearningLog,
  fetchProtectedPaths,
  fetchStatusManifest,
  isLabConfigured,
  type LabAllFilesSyncResult,
} from './githubSyncService';
import { LAB_SCHEMA_VERSION, LAB_SCRIPT_REV } from './labConfig';

const LabDashboardTab = React.lazy(() =>
  import('./LabDashboardTab').then((m) => ({ default: m.LabDashboardTab })),
);
const LabEvolutionTab = React.lazy(() =>
  import('./LabEvolutionTab').then((m) => ({ default: m.LabEvolutionTab })),
);
const LabResultsTab = React.lazy(() =>
  import('./LabResultsTab').then((m) => ({ default: m.LabResultsTab })),
);
const LabRunnerTab = React.lazy(() =>
  import('./LabRunnerTab').then((m) => ({ default: m.LabRunnerTab })),
);
const LabSettingsTab = React.lazy(() =>
  import('./LabSettingsTab').then((m) => ({ default: m.LabSettingsTab })),
);
import type {
  LabDigest,
  LabDriftReport,
  LabLearningRow,
  LabStatusManifest,
  LabTabId,
  LabWorkflowRun,
} from './labTypes';

interface LabShellProps {
  open: boolean;
  settings: HybridSettings;
  onClose: () => void;
}

const TABS: Array<{ id: LabTabId; label: string; Icon: React.FC<{ className?: string }> }> = [
  { id: 'dashboard', label: 'القيادة', Icon: Activity },
  { id: 'runner', label: 'التشغيل', Icon: Play },
  { id: 'results', label: 'النتائج', Icon: BookOpen },
  { id: 'evolution', label: 'التطور', Icon: GitBranch },
  { id: 'settings', label: 'الأمان', Icon: Settings },
];

export const LabShell: React.FC<LabShellProps> = ({ open, settings, onClose }) => {
  const [activeTab, setActiveTab] = useState<LabTabId>('dashboard');
  const [branch, setBranch] = useState<string>(() => settings.githubBranch?.trim() || 'main');
  const [manifest, setManifest] = useState<LabStatusManifest | null>(null);
  const [drift, setDrift] = useState<LabDriftReport | null>(null);
  const [runs, setRuns] = useState<LabWorkflowRun[]>([]);
  const [digest, setDigest] = useState<LabDigest | null>(null);
  const [learningRows, setLearningRows] = useState<LabLearningRow[]>([]);
  const [protectedPathsText, setProtectedPathsText] = useState<string>('');
  const [lastSyncResult, setLastSyncResult] = useState<LabAllFilesSyncResult | null>(null);
  const [loading, setLoading] = useState(false);

  const owner = settings.githubOwner.trim();
  const repo = settings.githubRepo.trim();
  const token = settings.githubToken.trim();
  const stableSettings = useMemo(
    () => ({
      githubOwner: owner,
      githubRepo: repo,
      githubBranch: branch.trim() || 'main',
      githubToken: token,
    }),
    [owner, repo, branch, token],
  );
  const configured = isLabConfigured(stableSettings);
  const loadedOnceKeyRef = useRef<string>('');

  const refreshDashboard = useCallback(async () => {
    if (!configured) return;
    setLoading(true);
    try {
      const targetBranch = branch.trim() || 'main';
      const [mRes, dRes] = await Promise.all([
        fetchStatusManifest(stableSettings, targetBranch),
        checkWorkflowDrift(stableSettings, targetBranch),
      ]);
      if (mRes.ok && mRes.manifest) setManifest(mRes.manifest);
      setDrift(dRes);
    } finally {
      setLoading(false);
    }
  }, [branch, configured, stableSettings]);

  const refreshDigest = useCallback(async () => {
    if (!configured) return;
    setLoading(true);
    try {
      const res = await fetchLatestDigestFile(stableSettings, branch.trim() || 'main');
      if (res.ok && res.digest) setDigest(res.digest);
    } finally {
      setLoading(false);
    }
  }, [branch, configured, stableSettings]);

  const refreshEvolution = useCallback(async () => {
    if (!configured) return;
    setLoading(true);
    try {
      const targetBranch = branch.trim() || 'main';
      const [lRes, mRes] = await Promise.all([
        fetchLearningLog(stableSettings, targetBranch),
        fetchStatusManifest(stableSettings, targetBranch),
      ]);
      if (lRes.ok) setLearningRows(lRes.rows);
      if (mRes.ok && mRes.manifest) setManifest(mRes.manifest);
    } finally {
      setLoading(false);
    }
  }, [branch, configured, stableSettings]);

  // Read-only initial fetch when modal opens; NEVER pushes or syncs automatically!
  useEffect(() => {
    if (!open || !configured) {
      if (!open) loadedOnceKeyRef.current = '';
      return;
    }
    const key = `${owner}/${repo}`;
    if (loadedOnceKeyRef.current === key) return;
    loadedOnceKeyRef.current = key;
    const targetBranch = branch.trim() || 'main';
    void refreshDashboard();
    void fetchLatestRuns(stableSettings, targetBranch).then((r) => {
      if (r.ok) setRuns(r.runs);
    });
    void fetchProtectedPaths(stableSettings, targetBranch).then((r) => {
      if (r.ok && r.text) setProtectedPathsText(r.text);
    });
  }, [open, configured, owner, repo, branch, stableSettings, refreshDashboard]);

  if (!open) return null;

  return (
    <div
      dir="rtl"
      className="fixed inset-0 z-50 bg-[#FFFFFF] text-[#0F172A] flex flex-col overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label={`المختبر المرجعي ChessLab v${LAB_SCHEMA_VERSION}`}
    >
      {/* Sticky Top Header */}
      <header className="shrink-0 bg-[#FFFFFF] border-b border-slate-200 px-4 py-3 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-bold text-[#0F172A] truncate">مختبر ChessLab (مراجعة بلا تعديل تلقائي)</h2>
          <div className="text-xs text-slate-600">
            CI Schema {LAB_SCHEMA_VERSION} · scriptRev {LAB_SCRIPT_REV} · محرك المزامنة v9 (live disk)
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="إغلاق المختبر"
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center border border-slate-300 rounded-[2px] text-[#0F172A] active:bg-slate-100"
        >
          <X className="w-5 h-5" />
        </button>
      </header>

      {/* Sticky 5-Tab Bar */}
      <nav className="shrink-0 bg-[#FFFFFF] border-b border-slate-200 grid grid-cols-5">
        {TABS.map(({ id, label, Icon }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`min-h-[52px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-bold border-b-2 transition-colors ${
                active
                  ? 'border-[#059669] text-[#059669] bg-emerald-50/30'
                  : 'border-transparent text-slate-600 active:bg-slate-50'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Smooth Single-Column Scroll Content */}
      <main className="flex-1 overflow-y-auto px-4 py-4">
        <div className="max-w-xl mx-auto">
          {!configured && activeTab !== 'settings' && (
            <div className="mb-4 border border-amber-400 bg-amber-50 p-3 text-xs text-amber-950 rounded-[2px]">
              أكمل إعدادات GitHub (المالك، المستودع، توكن PAT) من إعدادات التطبيق أو تبويب «الأمان» لتفعيل المزامنة والتشغيل.
            </div>
          )}

          <Suspense
            fallback={
              <div className="py-12 flex items-center justify-center gap-2 text-xs text-slate-600">
                <Loader2 className="w-4 h-4 animate-spin text-[#059669]" />
                <span>جاري تحميل التبويب…</span>
              </div>
            }
          >
            {activeTab === 'dashboard' && (
              <LabDashboardTab
                branch={branch}
                manifest={manifest}
                drift={drift}
                loading={loading}
                onRefresh={() => void refreshDashboard()}
              />
            )}

            {activeTab === 'runner' && (
              <LabRunnerTab
                settings={settings}
                branch={branch}
                runs={runs}
                onRunsUpdated={setRuns}
                onDigestLoaded={(d) => {
                  setDigest(d);
                  setActiveTab('results');
                }}
              />
            )}

            {activeTab === 'results' && (
              <LabResultsTab
                digest={digest}
                loading={loading}
                onRefreshDigest={() => void refreshDigest()}
              />
            )}

            {activeTab === 'evolution' && (
              <LabEvolutionTab
                owner={settings.githubOwner}
                repo={settings.githubRepo}
                manifest={manifest}
                learningRows={learningRows}
                loading={loading}
                onRefresh={() => void refreshEvolution()}
              />
            )}

            {activeTab === 'settings' && (
              <LabSettingsTab
                settings={settings}
                branch={branch}
                onBranchChange={setBranch}
                protectedPathsText={protectedPathsText}
                lastSyncResult={lastSyncResult}
                onSyncComplete={(res) => {
                  setLastSyncResult(res);
                  void refreshDashboard();
                }}
              />
            )}
          </Suspense>
        </div>
      </main>
    </div>
  );
};
