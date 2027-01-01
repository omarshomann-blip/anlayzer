import React, { useState } from 'react';
import type { GameAnalysisResult } from '../types/chess';
import { FolderOpen, Trash2 } from 'lucide-react';

interface HistoryPanelProps {
  games: GameAnalysisResult[];
  activeGameId?: string;
  onSelectGame: (game: GameAnalysisResult) => void;
  onDeleteGame: (id: string) => void;
}

const HISTORY_PAGE_SIZE = 20;

export const HistoryPanel: React.FC<HistoryPanelProps> = ({
  games,
  activeGameId,
  onSelectGame,
  onDeleteGame,
}) => {
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);

  if (games.length === 0) {
    return (
      <div className="py-10 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400" data-testid="history-empty">
        <FolderOpen className="w-7 h-7 mx-auto text-slate-400" />
        <p>لا توجد مباريات محللة محفوظة بعد.</p>
        <p>عند إتمام أي تحليل، يُحفظ تلقائياً هنا لفتحه فوراً دون إعادة التحليل.</p>
      </div>
    );
  }

  const visibleGames = games.slice(0, visibleCount);
  const remaining = Math.max(0, games.length - visibleGames.length);

  return (
    <div className="space-y-2 max-h-[440px] overflow-y-auto" data-testid="history-list">
      {visibleGames.map((game) => {
        const isCurrent = game.id === activeGameId;
        const dateText = new Date(game.createdAt).toLocaleDateString('ar-EG', {
          month: 'short',
          day: 'numeric',
        });

        return (
          <div
            key={game.id}
            className={`flex items-center justify-between gap-2 p-2.5 border rounded-[3px] transition-colors ${
              isCurrent
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-600'
                : 'bg-white dark:bg-[#18222D] border-slate-200 dark:border-[#253240] hover:border-emerald-500'
            }`}
          >
            <button
              type="button"
              onClick={() => onSelectGame(game)}
              className="flex-1 text-right min-w-0 space-y-1"
            >
              <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                {game.white.name} ضد {game.black.name}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-1.5">
                <span className="truncate">{game.openingName}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono-ltr">
                  {game.white.accuracy.toFixed(0)}% / {game.black.accuracy.toFixed(0)}%
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono-ltr">عمق {game.depth}</span>
                <span aria-hidden="true">·</span>
                <span>{dateText}</span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => onDeleteGame(game.id)}
              aria-label={`حذف مباراة ${game.white.name} ضد ${game.black.name}`}
              className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 rounded-[2px] shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}

      {remaining > 0 && (
        <button
          type="button"
          data-testid="history-load-more-btn"
          onClick={() => setVisibleCount((prev) => prev + HISTORY_PAGE_SIZE)}
          className="w-full py-2 text-xs font-bold text-[#059669] border border-emerald-600/40 bg-emerald-50/40 dark:bg-emerald-950/20 rounded-[3px] hover:bg-emerald-50 dark:hover:bg-emerald-950/40 transition-colors"
        >
          عرض المزيد ({remaining} متبقية)
        </button>
      )}
    </div>
  );
};
