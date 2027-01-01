import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  Download,
  Loader2,
  Play,
  ShieldAlert,
  Square,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  cancelV9Job,
  deleteSavedV9Report,
  downloadV9ReportJson,
  fetchV9Status,
  formatCpLoss,
  formatPct,
  formatScoreV9,
  formatTransitionKindAr,
  formatValidationIssueAr,
  formatWdlWhite,
  listSavedV9Reports,
  parseImportedV9ReportJson,
  pollV9JobUntilDone,
  saveV9ReportLocally,
  startV9Analysis,
  validateV9Input,
  type V9AnalysisReport,
  type V9BatchGameReport,
  type V9JobSnapshot,
  type V9SavedReportEntry,
  type V9SystemStatus,
  type V9ValidationIssue,
  type V9ValidationResponse,
} from './v9Client';

interface V9AnalysisPanelProps {
  pgn: string;
  gameLabel: string;
  movesCount: number;
  currentPly: number;
  onSelectPly: (ply: number) => void;
  onPreviewFen?: (fen: string | null) => void;
  externalBusy?: boolean;
  onRunningChange?: (running: boolean) => void;
  pendingRawPgn?: string | null;
  pendingValidationIssues?: V9ValidationIssue[];
}

const DEPTH_PRESETS = [
  { id: 'fast', label: 'عمق 8 (سريع)', maxDepth: 8, moveTimeMs: 220 },
  { id: 'balanced', label: 'عمق 10 (متوازن)', maxDepth: 10, moveTimeMs: 350 },
  { id: 'deep', label: 'عمق 12 (أعمق)', maxDepth: 12, moveTimeMs: 650 },
] as const;

const FEN_EXAMPLES = [
  {
    id: 'start',
    label: 'البداية',
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  },
  {
    id: 'promo',
    label: 'ترقية',
    fen: '8/4P3/8/8/8/8/6k1/4K3 w - - 0 1',
  },
  {
    id: 'mate',
    label: 'مات نهائي',
    fen: 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4',
  },
] as const;

export const V9AnalysisPanel: React.FC<V9AnalysisPanelProps> = ({
  pgn,
  gameLabel,
  movesCount,
  currentPly,
  onSelectPly,
  onPreviewFen,
  externalBusy = false,
  onRunningChange,
  pendingRawPgn = null,
  pendingValidationIssues = [],
}) => {
  const [inputMode, setInputMode] = useState<'pgn' | 'fen'>('pgn');
  const [statusInfo, setStatusInfo] = useState<V9SystemStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<(typeof DEPTH_PRESETS)[number]['id']>('fast');
  const [job, setJob] = useState<V9JobSnapshot | null>(null);
  const [report, setReport] = useState<V9AnalysisReport | null>(null);
  const [batchReports, setBatchReports] = useState<V9BatchGameReport[] | null>(null);
  const [selectedBatchIdx, setSelectedBatchIdx] = useState<number>(0);
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [validationIssues, setValidationIssues] = useState<V9ValidationIssue[]>([]);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [savedReports, setSavedReports] = useState<V9SavedReportEntry[]>(() => listSavedV9Reports());

  // Standalone FEN mode state
  const [fenInput, setFenInput] = useState<string>(FEN_EXAMPLES[0].fen);
  const [fenValidation, setFenValidation] = useState<V9ValidationResponse | null>(null);
  const [fenValidating, setFenValidating] = useState(false);

  const pollAbortRef = useRef<AbortController | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const effectivePgn = pendingRawPgn ?? pgn;

  useEffect(() => {
    onRunningChange?.(running);
  }, [running, onRunningChange]);

  useEffect(() => {
    if (pendingValidationIssues.length > 0) {
      setValidationIssues(pendingValidationIssues);
    }
  }, [pendingValidationIssues]);

  useEffect(() => {
    const ctrl = new AbortController();
    fetchV9Status(ctrl.signal)
      .then((info) => {
        setStatusInfo(info);
        setStatusError(null);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setStatusError(err instanceof Error ? err.message : 'تعذر الاتصال بخدمة V9 الخلفية.');
      });
    return () => {
      ctrl.abort();
      pollAbortRef.current?.abort();
    };
  }, []);

  const handleValidateFen = async (candidateFen = fenInput): Promise<V9ValidationResponse | null> => {
    setFenValidating(true);
    setErrorMsg(null);
    setValidationIssues([]);
    try {
      const res = await validateV9Input('fen', candidateFen);
      setFenValidation(res);
      if (res.ok && res.fenResult?.fen) {
        onPreviewFen?.(res.fenResult.fen);
      } else {
        setValidationIssues(res.fenResult?.errors ?? []);
      }
      return res;
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر التحقق من وضعية FEN.');
      return null;
    } finally {
      setFenValidating(false);
    }
  };

  const handleSwitchMode = (mode: 'pgn' | 'fen') => {
    if (running) return;
    setInputMode(mode);
    setErrorMsg(null);
    setValidationIssues([]);
    if (mode === 'fen') {
      void handleValidateFen(fenInput);
    } else {
      onPreviewFen?.(null);
    }
  };

  const handleRunV9 = async () => {
    if (running || externalBusy) return;
    const isFen = inputMode === 'fen';
    const content = isFen ? fenInput : effectivePgn;
    if (!content.trim()) return;

    pollAbortRef.current?.abort();
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    setRunning(true);
    setErrorMsg(null);
    setValidationIssues([]);
    setSavedNotice(null);

    if (isFen) {
      const v = await handleValidateFen(content);
      if (!v || !v.ok) {
        setRunning(false);
        return;
      }
      setReport(null);
      setBatchReports(null);
    }

    const preset = DEPTH_PRESETS.find((p) => p.id === selectedPreset) ?? DEPTH_PRESETS[0];

    try {
      const started = await startV9Analysis({
        kind: isFen ? 'fen' : 'pgn',
        content,
        budget: {
          maxDepth: preset.maxDepth,
          moveTimeMs: preset.moveTimeMs,
          wallTimeoutMs: 10_000,
          flavor: statusInfo?.engines.defaultWasmFlavor ?? 'lite-single',
        },
        signal: ctrl.signal,
      });
      setJob(started);
      if (started.validationIssues?.length) {
        setValidationIssues(started.validationIssues);
      }
      if (!isFen && started.report) {
        setReport(started.report);
      }
      if (!isFen && started.batchReports) {
        setBatchReports(started.batchReports);
        setSelectedBatchIdx(0);
      }

      if (started.status === 'queued' || started.status === 'running') {
        const finalSnap = await pollV9JobUntilDone({
          jobId: started.jobId,
          signal: ctrl.signal,
          onUpdate: (snap) => {
            setJob(snap);
            if (!isFen && snap.report) setReport(snap.report);
            if (!isFen && snap.batchReports) {
              setBatchReports(snap.batchReports);
            }
          },
        });
        setJob(finalSnap);
        if (finalSnap.validationIssues?.length) {
          setValidationIssues(finalSnap.validationIssues);
        }
        if (!isFen) {
          setReport(finalSnap.report);
          setBatchReports(finalSnap.batchReports);
          setSelectedBatchIdx(0);
        }
        if (finalSnap.errorMessage) {
          setErrorMsg(finalSnap.errorMessage);
        }
      } else if (started.errorMessage) {
        setErrorMsg(started.errorMessage);
      }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : 'تعذر إتمام تحليل V9.');
    } finally {
      setRunning(false);
    }
  };

  const handleCancelV9 = async () => {
    pollAbortRef.current?.abort();
    if (job?.jobId) {
      await cancelV9Job(job.jobId).catch(() => {});
    }
    setRunning(false);
    setErrorMsg('تم إرسال طلب إيقاف تحليل V9.');
  };

  const activeBatchEntry = batchReports && batchReports[selectedBatchIdx] ? batchReports[selectedBatchIdx] : null;
  const activeReport = activeBatchEntry?.report ?? report;

  const handleSaveReport = () => {
    if (!activeReport) return;
    const suffix = activeBatchEntry && batchReports && batchReports.length > 1 ? `-G${activeBatchEntry.gameIndex}` : '';
    const result = saveV9ReportLocally(`${gameLabel}${suffix}`, activeReport);
    setSavedReports(result.reports);
    if (!result.ok) {
      setErrorMsg(result.error ?? 'تعذر حفظ التقرير محليًا.');
      return;
    }
    setErrorMsg(null);
    setSavedNotice('تم حفظ تقرير V9 محليًا في هذا المتصفح (دون مزامنة سحابية).');
    window.setTimeout(() => setSavedNotice(null), 3000);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseImportedV9ReportJson(text);
      if (!parsed.ok || !parsed.report) {
        setErrorMsg(parsed.error ?? 'فشل استيراد ملف التقرير.');
        return;
      }
      setInputMode('pgn');
      setReport(parsed.report);
      setBatchReports(null);
      setJob(null);
      setErrorMsg(null);
      setValidationIssues([]);
      setSavedNotice(`تم استيراد التقرير الأصلي بنجاح (${file.name}) دون إعادة حساب.`);
      window.setTimeout(() => setSavedNotice(null), 3500);
    } catch {
      setErrorMsg('تعذر قراءة ملف JSON المختار.');
    }
  };

  const handleDeleteSaved = (id: string) => {
    setSavedReports(deleteSavedV9Report(id));
  };

  const handleRestoreSaved = (entry: V9SavedReportEntry) => {
    setInputMode('pgn');
    setReport(entry.report);
    setBatchReports(null);
    setJob(null);
    setErrorMsg(null);
    setValidationIssues([]);
    setSavedNotice(`تم استرجاع التقرير المحفوظ دون إعادة حساب: ${entry.label}`);
    window.setTimeout(() => setSavedNotice(null), 3000);
  };

  const calibrationBlocked =
    (statusInfo?.phaseStatus.calibrationStatus ?? 'CALIBRATION_BLOCKED') === 'CALIBRATION_BLOCKED';

  return (
    <div className="space-y-3 text-xs" data-testid="v9-analysis-panel">
      {/* Honest Phase 4 / Calibration Status Strip */}
      <div className="p-2.5 bg-amber-50/80 dark:bg-amber-950/30 border border-amber-300/80 dark:border-amber-800 rounded-[3px] space-y-1">
        <div className="flex items-center gap-1.5 font-bold text-amber-900 dark:text-amber-200">
          <ShieldAlert className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
          <span>
            تحليل <bdi dir="ltr">V9</bdi> · <bdi dir="ltr">Stockfish 19 WASM</bdi> (قيد الاعتماد المرجعي)
          </span>
        </div>
        <p className="text-[11px] leading-relaxed text-amber-800 dark:text-amber-300">
          المصدر الوحيد للحقيقة هو <bdi dir="ltr" className="font-mono-ltr">AnalysisReportV9</bdi>.
          {calibrationBlocked ? (
            <>
              {' '}
              المعايرة معلّقة (<bdi dir="ltr" className="font-mono-ltr">CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET</bdi>) لذا تبقى الدقة والتصنيف <bdi dir="ltr" className="font-mono-ltr">null</bdi>.
            </>
          ) : (
            ' يعرض التقرير القيم الخام المعتمدة فقط دون إعادة حساب.'
          )}
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] font-mono-ltr text-amber-900/90 dark:text-amber-300" dir="ltr">
          <span>whiteAccuracyPct: null</span>
          <span>blackAccuracyPct: null</span>
          <span>classification: null</span>
          <span>activeProfile: null</span>
        </div>
      </div>

      {/* Mode Switcher: PGN vs Standalone FEN */}
      <div className="grid grid-cols-2 gap-1 bg-slate-100 dark:bg-[#111820] p-1 rounded-[3px]">
        <button
          type="button"
          data-testid="v9-mode-pgn"
          disabled={running}
          onClick={() => handleSwitchMode('pgn')}
          className={`py-1.5 text-[11px] font-bold rounded-[2px] transition-colors ${
            inputMode === 'pgn'
              ? 'bg-emerald-700 text-white'
              : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#1E2B38]'
          }`}
        >
          تحليل مباراة PGN
        </button>
        <button
          type="button"
          data-testid="v9-mode-fen"
          disabled={running}
          onClick={() => handleSwitchMode('fen')}
          className={`py-1.5 text-[11px] font-bold rounded-[2px] transition-colors ${
            inputMode === 'fen'
              ? 'bg-emerald-700 text-white'
              : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#1E2B38]'
          }`}
        >
          تحليل وضعية FEN
        </button>
      </div>

      {statusError && (
        <div className="p-2.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] text-[11px] text-rose-800 dark:text-rose-200 flex items-start gap-1.5">
          <XCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
          <span>{statusError}</span>
        </div>
      )}

      {/* Standalone FEN Input Box */}
      {inputMode === 'fen' && (
        <div
          className="p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] space-y-2"
          data-testid="v9-fen-panel"
        >
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="v9-fen-input" className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
              وضعية FEN مستقلة (دون إنشاء تاريخ نقلات وهمي)
            </label>
            <div className="flex items-center gap-1">
              {FEN_EXAMPLES.map((ex) => (
                <button
                  key={ex.id}
                  type="button"
                  disabled={running}
                  onClick={() => {
                    setFenInput(ex.fen);
                    void handleValidateFen(ex.fen);
                  }}
                  className="px-1.5 py-0.5 text-[10px] bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[2px] hover:border-emerald-600"
                >
                  {ex.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex gap-1.5">
            <input
              id="v9-fen-input"
              data-testid="v9-fen-input"
              type="text"
              dir="ltr"
              disabled={running}
              value={fenInput}
              onChange={(e) => {
                setFenInput(e.target.value);
                setFenValidation(null);
              }}
              className="flex-1 min-w-0 px-2 py-1.5 text-[11px] font-mono bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[2px] text-slate-900 dark:text-slate-100"
              placeholder="rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
            />
            <button
              type="button"
              data-testid="v9-fen-validate-btn"
              disabled={running || fenValidating || !fenInput.trim()}
              onClick={() => void handleValidateFen(fenInput)}
              className="px-2.5 py-1.5 text-[11px] font-semibold bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] hover:border-emerald-600 rounded-[2px]"
            >
              {fenValidating ? '...' : 'تحقق'}
            </button>
          </div>
          {fenValidation?.ok && fenValidation.fenResult?.fields && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-emerald-800 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 rounded-[2px] px-2 py-1">
              <span>
                وضعية صالحة — الدور الحالي:{' '}
                <strong data-testid="v9-fen-side">
                  {fenValidation.fenResult.fields.sideToMove === 'w' ? 'الأبيض (w)' : 'الأسود (b)'}
                </strong>
              </span>
              {fenValidation.fenResult.terminal && (
                <span className="font-bold text-amber-800 dark:text-amber-300">
                  نهائية: {fenValidation.fenResult.terminal.outcome} ({fenValidation.fenResult.terminal.reason})
                </span>
              )}
              {!fenValidation.fenResult.terminal && fenValidation.fenResult.inCheck && (
                <span className="font-bold text-rose-700 dark:text-rose-300">الملك في حالة كش</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Primary Action & Depth Control */}
      <div className="p-2.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] space-y-2.5">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-slate-700 dark:text-slate-200">ميزانية البحث (الخادم المحلي)</span>
          <select
            aria-label="ميزانية البحث لمحرك V9"
            disabled={running}
            value={selectedPreset}
            onChange={(e) => setSelectedPreset(e.target.value as (typeof DEPTH_PRESETS)[number]['id'])}
            className="px-2 py-1 text-[11px] bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[2px] text-slate-800 dark:text-slate-100"
          >
            {DEPTH_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        {running ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] text-slate-700 dark:text-slate-200">
              <span className="flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-700 dark:text-emerald-400" />
                <span>
                  {inputMode === 'fen'
                    ? 'جاري تقييم وضعية FEN عبر V9...'
                    : `جاري تحليل ${job?.progress.totalGames && job.progress.totalGames > 1 ? `مباراة #${job.progress.currentGameIndex ?? 1}/${job.progress.totalGames} · ` : ''}الوضعية ${job?.progress.completedPositions ?? 0} من ${job?.progress.totalPositions || movesCount + 1}`}
                </span>
              </span>
              <span className="font-mono-ltr font-bold">{job?.progress.percent ?? 0}%</span>
            </div>
            <div className="w-full h-2 bg-slate-200 dark:bg-[#1E2B38] rounded-[2px] overflow-hidden">
              <div
                className="h-full bg-emerald-700 transition-all duration-200"
                style={{ width: `${job?.progress.percent ?? 0}%` }}
              />
            </div>
            <button
              type="button"
              data-testid="v9-cancel-btn"
              onClick={() => void handleCancelV9()}
              className="w-full flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold bg-rose-700 hover:bg-rose-800 text-white rounded-[3px]"
            >
              <Square className="w-3.5 h-3.5" />
              إيقاف تحليل V9
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-testid="v9-run-analysis-btn"
            disabled={
              externalBusy ||
              statusInfo?.engines.wasmAvailable === false ||
              (inputMode === 'pgn' ? !effectivePgn.trim() : !fenInput.trim())
            }
            onClick={() => void handleRunV9()}
            title={externalBusy ? 'أوقف تحليل V8 الجاري أولًا لمنع تشغيل مسارين معًا' : undefined}
            className="w-full flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px] transition-colors"
          >
            <Play className="w-3.5 h-3.5" />
            <span>
              {externalBusy ? (
                'تحليل V8 قيد التشغيل حاليًا'
              ) : inputMode === 'fen' ? (
                <>
                  تحليل وضعية <bdi dir="ltr">FEN</bdi> عبر <bdi dir="ltr">V9</bdi>
                </>
              ) : (
                <>
                  تحليل <bdi dir="ltr">V9</bdi> عبر <bdi dir="ltr">Stockfish 19</bdi>
                </>
              )}
            </span>
          </button>
        )}

        {statusInfo && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-slate-400">
            <span>
              <bdi dir="ltr">WASM:</bdi>{' '}
              {statusInfo.engines.wasmAvailable ? `متاح (${statusInfo.engines.defaultWasmFlavor})` : 'غير متاح'}
            </span>
            <span>
              <bdi dir="ltr">Native:</bdi>{' '}
              {statusInfo.engines.nativeAvailable ? 'متاح' : 'غير متاح في الحاوية'}
            </span>
          </div>
        )}
      </div>

      {/* Error / Detailed Validation Issues Banner */}
      {errorMsg && (
        <div
          className="p-2.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] text-[11px] text-rose-800 dark:text-rose-200 flex items-start gap-1.5"
          data-testid="v9-error-banner"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
          <span>{errorMsg}</span>
        </div>
      )}

      {validationIssues.length > 0 && (
        <div
          className="p-2.5 bg-rose-50/90 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] space-y-1 text-[10px] text-rose-900 dark:text-rose-200"
          data-testid="v9-validation-issues"
        >
          <div className="font-bold">تفاصيل أخطاء التحقق الصارم ({validationIssues.length}):</div>
          <ul className="space-y-0.5 font-mono-ltr break-all" dir="ltr">
            {validationIssues.slice(0, 8).map((iss, idx) => (
              <li key={`${iss.code}-${idx}`}>• {formatValidationIssueAr(iss)}</li>
            ))}
          </ul>
          {validationIssues.length > 8 && (
            <div className="text-[10px] opacity-80">... و{validationIssues.length - 8} خطأ إضافي.</div>
          )}
        </div>
      )}

      {savedNotice && (
        <div className="px-2.5 py-1.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 rounded-[3px] text-[11px] text-emerald-800 dark:text-emerald-200 flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>{savedNotice}</span>
        </div>
      )}

      {/* Standalone FEN Evaluation Card (NO fake game report or move history!) */}
      {inputMode === 'fen' && job?.kind === 'fen' && (job.fenEvaluation || job.fenTerminalMeta) && (
        <div
          className="p-2.5 bg-white dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px] space-y-2"
          data-testid="v9-fen-result"
        >
          <div className="flex items-center justify-between text-[11px] font-bold">
            <span>نتيجة تقييم الوضعية المستقلة</span>
            <span className="font-mono-ltr text-emerald-700 dark:text-emerald-400">
              {job.fenSideToMove === 'w' ? 'الدور: الأبيض (w)' : job.fenSideToMove === 'b' ? 'الدور: الأسود (b)' : 'الدور: غير معروف'}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px]">
              <div className="text-[10px] text-slate-500">التقييم (Eval White)</div>
              <div className="font-mono-ltr font-bold mt-0.5">{formatScoreV9(job.fenEvaluation)}</div>
            </div>
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px]">
              <div className="text-[10px] text-slate-500">أفضل نقلة (UCI)</div>
              <div className="font-mono-ltr font-bold mt-0.5">{job.fenBestMoveUci ?? '—'}</div>
            </div>
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px]">
              <div className="text-[10px] text-slate-500">WDL (White)</div>
              <div className="font-mono-ltr font-bold mt-0.5">{formatWdlWhite(job.fenEvaluation)}</div>
            </div>
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[2px]">
              <div className="text-[10px] text-slate-500">E% (White)</div>
              <div className="font-mono-ltr font-bold mt-0.5">
                {formatPct(job.fenEvaluation?.expectedScorePctWhite ?? null)}
              </div>
            </div>
          </div>
          {job.fenEvaluation && job.fenEvaluation.pv.length > 0 && (
            <div className="text-[10px] font-mono-ltr text-slate-600 dark:text-slate-300 bg-[#F6F7F4] dark:bg-[#18222D] p-2 rounded-[2px]" dir="ltr">
              PV: {job.fenEvaluation.pv.slice(0, 8).join(' ')} (d={job.fenEvaluation.depth}, nodes={job.fenEvaluation.nodes ?? '—'})
            </div>
          )}
          {job.fenTerminalMeta && (
            <div className="text-[10px] text-amber-800 dark:text-amber-300">
              حالة نهائية: {job.fenTerminalMeta.outcome} ({job.fenTerminalMeta.reason}) · مصدر الدور: {job.fenTerminalMeta.source}
            </div>
          )}
          <div className="text-[10px] font-mono-ltr text-slate-500 break-all" dir="ltr">
            inputSha256: {job.inputSha256}
          </div>
        </div>
      )}

      {/* Multi-Game Batch Selector (PGN) */}
      {inputMode === 'pgn' && batchReports && batchReports.length > 1 && (
        <div
          className="p-2 bg-emerald-50/60 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900 rounded-[3px] space-y-1.5"
          data-testid="v9-batch-selector"
        >
          <div className="text-[11px] font-bold text-emerald-900 dark:text-emerald-200">
            دفعة متعددة المباريات ({batchReports.length} مباراة — تمت معالجة جميع المباريات)
          </div>
          <div className="flex flex-wrap gap-1">
            {batchReports.map((br, idx) => (
              <button
                key={br.gameIndex}
                type="button"
                onClick={() => setSelectedBatchIdx(idx)}
                className={`px-2 py-1 text-[10px] font-semibold rounded-[2px] border ${
                  selectedBatchIdx === idx
                    ? 'bg-emerald-700 text-white border-emerald-700'
                    : 'bg-white dark:bg-[#18222D] text-slate-700 dark:text-slate-200 border-slate-300 dark:border-[#2C3B4B]'
                }`}
              >
                #{br.gameIndex}: {br.headers.White || '?'} vs {br.headers.Black || '?'} ({br.status})
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Report Summary & Honest Status (PGN) */}
      {inputMode === 'pgn' && activeReport && (
        <div className="space-y-3" data-testid="v9-report-view">
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px]">
              <div className="text-slate-500 dark:text-slate-400 text-[10px]">حالة التقرير</div>
              <div className="font-mono-ltr font-bold mt-0.5 flex items-center gap-1">
                {activeReport.status === 'complete' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                )}
                <span>{activeReport.status}</span>
              </div>
            </div>
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px]">
              <div className="text-slate-500 dark:text-slate-400 text-[10px]">اكتمال النقلات</div>
              <div className="font-mono-ltr font-bold mt-0.5">
                {activeReport.completeness.analyzedPlyCount} / {activeReport.completeness.expectedPlyCount ?? '—'}
              </div>
            </div>
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px]">
              <div className="text-slate-500 dark:text-slate-400 text-[10px]">دقة الأبيض / الأسود</div>
              <div className="font-bold mt-0.5 text-slate-700 dark:text-slate-200">
                {activeReport.summary.whiteAccuracyPct !== null && activeReport.summary.blackAccuracyPct !== null
                  ? `${formatPct(activeReport.summary.whiteAccuracyPct)} / ${formatPct(activeReport.summary.blackAccuracyPct)}`
                  : 'غير معتمدة (null)'}
              </div>
            </div>
            <div className="p-2 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[3px]">
              <div className="text-slate-500 dark:text-slate-400 text-[10px]">تصنيف النقلات</div>
              <div className="font-bold mt-0.5 text-slate-700 dark:text-slate-200">غير معتمد (null)</div>
            </div>
          </div>

          {/* Save / Export / Import Actions */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleSaveReport}
              data-testid="v9-save-report-btn"
              className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold bg-white dark:bg-[#121A23] border border-slate-300 dark:border-[#2C3B4B] hover:border-emerald-600 rounded-[3px] text-slate-800 dark:text-slate-100"
            >
              <Bookmark className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              حفظ محلي
            </button>
            <button
              type="button"
              onClick={() => downloadV9ReportJson(activeReport, `chesslab-v9-${gameLabel}`)}
              data-testid="v9-export-json-btn"
              className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold bg-white dark:bg-[#121A23] border border-slate-300 dark:border-[#2C3B4B] hover:border-emerald-600 rounded-[3px] text-slate-800 dark:text-slate-100"
            >
              <Download className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              تصدير JSON
            </button>
            <button
              type="button"
              onClick={() => importInputRef.current?.click()}
              data-testid="v9-import-json-btn"
              className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold bg-white dark:bg-[#121A23] border border-slate-300 dark:border-[#2C3B4B] hover:border-emerald-600 rounded-[3px] text-slate-800 dark:text-slate-100"
            >
              <Upload className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              استيراد JSON
            </button>
          </div>

          {/* Moves Table */}
          {activeReport.moves.length > 0 && (
            <div className="border border-slate-200 dark:border-[#253240] rounded-[3px] overflow-hidden">
              <div className="max-h-[300px] overflow-auto">
                <table className="w-full text-[10px] border-collapse">
                  <thead className="bg-slate-100 dark:bg-[#111820] text-slate-600 dark:text-slate-300 sticky top-0">
                    <tr>
                      <th className="px-2 py-1.5 text-right font-semibold">#</th>
                      <th className="px-2 py-1.5 text-right font-semibold">النقلة</th>
                      <th className="px-2 py-1.5 text-left font-semibold font-mono-ltr">Eval(W)</th>
                      <th className="px-2 py-1.5 text-left font-semibold font-mono-ltr">E%(W)</th>
                      <th className="px-2 py-1.5 text-left font-semibold font-mono-ltr">Loss%</th>
                      <th className="px-2 py-1.5 text-left font-semibold font-mono-ltr">cpLoss</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#222F3D]">
                    {activeReport.moves.map((mv) => {
                      const isActive = mv.ply === currentPly;
                      return (
                        <tr
                          key={mv.ply}
                          onClick={() => onSelectPly(mv.ply)}
                          className={`cursor-pointer transition-colors ${
                            isActive
                              ? 'bg-emerald-50 dark:bg-emerald-950/40'
                              : 'hover:bg-slate-50 dark:hover:bg-[#1D2936]'
                          }`}
                        >
                          <td className="px-2 py-1.5 font-mono-ltr text-slate-500">{mv.ply}</td>
                          <td className="px-2 py-1.5 font-mono-ltr font-bold text-slate-900 dark:text-slate-100">
                            {mv.san}
                            <div className="text-[9px] font-normal text-slate-500">
                              {formatTransitionKindAr(mv.lossTransitionKind)}
                            </div>
                          </td>
                          <td className="px-2 py-1.5 text-left font-mono-ltr text-slate-700 dark:text-slate-200 whitespace-nowrap">
                            {formatScoreV9(mv.evalAfter)}
                            <div className="text-[9px] text-slate-400">
                              WDL {formatWdlWhite(mv.evalAfter)}
                            </div>
                          </td>
                          <td className="px-2 py-1.5 text-left font-mono-ltr text-slate-700 dark:text-slate-200">
                            {formatPct(mv.evalAfter?.expectedScorePctWhite ?? null)}
                          </td>
                          <td className="px-2 py-1.5 text-left font-mono-ltr font-semibold text-slate-800 dark:text-slate-100">
                            {formatPct(mv.expectedScoreLossPct)}
                          </td>
                          <td className="px-2 py-1.5 text-left font-mono-ltr text-slate-600 dark:text-slate-300">
                            {formatCpLoss(mv.cpLoss)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Collapsible Technical Provenance */}
          <details className="group border border-slate-200 dark:border-[#253240] rounded-[3px] bg-[#F6F7F4] dark:bg-[#121A23]">
            <summary className="px-2.5 py-2 cursor-pointer flex items-center justify-between text-[11px] font-semibold text-slate-700 dark:text-slate-200 list-none">
              <span>التفاصيل التقنية والمصدر (Provenance)</span>
              <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
            </summary>
            <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-200 dark:border-[#253240] space-y-1 text-[10px] font-mono-ltr text-slate-600 dark:text-slate-300 break-all">
              <div>contractVersion: {activeReport.contractVersion}</div>
              <div>engine: {activeReport.engine.identity.idName ?? 'unknown'} ({activeReport.engine.identity.runtimeKind})</div>
              <div>artifact: {activeReport.engine.binaryFingerprint.artifactName ?? '—'}</div>
              <div>binarySha256: {activeReport.engine.binaryFingerprint.sha256 ?? '—'}</div>
              <div>settingsSha256: {activeReport.engine.runtimeSettings.settingsFingerprintSha256 ?? '—'}</div>
              <div>paramsSha256: {activeReport.provenance.paramsSha256}</div>
              <div>pgnSha256: {activeReport.input.pgnSha256 ?? '—'}</div>
              <div>source: {activeReport.provenance.source}</div>
              <div>analyzedAtUtc: {activeReport.provenance.analyzedAtUtc}</div>
              <div>deduplicated: {job ? String(job.deduplicated) : '—'}</div>
              {(activeBatchEntry?.integrityCheck ?? job?.integrityCheck) && (
                <div
                  className={
                    (activeBatchEntry?.integrityCheck ?? job?.integrityCheck)?.ok
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-rose-700 dark:text-rose-400'
                  }
                >
                  integrityGate:{' '}
                  {(activeBatchEntry?.integrityCheck ?? job?.integrityCheck)?.ok
                    ? 'PASSED (0 violations)'
                    : `FAILED (${(activeBatchEntry?.integrityCheck ?? job?.integrityCheck)?.violationCount})`}
                </div>
              )}
              {activeReport.errors.length > 0 && (
                <div className="text-rose-700 dark:text-rose-400 pt-1">
                  errors: {activeReport.errors.map((e) => `${e.code}: ${e.message}`).join(' | ')}
                </div>
              )}
            </div>
          </details>
        </div>
      )}

      {/* Hidden file input for Import JSON (always available even before running analysis!) */}
      <input
        ref={importInputRef}
        type="file"
        accept=".json,application/json"
        data-testid="v9-import-json-input"
        onChange={handleImportFile}
        className="hidden"
      />

      {!activeReport && inputMode === 'pgn' && (
        <button
          type="button"
          onClick={() => importInputRef.current?.click()}
          className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold bg-white dark:bg-[#121A23] border border-slate-300 dark:border-[#2C3B4B] hover:border-emerald-600 rounded-[3px] text-slate-700 dark:text-slate-200"
        >
          <Upload className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
          استيراد تقرير AnalysisReportV9 (JSON)
        </button>
      )}

      {/* Saved V9 Reports */}
      {savedReports.length > 0 && (
        <details className="group border border-slate-200 dark:border-[#253240] rounded-[3px] bg-white dark:bg-[#121A23]">
          <summary className="px-2.5 py-2 cursor-pointer flex items-center justify-between text-[11px] font-semibold text-slate-700 dark:text-slate-200 list-none">
            <span>تقارير V9 المحفوظة محليًا ({savedReports.length})</span>
            <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
          </summary>
          <div className="px-2.5 py-1 text-[10px] text-slate-500 border-t border-slate-100 dark:border-[#222F3D]">
            تُحفظ التقارير في هذا المتصفح فقط (localStorage) — لا توجد مزامنة سحابية لتقارير V9.
          </div>
          <div className="divide-y divide-slate-100 dark:divide-[#222F3D] border-t border-slate-200 dark:border-[#253240]">
            {savedReports.map((entry) => (
              <div key={entry.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => handleRestoreSaved(entry)}
                  className="text-right truncate flex-1 hover:text-emerald-700 dark:hover:text-emerald-400 font-medium"
                >
                  {entry.label}
                  <span className="block text-[9px] font-mono-ltr text-slate-400">
                    v{entry.contractVersion} · {entry.report.status} · {entry.report.completeness.analyzedPlyCount}/{entry.report.completeness.expectedPlyCount ?? '—'}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label="حذف تقرير V9 المحفوظ"
                  onClick={() => handleDeleteSaved(entry.id)}
                  className="p-1 text-slate-400 hover:text-rose-600"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
};
