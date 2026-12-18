import React from 'react';
import type { ScoreValue } from '../types/chess';
import { formatEvalDisplay, scoreToWinPercent } from '../engine/evalMath';

interface EvalBarProps {
  score: ScoreValue;
  flipped: boolean;
}

export const EvalBar: React.FC<EvalBarProps> = ({ score, flipped }) => {
  const whiteWin = scoreToWinPercent(score, 'w');
  const label = formatEvalDisplay(score);
  const whiteWinning = whiteWin >= 50;

  // When not flipped: White is at bottom, Black is at top.
  // So White bar grows from bottom (height = whiteWin%), Black background fills the rest.
  // When flipped: Black is at bottom, White is at top -> White grows from top.
  const whitePercent = Math.max(4, Math.min(96, whiteWin));

  return (
    <div
      className="relative w-7 sm:w-8 h-full min-h-[260px] bg-[#222830] dark:bg-[#19212A] border border-slate-300 dark:border-slate-700 rounded-[3px] overflow-hidden select-none shrink-0 flex flex-col justify-between [overflow-anchor:none]"
      aria-label={`شريط التقييم: ${label}`}
      data-testid="eval-bar"
    >
      {/* White portion */}
      <div
        className="absolute left-0 right-0 bg-[#F4F5EF] dark:bg-[#E7ECE8] transition-all duration-300 ease-out"
        style={{
          height: `${whitePercent}%`,
          bottom: flipped ? 'auto' : 0,
          top: flipped ? 0 : 'auto',
        }}
      />

      {/* Midpoint tick */}
      <div className="absolute left-0 right-0 top-1/2 h-px bg-emerald-500/40 z-10 pointer-events-none" />

      {/* Score text placed in the winning side's end */}
      <div
        className={`relative z-20 w-full text-center px-0.5 py-1.5 text-[10px] font-bold font-mono-ltr leading-none ${
          flipped
            ? whiteWinning
              ? 'text-[#1B231E]'
              : 'text-[#F4F5EF]'
            : whiteWinning
              ? 'text-[#F4F5EF]'
              : 'text-[#F4F5EF]'
        }`}
      >
        {!whiteWinning && !flipped ? label : whiteWinning && flipped ? label : ''}
      </div>

      <div
        className={`relative z-20 w-full text-center px-0.5 py-1.5 text-[10px] font-bold font-mono-ltr leading-none ${
          flipped
            ? !whiteWinning
              ? 'text-[#F4F5EF]'
              : 'text-[#1B231E]'
            : whiteWinning
              ? 'text-[#1B231E]'
              : 'text-[#1B231E]'
        }`}
      >
        {whiteWinning && !flipped ? label : !whiteWinning && flipped ? label : ''}
      </div>
    </div>
  );
};
