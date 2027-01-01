import React, { useMemo, useState } from 'react';
import { Activity, BookOpen, Brain, ShieldAlert, TrendingUp } from 'lucide-react';
import type { GameAnalysisResult } from '../types/chess';
import { buildPlayerMemorySummary } from '../review/playerMemory';

interface PlayerMemoryPanelProps {
  games: GameAnalysisResult[];
  preferredUsername?: string;
}

const fmtPct = (v: number | null) => (v === null ? '—' : `${v.toFixed(1)}%`);

export const PlayerMemoryPanel: React.FC<PlayerMemoryPanelProps> = ({
  games,
  preferredUsername,
}) => {
  const initialSummary = useMemo(
    () => buildPlayerMemorySummary(games, preferredUsername),
    [games, preferredUsername],
  );
  const [selectedUser, setSelectedUser] = useState<string>(
    preferredUsername?.trim() || initialSummary.username || '',
  );

  const summary = useMemo(
    () => buildPlayerMemorySummary(games, selectedUser || undefined),
    [games, selectedUser],
  );

  // Build lightweight inline SVG trend chart paths for CAPS (emerald) & normalized ACPL (amber)
  const chartData = useMemo(() => {
    const pts = summary.trend.slice(-16);
    if (pts.length === 0) return null;
    const width = 320;
    const height = 104;
    const padX = 14;
    const padY = 12;
    const usableW = width - padX * 2;
    const usableH = height - padY * 2;

    const toX = (idx: number) =>
      pts.length === 1 ? width / 2 : padX + (idx / (pts.length - 1)) * usableW;
    const toCapsY = (v: number) =>
      padY + (1 - Math.max(0, Math.min(100, v)) / 100) * usableH;
    const maxAcpl = Math.max(60, ...pts.map((p) => p.acpl ?? 0));
    const toAcplY = (v: number) =>
      padY + (Math.max(0, Math.min(maxAcpl, v)) / maxAcpl) * usableH;

    const capsPoints = pts
      .map((p, i) => (p.caps !== null ? { x: toX(i), y: toCapsY(p.caps), v: p.caps, label: p.label } : null))
      .filter((x): x is { x: number; y: number; v: number; label: string } => x !== null);
    const acplPoints = pts
      .map((p, i) => (p.acpl !== null ? { x: toX(i), y: toAcplY(p.acpl), v: p.acpl, label: p.label } : null))
      .filter((x): x is { x: number; y: number; v: number; label: string } => x !== null);

    const capsPath = capsPoints
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ');
    const acplPath = acplPoints
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ');

    return { width, height, padX, padY, capsPoints, acplPoints, capsPath, acplPath };
  }, [summary.trend]);

  if (games.length === 0) {
    return (
      <div
        className="py-8 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400"
        data-testid="player-memory-empty"
      >
        <Brain className="w-7 h-7 mx-auto text-emerald-600/70" />
        <p className="font-semibold text-slate-700 dark:text-slate-200">
          ذاكرة اللاعب فارغة حالياً
        </p>
        <p className="leading-relaxed">
          حلّل مباراة أو أكثر ليبدأ التطبيق بتتبع تطور دقتك CAPS، ومتوسط المقاييس الاحترافية،
          ونقاط ضعفك المتكررة تلقائياً.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3 [overflow-anchor:none]" data-testid="player-memory-panel">
      {/* Player Selector */}
      <div className="flex items-center justify-between gap-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 shrink-0">
          <Brain className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
          <span>اللاعب</span>
        </div>
        {summary.availableUsernames.length > 0 ? (
          <select
            value={summary.username}
            onChange={(e) => setSelectedUser(e.target.value)}
            aria-label="اختيار اسم اللاعب"
            className="min-w-0 flex-1 max-w-[190px] px-2 py-1 text-xs font-mono-ltr bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[2px] text-slate-900 dark:text-slate-100"
          >
            {summary.availableUsernames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-[11px] text-slate-500">جميع المباريات</span>
        )}
        <span className="text-[11px] font-mono-ltr font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">
          {summary.gamesMatched} مباراة
        </span>
      </div>

      {/* Headline Metrics */}
      <div className="grid grid-cols-3 gap-2">
        <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2 text-center">
          <div className="text-[10px] text-slate-500 dark:text-slate-400">متوسط CAPS</div>
          <div className="text-base font-bold font-mono-ltr text-emerald-700 dark:text-emerald-400">
            {fmtPct(summary.avgCaps)}
          </div>
        </div>
        <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2 text-center">
          <div className="text-[10px] text-slate-500 dark:text-slate-400">متوسط ACPL</div>
          <div className="text-base font-bold font-mono-ltr text-slate-900 dark:text-slate-100">
            {summary.avgAcpl ?? '—'}
          </div>
        </div>
        <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2 text-center">
          <div className="text-[10px] text-slate-500 dark:text-slate-400">أضعف مرحلة</div>
          <div className="text-xs font-bold text-amber-700 dark:text-amber-300 mt-0.5">
            {summary.weakestPhaseLabelAr}
          </div>
          {summary.weakestPhaseAvgAccuracy !== null && (
            <div className="text-[10px] font-mono-ltr text-slate-500 dark:text-slate-400">
              {summary.weakestPhaseAvgAccuracy.toFixed(1)}%
            </div>
          )}
        </div>
      </div>

      {/* Inline SVG CAPS & ACPL Trend Chart */}
      {chartData && (
        <div className="bg-white dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              منحنى التطور (CAPS و ACPL)
            </span>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-2">
              <span className="text-emerald-700 dark:text-emerald-400 font-semibold">● CAPS</span>
              <span className="text-amber-600 dark:text-amber-400 font-semibold">● ACPL</span>
            </span>
          </div>
          <svg
            viewBox={`0 0 ${chartData.width} ${chartData.height}`}
            className="w-full h-[104px] overflow-visible"
            role="img"
            aria-label="منحنى تطور CAPS و ACPL عبر المباريات"
          >
            {[0.25, 0.5, 0.75].map((r) => (
              <line
                key={r}
                x1={chartData.padX}
                x2={chartData.width - chartData.padX}
                y1={chartData.padY + r * (chartData.height - chartData.padY * 2)}
                y2={chartData.padY + r * (chartData.height - chartData.padY * 2)}
                stroke="currentColor"
                className="text-slate-200 dark:text-slate-700"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
            ))}
            {chartData.acplPath && (
              <path
                d={chartData.acplPath}
                fill="none"
                stroke="#D97706"
                strokeWidth="1.75"
                strokeDasharray="4 2"
              />
            )}
            {chartData.capsPath && (
              <path
                d={chartData.capsPath}
                fill="none"
                stroke="#047857"
                strokeWidth="2.2"
              />
            )}
            {chartData.capsPoints.map((pt, i) => (
              <circle key={`c-${i}`} cx={pt.x} cy={pt.y} r="3" fill="#047857" />
            ))}
            {chartData.acplPoints.map((pt, i) => (
              <circle key={`a-${i}`} cx={pt.x} cy={pt.y} r="2.5" fill="#D97706" />
            ))}
          </svg>
        </div>
      )}

      {/* 5 Pro Metrics Averages */}
      <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2.5 space-y-2">
        <div className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1">
          <Activity className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
          متوسط المقاييس الاحترافية الخمسة
        </div>
        <div className="grid grid-cols-2 gap-1.5 text-[11px]">
          <div className="flex items-center justify-between px-2 py-1 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
            <span className="text-slate-600 dark:text-slate-300">الدقة الحرجة</span>
            <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
              {fmtPct(summary.proMetricsAvg.criticalAccuracy)}
            </span>
          </div>
          <div className="flex items-center justify-between px-2 py-1 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
            <span className="text-slate-600 dark:text-slate-300">كفاءة الحسم</span>
            <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
              {fmtPct(summary.proMetricsAvg.conversionEfficiency)}
            </span>
          </div>
          <div className="flex items-center justify-between px-2 py-1 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
            <span className="text-slate-600 dark:text-slate-300">معاقبة الأخطاء</span>
            <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
              {fmtPct(summary.proMetricsAvg.punishRate)}
            </span>
          </div>
          <div className="flex items-center justify-between px-2 py-1 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
            <span className="text-slate-600 dark:text-slate-300">الصمود الدفاعي</span>
            <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
              {fmtPct(summary.proMetricsAvg.defensiveResilience)}
            </span>
          </div>
          <div className="col-span-2 flex items-center justify-between px-2 py-1 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
            <span className="text-slate-600 dark:text-slate-300">متوسط الكلفة العملية للأخطاء</span>
            <span className="font-mono-ltr font-bold text-amber-700 dark:text-amber-300">
              {summary.proMetricsAvg.practicalErrorCost ?? '—'}
            </span>
          </div>
        </div>
      </div>

      {/* Top 3 Tactical Error Patterns */}
      <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2.5 space-y-1.5">
        <div className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1">
          <ShieldAlert className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
          أكثر 3 أنماط تكتيكية سببت خسائر
        </div>
        {summary.topTacticalPatterns.length === 0 ? (
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            لا توجد أنماط تكتيكية متكررة مسجلة بعد في مبارياتك المحفوظة.
          </p>
        ) : (
          <div className="space-y-1">
            {summary.topTacticalPatterns.map((pat, idx) => (
              <div
                key={pat.tagId}
                className="flex items-center justify-between px-2 py-1 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px] text-[11px]"
              >
                <span className="font-medium text-slate-800 dark:text-slate-100">
                  {idx + 1}. {pat.labelAr}
                </span>
                <span className="font-mono-ltr font-bold text-rose-700 dark:text-rose-300">
                  {pat.count}×
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Openings Performance Table */}
      <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2.5 space-y-1.5">
        <div className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1">
          <BookOpen className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
          أداء الافتتاحيات
        </div>
        {summary.openings.length === 0 ? (
          <p className="text-[11px] text-slate-500 dark:text-slate-400">لا توجد بيانات افتتاحيات بعد.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-[#253240]">
                  <th className="py-1 text-right font-semibold">ECO</th>
                  <th className="py-1 text-right font-semibold">الافتتاح</th>
                  <th className="py-1 text-center font-semibold">المباريات</th>
                  <th className="py-1 text-left font-semibold">CAPS</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-[#253240]">
                {summary.openings.slice(0, 8).map((row) => (
                  <tr key={`${row.eco}-${row.nameAr}`}>
                    <td className="py-1.5 font-mono-ltr font-semibold text-slate-700 dark:text-slate-200">
                      {row.eco}
                    </td>
                    <td className="py-1.5 text-slate-800 dark:text-slate-100 truncate max-w-[140px]">
                      {row.nameAr}
                    </td>
                    <td className="py-1.5 text-center font-mono-ltr text-slate-600 dark:text-slate-300">
                      {row.gamesCount}
                    </td>
                    <td className="py-1.5 text-left font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
                      {fmtPct(row.avgCaps)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
