import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { LabLearningRow, LabStatusManifest } from './labTypes';

interface LabEvolutionTabProps {
  owner: string;
  repo: string;
  manifest: LabStatusManifest | null;
  learningRows: LabLearningRow[];
  loading: boolean;
  onRefresh: () => void;
}

const DECISION_COLOR: Record<string, string> = {
  MERGED: 'text-[#059669]',
  PR_OPENED: 'text-sky-700',
  REJECTED: 'text-rose-700',
  CRASHED: 'text-rose-800',
  BASELINE: 'text-slate-600',
};

export const LabEvolutionTab: React.FC<LabEvolutionTabProps> = ({
  owner,
  repo,
  manifest,
  learningRows,
  loading,
  onRefresh,
}) => {
  const cvcRows = learningRows.filter((r) => r.kind === 'champion_vs_challenger');

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 border border-slate-200 bg-white p-3 rounded-[2px]">
        <div>
          <div className="text-sm font-bold text-[#0F172A]">التطور الذاتي وسجل التعلم</div>
          <div className="text-xs text-slate-600 mt-0.5">
            حجم طابور مصنع المباريات: <span className="font-bold text-[#0F172A]">{manifest?.queueCount ?? 0}</span> مباراة
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="min-h-[44px] px-3 border border-[#059669] text-[#059669] font-bold text-xs rounded-[2px] inline-flex items-center gap-1"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          <span>تحديث</span>
        </button>
      </div>

      {/* Champion vs Challenger Timeline */}
      <div className="space-y-2">
        <div className="text-sm font-bold text-[#0F172A]">خط الجولات (البطل ضد المنافس)</div>
        {cvcRows.length === 0 ? (
          <div className="border border-slate-200 bg-white p-3 text-xs text-slate-600 rounded-[2px]">
            لم تُسجّل جولات مقارنة Champion vs Challenger بعد.
          </div>
        ) : (
          cvcRows.map((row, idx) => {
            const dec = String(row.decision || 'REJECTED');
            const compareUrl =
              owner && repo && row.challengerBranch
                ? `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/main...${encodeURIComponent(row.challengerBranch)}`
                : null;
            return (
              <div key={`${row.round ?? idx}-${idx}`} className="border border-slate-200 bg-white p-3 rounded-[2px] space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-[#0F172A]">الجولة #{row.round ?? idx + 1}</span>
                  <span className={`font-bold ${DECISION_COLOR[dec] || 'text-slate-700'}`}>{dec}</span>
                </div>
                <div className="text-slate-700">الفرضية: <span dir="ltr" className="font-mono">{row.hypothesisId || '—'}</span></div>
                <div className="text-slate-700 font-mono">
                  البطل: {row.championFitness ?? 0} · المنافس: {row.challengerFitness ?? 0} · الفارق: {row.delta ?? 0} (الهامش: {row.noiseMargin ?? 12})
                </div>
                {row.failedGate && <div className="text-rose-700">البوابة الفاشلة: {row.failedGate}</div>}
                {compareUrl && (
                  <a href={compareUrl} target="_blank" rel="noreferrer" className="inline-block text-[#059669] font-bold underline">
                    عرض المقارنة على GitHub
                  </a>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Compact learning_log.jsonl reader */}
      <div className="space-y-2">
        <div className="text-sm font-bold text-[#0F172A]">آخر قيود learning_log.jsonl ({learningRows.length})</div>
        <div className="space-y-1.5">
          {learningRows.slice(0, 10).map((row, idx) => (
            <div key={idx} className="border border-slate-200 bg-white p-2.5 rounded-[2px] text-xs space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-[#0F172A]">{row.hypothesisId || row.kind || 'entry'}</span>
                <span className="font-mono text-slate-500">{row.decision || '—'}</span>
              </div>
              {row.note && <div className="text-slate-600">{row.note}</div>}
              {row.timestampUtc && <div dir="ltr" className="text-[11px] font-mono text-slate-400">{row.timestampUtc}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
