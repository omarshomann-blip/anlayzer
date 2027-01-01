import React, { useEffect, useRef } from 'react';
import type { AnalyzedMove } from '../types/chess';
import type { ParsedMoveStep } from '../engine/chessLogic';
import { CLASSIFICATION_META } from '../engine/tacticalTags';
import { formatEvalDisplay } from '../engine/evalMath';

interface MoveListProps {
  steps: ParsedMoveStep[];
  analyzedMoves?: AnalyzedMove[];
  currentPly: number;
  onSelectPly: (ply: number) => void;
}

export const MoveList: React.FC<MoveListProps> = ({
  steps,
  analyzedMoves,
  currentPly,
  onSelectPly,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const activeEl = activeRef.current;
    if (!container || !activeEl) return;

    // Strictly internal scroll inside move-list container only — NEVER calls scrollIntoView()
    const cRect = container.getBoundingClientRect();
    const aRect = activeEl.getBoundingClientRect();
    const relTop = aRect.top - cRect.top;
    const relBottom = aRect.bottom - cRect.top;

    if (relTop < 4) {
      container.scrollTop += relTop - 8;
    } else if (relBottom > cRect.height - 4) {
      container.scrollTop += relBottom - cRect.height + 8;
    }
  }, [currentPly]);

  if (steps.length === 0) {
    return (
      <div className="h-[320px] sm:h-[400px] flex items-center justify-center text-center text-xs text-slate-500 dark:text-slate-400">
        لا توجد نقلات بعد. ابدأ بتحريك القطع على الرقعة أو استورد مباراة PGN.
      </div>
    );
  }

  // Build map by ply for streaming partial analysis support
  const analyzedByPly = new Map<number, AnalyzedMove>();
  if (analyzedMoves) {
    for (const m of analyzedMoves) {
      analyzedByPly.set(m.ply, m);
    }
  }

  const rows: Array<{
    moveNumber: number;
    white?: { step: ParsedMoveStep; analyzed?: AnalyzedMove };
    black?: { step: ParsedMoveStep; analyzed?: AnalyzedMove };
  }> = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const analyzed = analyzedByPly.get(step.ply);
    if (step.color === 'w') {
      rows.push({
        moveNumber: step.moveNumber,
        white: { step, analyzed },
      });
    } else {
      const last = rows[rows.length - 1];
      if (last && last.moveNumber === step.moveNumber && !last.black) {
        last.black = { step, analyzed };
      } else {
        rows.push({
          moveNumber: step.moveNumber,
          black: { step, analyzed },
        });
      }
    }
  }

  const renderMoveButton = (item?: { step: ParsedMoveStep; analyzed?: AnalyzedMove }) => {
    if (!item) {
      return <div className="px-2 py-1.5 text-slate-300 dark:text-slate-700 text-xs font-mono-ltr">—</div>;
    }
    const { step, analyzed } = item;
    const isActive = currentPly === step.ply;
    const clsMeta = analyzed ? CLASSIFICATION_META[analyzed.classification] : null;

    return (
      <button
        ref={isActive ? activeRef : undefined}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        aria-label={`${step.moveNumber}${step.color === 'w' ? '.' : '...'} ${step.san}`}
        onClick={() => onSelectPly(step.ply)}
        className={`w-full flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-[2px] text-xs transition-colors touch-manipulation ${
          isActive
            ? 'bg-emerald-700 text-white font-semibold'
            : 'hover:bg-slate-100 dark:hover:bg-[#222F3D] text-slate-800 dark:text-slate-200'
        }`}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {clsMeta && (
            <span
              className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold text-white shrink-0"
              style={{ backgroundColor: clsMeta.colorHex }}
              title={clsMeta.labelAr}
            >
              {clsMeta.symbol}
            </span>
          )}
          <span className="font-mono-ltr truncate">{step.san}</span>
        </span>
        {analyzed && (
          <span className="flex items-center gap-1 shrink-0">
            {analyzed.engineChoiceRank !== undefined && (
              <span
                className={`font-mono-ltr text-[9px] font-semibold ${
                  isActive ? 'text-emerald-100' : 'text-slate-400 dark:text-slate-500'
                }`}
                title="ترتيب النقلة في اختيارات المحرك"
              >
                {analyzed.engineChoiceRank !== null ? `#${analyzed.engineChoiceRank}` : '>4'}
              </span>
            )}
            {analyzed.confidence && (
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  analyzed.confidence === 'high'
                    ? isActive
                      ? 'bg-emerald-200'
                      : 'bg-emerald-500'
                    : analyzed.confidence === 'medium'
                      ? isActive
                        ? 'bg-amber-200'
                        : 'bg-amber-500'
                      : isActive
                        ? 'bg-rose-200'
                        : 'bg-rose-500'
                }`}
                title={
                  analyzed.confidence === 'high'
                    ? 'ثقة عالية'
                    : analyzed.confidence === 'medium'
                      ? 'ثقة متوسطة'
                      : 'وضعية متأرجحة'
                }
              />
            )}
            <span
              className={`font-mono-ltr text-[10px] shrink-0 ${
                isActive ? 'text-emerald-100' : 'text-slate-400 dark:text-slate-500'
              }`}
            >
              {formatEvalDisplay(analyzed.scoreAfter)}
            </span>
          </span>
        )}
      </button>
    );
  };

  return (
    <div
      ref={containerRef}
      className="space-y-1 h-[320px] sm:h-[400px] overflow-y-auto overscroll-contain [overflow-anchor:none] pr-0.5"
      data-testid="move-list"
    >
      {rows.map((row) => (
        <div
          key={`${row.moveNumber}-${row.white?.step.ply ?? 'b'}`}
          className="grid grid-cols-[42px_1fr_1fr] items-center gap-1 border-b border-slate-100 dark:border-[#212D3A] pb-1 last:border-b-0"
        >
          <span className="text-xs font-mono-ltr text-slate-400 dark:text-slate-500 text-center">
            {row.moveNumber}.
          </span>
          {renderMoveButton(row.white)}
          {renderMoveButton(row.black)}
        </div>
      ))}
    </div>
  );
};
