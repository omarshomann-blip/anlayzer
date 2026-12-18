import React from 'react';
import type { AnalyzedMove } from '../types/chess';
import { scoreToWinPercent } from '../engine/evalMath';
import { CLASSIFICATION_META } from '../engine/tacticalTags';

interface EvalChartProps {
  moves: AnalyzedMove[];
  startWhiteWinPercent: number;
  currentPly: number;
  onSelectPly: (ply: number) => void;
  height?: number;
}

export const EvalChart: React.FC<EvalChartProps> = ({
  moves,
  startWhiteWinPercent,
  currentPly,
  onSelectPly,
  height = 128,
}) => {
  const width = 560;
  const padX = 8;
  const padY = 10;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const points = [
    { ply: 0, win: startWhiteWinPercent, move: null as AnalyzedMove | null },
    ...moves.map((m) => ({
      ply: m.ply,
      win: scoreToWinPercent(m.scoreAfter, 'w'),
      move: m,
    })),
  ];

  const totalPlies = Math.max(1, points.length - 1);

  const getX = (ply: number) => padX + (ply / totalPlies) * innerW;
  const getY = (win: number) => padY + ((100 - win) / 100) * innerH;

  const polylinePoints = points.map((p) => `${getX(p.ply).toFixed(1)},${getY(p.win).toFixed(1)}`).join(' ');
  const midY = getY(50);

  // Build filled area relative to baseline 50% (White advantage above, Black below)
  const areaPath =
    `M ${getX(0).toFixed(1)},${getY(points[0].win).toFixed(1)} ` +
    points
      .slice(1)
      .map((p) => `L ${getX(p.ply).toFixed(1)},${getY(p.win).toFixed(1)}`)
      .join(' ') +
    ` L ${getX(totalPlies).toFixed(1)},${(padY + innerH).toFixed(1)} L ${getX(0).toFixed(1)},${(padY + innerH).toFixed(1)} Z`;

  const currentPt = points[Math.min(currentPly, points.length - 1)];
  const currentX = getX(currentPt.ply);
  const currentY = getY(currentPt.win);

  return (
    <div className="w-full" dir="ltr" data-testid="eval-chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto bg-[#1D242B] dark:bg-[#0E141B] border border-slate-300 dark:border-slate-700 rounded-[3px] cursor-pointer overflow-hidden"
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / rect.width) * width;
          const ratio = Math.max(0, Math.min(1, (relX - padX) / innerW));
          const targetPly = Math.round(ratio * totalPlies);
          onSelectPly(targetPly);
        }}
        role="img"
        aria-label="مخطط تطور التقييم عبر المباراة"
      >
        {/* 50% equality dashed line */}
        <line
          x1={padX}
          y1={midY}
          x2={width - padX}
          y2={midY}
          stroke="#64748B"
          strokeWidth="1"
          strokeDasharray="4 4"
          strokeOpacity="0.65"
        />

        {/* White advantage fill */}
        <path d={areaPath} fill="#F1F5F0" fillOpacity="0.88" />

        {/* Main evaluation contour */}
        <polyline
          fill="none"
          stroke="#10B981"
          strokeWidth="2"
          strokeLinejoin="round"
          points={polylinePoints}
        />

        {/* Critical moment markers (brilliant, great, mistake, miss, blunder) */}
        {points.map((pt) => {
          if (!pt.move) return null;
          const cls = pt.move.classification;
          if (
            cls !== 'brilliant' &&
            cls !== 'great' &&
            cls !== 'mistake' &&
            cls !== 'miss' &&
            cls !== 'blunder'
          ) {
            return null;
          }
          const meta = CLASSIFICATION_META[cls];
          return (
            <circle
              key={pt.ply}
              cx={getX(pt.ply)}
              cy={getY(pt.win)}
              r={4.2}
              fill={meta.colorHex}
              stroke="#0F172A"
              strokeWidth="1.2"
              className="cursor-pointer"
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectPly(pt.ply);
              }}
            >
              <title>{`${pt.move.moveNumber}${pt.move.color === 'w' ? '.' : '...'} ${pt.move.san} (${meta.labelAr})`}</title>
            </circle>
          );
        })}

        {/* Active ply indicator line & dot */}
        <line
          x1={currentX}
          y1={0}
          x2={currentX}
          y2={height}
          stroke="#10B981"
          strokeWidth="1.5"
          strokeOpacity="0.7"
        />
        <circle
          cx={currentX}
          cy={currentY}
          r={4.5}
          fill="#10B981"
          stroke="#FFFFFF"
          strokeWidth="1.6"
        />
      </svg>
    </div>
  );
};
