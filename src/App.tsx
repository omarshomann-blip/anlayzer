import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, Square } from 'chess.js';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Cloud,
  ExternalLink,
  FolderOpen,
  Loader2,
  Moon,
  Play,
  Plus,
  Settings,
  Square as StopIcon,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
  XCircle,
} from 'lucide-react';
import {
  AnalysisRouteMode,
  ChessApiTransport,
  CloudAnalysisProgress,
  CoachExplanation,
  DiagnosticEntry,
  GameAnalysisResult,
  HybridSettings,
  PendingBackgroundJob,
  PositionEval,
  ScoreValue,
  SourceBreakdown,
} from './types/chess';
import {
  buildPgnFromMoves,
  getGameOutcomeDescription,
  ParsedGame,
  parsePgnGame,
  SAMPLE_GAMES,
  STANDARD_START_FEN,
  uciToMoveObj,
  validateFen,
} from './engine/chessLogic';
import {
  analyzeGameHybrid,
  buildGameResultFromRawPgnAndEvals,
  emptySourceBreakdown,
} from './engine/cloudAnalysis';
import { CloudAnalysisRouter, runAllConnectivityDiagnostics } from './engine/cloudRouter';
import {
  loadHybridSettings,
  loadRouteMode,
  saveHybridSettings,
  saveRouteMode,
} from './engine/hybridSettings';
import { hydrateCompletedGitHubJob, pollGitHubActionsJob } from './engine/githubJobs';
import { explainMoveLocally } from './engine/tacticalTags';
import {
  adaptReportToLegacyGameResult,
  loadAccuracyPreferences,
  loadClassificationPreset,
  runComprehensiveReview,
  saveAccuracyPreferences,
  saveClassificationPreset,
} from './review/reviewPipeline';
import type {
  ClassificationPresetId,
  ReviewAccuracyPreferences,
} from './review/types';
import {
  deleteAnalyzedGame,
  deletePendingJob,
  listAnalyzedGames,
  listPendingJobs,
  saveAnalyzedGame,
} from './storage/gameStorage';
import { chessSounds } from './utils/soundFx';
import { BoardArrow, ChessBoard } from './components/ChessBoard';
import { EvalBar } from './components/EvalBar';
import { MoveList } from './components/MoveList';
import { ReviewSummary } from './components/ReviewSummary';
import { CoachPanel } from './components/CoachPanel';
import { InputModal } from './components/InputModal';
import { HistoryPanel } from './components/HistoryPanel';
import { SettingsModal } from './components/SettingsModal';

type RightPanelTab = 'moves' | 'summary' | 'history';

export default function App() {
  // Theme & UI preferences
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('chess_theme') === 'dark';
  });
  const [muted, setMuted] = useState<boolean>(false);
  const [flipped, setFlipped] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<RightPanelTab>('moves');
  const [inputModalOpen, setInputModalOpen] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);

  // Hybrid settings & routing state
  const [settings, setSettings] = useState<HybridSettings>(() => loadHybridSettings());
  const [presetId, setPresetId] = useState<ClassificationPresetId>(() => loadClassificationPreset());
  const [accuracyPrefs, setAccuracyPrefs] = useState<ReviewAccuracyPreferences>(() =>
    loadAccuracyPreferences(),
  );
  const [routeMode, setRouteMode] = useState<AnalysisRouteMode>(() => loadRouteMode());
  const [pendingJobs, setPendingJobs] = useState<PendingBackgroundJob[]>([]);
  const [diagnosticsList, setDiagnosticsList] = useState<DiagnosticEntry[]>([]);
  const [diagLoading, setDiagLoading] = useState<boolean>(false);

  // Parsed game & active navigation state
  const [game, setGame] = useState<ParsedGame>(() => parsePgnGame(SAMPLE_GAMES[0].pgn));
  const [currentPly, setCurrentPly] = useState<number>(0);
  const focusPlyRef = useRef<number>(0);
  const [analysis, setAnalysis] = useState<GameAnalysisResult | null>(null);
  const [historyGames, setHistoryGames] = useState<GameAnalysisResult[]>([]);

  // Cloud analysis state
  const liveRouterRef = useRef<CloudAnalysisRouter | null>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [chessApiTransport, setChessApiTransport] = useState<ChessApiTransport>('ws');
  const [cloudProgress, setCloudProgress] = useState<CloudAnalysisProgress | null>(null);

  // Exploration, Show Line, Retry Mistake, and Coach states
  const [isExploreMode, setIsExploreMode] = useState<boolean>(false);
  const [exploreFen, setExploreFen] = useState<string>(STANDARD_START_FEN);
  const [exploreLastMove, setExploreLastMove] = useState<{ from: string; to: string } | null>(null);
  const [liveEval, setLiveEval] = useState<PositionEval | null>(null);
  const [isLiveSearching, setIsLiveSearching] = useState<boolean>(false);
  const liveAbortRef = useRef<AbortController | null>(null);

  const [retryState, setRetryState] = useState<{
    active: boolean;
    status: 'idle' | 'wrong' | 'solved';
    attemptedSan?: string;
  }>({ active: false, status: 'idle' });

  const [showLineState, setShowLineState] = useState<{
    active: boolean;
    baseFen: string;
    pvSan: string[];
    stepIndex: number;
  }>({ active: false, baseFen: STANDARD_START_FEN, pvSan: [], stepIndex: 0 });

  const [coachState, setCoachState] = useState<{
    loading: boolean;
    explanation: CoachExplanation | null;
    error: string | null;
  }>({ loading: false, explanation: null, error: null });

  // Sync dark mode class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
      localStorage.setItem('chess_theme', 'dark');
    } else {
      root.classList.remove('dark');
      localStorage.setItem('chess_theme', 'light');
    }
  }, [darkMode]);

  // Sync sound mute state
  useEffect(() => {
    chessSounds.setMuted(muted);
  }, [muted]);

  // Keep focusPlyRef updated for dynamic user-position-first analysis queue
  useEffect(() => {
    focusPlyRef.current = currentPly;
  }, [currentPly]);

  // Load saved history and pending background GitHub jobs on mount
  useEffect(() => {
    listAnalyzedGames().then(setHistoryGames).catch(() => setHistoryGames([]));
    listPendingJobs().then(setPendingJobs).catch(() => setPendingJobs([]));
  }, []);

  // Poll active GitHub Actions background jobs and hydrate completed results automatically
  useEffect(() => {
    const activeJobs = pendingJobs.filter((j) => j.status === 'queued' || j.status === 'in_progress');
    if (activeJobs.length === 0) return;

    let cancelled = false;
    const ctrl = new AbortController();

    const checkOnce = async () => {
      for (const job of activeJobs) {
        if (cancelled) return;
        try {
          const outcome = await pollGitHubActionsJob(job, settings.githubToken, ctrl.signal);
          if (cancelled) return;

          if (outcome.payload) {
            const completedResult = await hydrateCompletedGitHubJob(
              outcome.job,
              outcome.payload,
              buildGameResultFromRawPgnAndEvals,
            );
            await saveAnalyzedGame(completedResult);
            const updatedHistory = await listAnalyzedGames();
            if (!cancelled) {
              setHistoryGames(updatedHistory);
              setAnalysis(completedResult);
              try {
                const parsed = parsePgnGame(job.pgn);
                setGame(parsed);
                setCurrentPly(0);
              } catch {
                // ignore if current game is already matching
              }
              setActiveTab('summary');
            }
          }

          if (!cancelled) {
            const refreshed = await listPendingJobs();
            if (!cancelled) setPendingJobs(refreshed);
          }
        } catch {
          // Transient polling error — retry next interval
        }
      }
    };

    void checkOnce();
    const intervalId = window.setInterval(() => {
      void checkOnce();
    }, 5000);

    return () => {
      cancelled = true;
      ctrl.abort();
      window.clearInterval(intervalId);
    };
  }, [pendingJobs, settings.githubToken]);

  // Initialize Cloud Router for live exploration & clean up abort controllers on unmount
  useEffect(() => {
    const router = new CloudAnalysisRouter();
    liveRouterRef.current = router;

    return () => {
      analysisAbortRef.current?.abort();
      liveAbortRef.current?.abort();
      router.dispose();
    };
  }, []);

  // Current position FEN in normal game view
  const currentStep = currentPly > 0 ? game.steps[currentPly - 1] ?? null : null;
  const currentAnalyzedMove =
    analysis && currentPly > 0 ? analysis.moves[currentPly - 1] ?? null : null;

  const currentGameFen = useMemo(() => {
    if (currentPly === 0) return game.initialFen;
    return game.steps[currentPly - 1]?.fenAfter ?? game.initialFen;
  }, [currentPly, game.initialFen, game.steps]);

  // Show Line derived FEN
  const showLineFen = useMemo(() => {
    if (!showLineState.active) return currentGameFen;
    const chess = new Chess(showLineState.baseFen);
    for (let i = 0; i < showLineState.stepIndex; i++) {
      try {
        chess.move(showLineState.pvSan[i]);
      } catch {
        break;
      }
    }
    return chess.fen();
  }, [currentGameFen, showLineState]);

  // Displayed FEN on the board
  const displayedFen = isExploreMode
    ? exploreFen
    : showLineState.active
      ? showLineFen
      : retryState.active && currentAnalyzedMove
        ? currentAnalyzedMove.fenBefore
        : currentGameFen;

  // Displayed last move highlight
  const displayedLastMove = useMemo(() => {
    if (isExploreMode) return exploreLastMove;
    if (showLineState.active) return null;
    if (retryState.active) {
      const prevStep = currentPly > 1 ? game.steps[currentPly - 2] : null;
      return prevStep ? { from: prevStep.from, to: prevStep.to } : null;
    }
    return currentStep ? { from: currentStep.from, to: currentStep.to } : null;
  }, [currentPly, currentStep, exploreLastMove, game.steps, isExploreMode, retryState.active, showLineState.active]);

  // Displayed score for EvalBar
  const displayedScore: ScoreValue = useMemo(() => {
    if (isExploreMode && liveEval) return liveEval.score;
    if (analysis) {
      if (currentPly === 0) return analysis.startEval.score;
      const mv = analysis.moves[currentPly - 1];
      if (mv) {
        return retryState.active ? mv.scoreBefore : mv.scoreAfter;
      }
    }
    if (liveEval) return liveEval.score;
    return { cp: 0, mate: null };
  }, [analysis, currentPly, isExploreMode, liveEval, retryState.active]);

  // SVG Arrows on the board
  const boardArrows = useMemo<BoardArrow[]>(() => {
    if (retryState.active) return [];
    const arrows: BoardArrow[] = [];

    if (isExploreMode && liveEval?.bestMoveUci) {
      const bm = uciToMoveObj(liveEval.bestMoveUci);
      if (bm) {
        arrows.push({ from: bm.from, to: bm.to, color: '#16A34A', opacity: 0.85, kind: 'best' });
      }
      return arrows;
    }

    if (showLineState.active) return arrows;

    if (currentAnalyzedMove) {
      const cls = currentAnalyzedMove.classification;
      const isBadMove =
        cls === 'inaccuracy' || cls === 'mistake' || cls === 'miss' || cls === 'blunder';

      if (isBadMove) {
        // Red/orange arrow on the played mistake
        arrows.push({
          from: currentAnalyzedMove.from,
          to: currentAnalyzedMove.to,
          color: cls === 'inaccuracy' ? '#EA580C' : '#DC2626',
          opacity: 0.8,
          kind: 'played',
        });
      }

      // Green arrow for best move from this position (only if different from played or if bad move)
      if (currentAnalyzedMove.bestMoveUci) {
        const bm = uciToMoveObj(currentAnalyzedMove.bestMoveUci);
        if (bm && (currentAnalyzedMove.bestMoveUci !== currentAnalyzedMove.uci || isBadMove)) {
          arrows.push({ from: bm.from, to: bm.to, color: '#16A34A', opacity: 0.88, kind: 'best' });
        }
      }

      // Blue arrow for opponent's threat after this move
      if (currentAnalyzedMove.threatUci && isBadMove) {
        const th = uciToMoveObj(currentAnalyzedMove.threatUci);
        if (th) {
          arrows.push({ from: th.from, to: th.to, color: '#2563EB', opacity: 0.72, kind: 'threat' });
        }
      }
    }

    return arrows;
  }, [currentAnalyzedMove, isExploreMode, liveEval, retryState.active, showLineState.active]);

  // Clear temporary sub-modes when switching ply
  const resetMoveOverlays = useCallback(() => {
    setRetryState({ active: false, status: 'idle' });
    setShowLineState({ active: false, baseFen: STANDARD_START_FEN, pvSan: [], stepIndex: 0 });
    setCoachState({ loading: false, explanation: null, error: null });
  }, []);

  // Trigger sound effect for a move step
  const playMoveAudio = useCallback((fenAfter: string, flags: string, captured?: string) => {
    const chess = new Chess(fenAfter);
    if (chess.isGameOver()) {
      chessSounds.play('end');
    } else if (chess.inCheck()) {
      chessSounds.play('check');
    } else if (flags.includes('k') || flags.includes('q')) {
      chessSounds.play('castle');
    } else if (captured) {
      chessSounds.play('capture');
    } else {
      chessSounds.play('move');
    }
  }, []);

  const goToPly = useCallback(
    (targetPly: number, playAudio = true) => {
      const clamped = Math.max(0, Math.min(game.steps.length, targetPly));
      setCurrentPly(clamped);
      resetMoveOverlays();
      if (playAudio && clamped > 0) {
        const step = game.steps[clamped - 1];
        if (step) playMoveAudio(step.fenAfter, step.flags, step.captured);
      }
    },
    [game.steps, playMoveAudio, resetMoveOverlays],
  );

  // Keyboard navigation (ArrowLeft / ArrowRight / ArrowUp / ArrowDown / Home / End)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        inputModalOpen ||
        settingsOpen
      ) {
        return;
      }

      if (showLineState.active) {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          setShowLineState((s) => ({ ...s, stepIndex: Math.min(s.pvSan.length, s.stepIndex + 1) }));
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setShowLineState((s) => ({ ...s, stepIndex: Math.max(0, s.stepIndex - 1) }));
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
        }
        return;
      }

      if (isExploreMode) return;

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        goToPly(currentPly + 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goToPly(currentPly - 1, false);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        goToPly(currentPly - 2, false);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        goToPly(currentPly + 2);
      } else if (e.key === 'Home') {
        e.preventDefault();
        goToPly(0, false);
      } else if (e.key === 'End') {
        e.preventDefault();
        goToPly(game.steps.length);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    currentPly,
    game.steps.length,
    goToPly,
    inputModalOpen,
    isExploreMode,
    settingsOpen,
    showLineState.active,
  ]);

  // Live Cloud evaluation when in Free Explore Mode
  const runLiveEvaluation = useCallback(
    (fen: string) => {
      const router = liveRouterRef.current;
      if (!router || isAnalyzing) return;

      liveAbortRef.current?.abort();
      const ctrl = new AbortController();
      liveAbortRef.current = ctrl;
      setIsLiveSearching(true);

      router
        .evaluatePosition(
          fen,
          {
            depth: 12,
            variants: 2,
            maxThinkingTime: 80,
            transport: chessApiTransport,
          },
          ctrl.signal,
        )
        .then((finalEval) => {
          if (!ctrl.signal.aborted) {
            setLiveEval(finalEval);
            setIsLiveSearching(false);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setIsLiveSearching(false);
        });
    },
    [chessApiTransport, isAnalyzing],
  );

  useEffect(() => {
    if (isExploreMode) {
      runLiveEvaluation(exploreFen);
    } else {
      liveAbortRef.current?.abort();
      setIsLiveSearching(false);
    }
  }, [exploreFen, isExploreMode, runLiveEvaluation]);

  // Handle board move (Explore Mode, Retry Mistake Mode, or Manual Entry)
  const handleBoardMove = useCallback(
    (from: string, to: string, promotion?: string): boolean => {
      // 1. Retry Mistake Mode
      if (retryState.active && currentAnalyzedMove) {
        const chess = new Chess(currentAnalyzedMove.fenBefore);
        try {
          const mv = chess.move({
            from: from as Square,
            to: to as Square,
            promotion: promotion || 'q',
          });
          const playedUci = `${mv.from}${mv.to}${mv.promotion ?? ''}`;
          const isCorrect =
            playedUci === currentAnalyzedMove.bestMoveUci ||
            mv.san === currentAnalyzedMove.bestMoveSan;

          playMoveAudio(chess.fen(), mv.flags, mv.captured);
          if (isCorrect) {
            setRetryState({ active: true, status: 'solved', attemptedSan: mv.san });
          } else {
            setRetryState({ active: true, status: 'wrong', attemptedSan: mv.san });
          }
          return true;
        } catch {
          return false;
        }
      }

      // 2. Free Explore Mode
      if (isExploreMode) {
        const chess = new Chess(exploreFen);
        try {
          const mv = chess.move({
            from: from as Square,
            to: to as Square,
            promotion: promotion || 'q',
          });
          setExploreFen(chess.fen());
          setExploreLastMove({ from: mv.from, to: mv.to });
          playMoveAudio(chess.fen(), mv.flags, mv.captured);
          return true;
        } catch {
          return false;
        }
      }

      // 3. Manual Game Entry (append move when standing at end of game and not yet analyzed)
      if (!analysis && currentPly === game.steps.length) {
        const chess = new Chess(currentGameFen);
        try {
          const mv = chess.move({
            from: from as Square,
            to: to as Square,
            promotion: promotion || 'q',
          });
          const allSans = [...game.steps.map((s) => s.san), mv.san];
          const newPgn = buildPgnFromMoves(game.initialFen, allSans, game.headers);
          const parsed = parsePgnGame(newPgn);
          setGame(parsed);
          setCurrentPly(parsed.steps.length);
          playMoveAudio(chess.fen(), mv.flags, mv.captured);
          return true;
        } catch {
          return false;
        }
      }

      return false;
    },
    [
      analysis,
      currentAnalyzedMove,
      currentGameFen,
      currentPly,
      exploreFen,
      game.headers,
      game.initialFen,
      game.steps,
      isExploreMode,
      playMoveAudio,
      retryState.active,
    ],
  );

  // Start Hybrid Multi-Path Game Analysis
  const handleStartAnalysis = async () => {
    if (game.steps.length === 0 || isAnalyzing) return;

    liveAbortRef.current?.abort();
    setIsExploreMode(false);
    resetMoveOverlays();

    const ctrl = new AbortController();
    analysisAbortRef.current = ctrl;
    setIsAnalyzing(true);
    setAnalysisError(null);
    setCloudProgress({
      phase: routeMode === 'leapcell' ? 'leapcell' : routeMode === 'github' ? 'github-dispatch' : 'stage1',
      completedPositions: 0,
      totalPositions: game.steps.length + 1,
      percent: 0,
      sources: emptySourceBreakdown(),
      lichessPaused: false,
      elapsedMs: 0,
      avgMsPerPos: 0,
    });

    try {
      const outcome = await analyzeGameHybrid(
        game,
        {
          routeMode,
          transport: chessApiTransport,
          settings,
          getFocusPly: () => focusPlyRef.current,
        },
        (update) => setCloudProgress(update),
        (partial) => {
          if (!ctrl.signal.aborted) {
            setAnalysis(partial);
          }
        },
        ctrl.signal,
      );

      if (outcome.kind === 'background') {
        const refreshedJobs = await listPendingJobs();
        setPendingJobs(refreshedJobs);
        setIsAnalyzing(false);
        setCloudProgress(null);
        return;
      }

      setAnalysis(outcome.result);
      setIsAnalyzing(false);
      setCloudProgress(null);
      setActiveTab('summary');
      await saveAnalyzedGame(outcome.result);
      const updated = await listAnalyzedGames();
      setHistoryGames(updated);
    } catch (err) {
      setIsAnalyzing(false);
      setCloudProgress(null);
      if (!(err instanceof Error && err.message === 'CANCELLED')) {
        setAnalysisError(
          err instanceof Error
            ? err.message
            : 'حدث خطأ أثناء التحليل السحابي للمباراة.',
        );
      }
    }
  };

  const handleStopAnalysis = () => {
    analysisAbortRef.current?.abort();
  };

  const handleRunDiagnostics = async () => {
    setDiagLoading(true);
    try {
      const list = await runAllConnectivityDiagnostics(settings);
      setDiagnosticsList(list);
    } finally {
      setDiagLoading(false);
    }
  };

  const handleDismissJob = async (jobId: string) => {
    await deletePendingJob(jobId);
    const refreshed = await listPendingJobs();
    setPendingJobs(refreshed);
  };

  // Load PGN / FEN / Manual Board
  const handleLoadPgn = (rawPgn: string): string | null => {
    try {
      analysisAbortRef.current?.abort();
      const parsed = parsePgnGame(rawPgn);
      setGame(parsed);
      setAnalysis(null);
      setCurrentPly(0);
      setIsExploreMode(false);
      setActiveTab('moves');
      resetMoveOverlays();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'تعذر قراءة PGN.';
    }
  };

  const handleLoadFen = (rawFen: string): string | null => {
    const check = validateFen(rawFen);
    if (!check.valid || !check.normalizedFen) {
      return check.error ?? 'وضعية FEN غير صالحة.';
    }
    analysisAbortRef.current?.abort();
    setGame({
      initialFen: check.normalizedFen,
      pgn: '',
      headers: { White: 'الأبيض', Black: 'الأسود', Result: '*' },
      steps: [],
    });
    setAnalysis(null);
    setCurrentPly(0);
    setIsExploreMode(true);
    setExploreFen(check.normalizedFen);
    setExploreLastMove(null);
    setActiveTab('moves');
    resetMoveOverlays();
    return null;
  };

  const handleStartManualBoard = () => {
    analysisAbortRef.current?.abort();
    setGame({
      initialFen: STANDARD_START_FEN,
      pgn: '',
      headers: { White: 'الأبيض', Black: 'الأسود', Result: '*' },
      steps: [],
    });
    setAnalysis(null);
    setCurrentPly(0);
    setIsExploreMode(false);
    setActiveTab('moves');
    resetMoveOverlays();
  };

  // Hydrate or re-classify a saved/existing GameAnalysisResult via the deterministic review pipeline
  const hydrateOrReclassifyResult = useCallback(
    (
      sourceResult: GameAnalysisResult,
      targetPreset: ClassificationPresetId,
      targetAccuracyPrefs: ReviewAccuracyPreferences = accuracyPrefs,
    ): GameAnalysisResult => {
      try {
        const parsed = parsePgnGame(sourceResult.pgn);
        if (sourceResult.reviewReport) {
          const prev = sourceResult.reviewReport;
          const rawPositions = prev.positions.map((p) => ({
            index: p.index,
            fen: p.fen,
            schemaVersion: p.schemaVersion,
            rawScore: p.rawScore,
            rawScoreType: p.rawScoreType,
            rawPerspective: p.rawPerspective,
            cpWhite: p.cpWhite,
            mateWhite: p.mateWhite,
            winPercentWhite: p.winWhite,
            bestScoreCpWhite: p.bestScoreCpWhite,
            secondBestScoreCpWhite: p.secondBestScoreCpWhite,
            thirdBestScoreCpWhite: p.thirdBestScoreCpWhite,
            playedMoveUci: p.playedMoveUci,
            playedMoveScoreCpWhite: p.playedMoveScoreCpWhite,
            bestMove: p.bestMoveUci,
            pv: p.pv,
            pv2: p.pv2,
            pv3: p.pv3,
            lines: p.lines.map((l) => ({
              multipv: l.multipv,
              depth: l.depth,
              seldepth: l.seldepth,
              cpWhite: l.cpWhite,
              mateWhite: l.mateWhite,
              movesUci: l.movesUci,
            })),
            depth: p.depth,
            seldepth: p.seldepth,
            nodes: p.nodes,
            nps: p.nps,
            timeMs: p.timeMs,
            multiPV: p.multiPV,
            source: p.source,
            engineName: p.engineName,
          }));

          const report = runComprehensiveReview({
            game: parsed,
            rawServerPayload: {
              schemaVersion: prev.schemaVersion,
              engineMeta: prev.engineMeta,
              positions: rawPositions,
            },
            defaultProvider: prev.engineMeta.provider,
            defaultUrl: prev.engineMeta.enginePathOrUrl,
            targetDepth: prev.engineMeta.targetDepth,
            multiPVRequested: prev.engineMeta.multiPVRequested,
            jobId: prev.engineMeta.jobId,
            durationMs: prev.engineMeta.durationMs,
            presetId: targetPreset,
            accuracyPreferences: targetAccuracyPrefs,
          });
          return {
            ...adaptReportToLegacyGameResult(report, sourceResult.routeUsed ?? 'direct'),
            id: sourceResult.id,
            createdAt: sourceResult.createdAt,
          };
        }

        // Legacy saved game without reviewReport: rebuild from startEval + moves
        const browserEvals: PositionEval[] = [sourceResult.startEval];
        for (const mv of sourceResult.moves) {
          browserEvals.push({
            fen: mv.fenAfter,
            depth: sourceResult.depth,
            source: mv.classification === 'book' ? 'book' : 'cache',
            lines: [
              {
                multipv: 1,
                depth: sourceResult.depth,
                score: mv.scoreAfter,
                movesUci: mv.afterPvUci ?? [],
                movesSan: mv.afterPvSan ?? [],
              },
            ],
            bestMoveUci: mv.threatUci,
            bestMoveSan: mv.threatSan,
            score: mv.scoreAfter,
            whiteWinPercent: mv.winAfter,
          });
        }
        const report = runComprehensiveReview({
          game: parsed,
          browserEvals,
          defaultProvider:
            sourceResult.routeUsed === 'leapcell'
              ? 'leapcell'
              : sourceResult.routeUsed === 'github'
                ? 'github-actions'
                : 'indexeddb-cache',
          targetDepth: sourceResult.depth,
          durationMs: sourceResult.elapsedMs ?? null,
          presetId: targetPreset,
          accuracyPreferences: targetAccuracyPrefs,
        });
        return {
          ...adaptReportToLegacyGameResult(report, sourceResult.routeUsed ?? 'direct'),
          id: sourceResult.id,
          createdAt: sourceResult.createdAt,
        };
      } catch {
        return sourceResult;
      }
    },
    [accuracyPrefs],
  );

  // Load saved game from history immediately without re-analysis
  const handleSelectSavedGame = (saved: GameAnalysisResult) => {
    analysisAbortRef.current?.abort();
    try {
      const parsed = parsePgnGame(saved.pgn);
      const hydrated = saved.reviewReport ? saved : hydrateOrReclassifyResult(saved, presetId, accuracyPrefs);
      setGame(parsed);
      setAnalysis(hydrated);
      setCurrentPly(0);
      setIsExploreMode(false);
      setActiveTab('summary');
      resetMoveOverlays();
    } catch {
      // Fallback if PGN wasn't standard
    }
  };

  const handleDeleteSavedGame = async (id: string) => {
    await deleteAnalyzedGame(id);
    const updated = await listAnalyzedGames();
    setHistoryGames(updated);
  };

  // Strict deterministic move explanation from Stockfish metrics, material delta, and PV vs PV2 (NO LLM/Gemini)
  const handleExplainMove = () => {
    if (!currentAnalyzedMove) return;
    const reviewMove = analysis?.reviewReport?.moves[currentPly - 1];
    const explanationText =
      reviewMove?.explanationAr || explainMoveLocally(currentAnalyzedMove);
    setCoachState({
      loading: false,
      explanation: { text: explanationText, source: 'local' },
      error: null,
    });
  };

  const outcomeDesc = getGameOutcomeDescription(displayedFen);
  const topPlayerName = flipped ? game.headers.White : game.headers.Black;
  const bottomPlayerName = flipped ? game.headers.Black : game.headers.White;
  const boardInteractive =
    isExploreMode ||
    retryState.active ||
    (!analysis && currentPly === game.steps.length && !showLineState.active);

  return (
    <div className="min-h-screen flex flex-col bg-[#F5F6F3] dark:bg-[#111820] text-[#18221D] dark:text-[#E2E8F0] transition-colors">
      {/* 3-Zone Top Bar */}
      <header className="bg-white dark:bg-[#161F29] border-b border-slate-200 dark:border-[#24313F]">
        <div className="max-w-[1440px] mx-auto px-3 sm:px-6 h-14 flex items-center justify-between gap-3 sm:gap-8">
          {/* Zone 1: Brand Wordmark */}
          <a
            href="/"
            className="text-base sm:text-lg font-display font-bold tracking-tight text-emerald-800 dark:text-emerald-400 whitespace-nowrap shrink-0"
          >
            محلل الشطرنج
          </a>

          {/* Zone 2: Clean Single-Line Nav Tabs (desktop; panel tabs handle mobile directly) */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium">
            <button
              type="button"
              onClick={() => setActiveTab('moves')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'moves'
                  ? 'border-emerald-700 text-emerald-800 dark:text-emerald-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              النقلات
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('summary')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'summary'
                  ? 'border-emerald-700 text-emerald-800 dark:text-emerald-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              ملخص المراجعة
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'history'
                  ? 'border-emerald-700 text-emerald-800 dark:text-emerald-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              السجل ({historyGames.length})
            </button>
          </nav>

          {/* Zone 3: Single Primary Action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setInputModalOpen(true)}
              className="flex items-center gap-1.5 px-3 sm:px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px] transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>إدخال مباراة</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Responsive Workspace: Mobile puts Board + Eval Bar FIRST, Desktop uses 3 columns */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-3 sm:px-6 py-2.5 sm:py-5 [overflow-anchor:none]">
        {/* Cloud Analysis Error Banner */}
        {analysisError && (
          <div
            className="mb-4 p-3.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] flex items-center justify-between gap-3"
            data-testid="analysis-error-banner"
          >
            <div className="flex items-start gap-2.5 text-xs text-rose-900 dark:text-rose-200">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold">تعذر إتمام التحليل السحابي</div>
                <p className="mt-0.5 text-rose-800 dark:text-rose-300">{analysisError}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAnalysisError(null)}
              className="text-xs font-semibold text-rose-700 dark:text-rose-300 hover:underline shrink-0"
            >
              إغلاق
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* CENTER ON DESKTOP / FIRST ON MOBILE: ChessBoard + EvalBar + Transport */}
          <section
            className="order-1 lg:order-2 lg:col-span-5 min-w-0 flex flex-col items-center w-full max-w-[540px] mx-auto [overflow-anchor:none]"
            aria-label="رقعة الشطرنج التفاعلية"
          >
            {/* Top Player Strip */}
            <div className="w-full flex items-center justify-between gap-2 pb-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`w-3.5 h-3.5 rounded-[2px] border shrink-0 ${
                    flipped
                      ? 'bg-[#F4F5EF] border-slate-400'
                      : 'bg-[#222830] border-slate-500'
                  }`}
                />
                <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                  {topPlayerName}
                </span>
              </div>
              {analysis && (
                <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                  {(flipped ? analysis.white.accuracy : analysis.black.accuracy).toFixed(1)}%
                </span>
              )}
            </div>

            {/* Board + Vertical Eval Bar Row */}
            <div className="w-full flex items-stretch gap-2">
              <EvalBar score={displayedScore} flipped={flipped} />
              <div className="flex-1 min-w-0">
                <ChessBoard
                  fen={displayedFen}
                  flipped={flipped}
                  interactive={boardInteractive}
                  lastMove={displayedLastMove}
                  classification={
                    !isExploreMode && !showLineState.active && currentAnalyzedMove
                      ? currentAnalyzedMove.classification
                      : null
                  }
                  hideClassificationBadge={retryState.active}
                  arrows={boardArrows}
                  onMakeMove={handleBoardMove}
                />
              </div>
            </div>

            {/* Bottom Player Strip */}
            <div className="w-full min-h-[26px] flex items-center justify-between gap-2 pt-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`w-3.5 h-3.5 rounded-[2px] border shrink-0 ${
                    flipped
                      ? 'bg-[#222830] border-slate-500'
                      : 'bg-[#F4F5EF] border-slate-400'
                  }`}
                />
                <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                  {bottomPlayerName}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {outcomeDesc && (
                  <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                    {outcomeDesc}
                  </span>
                )}
                {analysis && (
                  <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
                    {(flipped ? analysis.black.accuracy : analysis.white.accuracy).toFixed(1)}%
                  </span>
                )}
              </div>
            </div>

            {/* Transport & Utility Bar */}
            <div className="w-full mt-2.5 flex items-center justify-between gap-2 bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[3px] p-1.5 [overflow-anchor:none]">
              {/* Navigation Buttons (in LTR visual order: Start, Prev, Next, End) */}
              <div className="flex items-center gap-1" dir="ltr">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => goToPly(0, false)}
                  disabled={currentPly === 0 || isExploreMode}
                  aria-label="البداية"
                  title="البداية (Home)"
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] disabled:opacity-35 rounded-[2px] touch-manipulation select-none"
                >
                  <ChevronsLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => goToPly(currentPly - 1, false)}
                  disabled={currentPly === 0 || isExploreMode}
                  aria-label="النقلة السابقة"
                  title="السابق (سهم يسار)"
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] disabled:opacity-35 rounded-[2px] touch-manipulation select-none"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="px-2 text-xs font-mono-ltr text-slate-500 dark:text-slate-400 min-w-[52px] text-center">
                  {currentPly}/{game.steps.length}
                </span>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => goToPly(currentPly + 1)}
                  disabled={currentPly >= game.steps.length || isExploreMode}
                  aria-label="النقلة التالية"
                  title="التالي (سهم يمين)"
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] disabled:opacity-35 rounded-[2px] touch-manipulation select-none"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => goToPly(game.steps.length)}
                  disabled={currentPly >= game.steps.length || isExploreMode}
                  aria-label="النهاية"
                  title="النهاية (End)"
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] disabled:opacity-35 rounded-[2px] touch-manipulation select-none"
                >
                  <ChevronsRight className="w-4 h-4" />
                </button>
              </div>

              {/* Flip Board, Sound, Theme Toggles */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setFlipped((f) => !f)}
                  aria-label="قلب الرقعة"
                  title="قلب الرقعة"
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] rounded-[2px] touch-manipulation select-none"
                >
                  <ArrowUpDown className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setMuted((m) => !m)}
                  aria-label={muted ? 'تشغيل الصوت' : 'كتم الصوت'}
                  title={muted ? 'تشغيل الصوت' : 'كتم الصوت'}
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] rounded-[2px] touch-manipulation select-none"
                >
                  {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setDarkMode((d) => !d)}
                  aria-label={darkMode ? 'الوضع النهاري' : 'الوضع الداكن'}
                  title={darkMode ? 'الوضع النهاري' : 'الوضع الداكن'}
                  className="p-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#222F3D] rounded-[2px] touch-manipulation select-none"
                >
                  {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                </button>
              </div>
            </div>
          </section>

          {/* RIGHT COLUMN IN RTL (Engine Controls + Coach Panel) */}
          <aside
            className="order-2 lg:order-1 lg:col-span-3 min-w-0 w-full space-y-4"
            aria-label="محرك التحليل والمدرب"
          >
            {/* Hybrid Cloud Analysis Control Card */}
            <div className="bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[3px] p-3.5 space-y-3 [overflow-anchor:none]">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Cloud className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
                  التحليل الهجين
                </h2>
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {isAnalyzing
                      ? cloudProgress?.phase === 'leapcell'
                        ? 'Leapcell السريع'
                        : cloudProgress?.phase === 'github-dispatch'
                          ? 'إرسال GitHub'
                          : cloudProgress?.phase === 'stage2'
                            ? 'المرحلة 2 · عمق 18'
                            : 'المرحلة 1 · عمق 12'
                      : 'جاهز للتحليل'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    aria-label="إعدادات المسارات والتشخيص"
                    title="إعدادات المسارات وفحص الاتصال"
                    className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#222F3D] border border-slate-200 dark:border-[#273545] rounded-[2px]"
                  >
                    <Settings className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Hybrid Route Mode Selector */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
                  <span>مسار التحليل</span>
                  <span className="text-slate-400 dark:text-slate-500">تلقائي ذكي أو يدوي</span>
                </div>
                <div className="grid grid-cols-2 gap-1" data-testid="route-mode-selector">
                  {(
                    [
                      { id: 'auto', label: 'تلقائي ذكي' },
                      { id: 'leapcell', label: 'Leapcell سريع' },
                      { id: 'github', label: 'GitHub خلفية' },
                      { id: 'direct', label: 'سحابي مباشر' },
                    ] as const
                  ).map((rm) => (
                    <button
                      key={rm.id}
                      type="button"
                      disabled={isAnalyzing}
                      onClick={() => {
                        setRouteMode(rm.id);
                        saveRouteMode(rm.id);
                      }}
                      className={`px-2 py-1.5 text-[11px] font-semibold border rounded-[2px] transition-colors whitespace-nowrap ${
                        routeMode === rm.id
                          ? 'bg-emerald-700 border-emerald-700 text-white'
                          : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#273545] text-slate-700 dark:text-slate-300 hover:border-emerald-600'
                      }`}
                    >
                      {rm.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Chess-API Direct Protocol Switch */}
              {(routeMode === 'direct' || routeMode === 'auto') && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                    <span>بروتوكول Chess-API الاحتياطي</span>
                    <span>WSS ×4 متزامن</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      disabled={isAnalyzing}
                      onClick={() => setChessApiTransport('ws')}
                      className={`px-2 py-1 text-[11px] font-semibold font-mono-ltr border rounded-[2px] transition-colors whitespace-nowrap ${
                        chessApiTransport === 'ws'
                          ? 'bg-emerald-700 border-emerald-700 text-white'
                          : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#273545] text-slate-700 dark:text-slate-300 hover:border-emerald-600'
                      }`}
                    >
                      WebSocket (WSS)
                    </button>
                    <button
                      type="button"
                      disabled={isAnalyzing}
                      onClick={() => setChessApiTransport('rest')}
                      className={`px-2 py-1 text-[11px] font-semibold font-mono-ltr border rounded-[2px] transition-colors whitespace-nowrap ${
                        chessApiTransport === 'rest'
                          ? 'bg-emerald-700 border-emerald-700 text-white'
                          : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#273545] text-slate-700 dark:text-slate-300 hover:border-emerald-600'
                      }`}
                    >
                      REST (POST)
                    </button>
                  </div>
                </div>
              )}

              {/* Analyze / Cancel Action */}
              {isAnalyzing ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-200">
                    <span>
                      {cloudProgress?.phase === 'leapcell'
                        ? 'جارٍ التحليل عبر Leapcell...'
                        : cloudProgress?.phase === 'github-dispatch'
                          ? 'جارٍ إرسال المهمة إلى GitHub...'
                          : cloudProgress?.phase === 'stage2'
                            ? `تدقيق اللحظات الحرجة ${cloudProgress.completedPositions} من ${cloudProgress.totalPositions}`
                            : `مسح الوضعيات ${cloudProgress?.completedPositions ?? 0} من ${cloudProgress?.totalPositions ?? game.steps.length + 1}`}
                    </span>
                    <span className="font-mono-ltr font-bold">{cloudProgress?.percent ?? 0}%</span>
                  </div>
                  <div className="w-full h-2 bg-slate-200 dark:bg-[#111820] rounded-[2px] overflow-hidden">
                    <div
                      className="h-full bg-emerald-600 transition-all duration-200"
                      style={{ width: `${cloudProgress?.percent ?? 0}%` }}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleStopAnalysis}
                    className="w-full flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-rose-700 hover:bg-rose-800 text-white rounded-[3px]"
                  >
                    <StopIcon className="w-3.5 h-3.5" />
                    إيقاف التحليل فوراً
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={game.steps.length === 0}
                  onClick={handleStartAnalysis}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px] transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  {analysis ? 'إعادة تحليل المباراة' : 'تحليل المباراة'}
                </button>
              )}

              {/* Timing Telemetry (Elapsed & Avg ms per position) */}
              {(cloudProgress || analysis?.elapsedMs !== undefined) && (
                <div
                  className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300 bg-[#F6F7F4] dark:bg-[#121A23] px-2.5 py-1.5 rounded-[2px]"
                  data-testid="analysis-timing-bar"
                >
                  <span className="flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                    الزمن:
                    <strong className="font-mono-ltr">
                      {(((cloudProgress?.elapsedMs ?? analysis?.elapsedMs ?? 0) as number) / 1000).toFixed(1)}s
                    </strong>
                  </span>
                  {cloudProgress && cloudProgress.avgMsPerPos > 0 && (
                    <span>
                      متوسط/وضعية:{' '}
                      <strong className="font-mono-ltr">{cloudProgress.avgMsPerPos} ms</strong>
                    </span>
                  )}
                </div>
              )}

              {/* Stockfish Online Slow Warning */}
              {cloudProgress?.stockfishSlowWarning && (
                <div
                  className="p-2 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-[2px] text-[11px] text-amber-900 dark:text-amber-200 flex items-start gap-1.5"
                  data-testid="stockfish-slow-warning"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                  <span>
                    تنبيه: تم اللجوء إلى Stockfish Online كحل طارئ أخير (عمق ≤ 15) — قد يكون بطيئاً على المباريات الطويلة.
                  </span>
                </div>
              )}

              {/* GitHub Actions Background Jobs Queue */}
              {pendingJobs.length > 0 && (
                <div className="pt-2 border-t border-slate-100 dark:border-[#222F3D] space-y-1.5" data-testid="github-jobs-list">
                  <div className="text-[11px] font-bold text-slate-700 dark:text-slate-200">
                    مهام الخلفية (GitHub Actions)
                  </div>
                  {pendingJobs.slice(0, 3).map((job) => {
                    const statusLabel =
                      job.status === 'completed'
                        ? 'مكتمل'
                        : job.status === 'in_progress'
                          ? 'قيد التشغيل'
                          : job.status === 'failed'
                            ? 'فشل'
                            : 'في الانتظار';
                    return (
                      <div
                        key={job.jobId}
                        className="flex items-center justify-between gap-2 px-2 py-1.5 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[2px] text-[11px]"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {(job.status === 'queued' || job.status === 'in_progress') && (
                            <Loader2 className="w-3 h-3 animate-spin text-emerald-600 shrink-0" />
                          )}
                          {job.status === 'completed' && (
                            <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                          )}
                          {job.status === 'failed' && (
                            <XCircle className="w-3 h-3 text-rose-600 shrink-0" />
                          )}
                          <span className="truncate font-medium text-slate-800 dark:text-slate-100">
                            {job.headers.White} - {job.headers.Black} ({statusLabel})
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {job.runUrl && (
                            <a
                              href={job.runUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label="عرض المهمة على GitHub"
                              className="p-1 text-emerald-700 dark:text-emerald-400 hover:underline"
                            >
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDismissJob(job.jobId)}
                            aria-label="حذف المهمة"
                            className="p-1 text-slate-400 hover:text-rose-600"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Live / Completed Source Breakdown */}
              {(cloudProgress?.sources || analysis?.sources) && (
                <div
                  className="pt-2.5 border-t border-slate-100 dark:border-[#222F3D] space-y-1.5"
                  data-testid="source-breakdown"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                    <span className="font-semibold">توزيع مصادر التقييم</span>
                    <div className="flex items-center gap-1.5 flex-wrap justify-end">
                      {cloudProgress?.lichessDisabledAfter404 && (
                        <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                          توقف Lichess (3×404)
                        </span>
                      )}
                      {cloudProgress?.lichessPaused && (
                        <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                          Lichess محظور 24س (429)
                        </span>
                      )}
                      {cloudProgress?.chessApiCircuitOpen && (
                        <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                          تجاوز Chess-API مؤقتاً
                        </span>
                      )}
                    </div>
                  </div>
                  {(() => {
                    const src: SourceBreakdown =
                      cloudProgress?.sources ?? analysis?.sources ?? emptySourceBreakdown();
                    const items: Array<{ label: string; count: number }> = [
                      { label: 'الافتتاح', count: src.book },
                      { label: 'الذاكرة', count: src.cache },
                      { label: 'إعادة PV', count: src.pvReuse },
                      ...(src.leapcell > 0 ? [{ label: 'Leapcell', count: src.leapcell }] : []),
                      ...(src.githubActions > 0
                        ? [{ label: 'GitHub', count: src.githubActions }]
                        : []),
                      { label: 'Tablebase', count: src.tablebase },
                      { label: 'Lichess', count: src.lichess },
                      { label: 'Chess-API', count: src.chessApi },
                      ...(src.stockfishOnline > 0
                        ? [{ label: 'Stockfish Online', count: src.stockfishOnline }]
                        : []),
                    ];
                    return (
                      <div className="grid grid-cols-2 gap-1 text-[11px]">
                        {items.map((item) => (
                          <div
                            key={item.label}
                            className="flex items-center justify-between px-2 py-1 bg-[#F6F7F4] dark:bg-[#121A23] rounded-[2px]"
                          >
                            <span className="text-slate-600 dark:text-slate-300 truncate">
                              {item.label}
                            </span>
                            <span className="font-mono-ltr font-bold text-slate-900 dark:text-slate-100 shrink-0">
                              {item.count}
                            </span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* Inline Connectivity Check Button & Explicit Diagnostic Result Table */}
              <div className="pt-2 border-t border-slate-100 dark:border-[#222F3D] space-y-2">
                <button
                  type="button"
                  disabled={diagLoading}
                  onClick={handleRunDiagnostics}
                  className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold bg-slate-100 dark:bg-[#111820] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-200 dark:border-[#273545] text-slate-700 dark:text-slate-200 rounded-[2px]"
                  data-testid="inline-diagnostics-btn"
                >
                  <Activity className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                  {diagLoading ? 'جارٍ فحص المسارات...' : 'فحص الاتصال بالمسارات'}
                </button>

                {diagnosticsList.length > 0 && (
                  <div className="space-y-1" data-testid="inline-diagnostics-results">
                    {diagnosticsList.map((d) => (
                      <div
                        key={d.source}
                        className="px-2 py-1 bg-[#F6F7F4] dark:bg-[#121A23] border border-slate-200 dark:border-[#253240] rounded-[2px] text-[10px] space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                            {d.ok ? '✓' : '✕'} {d.labelAr}
                          </span>
                          <span className="font-mono-ltr text-slate-600 dark:text-slate-300 shrink-0">
                            {String(d.statusCode ?? '—')} · {d.latencyMs !== null ? `${d.latencyMs}ms` : '—'}
                          </span>
                        </div>
                        {d.lastError && (
                          <div className="text-rose-700 dark:text-rose-400 truncate" title={d.lastError}>
                            {d.lastError}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Coach, Modes & Live Engine Lines */}
            <CoachPanel
              currentAnalyzedMove={currentAnalyzedMove}
              liveEval={liveEval}
              isLiveSearching={isLiveSearching}
              isExploreMode={isExploreMode}
              onToggleExploreMode={() => {
                setIsExploreMode((prev) => {
                  const next = !prev;
                  if (next) {
                    setExploreFen(currentGameFen);
                    setExploreLastMove(currentStep ? { from: currentStep.from, to: currentStep.to } : null);
                    resetMoveOverlays();
                  }
                  return next;
                });
              }}
              retryState={retryState}
              onStartRetry={() => {
                if (!currentAnalyzedMove) return;
                setShowLineState({ active: false, baseFen: STANDARD_START_FEN, pvSan: [], stepIndex: 0 });
                setRetryState({ active: true, status: 'idle' });
              }}
              onCancelRetry={() => setRetryState({ active: false, status: 'idle' })}
              showLineState={showLineState}
              onStartShowLine={() => {
                if (!currentAnalyzedMove) return;
                setRetryState({ active: false, status: 'idle' });
                setShowLineState({
                  active: true,
                  baseFen: currentAnalyzedMove.fenBefore,
                  pvSan: currentAnalyzedMove.bestPvSan,
                  stepIndex: 0,
                });
              }}
              onStepShowLine={(delta) =>
                setShowLineState((s) => ({
                  ...s,
                  stepIndex: Math.max(0, Math.min(s.pvSan.length, s.stepIndex + delta)),
                }))
              }
              onExitShowLine={() =>
                setShowLineState({ active: false, baseFen: STANDARD_START_FEN, pvSan: [], stepIndex: 0 })
              }
              coachState={coachState}
              onExplainMove={handleExplainMove}
            />
          </aside>

          {/* LEFT COLUMN IN RTL (Moves, Summary, History Tabs) */}
          <section
            className="order-3 lg:order-3 lg:col-span-4 min-w-0 w-full bg-white dark:bg-[#18222D] border border-slate-200 dark:border-[#253240] rounded-[3px] p-3.5 space-y-3"
            aria-label="سجل النقلات وملخص المراجعة"
          >
            {/* Panel Tabs */}
            <div className="grid grid-cols-3 gap-1 bg-slate-100 dark:bg-[#111820] p-1 rounded-[3px]">
              <button
                type="button"
                onClick={() => setActiveTab('moves')}
                className={`py-1.5 text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap ${
                  activeTab === 'moves'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                النقلات ({game.steps.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('summary')}
                className={`py-1.5 text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap ${
                  activeTab === 'summary'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                ملخص المراجعة
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('history')}
                className={`py-1.5 text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap ${
                  activeTab === 'history'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                السجل ({historyGames.length})
              </button>
            </div>

            {/* Active Tab Body */}
            {activeTab === 'moves' && (
              <div className="space-y-3">
                {!analysis && !isAnalyzing && game.steps.length > 0 && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 px-1" data-testid="analyze-prompt-hint">
                    {game.headers.Event || 'مباراة جاهزة'} <span aria-hidden="true">·</span> اضغط «تحليل المباراة» لحساب الدقة وتصنيف النقلات العشرة.
                  </p>
                )}
                {!analysis && game.steps.length === 0 && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 px-1">
                    حرّك القطع على الرقعة لإدخال النقلات يدوياً أو افتح نافذة «إدخال مباراة».
                  </p>
                )}
                <MoveList
                  steps={game.steps}
                  analyzedMoves={analysis?.moves}
                  currentPly={currentPly}
                  onSelectPly={(ply) => goToPly(ply)}
                />
              </div>
            )}

            {activeTab === 'summary' && (
              <>
                {analysis ? (
                  <ReviewSummary
                    analysis={analysis}
                    currentPly={currentPly}
                    onSelectPly={(ply) => goToPly(ply)}
                  />
                ) : (
                  <div className="py-10 text-center space-y-3 text-xs text-slate-500 dark:text-slate-400">
                    <FolderOpen className="w-7 h-7 mx-auto text-slate-400" />
                    <p>لم يتم تحليل هذه المباراة بعد.</p>
                    <button
                      type="button"
                      disabled={isAnalyzing || game.steps.length === 0}
                      onClick={handleStartAnalysis}
                      className="px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px]"
                    >
                      {isAnalyzing ? 'جارٍ التحليل السحابي...' : 'بدء التحليل الآن'}
                    </button>
                  </div>
                )}
              </>
            )}

            {activeTab === 'history' && (
              <HistoryPanel
                games={historyGames}
                activeGameId={analysis?.id}
                onSelectGame={handleSelectSavedGame}
                onDeleteGame={handleDeleteSavedGame}
              />
            )}
          </section>
        </div>
      </main>

      <InputModal
        open={inputModalOpen}
        defaultChessComUsername={settings.chessComUsername}
        onClose={() => setInputModalOpen(false)}
        onLoadPgn={handleLoadPgn}
        onLoadFen={handleLoadFen}
        onStartManualBoard={handleStartManualBoard}
        onSaveChessComUsername={(username) =>
          setSettings((prev) => saveHybridSettings({ ...prev, chessComUsername: username }))
        }
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        presetId={presetId}
        accuracyPrefs={accuracyPrefs}
        onClose={() => setSettingsOpen(false)}
        onSave={(next, nextPreset, nextAccuracyPrefs) => {
          setSettings(saveHybridSettings(next));
          setPresetId(nextPreset);
          saveClassificationPreset(nextPreset);
          setAccuracyPrefs(nextAccuracyPrefs);
          saveAccuracyPreferences(nextAccuracyPrefs);
          const changedReviewSettings =
            nextPreset !== presetId ||
            nextAccuracyPrefs.accuracyFormula !== accuracyPrefs.accuracyFormula ||
            nextAccuracyPrefs.excludeBookFromAccuracy !== accuracyPrefs.excludeBookFromAccuracy;
          if (analysis && changedReviewSettings) {
            setAnalysis(hydrateOrReclassifyResult(analysis, nextPreset, nextAccuracyPrefs));
          }
        }}
        onDiagnosticsUpdated={(entries) => setDiagnosticsList(entries)}
      />
    </div>
  );
}
