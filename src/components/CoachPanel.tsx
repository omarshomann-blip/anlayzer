import React from 'react';
import type {
  AnalyzedMove,
  CoachExplanation,
  PositionEval,
} from '../types/chess';
import { CLASSIFICATION_META } from '../engine/tacticalTags';
import { formatEvalDisplay } from '../engine/evalMath';
import {
  ChevronDown,
  ChevronUp,
  Compass,
  Eye,
  GitBranch,
  MessageSquareText,
  RotateCcw,
  StepBack,
  StepForward,
  Terminal,
  X,
} from 'lucide-react';

interface CoachPanelProps {
  currentAnalyzedMove: AnalyzedMove | null;
  liveEval: PositionEval | null;
  isLiveSearching: boolean;
  isExploreMode: boolean;
  onToggleExploreMode: () => void;
  retryState: {
    active: boolean;
    status: 'idle' | 'wrong' | 'solved';
    attemptedSan?: string;
  };
  onStartRetry: () => void;
  onCancelRetry: () => void;
  showLineState: {
    active: boolean;
    pvSan: string[];
    stepIndex: number;
  };
  onStartShowLine: () => void;
  onStepShowLine: (delta: number) => void;
  onExitShowLine: () => void;
  coachState: {
    loading: boolean;
    explanation: CoachExplanation | null;
    error: string | null;
  };
  onExplainMove: () => void;
}

export const CoachPanel: React.FC<CoachPanelProps> = ({
  currentAnalyzedMove,
  liveEval,
  isLiveSearching,
  isExploreMode,
  onToggleExploreMode,
  retryState,
  onStartRetry,
  onCancelRetry,
  showLineState,
  onStartShowLine,
  onStepShowLine,
  onExitShowLine,
  coachState,
  onExplainMove,
}) => {
  const canRetry =
    currentAnalyzedMove &&
    (currentAnalyzedMove.classification === 'inaccuracy' ||
      currentAnalyzedMove.classification === 'mistake' ||
      currentAnalyzedMove.classification === 'miss' ||
      currentAnalyzedMove.classification === 'blunder');

  const clsMeta = currentAnalyzedMove
    ? CLASSIFICATION_META[currentAnalyzedMove.classification]
    : null;
  const [rawProofOpen, setRawProofOpen] = React.useState(false);

  const fmtWhiteScore = (cp: number | null | undefined, mate: number | null | undefined) => {
    if (mate !== null && mate !== undefined) {
      if (mate === 0) return (cp ?? 0) >= 0 ? '#+' : '#-';
      return mate > 0 ? `M${mate}` : `-M${Math.abs(mate)}`;
    }
    if (cp !== null && cp !== undefined && Number.isFinite(cp)) {
      return `${cp > 0 ? '+' : ''}${(cp / 100).toFixed(2)}`;
    }
    return '—';
  };

  return (
    <div className="space-y-3" data-testid="coach-panel">
      {/* Mode Switchers: Free Explore + Show Line + Retry Mistake */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onToggleExploreMode}
          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-[3px] transition-colors whitespace-nowrap ${
            isExploreMode
              ? 'bg-emerald-700 border-emerald-700 text-white'
              : 'bg-white dark:bg-[#18222D] border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 hover:border-emerald-600'
          }`}
        >
          <Compass className="w-3.5 h-3.5" />
          {isExploreMode ? 'إنهاء الاستكشاف الحر' : 'استكشاف حر'}
        </button>

        {currentAnalyzedMove && currentAnalyzedMove.bestPvSan.length > 0 && !isExploreMode && (
          <button
            type="button"
            onClick={showLineState.active ? onExitShowLine : onStartShowLine}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-[3px] transition-colors whitespace-nowrap ${
              showLineState.active
                ? 'bg-slate-800 dark:bg-slate-200 text-white dark:text-slate-900 border-slate-800'
                : 'bg-white dark:bg-[#18222D] border-slate-300 dark:border-[#2C3B4B] text-slate-700 dark:text-slate-200 hover:border-emerald-600'
            }`}
          >
            <GitBranch className="w-3.5 h-3.5" />
            {showLineState.active ? 'العودة للمباراة' : 'عرض التفريع'}
          </button>
        )}

        {canRetry && !isExploreMode && !showLineState.active && (
          <button
            type="button"
            onClick={retryState.active ? onCancelRetry : onStartRetry}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-[3px] transition-colors whitespace-nowrap ${
              retryState.active
                ? 'bg-amber-600 border-amber-600 text-white'
                : 'bg-white dark:bg-[#18222D] border-amber-500/70 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30'
            }`}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {retryState.active ? 'إلغاء المحاولة' : 'إعادة المحاولة'}
          </button>
        )}
      </div>

      {/* Retry Mistake Interactive Card */}
      {retryState.active && currentAnalyzedMove && (
        <div
          className="bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700/60 rounded-[3px] p-3 text-xs space-y-2"
          data-testid="retry-banner"
        >
          <div className="flex items-center justify-between">
            <span className="font-bold text-amber-900 dark:text-amber-200">
              وضع إعادة المحاولة — ابحث عن النقلة الأفضل على الرقعة
            </span>
            <button
              type="button"
              onClick={onCancelRetry}
              aria-label="إغلاق وضع إعادة المحاولة"
              className="text-amber-700 dark:text-amber-300 hover:text-amber-900"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          {retryState.status === 'idle' && (
            <p className="text-amber-800 dark:text-amber-300">
              تم إخفاء الحل. حرّك القطعة المناسبة على الرقعة لإيجاد النقلة الأفضل بدلاً من{' '}
              <span className="font-mono-ltr font-semibold">{currentAnalyzedMove.san}</span>.
            </p>
          )}
          {retryState.status === 'wrong' && (
            <p className="text-rose-700 dark:text-rose-300 font-medium">
              النقلة <span className="font-mono-ltr font-bold">{retryState.attemptedSan}</span> ليست الأدق. حاول مجدداً!
            </p>
          )}
          {retryState.status === 'solved' && (
            <p className="text-emerald-700 dark:text-emerald-300 font-semibold">
              أحسنت! <span className="font-mono-ltr">{currentAnalyzedMove.bestMoveSan}</span> هي النقلة الأفضل فعلاً.
            </p>
          )}
        </div>
      )}

      {/* Show Line Interactive Stepper */}
      {showLineState.active && (
        <div
          className="bg-white dark:bg-[#18222D] border border-emerald-500/60 rounded-[3px] p-3 text-xs space-y-2.5"
          data-testid="show-line-bar"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
              <Eye className="w-3.5 h-3.5" />
              معاينة أفضل تفريع للمحرك (دون تعديل المباراة)
            </span>
            <button
              type="button"
              onClick={onExitShowLine}
              className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 underline"
            >
              إغلاق
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 font-mono-ltr" dir="ltr">
            {showLineState.pvSan.map((san, idx) => (
              <span
                key={`${san}-${idx}`}
                className={`px-2 py-0.5 border rounded-[2px] ${
                  idx < showLineState.stepIndex
                    ? 'bg-emerald-700 text-white border-emerald-700'
                    : 'bg-slate-50 dark:bg-[#111820] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                }`}
              >
                {san}
              </span>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onStepShowLine(-1)}
              disabled={showLineState.stepIndex <= 0}
              className="flex items-center gap-1 px-2.5 py-1 border border-slate-300 dark:border-slate-600 rounded-[3px] disabled:opacity-40 hover:bg-slate-50 dark:hover:bg-[#212D3A]"
            >
              <StepForward className="w-3.5 h-3.5" />
              السابق
            </button>
            <button
              type="button"
              onClick={() => onStepShowLine(1)}
              disabled={showLineState.stepIndex >= showLineState.pvSan.length}
              className="flex items-center gap-1 px-2.5 py-1 bg-emerald-700 text-white rounded-[3px] disabled:opacity-40 hover:bg-emerald-800"
            >
              التالي
              <StepBack className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Current Analyzed Move Evaluation Card */}
      {currentAnalyzedMove && !isExploreMode && !retryState.active && (
        <div className="bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 space-y-2.5 min-h-[124px] [overflow-anchor:none]">
          <div className="flex items-center justify-between gap-2 min-h-[44px]">
            <div className="flex items-center gap-2 min-w-0">
              {clsMeta && (
                <span
                  className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white shrink-0"
                  style={{ backgroundColor: clsMeta.colorHex }}
                >
                  {clsMeta.symbol}
                </span>
              )}
              <div className="min-w-0">
                <div className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <span className="font-mono-ltr">
                    {currentAnalyzedMove.moveNumber}
                    {currentAnalyzedMove.color === 'w' ? '.' : '...'} {currentAnalyzedMove.san}
                  </span>
                  <span className={`text-xs font-semibold ${clsMeta?.textClass}`}>
                    {clsMeta?.labelAr}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-2">
                  <span>الدقة: <span className="font-mono-ltr font-semibold">{currentAnalyzedMove.moveAccuracy.toFixed(0)}%</span></span>
                  <span aria-hidden="true">·</span>
                  <span>فقد الفوز: <span className="font-mono-ltr font-semibold">{currentAnalyzedMove.winLoss.toFixed(1)}%</span></span>
                </div>
              </div>
            </div>

            <div className="text-left shrink-0">
              <div className="text-xs font-mono-ltr font-bold px-2 py-1 min-w-[46px] text-center bg-slate-100 dark:bg-[#111820] border border-slate-200 dark:border-[#283544] rounded-[2px] text-slate-800 dark:text-slate-100">
                {formatEvalDisplay(currentAnalyzedMove.scoreAfter)}
              </div>
            </div>
          </div>

          {currentAnalyzedMove.bestMoveSan && currentAnalyzedMove.bestMoveSan !== currentAnalyzedMove.san && (
            <div className="text-xs text-slate-600 dark:text-slate-300 flex items-center gap-2 pt-1 border-t border-slate-100 dark:border-[#222F3D]">
              <span>الأفضل:</span>
              <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
                {currentAnalyzedMove.bestMoveSan}
              </span>
              {currentAnalyzedMove.bestPvSan.length > 1 && (
                <span className="font-mono-ltr text-[11px] text-slate-400 truncate">
                  {currentAnalyzedMove.bestPvSan.slice(1, 4).join(' ')}
                </span>
              )}
            </div>
          )}

          {(currentAnalyzedMove.confidence ||
            currentAnalyzedMove.engineChoiceRank !== undefined ||
            (currentAnalyzedMove.sharpness !== null && currentAnalyzedMove.sharpness !== undefined) ||
            (currentAnalyzedMove.goodAlternativesCount !== null &&
              currentAnalyzedMove.goodAlternativesCount !== undefined)) && (
            <div
              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] pt-1 border-t border-slate-100 dark:border-[#222F3D]"
              data-testid="move-v4-metrics"
            >
              {currentAnalyzedMove.confidence && (
                <span
                  className={`px-1.5 py-0.5 font-semibold rounded-[2px] border ${
                    currentAnalyzedMove.confidence === 'high'
                      ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                      : currentAnalyzedMove.confidence === 'medium'
                        ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300'
                        : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-300'
                  }`}
                >
                  ثقة:{' '}
                  {currentAnalyzedMove.confidence === 'high'
                    ? 'عالية'
                    : currentAnalyzedMove.confidence === 'medium'
                      ? 'متوسطة'
                      : 'متأرجحة'}
                </span>
              )}
              {currentAnalyzedMove.engineChoiceRank !== undefined && (
                <span className="text-slate-600 dark:text-slate-300 font-mono-ltr" dir="ltr">
                  Rank:{' '}
                  <strong className="text-slate-800 dark:text-slate-100">
                    {currentAnalyzedMove.engineChoiceRank !== null
                      ? `#${currentAnalyzedMove.engineChoiceRank}`
                      : '>4'}
                  </strong>
                </span>
              )}
              {currentAnalyzedMove.sharpness !== null &&
                currentAnalyzedMove.sharpness !== undefined && (
                  <span className="text-slate-600 dark:text-slate-300">
                    الحدة:{' '}
                    <strong className="font-mono-ltr text-slate-800 dark:text-slate-100">
                      {currentAnalyzedMove.sharpness}
                    </strong>
                  </span>
                )}
              {currentAnalyzedMove.goodAlternativesCount !== null &&
                currentAnalyzedMove.goodAlternativesCount !== undefined && (
                  <span className="text-slate-600 dark:text-slate-300">
                    بدائل جيدة:{' '}
                    <strong className="font-mono-ltr text-slate-800 dark:text-slate-100">
                      {currentAnalyzedMove.goodAlternativesCount}
                    </strong>
                  </span>
                )}
            </div>
          )}

          {/* 3-Line Deterministic Coach Card (Schema 4.0 server or v3.0 fallback) */}
          {(currentAnalyzedMove.explanationLines && currentAnalyzedMove.explanationLines.length > 0
            ? {
                line1Ar: currentAnalyzedMove.explanationLines[0] ?? '',
                line2Ar: currentAnalyzedMove.explanationLines[1] ?? '',
                line3Ar: currentAnalyzedMove.explanationLines[2] ?? '',
              }
            : currentAnalyzedMove.coachCard) && (() => {
            const card =
              currentAnalyzedMove.explanationLines && currentAnalyzedMove.explanationLines.length > 0
                ? {
                    line1Ar: currentAnalyzedMove.explanationLines[0] ?? '',
                    line2Ar: currentAnalyzedMove.explanationLines[1] ?? '',
                    line3Ar: currentAnalyzedMove.explanationLines[2] ?? '',
                  }
                : currentAnalyzedMove.coachCard!;
            return (
              <div
                className="p-2.5 bg-[#F6F8F5] dark:bg-[#121A22] border border-slate-200 dark:border-[#263442] rounded-[3px] text-[11px] leading-relaxed text-slate-700 dark:text-slate-200 space-y-1"
                data-testid="coach-card-3lines"
              >
                <p className="font-semibold text-slate-900 dark:text-slate-100">{card.line1Ar}</p>
                {card.line2Ar && <p>{card.line2Ar}</p>}
                {card.line3Ar && (
                  <p className="text-emerald-800 dark:text-emerald-300 font-medium">{card.line3Ar}</p>
                )}
              </div>
            );
          })()}

          {currentAnalyzedMove.tablebaseVerdictAr && !currentAnalyzedMove.coachCard?.line3Ar.includes('جدول النهايات') && (
            <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
              {currentAnalyzedMove.tablebaseVerdictAr}
            </div>
          )}

          {/* Programmatic Tactical Tags (Schema 3.0 or fallback) */}
          {(currentAnalyzedMove.tacticTags22 && currentAnalyzedMove.tacticTags22.length > 0) ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600 dark:text-slate-300 pt-0.5" data-testid="coach-tactics-tags">
              {currentAnalyzedMove.tacticTags22.map((tag, idx) => (
                <React.Fragment key={`${tag.id}-${tag.origin ?? 'local'}-${idx}`}>
                  {idx > 0 && <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>}
                  <span
                    title={tag.detailAr || (tag.origin === 'refutation' ? 'ثغرة ضمن الرد على النقلة' : undefined)}
                    className={
                      tag.severity === 'critical'
                        ? 'text-rose-700 dark:text-rose-300 font-semibold'
                        : tag.severity === 'positive'
                          ? 'text-emerald-700 dark:text-emerald-300 font-medium'
                          : tag.severity === 'warning'
                            ? 'text-amber-700 dark:text-amber-300 font-medium'
                            : 'text-slate-600 dark:text-slate-300'
                    }
                  >
                    {tag.origin === 'refutation' ? `رد: ${tag.labelAr}` : tag.labelAr}
                  </span>
                </React.Fragment>
              ))}
            </div>
          ) : currentAnalyzedMove.tacticalTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600 dark:text-slate-300 pt-1">
              {currentAnalyzedMove.tacticalTags.map((tag, idx) => (
                <React.Fragment key={tag.id}>
                  {idx > 0 && <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>}
                  <span
                    className={
                      tag.severity === 'critical'
                        ? 'text-rose-700 dark:text-rose-300 font-semibold'
                        : tag.severity === 'positive'
                          ? 'text-emerald-700 dark:text-emerald-300 font-medium'
                          : tag.severity === 'warning'
                            ? 'text-amber-700 dark:text-amber-300 font-medium'
                            : 'text-slate-600 dark:text-slate-300'
                    }
                  >
                    {tag.label}
                  </span>
                </React.Fragment>
              ))}
            </div>
          )}

          {/* On-Demand Explain Move Button */}
          <div className="pt-2 border-t border-slate-100 dark:border-[#222F3D] space-y-2">
            <button
              type="button"
              onClick={onExplainMove}
              disabled={coachState.loading}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white rounded-[3px] transition-colors"
            >
              <MessageSquareText className="w-3.5 h-3.5" />
              {coachState.loading ? 'جارٍ إعداد الشرح...' : 'اشرح النقلة'}
            </button>

            {coachState.explanation && (
              <div
                className="p-2.5 bg-[#F6F8F5] dark:bg-[#121A22] border border-slate-200 dark:border-[#263442] rounded-[3px] text-xs leading-relaxed text-slate-800 dark:text-slate-200"
                data-testid="coach-explanation"
              >
                <p>{coachState.explanation.text}</p>
                <div className="mt-1.5 text-[10px] text-slate-400 dark:text-slate-500">
                  شرح حتمي مستخلص من أرقام Stockfish والفرق المادي والخط البديل
                </div>
              </div>
            )}

            {coachState.error && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{coachState.error}</p>
            )}
          </div>

          {/* Collapsible Raw Engine Proof (Schema 4.3) */}
          <div className="pt-2 border-t border-slate-100 dark:border-[#222F3D] [overflow-anchor:none]">
            <button
              type="button"
              onClick={() => setRawProofOpen((o) => !o)}
              aria-expanded={rawProofOpen}
              data-testid="raw-engine-proof-toggle"
              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 text-[11px] font-semibold bg-[#F6F8F5] dark:bg-[#121A22] hover:bg-emerald-50/70 dark:hover:bg-emerald-950/30 border border-slate-200 dark:border-[#263442] rounded-[3px] text-slate-700 dark:text-slate-200 transition-colors"
            >
              <span className="flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                <span>الدليل الخام من المحرك</span>
              </span>
              {rawProofOpen ? (
                <ChevronUp className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              )}
            </button>

            {rawProofOpen && (
              <div
                className="mt-2 p-2.5 bg-[#F6F8F5] dark:bg-[#121A22] border border-slate-200 dark:border-[#263442] rounded-[3px] text-[10px] space-y-1.5 [overflow-anchor:none]"
                data-testid="raw-engine-proof-panel"
              >
                {currentAnalyzedMove.rawEngineProof ? (() => {
                  const proof = currentAnalyzedMove.rawEngineProof;
                  const ruleCode = currentAnalyzedMove.classificationRuleCode ?? proof.classificationRuleCode;
                  return (
                    <>
                      <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-mono-ltr text-slate-700 dark:text-slate-200" dir="ltr">
                        <div className="truncate">
                          <span className="text-slate-400 dark:text-slate-500">src: </span>
                          <span className="font-semibold text-emerald-700 dark:text-emerald-400">{proof.source}</span>
                        </div>
                        <div className="truncate">
                          <span className="text-slate-400 dark:text-slate-500">best: </span>
                          <span className="font-semibold">{proof.bestMoveSan ?? proof.bestMoveUci ?? '—'}</span>
                        </div>
                        <div>
                          <span className="text-slate-400 dark:text-slate-500">beforeW: </span>
                          <span className="font-semibold">{fmtWhiteScore(proof.evalBeforeWhiteCp, proof.evalBeforeWhiteMate)}</span>
                        </div>
                        <div>
                          <span className="text-slate-400 dark:text-slate-500">afterW: </span>
                          <span className="font-semibold">{fmtWhiteScore(proof.evalAfterWhiteCp, proof.evalAfterWhiteMate)}</span>
                        </div>
                        <div>
                          <span className="text-slate-400 dark:text-slate-500">nodes: </span>
                          <span className="font-semibold">
                            {proof.nodesUsed !== null ? proof.nodesUsed.toLocaleString() : '—'}
                            {proof.nodeLimitedHit ? ' ✓' : ''}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400 dark:text-slate-500">depth/time: </span>
                          <span className="font-semibold">
                            d={proof.depthReached ?? '—'} · {proof.timeMs !== null ? `${proof.timeMs}ms` : '—'}
                          </span>
                        </div>
                      </div>

                      {ruleCode && (
                        <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200/70 dark:border-[#222F3D] text-[10px]">
                          <span className="text-slate-500 dark:text-slate-400">قاعدة التصنيف:</span>
                          <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100" dir="ltr">
                            {ruleCode}
                          </span>
                        </div>
                      )}

                      {proof.playedMoveEvalMethod && (
                        <div className="flex items-center justify-between gap-2 text-[10px]">
                          <span className="text-slate-500 dark:text-slate-400">طريقة تقييم النقلة:</span>
                          <span className="font-mono-ltr text-slate-700 dark:text-slate-200" dir="ltr">
                            {proof.playedMoveEvalMethod}
                          </span>
                        </div>
                      )}

                      {proof.top3PVs && proof.top3PVs.length > 0 && (
                        <div className="pt-1 border-t border-slate-200/70 dark:border-[#222F3D] space-y-1">
                          <div className="text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                            أفضل {proof.top3PVs.length} خطوط (منظور الأبيض):
                          </div>
                          {proof.top3PVs.slice(0, 3).map((pvLine) => (
                            <div
                              key={pvLine.multipv}
                              className="flex items-center justify-between gap-2 font-mono-ltr text-[10px] bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px] px-1.5 py-1"
                              dir="ltr"
                            >
                              <span className="truncate text-slate-700 dark:text-slate-200">
                                #{pvLine.multipv}{' '}
                                {(pvLine.pvSan && pvLine.pvSan.length > 0 ? pvLine.pvSan : pvLine.pvUci ?? [])
                                  .slice(0, 5)
                                  .join(' ')}
                              </span>
                              <span className="font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                                {fmtWhiteScore(pvLine.cpWhite, pvLine.mateWhite)}
                                {pvLine.depth ? ` (d${pvLine.depth})` : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  );
                })() : (
                  <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                    هذا التقرير من مخطط سابق لا يتضمن سجل الدليل الخام (rawEngineProof). أعد تحليل المباراة لإصدار 4.3 لعرض تفاصيل المحرك والعقد وأفضل 3 خطوط.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Live Cloud Engine Lines (shown in Free Explore or anytime liveEval exists) */}
      {(isExploreMode || liveEval) && (
        <div className="bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800 dark:text-slate-100">
              خطوط التحليل السحابي الحية
            </span>
            <span className="font-mono-ltr text-[11px] text-slate-500 dark:text-slate-400">
              {isLiveSearching
                ? 'يبحث...'
                : liveEval
                  ? `عمق ${liveEval.depth}`
                  : 'جاهز'}
            </span>
          </div>

          {liveEval && liveEval.lines.length > 0 ? (
            <div className="space-y-1.5">
              {liveEval.lines.map((line) => (
                <div
                  key={line.multipv}
                  className="flex items-center justify-between gap-2 text-xs py-1 border-b border-slate-100 dark:border-[#222F3D] last:border-b-0"
                >
                  <span className="font-mono-ltr text-slate-700 dark:text-slate-200 truncate">
                    {(line.movesSan && line.movesSan.length > 0 ? line.movesSan : line.movesUci).slice(0, 5).join(' ')}
                  </span>
                  <span className="font-mono-ltr font-bold px-1.5 py-0.5 bg-slate-100 dark:bg-[#111820] rounded-[2px] text-slate-800 dark:text-slate-100 shrink-0">
                    {formatEvalDisplay(line.score)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              حرّك أي قطعة على الرقعة لعرض التقييم السحابي الحي وأفضل التفريعات.
            </p>
          )}
        </div>
      )}
    </div>
  );
};
