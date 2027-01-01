import React, { useEffect, useMemo, useState } from 'react';
import type { GameAnalysisResult, MoveClassification } from '../types/chess';
import type {
  ComprehensiveReviewReport,
  ImprovementPlayerFilter,
} from '../review/types';
import {
  buildSanitizedDiagnosticExport,
  buildSingleMoveAuditJson,
} from '../review/auditor';
import { PROVIDER_AR_LABELS } from '../review/engineMeta';
import { runFullCalibrationSelfTest, CalibrationSelfTestReport } from '../review/selfTest';
import { CLASSIFICATION_META } from '../engine/tacticalTags';
import { EvalChart } from './EvalChart';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  FlaskConical,
  Gauge,
  PlayCircle,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Target,
  TrendingUp,
  XCircle,
} from 'lucide-react';

interface ReviewSummaryProps {
  analysis: GameAnalysisResult;
  currentPly: number;
  userColorHint?: 'w' | 'b' | null;
  onSelectPly: (ply: number) => void;
  onStartRetryAtPly?: (ply: number) => void;
}

const ORDERED_CLASSIFICATIONS: MoveClassification[] = [
  'brilliant',
  'great',
  'best',
  'excellent',
  'good',
  'book',
  'inaccuracy',
  'mistake',
  'miss',
  'blunder',
];

async function copyJsonSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const ReviewSummary: React.FC<ReviewSummaryProps> = ({
  analysis,
  currentPly,
  userColorHint = null,
  onSelectPly,
  onStartRetryAtPly,
}) => {
  const report: ComprehensiveReviewReport | undefined = analysis.reviewReport;
  const criticalMoves = analysis.moves.filter((m) => analysis.criticalPlies.includes(m.ply));

  const [rawOpen, setRawOpen] = useState(false);
  const [diagCopied, setDiagCopied] = useState(false);
  const [compactDiagCopied, setCompactDiagCopied] = useState(false);
  const [singleMoveCopied, setSingleMoveCopied] = useState(false);
  const [improvementFilter, setImprovementFilter] = useState<ImprovementPlayerFilter>(
    userColorHint === 'b' ? 'black' : 'white',
  );
  const [selfTestResult, setSelfTestResult] = useState<{
    report: CalibrationSelfTestReport;
    durationMs: number;
  } | null>(null);

  useEffect(() => {
    setImprovementFilter(userColorHint === 'b' ? 'black' : 'white');
  }, [report?.id, userColorHint]);

  const scopedImprovementPoints = useMemo(() => {
    if (!report) return null;
    return report.improvementPointsByPlayer?.[improvementFilter] ?? report.improvementPoints;
  }, [improvementFilter, report]);

  const accuracyBlocked = report?.audit.accuracyBlocked ?? false;

  const formatAcc = (val: number | null | undefined) => {
    if (accuracyBlocked || val === null || val === undefined) return '—';
    return `${val.toFixed(1)}%`;
  };

  const formatPhase = (val: number | null | undefined) => {
    if (accuracyBlocked || val === null || val === undefined) return '—';
    return `${val.toFixed(1)}%`;
  };

  const currentCriticalIndex = useMemo(() => {
    if (criticalMoves.length === 0) return -1;
    return criticalMoves.findIndex((m) => m.ply === currentPly);
  }, [criticalMoves, currentPly]);

  const activeCriticalMove =
    currentCriticalIndex >= 0 ? criticalMoves[currentCriticalIndex] : null;

  const handleGuidedReviewStep = () => {
    if (criticalMoves.length === 0) return;
    if (currentCriticalIndex === -1 || currentCriticalIndex >= criticalMoves.length - 1) {
      onSelectPly(criticalMoves[0].ply);
    } else {
      onSelectPly(criticalMoves[currentCriticalIndex + 1].ply);
    }
  };

  const handleCopyDiagnosticJson = async () => {
    if (!report) return;
    const payload = buildSanitizedDiagnosticExport(report);
    const ok = await copyJsonSafe(JSON.stringify(payload, null, 2));
    if (ok) {
      setDiagCopied(true);
      window.setTimeout(() => setDiagCopied(false), 2500);
    }
  };

  const handleCopyCompactDiagnosticJson = async () => {
    if (!report) return;
    const payload = buildSanitizedDiagnosticExport(report, { compactOnly: true });
    const ok = await copyJsonSafe(JSON.stringify(payload, null, 2));
    if (ok) {
      setCompactDiagCopied(true);
      window.setTimeout(() => setCompactDiagCopied(false), 2500);
    }
  };

  const handleCopySingleMoveJson = async () => {
    if (!report) return;
    const targetPly = currentPly > 0 ? currentPly : (report.moves[0]?.ply ?? 1);
    const movePayload = buildSingleMoveAuditJson(report, targetPly);
    if (!movePayload) return;
    const ok = await copyJsonSafe(JSON.stringify(movePayload, null, 2));
    if (ok) {
      setSingleMoveCopied(true);
      window.setTimeout(() => setSingleMoveCopied(false), 2500);
    }
  };

  const handleRunSelfTest = async () => {
    const t0 = performance.now();
    const reportRes = await runFullCalibrationSelfTest();
    const durationMs = Math.max(1, Math.round(performance.now() - t0));
    setSelfTestResult({ report: reportRes, durationMs });
  };

  // Raw positions to inspect: first 5 (0..4) + any flagged indices
  const inspectedPositions = useMemo(() => {
    if (!report) return [];
    const indices = new Set<number>();
    for (let i = 0; i < Math.min(5, report.positions.length); i++) {
      indices.add(i);
    }
    for (const fIdx of report.audit.flaggedPositionIndices) {
      if (fIdx >= 0 && fIdx < report.positions.length) {
        indices.add(fIdx);
      }
    }
    return Array.from(indices)
      .sort((a, b) => a - b)
      .map((idx) => {
        const pos = report.positions[idx];
        const moveAfter = idx > 0 ? report.moves[idx - 1] : null;
        return { pos, moveAfter };
      });
  }, [report]);

  const whiteCapsPrimary = report
    ? (report.white?.calibratedAccuracy ?? report.white?.accuracyComparison?.calibratedAccuracy ?? report.white?.accuracy ?? analysis.white.accuracy)
    : analysis.white.accuracy;
  const blackCapsPrimary = report
    ? (report.black?.calibratedAccuracy ?? report.black?.accuracyComparison?.calibratedAccuracy ?? report.black?.accuracy ?? analysis.black.accuracy)
    : analysis.black.accuracy;
  const whiteAccDisplay = report
    ? formatAcc(whiteCapsPrimary)
    : `${analysis.white.accuracy.toFixed(1)}%`;
  const blackAccDisplay = report
    ? formatAcc(blackCapsPrimary)
    : `${analysis.black.accuracy.toFixed(1)}%`;
  const whiteMatchRating = report
    ? (report.white.matchPerformanceRating ?? report.white.estimatedRating)
    : null;
  const blackMatchRating = report
    ? (report.black.matchPerformanceRating ?? report.black.estimatedRating)
    : null;

  const wForced = report?.white.forcedCount ?? 0;
  const bForced = report?.black.forcedCount ?? 0;

  return (
    <div className="space-y-4" data-testid="review-summary">
      {/* Blocked Accuracy Alert */}
      {accuracyBlocked && report?.audit.accuracyBlockedReasonAr && (
        <div
          className="p-2.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] flex items-start gap-2 text-xs text-rose-900 dark:text-rose-200"
          data-testid="accuracy-blocked-banner"
        >
          <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
          <div>
            <div className="font-bold">تم إيقاف احتساب الدقة بسبب نقص بيانات التقييم</div>
            <p className="mt-0.5 text-[11px]">{report.audit.accuracyBlockedReasonAr}</p>
          </div>
        </div>
      )}

      {/* Accuracy Cards: White on Right (first grid item in RTL), Black on Left (second grid item in RTL) */}
      <div className="grid grid-cols-2 gap-2.5">
        {/* White Accuracy Card (Right in RTL) */}
        <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-3">
          <div className="flex items-center justify-between gap-2 mb-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-3.5 h-3.5 rounded-[2px] bg-[#F4F5EF] border border-slate-400 shrink-0" />
              <span className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                {analysis.white.name}
              </span>
            </div>
            <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 shrink-0">أبيض</span>
          </div>
          <div className="flex items-baseline gap-1.5">
            <div className="text-2xl font-bold font-mono-ltr text-emerald-700 dark:text-emerald-400" data-testid="white-accuracy-value">
              {whiteAccDisplay}
            </div>
            <span className="text-[10px] font-semibold text-emerald-700/80 dark:text-emerald-300/80">CAPS</span>
          </div>
          {report && whiteMatchRating !== null && !accuracyBlocked && (
            <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 mt-0.5" data-testid="white-estimated-rating">
              تقييم أداء المباراة:{' '}
              <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
                ~{whiteMatchRating}
              </span>
            </div>
          )}
          {report && (
            <div className="text-[10px] font-mono-ltr text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap gap-x-1.5 leading-snug" dir="ltr">
              <span>Lichess {formatAcc(report.white.lichessAccuracy)}</span>
              <span>· متوازن {formatAcc(report.white.balancedAccuracy)}</span>
              <span>· ACPL {report.white.acpl ?? '—'}</span>
            </div>
          )}
          <div className="mt-2 pt-2 border-t border-slate-200/70 dark:border-[#23303E] grid grid-cols-3 gap-1 text-[11px] text-slate-600 dark:text-slate-300">
            <div>
              <div className="text-slate-400 dark:text-slate-500 text-[10px]">
                افتتاح ({report?.white.openingMoves ?? 0})
              </div>
              <div className="font-mono-ltr font-semibold">{formatPhase(report ? report.white.openingAccuracy : analysis.white.phaseAccuracy.opening)}</div>
            </div>
            <div>
              <div className="text-slate-400 dark:text-slate-500 text-[10px]">
                وسط ({report?.white.middlegameMoves ?? 0})
              </div>
              <div className="font-mono-ltr font-semibold">{formatPhase(report ? report.white.middlegameAccuracy : analysis.white.phaseAccuracy.middlegame)}</div>
            </div>
            <div>
              <div className="text-slate-400 dark:text-slate-500 text-[10px]">
                نهاية ({report?.white.endgameMoves ?? 0})
              </div>
              <div className="font-mono-ltr font-semibold">{formatPhase(report ? report.white.endgameAccuracy : analysis.white.phaseAccuracy.endgame)}</div>
            </div>
          </div>
        </div>

        {/* Black Accuracy Card (Left in RTL) */}
        <div className="bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#23303E] rounded-[3px] p-3">
          <div className="flex items-center justify-between gap-2 mb-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-3.5 h-3.5 rounded-[2px] bg-[#222830] border border-slate-500 shrink-0" />
              <span className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                {analysis.black.name}
              </span>
            </div>
            <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 shrink-0">أسود</span>
          </div>
          <div className="flex items-baseline gap-1.5">
            <div className="text-2xl font-bold font-mono-ltr text-emerald-700 dark:text-emerald-400" data-testid="black-accuracy-value">
              {blackAccDisplay}
            </div>
            <span className="text-[10px] font-semibold text-emerald-700/80 dark:text-emerald-300/80">CAPS</span>
          </div>
          {report && blackMatchRating !== null && !accuracyBlocked && (
            <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 mt-0.5" data-testid="black-estimated-rating">
              تقييم أداء المباراة:{' '}
              <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
                ~{blackMatchRating}
              </span>
            </div>
          )}
          {report && (
            <div className="text-[10px] font-mono-ltr text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap gap-x-1.5 leading-snug" dir="ltr">
              <span>Lichess {formatAcc(report.black.lichessAccuracy)}</span>
              <span>· متوازن {formatAcc(report.black.balancedAccuracy)}</span>
              <span>· ACPL {report.black.acpl ?? '—'}</span>
            </div>
          )}
          <div className="mt-2 pt-2 border-t border-slate-200/70 dark:border-[#23303E] grid grid-cols-3 gap-1 text-[11px] text-slate-600 dark:text-slate-300">
            <div>
              <div className="text-slate-400 dark:text-slate-500 text-[10px]">
                افتتاح ({report?.black.openingMoves ?? 0})
              </div>
              <div className="font-mono-ltr font-semibold">{formatPhase(report ? report.black.openingAccuracy : analysis.black.phaseAccuracy.opening)}</div>
            </div>
            <div>
              <div className="text-slate-400 dark:text-slate-500 text-[10px]">
                وسط ({report?.black.middlegameMoves ?? 0})
              </div>
              <div className="font-mono-ltr font-semibold">{formatPhase(report ? report.black.middlegameAccuracy : analysis.black.phaseAccuracy.middlegame)}</div>
            </div>
            <div>
              <div className="text-slate-400 dark:text-slate-500 text-[10px]">
                نهاية ({report?.black.endgameMoves ?? 0})
              </div>
              <div className="font-mono-ltr font-semibold">{formatPhase(report ? report.black.endgameAccuracy : analysis.black.phaseAccuracy.endgame)}</div>
            </div>
          </div>
        </div>
      </div>

      {report?.matchSummaryVerdictAr && !accuracyBlocked && (
        <div
          className="px-3 py-2 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-800/70 rounded-[3px] text-xs text-emerald-950 dark:text-emerald-100 leading-relaxed"
          data-testid="match-summary-verdict"
        >
          {report.matchSummaryVerdictAr}
        </div>
      )}

      {report && (whiteMatchRating !== null || blackMatchRating !== null) && !accuracyBlocked && (
        <p className="text-[10px] text-slate-500 dark:text-slate-400 px-1 -mt-2">
          {report.white.estimatedRatingNoteAr || 'تقييم أداء المباراة التقديري (ليس تصنيف FIDE).'}
        </p>
      )}

      {/* Top 3 Game Improvement Points Card (Player-Isolated v3.0) */}
      {report && scopedImprovementPoints && (
        <div
          className="border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 bg-[#F9FAF8] dark:bg-[#121A23] space-y-2.5"
          data-testid="improvement-points-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              أهم 3 نقاط تطوير من هذه المباراة
            </h3>

            <div className="flex items-center gap-1 bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] p-0.5 rounded-[2px] text-[10px]">
              {(
                [
                  { id: 'white', label: 'أبيض' },
                  { id: 'black', label: 'أسود' },
                  { id: 'all', label: 'الكل' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`improvement-filter-${opt.id}`}
                  onClick={() => setImprovementFilter(opt.id)}
                  className={`px-2 py-0.5 rounded-[2px] font-semibold transition-colors ${
                    improvementFilter === opt.id
                      ? 'bg-emerald-700 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#222F3D]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div className="px-2.5 py-1.5 bg-white dark:bg-[#18222D] border border-slate-200/80 dark:border-[#23303E] rounded-[2px]">
              <div className="text-[10px] text-slate-400 dark:text-slate-500">أضعف مرحلة</div>
              <div className="font-bold text-slate-800 dark:text-slate-100">
                {scopedImprovementPoints.weakestPhaseLabelAr
                  ? `${scopedImprovementPoints.weakestPhaseLabelAr} (${scopedImprovementPoints.weakestPhaseAccuracy?.toFixed(1)}%)`
                  : 'عينة غير كافية'}
              </div>
            </div>
            <div className="px-2.5 py-1.5 bg-white dark:bg-[#18222D] border border-slate-200/80 dark:border-[#23303E] rounded-[2px]">
              <div className="text-[10px] text-slate-400 dark:text-slate-500">أكثر الأخطاء تكراراً</div>
              <div className="font-bold text-slate-800 dark:text-slate-100">
                {scopedImprovementPoints.mostFrequentErrorLabelAr
                  ? `${scopedImprovementPoints.mostFrequentErrorLabelAr} (${scopedImprovementPoints.mostFrequentErrorCount})`
                  : 'لا أخطاء بارزة'}
              </div>
            </div>
          </div>

          {scopedImprovementPoints.topTrainableMoves.length > 0 ? (
            <div className="space-y-1.5">
              {scopedImprovementPoints.topTrainableMoves.map((item) => {
                const clsMeta = CLASSIFICATION_META[item.classification];
                return (
                  <div
                    key={item.ply}
                    data-testid={`improvement-move-${item.ply}`}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 bg-white dark:bg-[#18222D] border border-slate-200/80 dark:border-[#23303E] rounded-[2px] text-[11px]"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold text-white shrink-0"
                          style={{ backgroundColor: clsMeta.colorHex }}
                        >
                          {clsMeta.symbol}
                        </span>
                        <span className="font-mono-ltr font-bold text-slate-800 dark:text-slate-100">
                          {item.moveNumber}
                          {item.color === 'w' ? '.' : '...'} {item.san}
                        </span>
                        <span className="text-slate-500 dark:text-slate-400">
                          ← الأدق:{' '}
                          <strong className="font-mono-ltr text-emerald-700 dark:text-emerald-400">
                            {item.bestMoveSan}
                          </strong>
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                        خسارة {item.winLoss.toFixed(1)}% ({item.cpLoss}cp)
                        {item.tacticLabelAr ? ` · ${item.tacticLabelAr}` : ''}
                      </div>
                      {item.line1Ar && (
                        <div className="text-[10px] text-slate-600 dark:text-slate-300 truncate">
                          {item.line1Ar}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        onStartRetryAtPly ? onStartRetryAtPly(item.ply) : onSelectPly(item.ply)
                      }
                      data-testid={`train-move-btn-${item.ply}`}
                      className="flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[2px] shrink-0 whitespace-nowrap"
                    >
                      <RotateCcw className="w-3 h-3" />
                      تدرّب عليها الآن
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              أداء متماسك — لا توجد أخطاء تدريبية كبرى ضمن هذا الفلتر.
            </p>
          )}
        </div>
      )}

      {/* Opening Metadata + Book Exit Move + Provenance */}
      <div className="px-2.5 py-2 bg-[#F6F7F4] dark:bg-[#121A23] rounded-[3px] text-xs space-y-1">
        <div className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-200">
          <span className="font-semibold truncate">
            {report?.opening.nameAr || analysis.openingName}{' '}
            <span className="font-mono-ltr text-slate-500 dark:text-slate-400">
              ({report?.opening.eco || analysis.openingEco})
            </span>
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {report?.opening.source && (
              <span
                data-testid="opening-source-badge"
                className="text-[10px] px-1.5 py-0.5 bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px] text-slate-600 dark:text-slate-300"
              >
                {report.opening.source === 'lichess-chess-openings'
                  ? `Lichess (${report.opening.loadedEntriesCount?.toLocaleString() ?? '3,600+'})`
                  : 'قاموس محلي'}
              </span>
            )}
            <span className="font-mono-ltr text-[11px] text-slate-500 dark:text-slate-400">
              عمق {analysis.depth}
            </span>
          </div>
        </div>
        {report?.opening.exitPly ? (
          <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-between gap-2">
            <span className="truncate">{report.opening.nameEn}</span>
            <span className="shrink-0">
              خروج من الكتاب عند النقلة{' '}
              <span className="font-mono-ltr font-semibold text-slate-700 dark:text-slate-200">
                {Math.ceil(report.opening.exitPly / 2)}
                {report.opening.exitPly % 2 === 1 ? '.' : '...'} {report.opening.exitMoveSan}
              </span>
            </span>
          </div>
        ) : null}
      </div>

      {/* Interactive Eval Chart */}
      <div>
        <div className="flex items-center justify-between mb-1.5 px-1">
          <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
            مسار التقييم عبر المباراة
          </span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            انقر على المخطط للقفز لأي نقلة
          </span>
        </div>
        <EvalChart
          moves={analysis.moves}
          startWhiteWinPercent={analysis.startEval.whiteWinPercent}
          currentPly={currentPly}
          onSelectPly={onSelectPly}
          height={120}
        />
      </div>

      {/* 10-Category Classification Table with Aligned White (Right) & Black (Left) Headers */}
      <div className="border border-slate-200 dark:border-[#253240] rounded-[3px] overflow-hidden" data-testid="classification-table">
        <div className="grid grid-cols-12 items-center px-3 py-2 bg-[#F6F7F4] dark:bg-[#121A23] border-b border-slate-200 dark:border-[#253240] text-[11px] font-bold text-slate-700 dark:text-slate-200">
          <div className="col-span-3 text-center">أبيض</div>
          <div className="col-span-6 text-center">تصنيف النقلة</div>
          <div className="col-span-3 text-center">أسود</div>
        </div>
        <div className="divide-y divide-slate-100 dark:divide-[#202C38]">
          {ORDERED_CLASSIFICATIONS.map((cls) => {
            const meta = CLASSIFICATION_META[cls];
            const wCount = analysis.white.counts[cls];
            const bCount = analysis.black.counts[cls];
            return (
              <div
                key={cls}
                className="grid grid-cols-12 items-center px-3 py-1.5 bg-white dark:bg-[#18222D] text-xs"
              >
                <div className="col-span-3 text-center font-mono-ltr font-bold text-slate-900 dark:text-slate-100">
                  {wCount}
                </div>
                <div className="col-span-6 flex items-center justify-center gap-1.5 min-w-0">
                  <span
                    className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold text-white shrink-0"
                    style={{ backgroundColor: meta.colorHex }}
                  >
                    {meta.symbol}
                  </span>
                  <span className="text-slate-700 dark:text-slate-200 font-medium truncate">
                    {meta.labelAr}
                  </span>
                </div>
                <div className="col-span-3 text-center font-mono-ltr font-bold text-slate-600 dark:text-slate-300">
                  {bCount}
                </div>
              </div>
            );
          })}
          {(wForced > 0 || bForced > 0) && (
            <div className="grid grid-cols-12 items-center px-3 py-1.5 bg-[#F8F9F6] dark:bg-[#131C26] text-[11px] text-slate-600 dark:text-slate-300">
              <div className="col-span-3 text-center font-mono-ltr font-semibold">{wForced}</div>
              <div className="col-span-6 text-center font-medium">نقلات إجبارية (خيار قانوني وحيد)</div>
              <div className="col-span-3 text-center font-mono-ltr font-semibold">{bForced}</div>
            </div>
          )}
        </div>
      </div>

      {/* Critical Moments Quick Jump + Guided Review Button */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
            <Target className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            اللحظات الحرجة ({criticalMoves.length})
          </h3>
          {criticalMoves.length > 0 && (
            <button
              type="button"
              onClick={handleGuidedReviewStep}
              data-testid="guided-review-btn"
              className="flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[2px] whitespace-nowrap"
            >
              <PlayCircle className="w-3.5 h-3.5" />
              {currentCriticalIndex === -1
                ? 'ابدأ المراجعة الموجهة'
                : `التالي (${currentCriticalIndex + 1}/${criticalMoves.length})`}
            </button>
          )}
        </div>

        {criticalMoves.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400 px-1">
            لم تُرصد لحظات حرجة أو أخطاء كبيرة في هذه المباراة.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 max-h-40 overflow-y-auto">
              {criticalMoves.map((m) => {
                const meta = CLASSIFICATION_META[m.classification];
                const isActive = currentPly === m.ply;
                return (
                  <button
                    key={m.ply}
                    type="button"
                    onClick={() => onSelectPly(m.ply)}
                    className={`flex items-center justify-between gap-1.5 px-2.5 py-1.5 border rounded-[3px] text-xs transition-colors whitespace-nowrap ${
                      isActive
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-600 text-emerald-900 dark:text-emerald-200'
                        : 'bg-white dark:bg-[#18222D] border-slate-200 dark:border-[#253240] hover:border-emerald-500 text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold text-white shrink-0"
                        style={{ backgroundColor: meta.colorHex }}
                      >
                        {meta.symbol}
                      </span>
                      <span className="font-mono-ltr font-semibold truncate">
                        {m.moveNumber}
                        {m.color === 'w' ? '.' : '...'} {m.san}
                      </span>
                    </span>
                    <ArrowLeft className="w-3 h-3 text-slate-400 shrink-0" />
                  </button>
                );
              })}
            </div>

            {activeCriticalMove && (activeCriticalMove.coachCard || activeCriticalMove.explanationLines?.length) && (
              <div
                className="p-2.5 bg-[#F6F8F5] dark:bg-[#121A22] border border-emerald-200 dark:border-emerald-800/70 rounded-[3px] text-[11px] leading-relaxed text-slate-700 dark:text-slate-200 space-y-1.5"
                data-testid="guided-coach-card-preview"
              >
                {(activeCriticalMove.confidence ||
                  activeCriticalMove.engineChoiceRank !== undefined ||
                  activeCriticalMove.sharpness !== undefined) && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-slate-600 dark:text-slate-300">
                    {activeCriticalMove.confidence && (
                      <span className="font-semibold">
                        الثقة:{' '}
                        {activeCriticalMove.confidence === 'high'
                          ? 'عالية'
                          : activeCriticalMove.confidence === 'medium'
                            ? 'متوسطة'
                            : 'متأرجحة'}
                      </span>
                    )}
                    {activeCriticalMove.engineChoiceRank !== undefined && (
                      <span className="font-mono-ltr" dir="ltr">
                        Rank: {activeCriticalMove.engineChoiceRank !== null ? `#${activeCriticalMove.engineChoiceRank}` : '>4'}
                      </span>
                    )}
                    {activeCriticalMove.sharpness !== null &&
                      activeCriticalMove.sharpness !== undefined && (
                        <span>الحدة: {activeCriticalMove.sharpness}</span>
                      )}
                  </div>
                )}
                {(() => {
                  const l1 = activeCriticalMove.explanationLines?.[0] ?? activeCriticalMove.coachCard?.line1Ar ?? '';
                  const l2 = activeCriticalMove.explanationLines?.[1] ?? activeCriticalMove.coachCard?.line2Ar ?? '';
                  const l3 = activeCriticalMove.explanationLines?.[2] ?? activeCriticalMove.coachCard?.line3Ar ?? '';
                  return (
                    <>
                      <p className="font-semibold text-slate-900 dark:text-slate-100">{l1}</p>
                      {l2 && <p>{l2}</p>}
                      {l3 && <p className="text-emerald-800 dark:text-emerald-300 font-medium">{l3}</p>}
                    </>
                  );
                })()}
              </div>
            )}
          </>
        )}
      </div>

      {/* Internal Formula Comparison & Pro Metrics Card (v4.1) */}
      {report && (
        <div
          className="border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 bg-white dark:bg-[#18222D] space-y-3"
          data-testid="pro-metrics-card"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <Gauge className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              مقارنة المعادلات الداخلية والمقاييس الاحترافية
            </h3>
            <span className="px-1.5 py-0.5 text-[10px] font-mono-ltr font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 rounded-[2px]">
              v{report.schemaVersion}
            </span>
          </div>

          {/* Per-Side Formula Comparison Table */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {([
              { key: 'white' as const, label: 'الأبيض', summary: report.white, pro: report.proMetrics?.white, strict: report.strictComparisonCounts?.white },
              { key: 'black' as const, label: 'الأسود', summary: report.black, pro: report.proMetrics?.black, strict: report.strictComparisonCounts?.black },
            ]).map(({ key, label, summary, pro, strict }) => {
              const ac = summary.accuracyComparison;
              const fmt = (v: number | null | undefined, suffix = '%') =>
                v !== null && v !== undefined ? `${v.toFixed(1)}${suffix}` : '—';
              const stdErrs = summary.counts.inaccuracy + summary.counts.mistake + summary.counts.miss + summary.counts.blunder;
              const strictErrs = strict ? strict.inaccuracy + strict.mistake + strict.miss + strict.blunder : null;
              return (
                <div
                  key={key}
                  className="p-2.5 bg-[#F9FAF8] dark:bg-[#121A23] border border-slate-200/80 dark:border-[#253240] rounded-[3px] space-y-2 text-[11px]"
                >
                  <div className="flex items-center justify-between border-b border-slate-200/70 dark:border-[#23303E] pb-1">
                    <span className="font-bold text-slate-900 dark:text-slate-100">{label}</span>
                    <span className="font-mono-ltr text-[10px] text-slate-500 dark:text-slate-400">
                      ACPL {ac.acpl !== null ? ac.acpl.toFixed(1) : '—'}
                    </span>
                  </div>

                  {/* 3 Formulas */}
                  <div className="grid grid-cols-3 gap-1.5 text-center font-mono-ltr">
                    <div className="p-1.5 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
                      <div className="text-[9px] text-slate-500 dark:text-slate-400 font-sans">Lichess</div>
                      <div className="font-bold text-emerald-700 dark:text-emerald-400">{fmt(ac.lichessAccuracy)}</div>
                    </div>
                    <div className="p-1.5 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
                      <div className="text-[9px] text-slate-500 dark:text-slate-400 font-sans">متوازن</div>
                      <div className="font-bold text-slate-800 dark:text-slate-100">{fmt(ac.balancedAccuracy)}</div>
                    </div>
                    <div className="p-1.5 bg-white dark:bg-[#18222D] border border-slate-200/70 dark:border-[#253240] rounded-[2px]">
                      <div className="text-[9px] text-slate-500 dark:text-slate-400 font-sans">CAPS صارم</div>
                      <div className="font-bold text-slate-700 dark:text-slate-200">{fmt(ac.calibratedAccuracy)}</div>
                    </div>
                  </div>

                  {/* Weighted / Harmonic & Book Comparison */}
                  <div className="text-[10px] text-slate-600 dark:text-slate-300 space-y-0.5 leading-snug">
                    <div className="flex items-center justify-between gap-2">
                      <span>الموزون / التوافقي:</span>
                      <span className="font-mono-ltr" dir="ltr">
                        {fmt(ac.weightedMean)} / {fmt(ac.harmonicMean)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>Lichess (بدون / مع الكتاب):</span>
                      <span className="font-mono-ltr" dir="ltr">
                        {fmt(ac.lichessExcludingBook ?? ac.lichessAccuracy)} / {fmt(ac.lichessWithBook)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>CAPS (بدون / مع الكتاب):</span>
                      <span className="font-mono-ltr" dir="ltr">
                        {fmt(ac.calibratedExcludingBook)} / {fmt(ac.calibratedWithBook)}
                      </span>
                    </div>
                  </div>

                  {/* Phase Breakdown */}
                  <div className="pt-1 border-t border-slate-200/70 dark:border-[#23303E] space-y-0.5 text-[10px]">
                    {([
                      ['الافتتاح', ac.opening],
                      ['وسط اللعب', ac.middlegame],
                      ['النهاية', ac.endgame],
                    ] as const).map(([pLabel, ph]) => (
                      <div key={pLabel} className="flex items-center justify-between gap-1 text-slate-600 dark:text-slate-300">
                        <span>{pLabel} ({ph.moveCount})</span>
                        {ph.insufficientSample ? (
                          <span className="text-slate-400 text-[9px]">عينة صغيرة</span>
                        ) : (
                          <span className="font-mono-ltr" dir="ltr">
                            L {fmt(ph.lichessAccuracy)} · B {fmt(ph.balancedAccuracy)} · C {fmt(ph.calibratedAccuracy ?? ph.accuracy)}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* 5 Pro Training Metrics */}
                  {pro && (
                    <div className="pt-1.5 border-t border-slate-200/70 dark:border-[#23303E] space-y-1 text-[10px]">
                      <div className="font-bold text-slate-800 dark:text-slate-100">المقاييس الاحترافية (5)</div>
                      <div className="flex items-center justify-between gap-1 text-slate-600 dark:text-slate-300">
                        <span>دقة اللحظات الحرجة ({pro.criticalAccuracy.moveCount})</span>
                        <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                          {pro.criticalAccuracy.insufficientSample ? '—' : fmt(pro.criticalAccuracy.accuracy)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1 text-slate-600 dark:text-slate-300">
                        <span>كفاءة التحويل +3 ({pro.conversionEfficiency.moveCount})</span>
                        <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                          {pro.conversionEfficiency.insufficientSample
                            ? '—'
                            : `${fmt(pro.conversionEfficiency.conversionRate)}`}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1 text-slate-600 dark:text-slate-300">
                        <span>معدل معاقبة الأخطاء ({pro.punishRate.punishedCount}/{pro.punishRate.opportunities})</span>
                        <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                          {pro.punishRate.insufficientSample ? '—' : fmt(pro.punishRate.rate)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1 text-slate-600 dark:text-slate-300">
                        <span>الصلابة الدفاعية ({pro.defensiveResilience.moveCount})</span>
                        <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                          {pro.defensiveResilience.insufficientSample
                            ? '—'
                            : `Top2 ${fmt(pro.defensiveResilience.top2Rate)}`}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1 text-slate-600 dark:text-slate-300">
                        <span>كلفة الخطأ العملية</span>
                        <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100" dir="ltr">
                          avg {pro.practicalErrorCost.average.toFixed(1)} · sum {pro.practicalErrorCost.total.toFixed(1)}
                        </span>
                      </div>
                      {pro.practicalErrorCost.topMistakes.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {pro.practicalErrorCost.topMistakes.map((tm) => (
                            <span
                              key={tm.ply}
                              className="px-1.5 py-0.5 bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px] font-mono-ltr text-[9px] text-slate-700 dark:text-slate-200"
                              dir="ltr"
                            >
                              {tm.moveNumber}{tm.color === 'w' ? '.' : '...'} {tm.san} ({tm.practicalErrorCost.toFixed(0)})
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Strict 15% vs Standard 20% Display-Only Reference Bar */}
                  {strict && (
                    <div className="pt-1.5 border-t border-slate-200/70 dark:border-[#23303E] space-y-1 text-[10px]">
                      <div className="flex items-center justify-between text-slate-500 dark:text-slate-400">
                        <span>القياسي (20%) vs المرجع الصارم ({report.strictComparisonCounts?.blunderThresholdPct ?? 15}%)</span>
                        <span className="font-mono-ltr" dir="ltr">
                          {stdErrs} / {strictErrs}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 h-1.5 rounded-[1px] overflow-hidden bg-slate-200/80 dark:bg-[#23303E]">
                        <div
                          className="h-full bg-emerald-600"
                          style={{
                            width: `${stdErrs + (strictErrs ?? 0) > 0 ? Math.round((stdErrs / Math.max(1, stdErrs + (strictErrs ?? 0))) * 100) : 50}%`,
                          }}
                        />
                        <div
                          className="h-full bg-amber-500"
                          style={{
                            width: `${stdErrs + (strictErrs ?? 0) > 0 ? Math.round(((strictErrs ?? 0) / Math.max(1, stdErrs + (strictErrs ?? 0))) * 100) : 50}%`,
                          }}
                        />
                      </div>
                      <div className="flex items-center justify-between font-mono-ltr text-[9px] text-slate-500 dark:text-slate-400" dir="ltr">
                        <span>Std B:{summary.counts.blunder} M:{summary.counts.mistake} I:{summary.counts.inaccuracy}</span>
                        <span>Str B:{strict.blunder} M:{strict.mistake} I:{strict.inaccuracy}</span>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Engine Provenance Card */}
      {report && (
        <div
          className="border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 bg-[#F9FAF8] dark:bg-[#121A23] space-y-2.5"
          data-testid="engine-provenance-card"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              هوية المحرك ومصدر التحليل
            </h3>
            <span className="px-1.5 py-0.5 text-[10px] font-mono-ltr font-bold bg-slate-200/70 dark:bg-[#1D2A37] text-slate-700 dark:text-slate-200 rounded-[2px]">
              v{report.engineMeta.schemaVersion}
            </span>
          </div>

          {report.engineMeta.legacyWarningAr && (
            <div
              className="p-2 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-[2px] text-[11px] text-amber-900 dark:text-amber-200 flex items-start gap-1.5"
              data-testid="legacy-schema-warning"
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
              <span>{report.engineMeta.legacyWarningAr}</span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
            <div>
              <span className="text-slate-400 dark:text-slate-500">المزود: </span>
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                {PROVIDER_AR_LABELS[report.engineMeta.provider] ?? report.engineMeta.provider}
              </span>
            </div>
            <div>
              <span className="text-slate-400 dark:text-slate-500">المحرك الفعلي: </span>
              <span
                className={`font-mono-ltr font-semibold ${
                  report.engineMeta.engineDeclared
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-amber-700 dark:text-amber-400'
                }`}
              >
                {report.engineMeta.engineName}
              </span>
            </div>
            {report.engineMeta.engineAuthor && (
              <div className="col-span-2 truncate">
                <span className="text-slate-400 dark:text-slate-500">المؤلف: </span>
                <span className="font-mono-ltr text-slate-700 dark:text-slate-200">
                  {report.engineMeta.engineAuthor}
                </span>
              </div>
            )}
            <div>
              <span className="text-slate-400 dark:text-slate-500">
                {report.engineMeta.nodeMode ? 'ميزانية العقد: ' : 'المسح / التعميق: '}
              </span>
              <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100 whitespace-nowrap" dir="ltr">
                {report.engineMeta.nodeMode && (report.engineMeta.pass1Nodes || report.engineMeta.pass2Nodes)
                  ? `n=${report.engineMeta.pass1Nodes ? `${Math.round(report.engineMeta.pass1Nodes / 1000)}k` : '—'}→${report.engineMeta.pass2Nodes ? `${(report.engineMeta.pass2Nodes / 1000000).toFixed(report.engineMeta.pass2Nodes >= 1000000 ? 1 : 0)}M` : '—'} · PV=${report.engineMeta.multiPVPass1 ?? '—'}→${report.engineMeta.multiPVPass2 ?? report.engineMeta.multiPVRequested ?? '—'}`
                  : `d=${report.engineMeta.pass1Depth ?? report.computeStats.minDepth ?? '—'}→${report.engineMeta.pass2Depth ?? report.computeStats.maxDepth ?? report.engineMeta.targetDepth ?? '—'} · PV=${report.engineMeta.multiPVPass1 ?? '—'}→${report.engineMeta.multiPVPass2 ?? report.engineMeta.multiPVRequested ?? '—'}`}
              </span>
            </div>
            <div>
              <span className="text-slate-400 dark:text-slate-500">Threads / Hash: </span>
              <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100 whitespace-nowrap" dir="ltr">
                {report.engineMeta.threads ?? '—'} / {report.engineMeta.hashMB ? `${report.engineMeta.hashMB}MB` : '—'}
                {report.engineMeta.architecture ? ` · ${report.engineMeta.architecture}` : ''}
              </span>
            </div>
            {report.computeStats.avgNodes !== null && (
              <div>
                <span className="text-slate-400 dark:text-slate-500">متوسط العقد: </span>
                <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                  {Math.round(report.computeStats.avgNodes).toLocaleString()}
                </span>
              </div>
            )}
            {report.computeStats.avgNps !== null && (
              <div>
                <span className="text-slate-400 dark:text-slate-500">متوسط NPS: </span>
                <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                  {Math.round(report.computeStats.avgNps).toLocaleString()}
                </span>
              </div>
            )}
            {(report.engineMeta.pass1AvgDepth !== null && report.engineMeta.pass1AvgDepth !== undefined) ||
            (report.engineMeta.pass2AvgDepth !== null && report.engineMeta.pass2AvgDepth !== undefined) ||
            report.engineMeta.backwardPass ? (
              <div className="col-span-2 text-[10px] text-slate-600 dark:text-slate-300">
                متوسط العمق الفعلي:{' '}
                <strong className="font-mono-ltr" dir="ltr">
                  d1={report.engineMeta.pass1AvgDepth ?? '—'} → d2={report.engineMeta.pass2AvgDepth ?? '—'}
                </strong>
                {report.engineMeta.backwardPass ? ' · مسح عكسي' : ''}
                {report.engineMeta.timeLimitedCount !== null &&
                  report.engineMeta.timeLimitedCount !== undefined &&
                  ` · مقيّد بالوقت: ${report.engineMeta.timeLimitedCount}`}
              </div>
            ) : null}
            {report.engineMeta.confidenceBreakdown && (
              <div className="col-span-2 text-[10px] text-slate-600 dark:text-slate-300">
                توزيع الثقة:{' '}
                <strong className="font-mono-ltr text-emerald-700 dark:text-emerald-400">
                  {report.engineMeta.confidenceBreakdown.high}
                </strong>{' '}
                عالية ·{' '}
                <strong className="font-mono-ltr text-amber-700 dark:text-amber-400">
                  {report.engineMeta.confidenceBreakdown.medium}
                </strong>{' '}
                متوسطة ·{' '}
                <strong className="font-mono-ltr text-rose-700 dark:text-rose-400">
                  {report.engineMeta.confidenceBreakdown.volatile}
                </strong>{' '}
                متأرجحة
              </div>
            )}
            {(report.engineMeta.tablebaseLookups !== null && report.engineMeta.tablebaseLookups !== undefined ||
              report.engineMeta.rootMoveChecks !== null && report.engineMeta.rootMoveChecks !== undefined ||
              report.engineMeta.threatChecks !== null && report.engineMeta.threatChecks !== undefined) && (
              <div className="col-span-2 space-y-0.5">
                <div>
                  <span className="text-slate-400 dark:text-slate-500">
                    فحوصات{' '}
                    {report.engineMeta.schemaVersion === '4.3'
                      ? '4.3'
                      : report.engineMeta.schemaVersion === '4.2'
                        ? '4.2'
                        : report.engineMeta.schemaVersion === '4.1'
                          ? '4.1'
                          : report.engineMeta.schemaVersion === '4.0'
                            ? '4.0'
                            : report.engineMeta.schemaVersion === '3.0'
                              ? '3.0'
                              : '2.2'}
                    :{' '}
                  </span>
                  <span className="font-mono-ltr font-semibold text-slate-800 dark:text-slate-100" dir="ltr">
                    TB={report.engineMeta.tablebaseLookups ?? 0} · Root={report.engineMeta.rootMoveChecks ?? 0} · Threats={report.engineMeta.threatChecks ?? 0}
                  </span>
                </div>
                {report.engineMeta.tablebaseStats?.reasonAr && (
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">
                    {report.engineMeta.tablebaseStats.reasonAr}
                  </div>
                )}
                {report.engineMeta.cloudEvalStats && report.engineMeta.cloudEvalStats.queries > 0 && (
                  <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono-ltr" dir="ltr">
                    CloudEval: {report.engineMeta.cloudEvalStats.hits}/{report.engineMeta.cloudEvalStats.queries} hit · {report.engineMeta.cloudEvalStats.misses} miss · {report.engineMeta.cloudEvalStats.rejectedLowDepthOrIllegal} rej · {report.engineMeta.cloudEvalStats.rateLimited} rl
                  </div>
                )}
                {(report.engineMeta.nodesMin !== null && report.engineMeta.nodesMin !== undefined) &&
                  (report.engineMeta.nodesMax !== null && report.engineMeta.nodesMax !== undefined) && (
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono-ltr" dir="ltr">
                      Nodes: min={report.engineMeta.nodesMin.toLocaleString()} · med={(report.engineMeta.nodesMedian ?? 0).toLocaleString()} · max={report.engineMeta.nodesMax.toLocaleString()}
                      {report.engineMeta.nodesCoefficientOfVariation !== null &&
                        report.engineMeta.nodesCoefficientOfVariation !== undefined
                        ? ` · cv=${report.engineMeta.nodesCoefficientOfVariation}`
                        : ''}
                    </div>
                  )}
              </div>
            )}
            {report.tacticsSummary &&
              ((report.tacticsSummary.moveTacticsCount ?? 0) > 0 ||
                (report.tacticsSummary.refutationTacticsCount ?? 0) > 0) && (
                <div className="col-span-2 text-[10px] text-slate-600 dark:text-slate-300">
                  التكتيكات المرصودة:{' '}
                  <strong className="font-mono-ltr">
                    {report.tacticsSummary.moveTacticsCount ?? 0}
                  </strong>{' '}
                  بالنقلات +{' '}
                  <strong className="font-mono-ltr">
                    {report.tacticsSummary.refutationTacticsCount ?? 0}
                  </strong>{' '}
                  ضمن الردود
                </div>
              )}
            {report.engineMeta.jobId && (
              <div className="col-span-2 truncate">
                <span className="text-slate-400 dark:text-slate-500">Job / Run: </span>
                <span className="font-mono-ltr text-slate-700 dark:text-slate-200">
                  {report.engineMeta.jobId}
                  {report.engineMeta.runId ? ` · #${report.engineMeta.runId}` : ''}
                  {report.engineMeta.commitSha ? ` · ${report.engineMeta.commitSha.slice(0, 7)}` : ''}
                </span>
              </div>
            )}
          </div>

          {/* Per-Source Distribution Percentages */}
          <div className="pt-2 border-t border-slate-200/70 dark:border-[#23303E] flex flex-wrap gap-1.5 text-[10px]">
            {report.sourceDistribution.map((s) => (
              <span
                key={s.source}
                className="px-2 py-0.5 bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px] text-slate-700 dark:text-slate-200"
              >
                {s.labelAr}: <strong className="font-mono-ltr">{s.count}</strong> ({s.percent}%)
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 10-Check Auditor & Fault Isolation Card */}
      {report && (
        <div
          className="border border-slate-200 dark:border-[#253240] rounded-[3px] p-3 bg-white dark:bg-[#18222D] space-y-2.5"
          data-testid="auditor-panel"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
              تدقيق سلامة المراجعة ({report.audit.passCount}/{report.audit.checks.length})
            </h3>
            <span
              data-testid="fault-verdict-badge"
              className={`px-2 py-0.5 text-[11px] font-bold rounded-[2px] border ${
                report.audit.verdictBadgeColor === 'emerald'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300'
                  : report.audit.verdictBadgeColor === 'amber'
                    ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300'
                    : 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-700 text-rose-800 dark:text-rose-300'
              }`}
            >
              {report.audit.verdictLabelAr}
            </span>
          </div>

          <div className="space-y-1.5 max-h-72 overflow-y-auto pr-0.5">
            {report.audit.checks.map((chk) => (
              <div
                key={chk.id}
                className="px-2 py-1.5 bg-[#F6F7F4] dark:bg-[#121A23] rounded-[2px] text-[11px] space-y-1"
              >
                <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-0.5">
                  <div className="flex items-start gap-1.5 font-semibold text-slate-800 dark:text-slate-100 leading-snug">
                    {chk.status === 'pass' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />}
                    {chk.status === 'warn' && <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />}
                    {chk.status === 'fail' && <XCircle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />}
                    <span>
                      {chk.number}. {chk.titleAr}
                    </span>
                  </div>
                  <span className="font-mono-ltr text-[10px] text-slate-500 dark:text-slate-400 shrink-0 bg-white/70 dark:bg-[#18222D] px-1.5 py-0.5 rounded-[2px] border border-slate-200/70 dark:border-[#23303E]">
                    {chk.metricSummary}
                  </span>
                </div>
                <p className="text-[10px] text-slate-600 dark:text-slate-300 leading-relaxed">{chk.reasonAr}</p>
              </div>
            ))}
          </div>

          {/* Diagnostic JSON Copy (Full + Compact Only) & Browser Calibration Self-Test */}
          <div className="space-y-2 pt-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleCopyDiagnosticJson}
                data-testid="copy-diagnostic-json-btn"
                className="flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-semibold bg-slate-100 dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
              >
                {diagCopied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span className="text-emerald-700 dark:text-emerald-400">تم نسخ التقرير!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                    <span>نسخ تقرير التشخيص JSON</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleCopyCompactDiagnosticJson}
                data-testid="copy-compact-summary-btn"
                className="flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-semibold bg-slate-100 dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
              >
                {compactDiagCopied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span className="text-emerald-700 dark:text-emerald-400">تم نسخ الملخص!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                    <span>نسخ ملخص JSON (بدون allMovesCompact)</span>
                  </>
                )}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleCopySingleMoveJson}
                disabled={report.moves.length === 0}
                data-testid="copy-single-move-btn"
                className="flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-semibold bg-slate-100 dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 disabled:opacity-50 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
              >
                {singleMoveCopied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span className="text-emerald-700 dark:text-emerald-400">تم نسخ النقلة!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                    <span>نسخ تفاصيل نقلة واحدة</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleRunSelfTest}
                data-testid="calibration-selftest-btn"
                className="flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-semibold bg-slate-100 dark:bg-[#121A23] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-800 dark:text-slate-100"
              >
                <FlaskConical className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                <span>اختبار المعايرة الذاتي</span>
              </button>
            </div>
          </div>

          {/* Self-Test Results Panel */}
          {selfTestResult && (
            <div
              className="p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] space-y-1.5 text-[11px]"
              data-testid="selftest-results"
            >
              <div className="flex items-center justify-between font-bold">
                <span className={selfTestResult.report.allPassed ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}>
                  {selfTestResult.report.allPassed
                    ? `نجحت جميع اختبارات المعايرة (${selfTestResult.report.passedCount}/${selfTestResult.report.totalCount})`
                    : `فشل بعض الاختبارات (${selfTestResult.report.passedCount}/${selfTestResult.report.totalCount})`}
                </span>
                <span className="font-mono-ltr text-[10px] text-slate-400">
                  {selfTestResult.durationMs} ms
                </span>
              </div>
              {selfTestResult.report.cases.map((tc) => (
                <div key={tc.id} className="flex items-start gap-1.5 text-[10px]">
                  {tc.passed ? (
                    <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-3 h-3 text-rose-600 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <span className="font-semibold text-slate-800 dark:text-slate-100">{tc.nameAr}: </span>
                    <span className="text-slate-600 dark:text-slate-300">{tc.detailAr}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Collapsible Raw Data Inspector */}
          <div className="pt-1 border-t border-slate-100 dark:border-[#222F3D]">
            <button
              type="button"
              onClick={() => setRawOpen((o) => !o)}
              data-testid="raw-inspector-toggle"
              className="w-full flex items-center justify-between py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:text-emerald-700 dark:hover:text-emerald-400"
            >
              <span>فحص البيانات الخام ({inspectedPositions.length} وضعيات)</span>
              {rawOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            {rawOpen && (
              <div className="mt-2 space-y-2 max-h-72 overflow-y-auto" data-testid="raw-inspector-panel">
                {inspectedPositions.map(({ pos, moveAfter }) => {
                  const isFlagged = report.audit.flaggedPositionIndices.includes(pos.index);
                  return (
                    <div
                      key={pos.index}
                      className={`p-2 rounded-[2px] border text-[10px] space-y-1 font-mono-ltr ${
                        isFlagged
                          ? 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-300 dark:border-rose-800'
                          : 'bg-[#F6F7F4] dark:bg-[#121A23] border-slate-200 dark:border-[#253240]'
                      }`}
                      dir="ltr"
                    >
                      <div className="flex items-center justify-between font-bold text-slate-800 dark:text-slate-100">
                        <span>
                          #{pos.index} {moveAfter ? `(${moveAfter.moveNumber}${moveAfter.color === 'w' ? '.' : '...'} ${moveAfter.san} · ${moveAfter.classification})` : '(Start)'}
                        </span>
                        <span className={pos.valid ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}>
                          {pos.valid ? 'VALID' : pos.validationError || 'INVALID'}
                        </span>
                      </div>
                      <div className="text-slate-500 dark:text-slate-400 truncate" title={pos.fen}>
                        FEN: {pos.fen}
                      </div>
                      <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-slate-700 dark:text-slate-200">
                        <span>raw: {pos.rawScore ?? 'null'} ({pos.rawScoreType ?? '—'} / {pos.rawPerspective})</span>
                        <span>cpW: {pos.cpWhite ?? 'null'} | mateW: {pos.mateWhite ?? 'null'} | pv2: {pos.secondBestScoreCpWhite ?? '—'}</span>
                        <span>winW: {pos.winWhite !== null ? `${pos.winWhite.toFixed(1)}%` : 'null'} | cpLoss: {moveAfter?.cpLoss !== null && moveAfter?.cpLoss !== undefined ? Math.round(moveAfter.cpLoss) : '—'} | winLoss: {moveAfter?.winLoss !== null && moveAfter?.winLoss !== undefined ? `${moveAfter.winLoss.toFixed(1)}%` : '—'}</span>
                        <span>best: {pos.bestMoveUci ?? '—'} | playedCp: {moveAfter?.playedMoveScoreCpWhite ?? '—'} {moveAfter?.usedRootMoveTree ? '(tree)' : ''}</span>
                        <span>d={pos.depth ?? '—'} pv={pos.multiPV} sd={pos.seldepth ?? '—'} nodes={pos.nodes ?? '—'}</span>
                        <span>src={pos.source} | eng={pos.engineName}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
