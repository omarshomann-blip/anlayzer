import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Download, RefreshCw } from 'lucide-react';
import { buildCompactDigestSummaryText } from './githubSyncService';
import type { LabDigest } from './labTypes';

interface LabResultsTabProps {
  digest: LabDigest | null;
  loading: boolean;
  onRefreshDigest: () => void;
}

function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const LabResultsTab: React.FC<LabResultsTabProps> = ({
  digest,
  loading,
  onRefreshDigest,
}) => {
  const [expandedGameId, setExpandedGameId] = useState<string | null>(null);
  const m = digest?.summaryMetrics || {};
  const counts = digest?.classificationCounts || {};
  const strict = digest?.strictComparisonCounts || {};
  const durSec = digest?.timing?.totalDurationMs ? (digest.timing.totalDurationMs / 1000).toFixed(1) : '0.0';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 border border-slate-200 bg-white p-3 rounded-[2px]">
        <div className="min-w-0">
          <div className="text-sm font-bold text-[#0F172A]">قارئ digest.json المضغوط</div>
          <div className="text-xs text-slate-600">لا يُحمَّل benchmark_full.json تلقائياً لحماية بيانات الهاتف.</div>
        </div>
        <button
          type="button"
          onClick={onRefreshDigest}
          disabled={loading}
          className="min-h-[44px] px-3 border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] inline-flex items-center gap-1"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          <span>جلب</span>
        </button>
      </div>

      {!digest ? (
        <div className="border border-slate-200 p-4 text-xs text-slate-600 rounded-[2px]">
          لا يوجد ملف digest.json محمل حالياً. اضغط «جلب» أو اسحب من تبويب التشغيل.
        </div>
      ) : (
        <>
          {/* Compact KPI grid */}
          <div className="grid grid-cols-2 gap-2">
            {[
              { label: 'CAPS', val: String(m.meanCaps ?? '—') },
              { label: 'ACPL', val: String(m.meanAcpl ?? '—') },
              { label: 'تقييم الأداء (MPR)', val: String(m.matchPerformanceRating ?? '—') },
              { label: 'الدقة الحرجة', val: `${m.criticalAccuracy ?? '—'}%` },
              { label: 'نسبة horizonProtected', val: `${((m.horizonProtectedRatio ?? 0) * 100).toFixed(1)}%` },
              { label: 'الفحوصات الـ 24', val: `${digest.auditChecks?.passedCount ?? 0}/${digest.auditChecks?.totalCount ?? 24}` },
              { label: 'المباريات', val: `${digest.completedGames ?? 0}/${digest.expectedGames ?? 0}` },
              { label: 'زمن التشغيل', val: `${durSec} ث` },
            ].map((k) => (
              <div key={k.label} className="border border-slate-200 bg-white p-3 rounded-[2px]">
                <div className="text-[11px] text-slate-600">{k.label}</div>
                <div className="text-lg font-bold text-[#0F172A] mt-0.5 font-mono">{k.val}</div>
              </div>
            ))}
          </div>

          {/* Classification counts vs strictComparisonCounts */}
          <div className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-2">
            <div className="text-sm font-bold text-[#0F172A]">التصنيفات ومقارنة strictComparisonCounts</div>
            <div className="space-y-1 text-xs text-[#0F172A]">
              {['brilliant', 'great', 'best', 'good', 'inaccuracy', 'mistake', 'miss', 'blunder'].map((cls) => (
                <div key={cls} className="flex items-center justify-between border-b border-slate-100 py-1">
                  <span dir="ltr" className="font-mono">{cls}</span>
                  <span className="font-mono">
                    {counts[cls] ?? 0} / strict: {strict[cls] ?? 0}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Direct Download buttons */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => downloadText(`digest_${digest.jobId || 'latest'}.json`, JSON.stringify(digest, null, 2), 'application/json;charset=utf-8')}
              className="min-h-[44px] bg-[#059669] text-white font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-1.5"
            >
              <Download className="w-4 h-4" />
              <span>تحميل digest.json</span>
            </button>
            <button
              type="button"
              onClick={() => downloadText(`summary_${digest.jobId || 'latest'}.txt`, buildCompactDigestSummaryText(digest), 'text/plain;charset=utf-8')}
              className="min-h-[44px] border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] inline-flex items-center justify-center gap-1.5"
            >
              <Download className="w-4 h-4" />
              <span>تحميل الملخص النصي</span>
            </button>
          </div>

          {/* Collapsible Games Cards */}
          <div className="space-y-2">
            <div className="text-sm font-bold text-[#0F172A]">المباريات ({digest.gamesSummary?.length ?? 0})</div>
            {(digest.gamesSummary || []).map((g) => {
              const isOpen = expandedGameId === g.id;
              return (
                <div key={g.id} className="border border-slate-200 bg-white rounded-[2px]">
                  <button
                    type="button"
                    onClick={() => setExpandedGameId(isOpen ? null : g.id)}
                    className="w-full min-h-[48px] p-3 flex items-center justify-between gap-2 text-right"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-[#0F172A] truncate">{g.title || g.id}</div>
                      <div className="text-[11px] text-slate-600 mt-0.5">
                        {g.error
                          ? `خطأ: ${g.error}`
                          : `CAPS ${g.caps ?? '—'} · ACPL ${g.acpl ?? '—'} · أخطاء فادحة: ${g.blunders ?? 0}`}
                      </div>
                    </div>
                    {isOpen ? <ChevronUp className="w-4 h-4 shrink-0" /> : <ChevronDown className="w-4 h-4 shrink-0" />}
                  </button>
                  {isOpen && (
                    <div className="border-t border-slate-100 p-3 space-y-1.5 text-xs">
                      {(g.keyMoves || []).length === 0 ? (
                        <div className="text-slate-500">لا توجد أخطاء مسجلة في الملخص.</div>
                      ) : (
                        (g.keyMoves || []).map((mv, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-2 border-b border-slate-50 pb-1">
                            <span dir="ltr" className="font-mono font-bold text-[#0F172A]">
                              #{mv.ply} {mv.san} ({mv.cls})
                            </span>
                            <span className="text-slate-600">-{mv.cpLoss}cp{mv.allowedMate ? ' · allowed_mate' : ''}</span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};
