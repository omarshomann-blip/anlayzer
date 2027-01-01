import React from 'react';
import { CheckCircle2, Eye, Lightbulb, RotateCcw, Target, XCircle } from 'lucide-react';
import {
  formatNextReviewLabelAr,
  type FsrsRating,
  type PuzzleCard,
} from '../review/fsrsPuzzles';

interface PuzzleTrainerPanelProps {
  totalCards: number;
  dueCards: PuzzleCard[];
  activeCard: PuzzleCard | null;
  status: 'idle' | 'solved' | 'wrong';
  attemptedSan?: string;
  hintActive: boolean;
  showLineActive: boolean;
  onStartNextDue: () => void;
  onToggleHint: () => void;
  onShowBestLine: () => void;
  onRate: (rating: FsrsRating) => void;
  onResetCurrent: () => void;
  onExtractFromHistory: () => void;
}

const CLASS_LABEL_AR: Record<string, string> = {
  blunder: 'خطأ فادح',
  miss: 'فرصة ضائعة',
  mistake: 'خطأ',
  inaccuracy: 'غير دقيقة',
};

export const PuzzleTrainerPanel: React.FC<PuzzleTrainerPanelProps> = ({
  totalCards,
  dueCards,
  activeCard,
  status,
  attemptedSan,
  hintActive,
  showLineActive,
  onStartNextDue,
  onToggleHint,
  onShowBestLine,
  onRate,
  onResetCurrent,
  onExtractFromHistory,
}) => {
  return (
    <div className="space-y-3 [overflow-anchor:none]" data-testid="puzzle-trainer-panel">
      {/* Header Stats */}
      <div className="flex items-center justify-between gap-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
          <Target className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
          <span>تدرّب على أخطائك</span>
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <span className="font-mono-ltr font-bold text-amber-700 dark:text-amber-300">
            مستحق اليوم: {dueCards.length}
          </span>
          <span className="text-slate-400">/</span>
          <span className="font-mono-ltr text-slate-600 dark:text-slate-300">
            الإجمالي: {totalCards}
          </span>
        </div>
      </div>

      {totalCards === 0 ? (
        <div className="py-7 text-center space-y-2.5 text-xs text-slate-500 dark:text-slate-400">
          <Target className="w-7 h-7 mx-auto text-emerald-600/70" />
          <p className="font-semibold text-slate-700 dark:text-slate-200">
            لا توجد ألغاز تدريبية بعد
          </p>
          <p className="leading-relaxed">
            كل خطأ فادح أو فرصة ضائعة أو خطأ في مبارياتك المحلّلة يتحوّل تلقائياً إلى بطاقة
            تدريب بنظام التكرار المتباعد (FSRS-lite).
          </p>
          <button
            type="button"
            onClick={onExtractFromHistory}
            className="px-3.5 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
          >
            استخراج الألغاز من السجل المحفوظ
          </button>
        </div>
      ) : !activeCard ? (
        <div className="py-7 text-center space-y-3 text-xs text-slate-600 dark:text-slate-300">
          <CheckCircle2 className="w-7 h-7 mx-auto text-emerald-600" />
          <p className="font-semibold text-slate-800 dark:text-slate-100">
            {dueCards.length > 0
              ? `لديك ${dueCards.length} لغز مستحق للمراجعة اليوم`
              : 'أنهيت جميع الألغاز المستحقة اليوم!'}
          </p>
          <div className="flex items-center justify-center gap-2">
            {dueCards.length > 0 && (
              <button
                type="button"
                onClick={onStartNextDue}
                className="px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
              >
                ابدأ التدريب
              </button>
            )}
            <button
              type="button"
              onClick={onExtractFromHistory}
              className="px-3 py-2 text-xs font-semibold border border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 rounded-[3px] hover:bg-slate-50 dark:hover:bg-[#212D3A]"
            >
              تحديث من السجل
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {/* Active Puzzle Prompt */}
          <div className="bg-white dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-bold text-slate-900 dark:text-slate-100">
                دور {activeCard.playerColor === 'w' ? 'الأبيض' : 'الأسود'} · نقلة #{activeCard.moveNumber}
              </span>
              <span className="text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                {CLASS_LABEL_AR[activeCard.classification] ?? activeCard.classification} ({activeCard.playedSan})
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300">
              العب النقلة الأفضل مباشرة على الرقعة الثابتة لتجاوز هذا الموقف.
            </p>
            <div className="flex flex-wrap gap-1.5 pt-1">
              <button
                type="button"
                onClick={onToggleHint}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold border rounded-[2px] ${
                  hintActive
                    ? 'bg-amber-100 dark:bg-amber-950/50 border-amber-400 text-amber-900 dark:text-amber-200'
                    : 'bg-slate-50 dark:bg-[#18222D] border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200'
                }`}
              >
                <Lightbulb className="w-3.5 h-3.5" />
                تلميح
              </button>
              <button
                type="button"
                onClick={onShowBestLine}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold border rounded-[2px] ${
                  showLineActive
                    ? 'bg-emerald-100 dark:bg-emerald-950/50 border-emerald-500 text-emerald-900 dark:text-emerald-200'
                    : 'bg-slate-50 dark:bg-[#18222D] border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                عرض أفضل خط
              </button>
              {status === 'wrong' && (
                <button
                  type="button"
                  onClick={onResetCurrent}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold border border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 rounded-[2px]"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  إعادة المحاولة
                </button>
              )}
            </div>
          </div>

          {/* Feedback Banner */}
          {status === 'solved' && (
            <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-700 rounded-[3px] text-xs text-emerald-900 dark:text-emerald-100 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                إجابة صحيحة! ({attemptedSan || activeCard.bestMoveSan})
              </div>
              <p className="text-[11px] leading-relaxed">{activeCard.explanationAr}</p>
            </div>
          )}

          {status === 'wrong' && (
            <div className="p-2.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] text-xs text-rose-900 dark:text-rose-100 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <XCircle className="w-4 h-4 text-rose-600" />
                ليست الأدق ({attemptedSan}) — حاول مجدداً أو اطلب تلميحاً.
              </div>
            </div>
          )}

          {showLineActive && (
            <div className="p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-emerald-200 dark:border-emerald-800/70 rounded-[3px] text-xs space-y-1">
              <div className="font-semibold text-emerald-800 dark:text-emerald-300">
                الخط الأفضل: <span className="font-mono-ltr" dir="ltr">{activeCard.pvLineSan.join(' ')}</span>
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                {activeCard.explanationAr}
              </p>
            </div>
          )}

          {/* 4 FSRS-lite Rating Buttons */}
          {(status === 'solved' || showLineActive) && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                قيّم سهولة التذكّر لجدولة المراجعة القادمة (FSRS-lite):
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {(
                  [
                    { id: 'again', label: 'نسيتها', hint: '10 د', cls: 'border-rose-300 text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100' },
                    { id: 'hard', label: 'صعبة', hint: formatNextReviewLabelAr(Math.max(1, Math.round(Math.max(1, activeCard.stabilityDays) * 1.2))), cls: 'border-amber-300 text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100' },
                    { id: 'good', label: 'جيدة', hint: formatNextReviewLabelAr(activeCard.reviewCount === 0 ? 1 : Math.max(1, Math.round(activeCard.stabilityDays * (1.65 + (10 - activeCard.difficulty) * 0.1)))), cls: 'border-emerald-300 text-emerald-900 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100' },
                    { id: 'easy', label: 'سهلة', hint: formatNextReviewLabelAr(activeCard.reviewCount === 0 ? 4 : Math.max(3, Math.round(activeCard.stabilityDays * (2.25 + (10 - activeCard.difficulty) * 0.14)))), cls: 'border-sky-300 text-sky-900 dark:text-sky-200 bg-sky-50 dark:bg-sky-950/40 hover:bg-sky-100' },
                  ] as const
                ).map((btn) => (
                  <button
                    key={btn.id}
                    type="button"
                    onClick={() => onRate(btn.id)}
                    className={`px-2 py-2 border rounded-[2px] text-center transition-colors ${btn.cls}`}
                  >
                    <div className="text-[11px] font-bold">{btn.label}</div>
                    <div className="text-[10px] font-mono-ltr opacity-80">{btn.hint}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="text-[10px] text-slate-500 dark:text-slate-400 flex items-center justify-between pt-1">
            <span>عدد المراجعات: {activeCard.reviewCount}</span>
            <span>الثبات: {activeCard.stabilityDays} يوم · الصعوبة: {activeCard.difficulty}</span>
          </div>
        </div>
      )}
    </div>
  );
};
