import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, RefreshCw, ShieldCheck } from 'lucide-react';
import { copyTextSafely } from './githubSyncService';
import { LAB_SCHEMA_VERSION, LAB_SCRIPT_REV } from './labConfig';
import type { LabDriftReport, LabStatusManifest } from './labTypes';

interface LabDashboardTabProps {
  branch: string;
  manifest: LabStatusManifest | null;
  drift: LabDriftReport | null;
  loading: boolean;
  onRefresh: () => void;
}

const STATUS_AR: Record<string, { label: string; color: string }> = {
  ready: { label: 'جاهز', color: 'text-[#059669]' },
  active: { label: 'نشط', color: 'text-[#059669]' },
  paused: { label: 'متوقف مؤقتاً', color: 'text-amber-700' },
  idle: { label: 'بانتظار الجولة', color: 'text-slate-600' },
  warn: { label: 'تحقق', color: 'text-rose-700' },
};

export const LabDashboardTab: React.FC<LabDashboardTabProps> = ({
  branch,
  manifest,
  drift,
  loading,
  onRefresh,
}) => {
  const [copied, setCopied] = useState(false);

  const handleCopyWorkflow = async () => {
    const { BENCHMARK_SUITE_YML_V6 } = await import('./workflowTemplates');
    const ok = await copyTextSafely(BENCHMARK_SUITE_YML_V6);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top refresh & version strip */}
      <div className="flex items-center justify-between gap-2 border border-slate-200 bg-white p-3 rounded-[2px]">
        <div className="min-w-0">
          <div className="text-sm font-bold text-[#0F172A]">حالة المراحل الخمس</div>
          <div className="text-xs text-slate-600 mt-0.5">
            الفرع: <span dir="ltr" className="font-mono text-[#0F172A]">{branch}</span> · CI Schema {LAB_SCHEMA_VERSION} / rev {LAB_SCRIPT_REV} · مزامنة v9
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="min-h-[44px] px-3 inline-flex items-center gap-1.5 border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] active:bg-emerald-50 disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          <span>تحديث</span>
        </button>
      </div>

      {/* Live Workflow Drift Alert */}
      {drift && (
        <div
          className={`border p-3 rounded-[2px] space-y-2 ${
            drift.matched
              ? 'border-emerald-300 bg-emerald-50/40'
              : 'border-amber-400 bg-amber-50'
          }`}
        >
          <div className="flex items-start gap-2">
            {drift.matched ? (
              <CheckCircle2 className="w-4 h-4 text-[#059669] shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            )}
            <div className="text-xs text-[#0F172A] leading-relaxed">
              {drift.matched ? (
                <span>
                  ملف <span dir="ltr" className="font-mono">benchmark-suite.yml</span> على الفرع يضم جميع أوضاع <span dir="ltr" className="font-mono">suite_mode</span> الفعلية بما فيها <span dir="ltr" className="font-mono">test_telegram</span>.
                </span>
              ) : (
                <span>
                  تنبيه عدم تطابق على GitHub (لتفادي HTTP 422):{' '}
                  {drift.errorAr
                    ? drift.errorAr
                    : `rev البعيد = ${drift.remoteRev ?? 'غير معروف'}، القيم الناقصة: ${drift.missingModes.join('، ') || 'لا يوجد'}.`}
                </span>
              )}
            </div>
          </div>
          {!drift.matched && (
            <button
              type="button"
              onClick={() => void handleCopyWorkflow()}
              className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 bg-[#059669] text-white font-bold text-xs rounded-[2px] active:bg-emerald-800"
            >
              <Copy className="w-4 h-4" />
              <span>{copied ? 'تم نسخ benchmark-suite.yml بالكامل ✓' : 'نسخ benchmark-suite.yml لتحديثه يدوياً'}</span>
            </button>
          )}
        </div>
      )}

      {/* Single Unified Game Pool Card (total count only, internal splits hidden) */}
      <div className="border border-[#059669] bg-white p-3 rounded-[2px] flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-bold text-[#0F172A]">مخزن المباريات الموحّد</div>
          <div className="text-xs text-slate-600 mt-0.5">
            جاهز للتشغيل المستمر والتغذية التلقائية
          </div>
        </div>
        <div className="text-2xl font-bold font-mono text-[#059669] shrink-0" data-testid="unified-pool-count">
          {manifest?.unifiedPoolCount ?? manifest?.queueCount ?? 0}
        </div>
      </div>

      {/* System Status Summary */}
      <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
        <div className="flex items-center gap-2 text-xs font-bold text-[#0F172A]">
          <ShieldCheck className="w-4 h-4 text-[#059669]" />
          <span>حالة النظام وآخر جولة</span>
        </div>
        <div className="text-xs text-slate-700 space-y-1">
          <div className="break-all">
            بصمة المرجع المقفلة:{' '}
            <span dir="ltr" className="font-mono text-[#0F172A]">
              {manifest?.anchorSha256 ? `${manifest.anchorSha256.slice(0, 16)}…${manifest.anchorSha256.slice(-8)}` : '—'}
            </span>
          </div>
          <div>
            آخر قرار تطور ذاتي:{' '}
            <span className="font-bold text-[#0F172A]">
              {manifest?.latestCvcDecision || 'لا توجد جولة بعد'}
            </span>
            {manifest?.latestCvcRound ? ` · جولة ${manifest.latestCvcRound}` : ''}
          </div>
          <div>
            التشغيل التلقائي:{' '}
            <span className={manifest?.autoLoopEnabled ? 'font-bold text-[#059669]' : 'font-bold text-slate-600'}>
              {manifest?.autoLoopEnabled ? 'مفعّل' : 'متوقف'}
            </span>
            {' · '}الوضع المستمر:{' '}
            <span className={manifest?.continuousMode ? 'font-bold text-[#059669]' : 'font-bold text-slate-600'}>
              {manifest?.continuousMode ? 'نشط' : 'موقوف'}
            </span>
          </div>
          {manifest?.currentBatch?.status === 'running' && (
            <div className="text-[#059669] font-bold">
              دفعة جارية: {manifest.currentBatch.completedInBatch ?? 0}/{manifest.currentBatch.batchSize ?? 10}
            </div>
          )}
        </div>
      </div>

      {/* 5 Phase Cards */}
      <div className="space-y-2">
        {(manifest?.phases && manifest.phases.length > 0
          ? manifest.phases
          : [
              { phase: 1, title: 'السلامة والتليجرام والمرجع', status: 'idle', summary: 'اضغط تحديث لجلب status_manifest.json' },
              { phase: 2, title: 'التحقق المعزول والقضاة', status: 'idle', summary: '24 فحصاً + 3 قضاة' },
              { phase: 3, title: 'مخزن المباريات الموحّد والمصنع', status: 'idle', summary: 'مصادر متعددة وتوليد محلي تلقائي' },
              { phase: 4, title: 'المراقب الذكي وسجل التعلم', status: 'idle', summary: 'hypothesis.json وlearning_log.jsonl' },
              { phase: 5, title: 'التشغيل المستمر والتطور الذاتي', status: 'idle', summary: 'دفعات 10 مباريات مع تقارير تليجرام' },
            ]
        ).map((ph) => {
          const st = STATUS_AR[ph.status] || STATUS_AR.idle;
          return (
            <div key={ph.phase} className="border border-slate-200 bg-white p-3 rounded-[2px] flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-bold text-[#0F172A]">
                  المرحلة {ph.phase}: {ph.title}
                </div>
                <div className="text-xs text-slate-600 mt-1">{ph.summary}</div>
              </div>
              <span className={`text-xs font-bold shrink-0 ${st.color}`}>{st.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
