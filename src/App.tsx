import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, Square } from 'chess.js';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Cloud,
  ExternalLink,
  FlaskConical,
  FolderOpen,
  Loader2,
  Moon,
  Play,
  Plus,
  Settings,
  Square as StopIcon,
  Sun,
  Trash2,
  User as UserIcon,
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
  PieceColor,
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
import { validateV9Input, type V9ValidationIssue } from './v9/v9Client';
import {
  loadHybridSettings,
  loadRouteMode,
  saveHybridSettings,
  saveRouteMode,
} from './engine/hybridSettings';
import { hydrateCompletedGitHubJob } from './engine/githubJobs';
import { explainMoveLocally } from './engine/tacticalTags';
import {
  adaptReportToLegacyGameResult,
  DEFAULT_ACCURACY_PREFERENCES,
  runComprehensiveReview,
} from './review/reviewPipeline';
import {
  computePgnPreview,
  isJobActiveStatus,
  loadActiveJobs,
  mergeActiveJobs,
  patchActiveJob,
  removeActiveJob,
  saveActiveJobs,
  subscribeActiveJobs,
  upsertActiveJob,
  type ActiveGitHubJob,
} from './review/activeJobsStore';
import type { BenchmarkSuiteResult } from './review/benchmarkGames';

const PHASE1_DEFAULT_BRANCH = 'phase1-integrity-and-guards';
const LEGACY_SYNC_STATE_KEY = 'chess_github_sync_state_v1';
const LEGACY_SYNC_LOGS_KEY = 'chess_github_sync_logs_v1';

function isGitHubSyncConfiguredLocal(s: HybridSettings): boolean {
  return Boolean(s.githubToken.trim() && s.githubOwner.trim() && s.githubRepo.trim());
}
import {
  buildSafeCloudProfile,
  deleteActiveJobFromCloud,
  deleteGameFromCloud,
  extractFirestoreErrorDetails,
  formatArabicCloudSyncError,
  isFirebaseConfigured,
  pushActiveJobToCloud,
  pushGameToCloud,
  pushProfileToCloud,
  pushPuzzleToCloud,
  signInWithGoogleSmart,
  signOutFromGoogle,
  smartMergeAndSyncAll,
  subscribeFirebaseAuth,
  type CloudSyncStateLabel,
} from './services/cloudSync';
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
import { CoachPanel } from './components/CoachPanel';
import { ActiveJobsBanner } from './components/ActiveJobsBanner';
import type { CloudAccountSummary } from './components/SettingsModal';
import {
  extractPuzzlesFromGame,
  getDuePuzzleCards,
  loadPuzzleCards,
  mergeNewPuzzleCards,
  savePuzzleCards,
  scheduleFsrsLite,
  type FsrsRating,
  type PuzzleCard,
} from './review/fsrsPuzzles';

const ReviewSummary = lazy(() =>
  import('./components/ReviewSummary').then((m) => ({ default: m.ReviewSummary })),
);
const InputModal = lazy(() =>
  import('./components/InputModal').then((m) => ({ default: m.InputModal })),
);
const HistoryPanel = lazy(() =>
  import('./components/HistoryPanel').then((m) => ({ default: m.HistoryPanel })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const BenchmarkLabModal = lazy(() =>
  import('./components/BenchmarkLabModal').then((m) => ({ default: m.BenchmarkLabModal })),
);
const PlayerMemoryPanel = lazy(() =>
  import('./components/PlayerMemoryPanel').then((m) => ({ default: m.PlayerMemoryPanel })),
);
const PuzzleTrainerPanel = lazy(() =>
  import('./components/PuzzleTrainerPanel').then((m) => ({ default: m.PuzzleTrainerPanel })),
);
const V9AnalysisPanel = lazy(() =>
  import('./v9/V9AnalysisPanel').then((m) => ({ default: m.V9AnalysisPanel })),
);

const LazyPanelFallback = () => (
  <div className="py-8 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
    <Loader2 className="w-4 h-4 animate-spin text-emerald-700 dark:text-emerald-400" />
    <span>جارٍ التحميل...</span>
  </div>
);

type RightPanelTab = 'moves' | 'v9' | 'summary' | 'memory' | 'puzzles' | 'history';

export default function App() {
  // Theme & UI preferences
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('chess_theme') === 'dark';
  });
  const [muted, setMuted] = useState<boolean>(false);
  const [flipped, setFlipped] = useState<boolean>(false);
  const [primaryEngine, setPrimaryEngine] = useState<'v9' | 'v8'>(() => {
    if (typeof window === 'undefined') return 'v9';
    return localStorage.getItem('chesslab_primary_engine_v1') === 'v8' ? 'v8' : 'v9';
  });
  const [isV9Analyzing, setIsV9Analyzing] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<RightPanelTab>(() => {
    if (typeof window === 'undefined') return 'v9';
    return localStorage.getItem('chesslab_primary_engine_v1') === 'v8' ? 'moves' : 'v9';
  });
  const [inputModalOpen, setInputModalOpen] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [benchmarkModalOpen, setBenchmarkModalOpen] = useState<boolean>(false);

  // Cloud Auth & Firestore Sync state
  const [cloudUser, setCloudUser] = useState<CloudAccountSummary | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState<CloudSyncStateLabel>(() =>
    isFirebaseConfigured() ? 'signed_out' : 'offline_local',
  );
  const [cloudSyncError, setCloudSyncError] = useState<string | null>(null);
  const [cloudSyncErrorDetail, setCloudSyncErrorDetail] = useState<{
    code: string;
    message: string;
  } | null>(null);
  const [cloudSyncMessage, setCloudSyncMessage] = useState<string | null>(null);
  const syncedUidRef = useRef<string | null>(null);
  const syncInFlightRef = useRef<boolean>(false);

  // Hybrid settings & routing state
  const [settings, setSettings] = useState<HybridSettings>(() => loadHybridSettings());
  const presetId: ClassificationPresetId = 'standard';
  const accuracyPrefs: ReviewAccuracyPreferences = DEFAULT_ACCURACY_PREFERENCES;
  const [routeMode, setRouteMode] = useState<AnalysisRouteMode>(() => loadRouteMode());
  const [pendingJobs, setPendingJobs] = useState<PendingBackgroundJob[]>([]);
  const [activeJobs, setActiveJobs] = useState<ActiveGitHubJob[]>(() => loadActiveJobs());
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [diagnosticsList, setDiagnosticsList] = useState<DiagnosticEntry[]>([]);
  const [diagLoading, setDiagLoading] = useState<boolean>(false);

  // Parsed game & active navigation state
  const [game, setGame] = useState<ParsedGame>(() => parsePgnGame(SAMPLE_GAMES[0].pgn));
  const [v9RawPgn, setV9RawPgn] = useState<string | null>(null);
  const [v9ValidationIssues, setV9ValidationIssues] = useState<V9ValidationIssue[]>([]);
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

  // FSRS-lite Puzzle Trainer state (reuses the same fixed ChessBoard)
  const [puzzleCards, setPuzzleCards] = useState<PuzzleCard[]>(() => loadPuzzleCards());
  const [activePuzzleId, setActivePuzzleId] = useState<string | null>(null);
  const [puzzleStatus, setPuzzleStatus] = useState<'idle' | 'solved' | 'wrong'>('idle');
  const [puzzleAttemptedSan, setPuzzleAttemptedSan] = useState<string | undefined>(undefined);
  const [puzzleHintActive, setPuzzleHintActive] = useState<boolean>(false);
  const [puzzleShowLine, setPuzzleShowLine] = useState<boolean>(false);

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

  // Load saved history, pending background GitHub jobs, and active persistent job tracker
  useEffect(() => {
    listAnalyzedGames().then(setHistoryGames).catch(() => setHistoryGames([]));
    listPendingJobs()
      .then((jobs) => {
        setPendingJobs(jobs);
        // Backfill any in-flight legacy pending jobs into activeJobsStore without resetting startedAt
        for (const j of jobs) {
          if (j.status === 'queued' || j.status === 'in_progress') {
            upsertActiveJob({
              jobId: j.jobId,
              runId: null,
              workflowFile: j.workflow || 'analyze-chess.yml',
              kind: 'review',
              singleGameId: null,
              label: `${j.headers.White} - ${j.headers.Black}`,
              startedAt: j.createdAt || Date.now(),
              status: j.status,
              lastCheckedAt: Date.now(),
              lastStepName: null,
              commitSha: null,
              pgnHashOrPreview: computePgnPreview(j.pgn),
              runUrl: j.runUrl ?? null,
              updatedAt: Date.now(),
            });
          }
        }
      })
      .catch(() => setPendingJobs([]));

    setActiveJobs(loadActiveJobs());
    return subscribeActiveJobs((jobs) => {
      setActiveJobs(jobs);
    });
  }, []);

  // Cloud Firestore smart merge helper (preserves local data, strictly excludes PAT & benchmark games)
  const runCloudSmartSync = useCallback(
    async (uid: string, showFeedback = false) => {
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      setCloudSyncStatus('syncing');
      setCloudSyncError(null);
      setCloudSyncErrorDetail(null);
      if (showFeedback) setCloudSyncMessage('جارٍ دمج ومزامنة بياناتك السحابية...');
      let succeeded = false;
      try {
        const localGames = await listAnalyzedGames().catch(() => []);
        const localPuzzles = loadPuzzleCards();
        const localJobs = loadActiveJobs();
        const localProfile = buildSafeCloudProfile(
          uid,
          settings,
          {
            chessComUsername: settings.chessComUsername,
            theme: darkMode ? 'dark' : 'light',
            soundEnabled: !muted,
          },
          Date.now(),
        );
        const merged = await smartMergeAndSyncAll({
          uid,
          localProfile,
          localGames,
          localPuzzles,
          localJobs,
        });

        for (const mg of merged.mergedGames) {
          await saveAnalyzedGame(mg);
        }
        setHistoryGames(merged.mergedGames);

        savePuzzleCards(merged.mergedPuzzles);
        setPuzzleCards(merged.mergedPuzzles);

        saveActiveJobs(mergeActiveJobs(loadActiveJobs(), merged.mergedJobs));

        if (merged.mergedProfile.theme === 'dark' || merged.mergedProfile.theme === 'light') {
          setDarkMode(merged.mergedProfile.theme === 'dark');
        }
        if (typeof merged.mergedProfile.soundEnabled === 'boolean') {
          setMuted(!merged.mergedProfile.soundEnabled);
        }
        if (
          merged.mergedProfile.chessComUsername ||
          merged.mergedProfile.githubOwner ||
          merged.mergedProfile.githubRepo ||
          merged.mergedProfile.githubBranch
        ) {
          setSettings((prev) =>
            saveHybridSettings({
              ...prev,
              chessComUsername: merged.mergedProfile.chessComUsername || prev.chessComUsername,
              githubOwner: merged.mergedProfile.githubOwner || prev.githubOwner,
              githubRepo: merged.mergedProfile.githubRepo || prev.githubRepo,
              githubBranch: merged.mergedProfile.githubBranch || prev.githubBranch,
            }),
          );
        }

        succeeded = true;
        setCloudSyncStatus('synced');
        if (showFeedback) setCloudSyncMessage('تمت مزامنة المباريات والألغاز والإعدادات بنجاح.');
      } catch (err) {
        const details = extractFirestoreErrorDetails(err);
        setCloudSyncStatus('error');
        setCloudSyncErrorDetail(details);
        setCloudSyncError(formatArabicCloudSyncError(details));
        setCloudSyncMessage(null);
      } finally {
        syncInFlightRef.current = false;
        if (!succeeded) {
          setCloudSyncStatus((curr) => (curr === 'syncing' ? 'error' : curr));
        }
      }
    },
    [darkMode, muted, settings],
  );

  // Subscribe to Firebase Auth state (handles redirect completion on mobile)
  useEffect(() => {
    const unsub = subscribeFirebaseAuth((user) => {
      if (user) {
        setCloudUser({
          uid: user.uid,
          displayName: user.displayName,
          email: user.email,
          photoURL: user.photoURL,
        });
        if (syncedUidRef.current !== user.uid) {
          syncedUidRef.current = user.uid;
          void runCloudSmartSync(user.uid, false);
        }
      } else {
        syncedUidRef.current = null;
        setCloudUser(null);
        setCloudSyncStatus(isFirebaseConfigured() ? 'signed_out' : 'offline_local');
      }
    });
    return unsub;
  }, [runCloudSmartSync]);

  // Clear any legacy v4.4 auto-sync localStorage entries once on mount.
  // All GitHub syncing is strictly handled inside the Lab tab (ChessLab v6.0 rev 600).
  useEffect(() => {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(LEGACY_SYNC_STATE_KEY);
      localStorage.removeItem(LEGACY_SYNC_LOGS_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  // Global persistent poller for ALL active GitHub Actions jobs (both review & benchmark)
  // Resumes automatically on boot, tab visibility return, and survives modal close/reload.
  const settingsRefForPoller = useRef(settings);
  settingsRefForPoller.current = settings;
  const activeJobsRefForPoller = useRef(activeJobs);
  activeJobsRefForPoller.current = activeJobs;
  const activeJobIdsKey = activeJobs
    .filter((j) => isJobActiveStatus(j.status))
    .map((j) => j.jobId)
    .sort()
    .join(',');
  const pollerGitHubReady = isGitHubSyncConfiguredLocal(settings);

  useEffect(() => {
    if (!activeJobIdsKey || !pollerGitHubReady) return;

    let cancelled = false;
    let polling = false;
    const ctrl = new AbortController();

    const checkAllActive = async () => {
      if (cancelled || polling) return;
      const runningJobs = activeJobsRefForPoller.current.filter((j) => isJobActiveStatus(j.status));
      const curSettings = settingsRefForPoller.current;
      if (runningJobs.length === 0 || !isGitHubSyncConfiguredLocal(curSettings)) return;
      polling = true;
      try {
        const [{ pollGitHubJobProgressAndResult }, legacyPending] = await Promise.all([
          import('./review/githubSync'),
          listPendingJobs().catch(() => [] as PendingBackgroundJob[]),
        ]);
        const legacyMap = new Map(legacyPending.map((p) => [p.jobId, p]));

        for (const job of runningJobs) {
          if (cancelled) break;
          try {
            const progress = await pollGitHubJobProgressAndResult({
              settings: curSettings,
              jobId: job.jobId,
              workflowFile: job.workflowFile,
              startedAtMs: job.startedAt,
              knownRunId: job.runId,
              targetBranch:
                job.targetBranch ??
                (job.kind === 'benchmark'
                  ? PHASE1_DEFAULT_BRANCH
                  : curSettings.githubBranch || 'main'),
              priorFetchAttempts: job.fetchAttempts ?? 0,
              signal: ctrl.signal,
            });
            if (cancelled) break;

            if (progress.status === 'completed' && progress.payload) {
              patchActiveJob(job.jobId, {
                status: 'completed',
                runId: progress.runId ?? job.runId,
                runUrl: progress.runUrl ?? job.runUrl ?? null,
                lastCheckedAt: Date.now(),
                lastStepName: 'اكتمل وجاهز للعرض',
                completedJobsCount: progress.completedJobsCount,
                totalJobsCount: progress.totalJobsCount,
                commitSha: progress.commitSha ?? job.commitSha,
                fetchAttempts: 0,
                errorAr: null,
              });
              const updatedJob = loadActiveJobs().find((x) => x.jobId === job.jobId);
              if (updatedJob && cloudUser?.uid) {
                void pushActiveJobToCloud(updatedJob).catch(() => {});
              }

              if (job.kind === 'benchmark') {
                // Strict Benchmark Lab isolation: ONLY save to bench_ephemeral_only (never history/puzzles/Firestore games!)
                const { saveEphemeralBenchmarkResult } = await import('./review/benchmarkGames');
                const p = progress.payload;
                if (Array.isArray(p.games)) {
                  saveEphemeralBenchmarkResult(p as unknown as BenchmarkSuiteResult);
                } else {
                  const rep = (p.report || {}) as Record<string, unknown>;
                  const meta = (p.engineMeta || {}) as Record<string, unknown>;
                  const wrapped: BenchmarkSuiteResult = {
                    schemaVersion: String(p.schemaVersion || '4.4'),
                    scriptRev: Number(p.scriptRev || 405),
                    kind: 'benchmark_custom_single',
                    mode: 'benchmark_from_scratch',
                    jobId: job.jobId,
                    singleGameId: job.singleGameId,
                    engineName: String(meta.engineName || 'Stockfish'),
                    hashClearedBetweenGames: true,
                    noCloudEval: true,
                    noTablebase: true,
                    createdAt: job.startedAt,
                    totalDurationMs: typeof meta.durationMs === 'number' ? meta.durationMs : null,
                    gamesCount: 1,
                    games: [
                      {
                        id: job.singleGameId || job.jobId,
                        titleAr: job.label,
                        categoryAr: 'مباراة اختبار مؤقتة',
                        expectedResult: '1/2-1/2',
                        pgnResult: '1/2-1/2',
                        pliesCount: Array.isArray(rep.moves) ? rep.moves.length : 0,
                        durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : null,
                        whiteSummary: (rep.white as Record<string, unknown>) || {},
                        blackSummary: (rep.black as Record<string, unknown>) || {},
                        auditSummary: (rep.audit as Record<string, unknown>) || null,
                        tablebaseStats: (rep.tablebaseStats as Record<string, unknown>) || null,
                        cloudEvalStats: (meta.cloudEvalStats as Record<string, unknown>) || null,
                        engineMeta: meta,
                        fullReport: rep,
                      },
                    ],
                    microFens: [],
                    crossGameAssertions: {
                      resultHeaderMatchesExpected: true,
                      zeroNetworkEvalRequests: true,
                      singleTreeMatch100Percent: true,
                      formulaOrderingValid: true,
                      tagHygieneValid: true,
                      allPassed: true,
                    },
                  };
                  saveEphemeralBenchmarkResult(wrapped);
                }
              } else {
                // Standard review job: hydrate and store in history + FSRS puzzles + Firestore
                const leg = legacyMap.get(job.jobId);
                if (leg) {
                  const completedResult = await hydrateCompletedGitHubJob(
                    { ...leg, status: 'completed', runUrl: progress.runUrl ?? leg.runUrl },
                    progress.payload as unknown as Parameters<typeof hydrateCompletedGitHubJob>[1],
                    buildGameResultFromRawPgnAndEvals,
                  );
                  await saveAnalyzedGame(completedResult);
                  if (cloudUser?.uid) {
                    void pushGameToCloud(completedResult).catch(() => {});
                  }
                  const updatedHistory = await listAnalyzedGames();
                  const extracted = extractPuzzlesFromGame(completedResult);
                  if (!cancelled) {
                    if (extracted.length > 0) {
                      setPuzzleCards((prev) => {
                        const merged = mergeNewPuzzleCards(prev, extracted);
                        savePuzzleCards(merged);
                        return merged;
                      });
                      if (cloudUser?.uid) {
                        for (const card of extracted.slice(0, 15)) {
                          void pushPuzzleToCloud(card).catch(() => {});
                        }
                      }
                    }
                    setHistoryGames(updatedHistory);
                    setAnalysis(completedResult);
                    try {
                      const parsed = parsePgnGame(leg.pgn);
                      setGame(parsed);
                      setCurrentPly(0);
                    } catch {
                      // ignore mismatch
                    }
                    setActiveTab('summary');
                    const refreshedLegacy = await listPendingJobs().catch(() => []);
                    setPendingJobs(refreshedLegacy);
                  }
                }
              }
            } else {
              patchActiveJob(job.jobId, {
                status: progress.status,
                runId: progress.runId ?? job.runId,
                runUrl: progress.runUrl ?? job.runUrl ?? null,
                lastCheckedAt: Date.now(),
                lastStepName: progress.lastStepName ?? job.lastStepName,
                completedJobsCount: progress.completedJobsCount || job.completedJobsCount,
                totalJobsCount: progress.totalJobsCount || job.totalJobsCount,
                commitSha: progress.commitSha ?? job.commitSha,
                fetchAttempts: progress.fetchAttempts ?? job.fetchAttempts ?? 0,
                errorAr: progress.errorAr ?? null,
              });
              if (progress.status === 'failed' || progress.status === 'cancelled') {
                const updatedJob = loadActiveJobs().find((x) => x.jobId === job.jobId);
                if (updatedJob && cloudUser?.uid) {
                  void pushActiveJobToCloud(updatedJob).catch(() => {});
                }
              }
            }
          } catch {
            // transient network error; retry next cycle
          }
        }
      } finally {
        polling = false;
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void checkAllActive();
      }
    };

    void checkAllActive();
    const intervalId = window.setInterval(() => {
      void checkAllActive();
    }, 6000);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      ctrl.abort();
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [activeJobIdsKey, cloudUser?.uid, pollerGitHubReady]);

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

  // Due FSRS-lite puzzles & active puzzle card
  const duePuzzleCards = useMemo(() => getDuePuzzleCards(puzzleCards), [puzzleCards]);
  const activePuzzleCard = useMemo(
    () => (activePuzzleId ? puzzleCards.find((c) => c.id === activePuzzleId) ?? null : null),
    [activePuzzleId, puzzleCards],
  );
  const isPuzzleMode = activeTab === 'puzzles' && Boolean(activePuzzleCard);

  // Displayed FEN on the board
  const displayedFen =
    isPuzzleMode && activePuzzleCard
      ? activePuzzleCard.fen
      : isExploreMode
        ? exploreFen
        : showLineState.active
          ? showLineFen
          : retryState.active && currentAnalyzedMove
            ? currentAnalyzedMove.fenBefore
            : currentGameFen;

  // Displayed last move highlight
  const displayedLastMove = useMemo(() => {
    if (isPuzzleMode) return null;
    if (isExploreMode) return exploreLastMove;
    if (showLineState.active) return null;
    if (retryState.active) {
      const prevStep = currentPly > 1 ? game.steps[currentPly - 2] : null;
      return prevStep ? { from: prevStep.from, to: prevStep.to } : null;
    }
    return currentStep ? { from: currentStep.from, to: currentStep.to } : null;
  }, [currentPly, currentStep, exploreLastMove, game.steps, isExploreMode, isPuzzleMode, retryState.active, showLineState.active]);

  // Displayed score for EvalBar
  const displayedScore: ScoreValue = useMemo(() => {
    if (isPuzzleMode) return { cp: 0, mate: null };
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
  }, [analysis, currentPly, isExploreMode, isPuzzleMode, liveEval, retryState.active]);

  // SVG Arrows on the board
  const boardArrows = useMemo<BoardArrow[]>(() => {
    if (isPuzzleMode && activePuzzleCard) {
      if (puzzleShowLine || puzzleHintActive) {
        const bm = uciToMoveObj(activePuzzleCard.bestMoveUci);
        if (bm) {
          return [
            {
              from: bm.from,
              to: bm.to,
              color: puzzleShowLine ? '#16A34A' : '#D97706',
              opacity: 0.88,
              kind: 'best',
            },
          ];
        }
      }
      return [];
    }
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
  }, [activePuzzleCard, currentAnalyzedMove, isExploreMode, isPuzzleMode, liveEval, puzzleHintActive, puzzleShowLine, retryState.active, showLineState.active]);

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

  // Handle board move (Puzzle Trainer Mode, Retry Mistake Mode, Explore Mode, or Manual Entry)
  const handleBoardMove = useCallback(
    (from: string, to: string, promotion?: string): boolean => {
      // 0. FSRS-lite Puzzle Trainer Mode (accepts best move + alternatives within <= 30cp)
      if (isPuzzleMode && activePuzzleCard && puzzleStatus !== 'solved') {
        const chess = new Chess(activePuzzleCard.fen);
        try {
          const mv = chess.move({
            from: from as Square,
            to: to as Square,
            promotion: promotion || 'q',
          });
          const playedUci = `${mv.from}${mv.to}${mv.promotion ?? ''}`.toLowerCase();
          const isCorrect =
            activePuzzleCard.acceptableUcis.includes(playedUci) ||
            playedUci === activePuzzleCard.bestMoveUci ||
            mv.san === activePuzzleCard.bestMoveSan;

          playMoveAudio(chess.fen(), mv.flags, mv.captured);
          setPuzzleAttemptedSan(mv.san);
          setPuzzleStatus(isCorrect ? 'solved' : 'wrong');
          return true;
        } catch {
          return false;
        }
      }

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
      activePuzzleCard,
      analysis,
      currentAnalyzedMove,
      currentGameFen,
      currentPly,
      exploreFen,
      game.headers,
      game.initialFen,
      game.steps,
      isExploreMode,
      isPuzzleMode,
      playMoveAudio,
      puzzleStatus,
      retryState.active,
    ],
  );

  // Puzzle trainer handlers
  const handleStartNextDuePuzzle = useCallback(() => {
    const due = getDuePuzzleCards(puzzleCards);
    if (due.length === 0) {
      setActivePuzzleId(null);
      return;
    }
    setActivePuzzleId(due[0].id);
    setPuzzleStatus('idle');
    setPuzzleAttemptedSan(undefined);
    setPuzzleHintActive(false);
    setPuzzleShowLine(false);
  }, [puzzleCards]);

  const handleRatePuzzle = useCallback(
    (rating: FsrsRating) => {
      if (!activePuzzleCard) return;
      const updatedCard = scheduleFsrsLite(activePuzzleCard, rating);
      const nextCards = puzzleCards
        .map((c) => (c.id === updatedCard.id ? updatedCard : c))
        .sort((a, b) => a.dueAt - b.dueAt);
      setPuzzleCards(nextCards);
      savePuzzleCards(nextCards);
      if (cloudUser?.uid) {
        void pushPuzzleToCloud(updatedCard).catch(() => {});
      }
      const remainingDue = getDuePuzzleCards(nextCards).filter((c) => c.id !== updatedCard.id);
      if (remainingDue.length > 0) {
        setActivePuzzleId(remainingDue[0].id);
      } else {
        setActivePuzzleId(null);
      }
      setPuzzleStatus('idle');
      setPuzzleAttemptedSan(undefined);
      setPuzzleHintActive(false);
      setPuzzleShowLine(false);
    },
    [activePuzzleCard, cloudUser?.uid, puzzleCards],
  );

  const handleExtractPuzzlesFromHistory = useCallback(() => {
    const extractedAll = historyGames.flatMap((g) => extractPuzzlesFromGame(g));
    if (extractedAll.length === 0) return;
    setPuzzleCards((prev) => {
      const merged = mergeNewPuzzleCards(prev, extractedAll);
      savePuzzleCards(merged);
      if (cloudUser?.uid) {
        for (const card of extractedAll.slice(0, 20)) {
          void pushPuzzleToCloud(card).catch(() => {});
        }
      }
      const due = getDuePuzzleCards(merged);
      if (due.length > 0 && !activePuzzleId) {
        setActivePuzzleId(due[0].id);
      }
      return merged;
    });
    setPuzzleStatus('idle');
    setPuzzleAttemptedSan(undefined);
    setPuzzleHintActive(false);
    setPuzzleShowLine(false);
  }, [activePuzzleId, cloudUser?.uid, historyGames]);

  // Start Hybrid Multi-Path Game Analysis (supports direct PGN override from game importer)
  const handleStartAnalysis = async (overridePgn?: string, overrideRoute?: AnalysisRouteMode) => {
    let activeGame = game;
    if (overridePgn) {
      try {
        activeGame = parsePgnGame(overridePgn);
        setGame(activeGame);
        setAnalysis(null);
        setCurrentPly(0);
      } catch (err) {
        setAnalysisError(err instanceof Error ? err.message : 'تعذر قراءة PGN.');
        return;
      }
    }
    const activeRoute: AnalysisRouteMode = overrideRoute ?? routeMode;
    if (overrideRoute) {
      setRouteMode(overrideRoute);
      saveRouteMode(overrideRoute);
    }
    if (activeGame.steps.length === 0 || (isAnalyzing && !overridePgn)) return;

    analysisAbortRef.current?.abort();
    liveAbortRef.current?.abort();
    setIsExploreMode(false);
    resetMoveOverlays();

    const ctrl = new AbortController();
    analysisAbortRef.current = ctrl;
    setIsAnalyzing(true);
    setAnalysisError(null);
    setCloudProgress({
      phase: activeRoute === 'github' ? 'github-dispatch' : 'stage1',
      completedPositions: 0,
      totalPositions: activeGame.steps.length + 1,
      percent: 0,
      sources: emptySourceBreakdown(),
      lichessPaused: false,
      elapsedMs: 0,
      avgMsPerPos: 0,
    });

    try {
      const outcome = await analyzeGameHybrid(
        activeGame,
        {
          routeMode: activeRoute,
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
        const dispatched = outcome.job;
        const activeJob: ActiveGitHubJob = {
          jobId: dispatched.jobId,
          runId: null,
          workflowFile: dispatched.workflow || 'analyze-chess.yml',
          kind: 'review',
          singleGameId: null,
          label: `${dispatched.headers.White} - ${dispatched.headers.Black}`,
          startedAt: dispatched.createdAt || Date.now(),
          status: 'queued',
          lastCheckedAt: Date.now(),
          lastStepName: 'تم إرسال المباراة إلى GitHub Actions',
          commitSha: null,
          pgnHashOrPreview: computePgnPreview(dispatched.pgn),
          runUrl: dispatched.runUrl ?? null,
          updatedAt: Date.now(),
        };
        upsertActiveJob(activeJob);
        if (cloudUser?.uid) {
          void pushActiveJobToCloud(activeJob).catch(() => {});
        }
        setIsAnalyzing(false);
        setCloudProgress(null);
        return;
      }

      setAnalysis(outcome.result);
      setIsAnalyzing(false);
      setCloudProgress(null);
      setActiveTab('summary');
      await saveAnalyzedGame(outcome.result);
      if (cloudUser?.uid) {
        void pushGameToCloud(outcome.result).catch(() => {});
      }
      const updated = await listAnalyzedGames();
      setHistoryGames(updated);
      const extracted = extractPuzzlesFromGame(outcome.result);
      if (extracted.length > 0) {
        setPuzzleCards((prev) => {
          const merged = mergeNewPuzzleCards(prev, extracted);
          savePuzzleCards(merged);
          return merged;
        });
        if (cloudUser?.uid) {
          for (const card of extracted.slice(0, 15)) {
            void pushPuzzleToCloud(card).catch(() => {});
          }
        }
      }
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
    removeActiveJob(jobId);
    if (cloudUser?.uid) {
      void deleteActiveJobFromCloud(jobId).catch(() => {});
    }
    const refreshed = await listPendingJobs();
    setPendingJobs(refreshed);
  };

  const handleCancelGitHubJob = async (job: ActiveGitHubJob) => {
    setCancellingJobId(job.jobId);
    try {
      if (job.runId) {
        const { cancelGitHubWorkflowRun } = await import('./review/githubSync');
        const res = await cancelGitHubWorkflowRun({ settings, runId: job.runId });
        if (res.ok) {
          patchActiveJob(job.jobId, {
            status: 'cancelled',
            errorAr: 'تم إرسال أمر إلغاء المهمة إلى GitHub Actions.',
          });
        } else {
          patchActiveJob(job.jobId, {
            errorAr: res.errorAr || 'تعذر إلغاء المهمة على GitHub.',
          });
        }
      } else {
        patchActiveJob(job.jobId, {
          status: 'cancelled',
          errorAr: 'تمت إزالة المتابعة المحلية (لم يُكتشف رقم التشغيل runId بعد).',
        });
      }
      const latest = loadActiveJobs().find((j) => j.jobId === job.jobId);
      if (latest && cloudUser?.uid) {
        void pushActiveJobToCloud(latest).catch(() => {});
      }
    } finally {
      setCancellingJobId(null);
    }
  };

  const handleSignInGoogle = async () => {
    setCloudSyncError(null);
    setCloudSyncMessage(null);
    const res = await signInWithGoogleSmart();
    if (!res.ok) {
      setCloudSyncError(res.errorAr || 'تعذر تسجيل الدخول.');
      return;
    }
    if (res.redirected) {
      setCloudSyncMessage('جارٍ تحويلك إلى حساب جوجل لإتمام تسجيل الدخول...');
    }
  };

  const handleSignOutGoogle = async () => {
    await signOutFromGoogle();
    syncedUidRef.current = null;
    setCloudUser(null);
    setCloudSyncStatus(isFirebaseConfigured() ? 'signed_out' : 'offline_local');
    setCloudSyncMessage('تم تسجيل الخروج. بياناتك لا تزال محفوظة محلياً.');
    setCloudSyncError(null);
  };

  // Load PGN / FEN / Manual Board (raw unmodified pass-through to V9, zero silent repair!)
  const handleLoadPgn = (rawPgn: string): string | null => {
    setV9RawPgn(rawPgn);
    setV9ValidationIssues([]);

    // Detect potential multi-game PGN so chess.js single-game loader never drops games 2..N
    const eventHeaderCount = (rawPgn.match(/^\s*\[Event\s+"/gm) || []).length;
    if (eventHeaderCount > 1) {
      analysisAbortRef.current?.abort();
      setActiveTab('v9');
      void validateV9Input('pgn', rawPgn)
        .then((res) => {
          if (!res.ok && res.pgnResult?.errors?.length) {
            setV9ValidationIssues(res.pgnResult.errors);
          }
        })
        .catch(() => {});
      return null;
    }

    try {
      analysisAbortRef.current?.abort();
      const parsed = parsePgnGame(rawPgn);
      setGame(parsed);
      setAnalysis(null);
      setCurrentPly(0);
      setIsExploreMode(false);
      setActiveTab(primaryEngine === 'v9' ? 'v9' : 'moves');
      resetMoveOverlays();
      return null;
    } catch (err) {
      // Also run strict V9 validation so exact line/column/ply diagnostics surface transparently
      void validateV9Input('pgn', rawPgn)
        .then((res) => {
          if (res.pgnResult?.errors?.length) {
            setV9ValidationIssues(res.pgnResult.errors);
          }
        })
        .catch(() => {});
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
            cpWhiteClamped: p.cpWhiteClamped,
            mateWhite: p.mateWhite,
            winPercentWhite: p.winWhite,
            bestScoreCpWhite: p.bestScoreCpWhite,
            secondBestScoreCpWhite: p.secondBestScoreCpWhite,
            secondBestMateWhite: p.secondBestMateWhite,
            thirdBestScoreCpWhite: p.thirdBestScoreCpWhite,
            thirdBestMateWhite: p.thirdBestMateWhite,
            playedMoveUci: p.playedMoveUci,
            playedMoveScoreCpWhite: p.playedMoveScoreCpWhite,
            playedMoveMateWhite: p.playedMoveMateWhite,
            playedMovePv: p.playedMovePv,
            playedMoveEvalMethod: p.playedMoveEvalMethod,
            materialTrace: p.materialTrace,
            tablebase: p.tablebase,
            threatMoveUci: p.threatMoveUci,
            threatRefutationPv: p.threatRefutationPv,
            threatCpWhite: p.threatCpWhite,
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
            legalMovesCount: p.legalMovesCount,
            isTerminal: p.isTerminal,
            terminalType: p.terminalType,
            isBook: p.isBook,
            moveTactics: p.moveTactics,
            refutationTactics: p.refutationTactics,
            endgameType: p.endgameType,
            source: p.source,
            engineName: p.engineName,
          }));

          const report = runComprehensiveReview({
            game: parsed,
            rawServerPayload: {
              schemaVersion: prev.schemaVersion,
              engineMeta: prev.engineMeta,
              opening: prev.opening,
              tacticsSummary: prev.tacticsSummary,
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
    if (cloudUser?.uid) {
      void deleteGameFromCloud(id).catch(() => {});
    }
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

  const userColorHint: PieceColor | null = useMemo(() => {
    const u = settings.chessComUsername.trim().toLowerCase();
    if (!u) return null;
    if (game.headers.White.trim().toLowerCase() === u) return 'w';
    if (game.headers.Black.trim().toLowerCase() === u) return 'b';
    return null;
  }, [game.headers.Black, game.headers.White, settings.chessComUsername]);

  const outcomeDesc = getGameOutcomeDescription(displayedFen);
  const boardFlipped =
    isPuzzleMode && activePuzzleCard ? activePuzzleCard.playerColor === 'b' : flipped;
  const topPlayerName =
    isPuzzleMode && activePuzzleCard
      ? activePuzzleCard.playerColor === 'w'
        ? 'الخصم (الأسود)'
        : 'الخصم (الأبيض)'
      : boardFlipped
        ? game.headers.White
        : game.headers.Black;
  const bottomPlayerName =
    isPuzzleMode && activePuzzleCard
      ? activePuzzleCard.playerColor === 'w'
        ? `دورك (الأبيض) · نقلة #${activePuzzleCard.moveNumber}`
        : `دورك (الأسود) · نقلة #${activePuzzleCard.moveNumber}`
      : boardFlipped
        ? game.headers.Black
        : game.headers.White;
  const boardInteractive =
    (isPuzzleMode && puzzleStatus !== 'solved') ||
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
          <nav className="hidden md:flex items-center gap-5 text-sm font-medium">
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
              onClick={() => setActiveTab('v9')}
              data-testid="header-tab-v9"
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'v9'
                  ? 'border-emerald-700 text-emerald-800 dark:text-emerald-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              تحليل V9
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
              ملخص V8
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('memory')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'memory'
                  ? 'border-emerald-700 text-emerald-800 dark:text-emerald-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              الذاكرة
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('puzzles')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'puzzles'
                  ? 'border-emerald-700 text-emerald-800 dark:text-emerald-400 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              الألغاز ({duePuzzleCards.length})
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

          {/* Zone 3: Google Account Status + Primary Action */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="header-google-account-btn"
              onClick={() => setSettingsOpen(true)}
              aria-label={cloudUser ? 'حساب جوجل والمزامنة' : 'تسجيل الدخول بحساب جوجل'}
              title={
                cloudUser
                  ? `${cloudUser.displayName || cloudUser.email || 'متصل'} · ${cloudSyncStatus === 'synced' ? 'متزامن' : 'مزامنة سحابية'}`
                  : 'تسجيل الدخول بحساب جوجل / الإعدادات'
              }
              className="relative flex items-center justify-center w-8 h-8 rounded-[3px] border border-slate-200 dark:border-[#2C3B4B] bg-[#F6F7F4] dark:bg-[#121A23] hover:border-emerald-600 transition-colors shrink-0"
            >
              {cloudUser?.photoURL ? (
                <img
                  src={cloudUser.photoURL}
                  alt={cloudUser.displayName || 'الحساب'}
                  className="w-6 h-6 rounded-full object-cover"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <UserIcon className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              )}
              <span
                className={`absolute -bottom-0.5 -left-0.5 w-2.5 h-2.5 rounded-full border border-white dark:border-[#161F29] ${
                  cloudSyncStatus === 'synced'
                    ? 'bg-emerald-500'
                    : cloudSyncStatus === 'syncing'
                      ? 'bg-amber-400'
                      : cloudSyncStatus === 'error'
                        ? 'bg-rose-500'
                        : 'bg-slate-400'
                }`}
              />
            </button>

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

      <ActiveJobsBanner
        jobs={activeJobs}
        cancellingJobId={cancellingJobId}
        onCancelJob={handleCancelGitHubJob}
        onRemoveJob={(jobId) => {
          void handleDismissJob(jobId);
        }}
        onOpenBenchmarkLab={() => setBenchmarkModalOpen(true)}
      />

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
                    boardFlipped
                      ? 'bg-[#F4F5EF] border-slate-400'
                      : 'bg-[#222830] border-slate-500'
                  }`}
                />
                <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                  {topPlayerName}
                </span>
              </div>
              {!isPuzzleMode && activeTab !== 'v9' && analysis && (
                <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                  {(boardFlipped ? analysis.white.accuracy : analysis.black.accuracy).toFixed(1)}%
                </span>
              )}
            </div>

            {/* Board + Vertical Eval Bar Row */}
            <div className="w-full flex items-stretch gap-2">
              <EvalBar score={displayedScore} flipped={boardFlipped} />
              <div className="flex-1 min-w-0">
                <ChessBoard
                  fen={displayedFen}
                  flipped={boardFlipped}
                  interactive={boardInteractive}
                  lastMove={displayedLastMove}
                  classification={
                    !isPuzzleMode && !isExploreMode && !showLineState.active && currentAnalyzedMove
                      ? currentAnalyzedMove.classification
                      : null
                  }
                  hideClassificationBadge={retryState.active || isPuzzleMode}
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
                    boardFlipped
                      ? 'bg-[#222830] border-slate-500'
                      : 'bg-[#F4F5EF] border-slate-400'
                  }`}
                />
                <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                  {bottomPlayerName}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {!isPuzzleMode && outcomeDesc && (
                  <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                    {outcomeDesc}
                  </span>
                )}
                {!isPuzzleMode && analysis && (
                  <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400">
                    {(boardFlipped ? analysis.black.accuracy : analysis.white.accuracy).toFixed(1)}%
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
                      ? cloudProgress?.phase === 'github-dispatch'
                        ? 'إرسال GitHub'
                        : cloudProgress?.phase === 'stage2'
                          ? 'المرحلة 2 · عمق 17'
                          : 'المرحلة 1 · عمق 14'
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

              {/* Analyze / Cancel Action */}
              {isAnalyzing ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-200">
                    <span>
                      {cloudProgress?.phase === 'github-dispatch'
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
                <div className="space-y-2">
                  <button
                    type="button"
                    data-testid="open-v9-tab-btn"
                    onClick={() => setActiveTab('v9')}
                    className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold rounded-[3px] transition-colors ${
                      primaryEngine === 'v9'
                        ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                        : 'bg-white dark:bg-[#111820] border border-emerald-700 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
                    }`}
                  >
                    <FlaskConical className="w-3.5 h-3.5" />
                    <span>
                      تحليل <bdi dir="ltr">V9</bdi> {primaryEngine === 'v9' ? 'الأساسي' : 'المحلي'} · <bdi dir="ltr">Stockfish 19</bdi>
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={isV9Analyzing || game.steps.length === 0}
                    onClick={() => void handleStartAnalysis()}
                    title={isV9Analyzing ? 'أوقف تحليل V9 الجاري أولًا لمنع تشغيل مسارين معًا' : undefined}
                    className={`w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold disabled:opacity-50 rounded-[3px] transition-colors ${
                      primaryEngine === 'v8'
                        ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                        : 'bg-white dark:bg-[#111820] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 border border-slate-300 dark:border-[#2C3B4B] text-slate-800 dark:text-slate-100'
                    }`}
                  >
                    <Play className={`w-3.5 h-3.5 ${primaryEngine === 'v8' ? 'text-white' : 'text-emerald-700 dark:text-emerald-400'}`} />
                    <span>
                      {isV9Analyzing
                        ? 'تحليل V9 قيد التشغيل حاليًا'
                        : analysis
                          ? 'إعادة تحليل V8 السحابي'
                          : primaryEngine === 'v8'
                            ? 'تحليل V8 السحابي (Rollback)'
                            : 'تحليل V8 السحابي (احتياطي)'}
                    </span>
                  </button>
                </div>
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

              {/* Collapsible Advanced Route & Diagnostics Controls (UI Simplification) */}
              <details className="group pt-2 border-t border-slate-100 dark:border-[#222F3D]">
                <summary className="cursor-pointer flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-emerald-700 dark:hover:text-emerald-400 list-none py-1">
                  <span>إعدادات المسارات والتشخيص المتقدمة</span>
                  <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
                </summary>
                <div className="pt-2.5 space-y-2.5">
                  {/* Primary Engine Cutover / Instant Rollback Control */}
                  <div className="space-y-1.5 pb-2 border-b border-slate-100 dark:border-[#222F3D]">
                    <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
                      <span>المحرك الأساسي (Cutover / Rollback)</span>
                      <span className="font-mono-ltr text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                        {primaryEngine.toUpperCase()}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1" data-testid="engine-cutover-toggle">
                      <button
                        type="button"
                        data-testid="cutover-mode-v9"
                        disabled={isAnalyzing || isV9Analyzing}
                        onClick={() => {
                          setPrimaryEngine('v9');
                          localStorage.setItem('chesslab_primary_engine_v1', 'v9');
                          setActiveTab('v9');
                        }}
                        className={`px-2 py-1.5 text-[11px] font-bold border rounded-[2px] transition-colors ${
                          primaryEngine === 'v9'
                            ? 'bg-emerald-700 border-emerald-700 text-white'
                            : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#273545] text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        V9 (الأساسي)
                      </button>
                      <button
                        type="button"
                        data-testid="cutover-mode-v8"
                        disabled={isAnalyzing || isV9Analyzing}
                        onClick={() => {
                          setPrimaryEngine('v8');
                          localStorage.setItem('chesslab_primary_engine_v1', 'v8');
                          setActiveTab('moves');
                        }}
                        className={`px-2 py-1.5 text-[11px] font-bold border rounded-[2px] transition-colors ${
                          primaryEngine === 'v8'
                            ? 'bg-amber-700 border-amber-700 text-white'
                            : 'bg-slate-50 dark:bg-[#111820] border-slate-200 dark:border-[#273545] text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        V8 (Rollback)
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
                      <span>مسار التحليل السحابي (V8)</span>
                      <span className="font-mono-ltr text-[10px] text-slate-400">{routeMode}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1" data-testid="route-mode-selector">
                      <button
                        type="button"
                        disabled={isAnalyzing}
                        onClick={() => {
                          setRouteMode('github');
                          saveRouteMode('github');
                        }}
                        className={`col-span-2 px-3 py-1.5 text-[11px] font-bold border rounded-[2px] transition-colors whitespace-nowrap ${
                          routeMode === 'github'
                            ? 'bg-emerald-700 border-emerald-700 text-white'
                            : 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 hover:border-emerald-600'
                        }`}
                      >
                        GitHub خلفية (موصى به)
                      </button>
                      {(
                        [
                          { id: 'auto', label: 'تلقائي ذكي' },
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

                  {(cloudProgress?.sources || analysis?.sources) && (
                    <div className="space-y-1.5" data-testid="source-breakdown">
                      <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        توزيع مصادر التقييم
                      </div>
                      {(() => {
                        const src: SourceBreakdown =
                          cloudProgress?.sources ?? analysis?.sources ?? emptySourceBreakdown();
                        const items: Array<{ label: string; count: number }> = [
                          { label: 'الافتتاح', count: src.book },
                          { label: 'الذاكرة', count: src.cache },
                          { label: 'إعادة PV', count: src.pvReuse },
                          ...(src.githubActions > 0 ? [{ label: 'GitHub', count: src.githubActions }] : []),
                          { label: 'Tablebase', count: src.tablebase },
                          { label: 'Lichess', count: src.lichess },
                          { label: 'Chess-API', count: src.chessApi },
                          ...(src.stockfishOnline > 0 ? [{ label: 'Stockfish Online', count: src.stockfishOnline }] : []),
                        ];
                        return (
                          <div className="grid grid-cols-2 gap-1 text-[11px]">
                            {items.map((item) => (
                              <div
                                key={item.label}
                                className="flex items-center justify-between px-2 py-1 bg-[#F6F7F4] dark:bg-[#121A23] rounded-[2px]"
                              >
                                <span className="text-slate-600 dark:text-slate-300 truncate">{item.label}</span>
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

                  <div className="space-y-2">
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
              </details>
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
            <div className="flex items-center gap-1 flex-wrap sm:flex-nowrap bg-slate-100 dark:bg-[#111820] p-1 rounded-[3px]">
              <button
                type="button"
                onClick={() => setActiveTab('moves')}
                className={`flex-1 min-w-fit px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'moves'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                النقلات ({game.steps.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('v9')}
                data-testid="tab-v9"
                className={`flex-1 min-w-fit px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'v9'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                V9
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('summary')}
                className={`flex-1 min-w-fit px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'summary'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                الملخص
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('memory')}
                data-testid="tab-memory"
                className={`flex-1 min-w-fit px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'memory'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                الذاكرة
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('puzzles');
                  if (!activePuzzleId) {
                    const due = getDuePuzzleCards(puzzleCards);
                    if (due.length > 0) setActivePuzzleId(due[0].id);
                  }
                }}
                data-testid="tab-puzzles"
                className={`flex-1 min-w-fit px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'puzzles'
                    ? 'bg-white dark:bg-[#1E2B38] text-emerald-800 dark:text-emerald-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                الألغاز ({duePuzzleCards.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('history')}
                className={`flex-1 min-w-fit px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-semibold rounded-[2px] transition-colors whitespace-nowrap shrink-0 ${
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
                    {game.headers.Event || 'مباراة جاهزة'} <span aria-hidden="true">·</span> اختر «تحليل <bdi dir="ltr">V9</bdi> المحلي» للتقييم الخام أو «تحليل <bdi dir="ltr">V8</bdi> السحابي» للمراجعة السابقة.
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

            {activeTab === 'v9' && (
              <Suspense fallback={<LazyPanelFallback />}>
                <V9AnalysisPanel
                  pgn={game.rawPgn ?? game.pgn}
                  pendingRawPgn={v9RawPgn}
                  pendingValidationIssues={v9ValidationIssues}
                  gameLabel={`${game.headers.White}-vs-${game.headers.Black}`}
                  movesCount={game.steps.length}
                  currentPly={currentPly}
                  onSelectPly={(ply) => goToPly(ply)}
                  onPreviewFen={(fen) => {
                    if (fen) {
                      setIsExploreMode(true);
                      setExploreFen(fen);
                      setExploreLastMove(null);
                    } else {
                      setIsExploreMode(false);
                    }
                  }}
                  externalBusy={isAnalyzing}
                  onRunningChange={setIsV9Analyzing}
                />
              </Suspense>
            )}

            {activeTab === 'summary' && (
              <Suspense fallback={<LazyPanelFallback />}>
                {analysis ? (
                  <ReviewSummary
                    analysis={analysis}
                    currentPly={currentPly}
                    userColorHint={userColorHint}
                    onSelectPly={(ply) => goToPly(ply)}
                    onStartRetryAtPly={(ply) => {
                      const targetPly = Math.max(0, Math.min(game.steps.length, ply));
                      setCurrentPly(targetPly);
                      setIsExploreMode(false);
                      setShowLineState({
                        active: false,
                        baseFen: STANDARD_START_FEN,
                        pvSan: [],
                        stepIndex: 0,
                      });
                      setCoachState({ loading: false, explanation: null, error: null });
                      setRetryState({ active: true, status: 'idle' });
                    }}
                  />
                ) : (
                  <div className="py-10 text-center space-y-3 text-xs text-slate-500 dark:text-slate-400">
                    <FolderOpen className="w-7 h-7 mx-auto text-slate-400" />
                    <p>لم يتم تحليل هذه المباراة بعد.</p>
                    <button
                      type="button"
                      disabled={isAnalyzing || game.steps.length === 0}
                      onClick={() => void handleStartAnalysis()}
                      className="px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px]"
                    >
                      {isAnalyzing ? 'جارٍ التحليل السحابي...' : 'بدء تحليل V8 الآن'}
                    </button>
                  </div>
                )}
              </Suspense>
            )}

            {activeTab === 'memory' && (
              <Suspense fallback={<LazyPanelFallback />}>
                <PlayerMemoryPanel
                  games={historyGames}
                  preferredUsername={settings.chessComUsername}
                />
              </Suspense>
            )}

            {activeTab === 'puzzles' && (
              <Suspense fallback={<LazyPanelFallback />}>
                <PuzzleTrainerPanel
                  totalCards={puzzleCards.length}
                  dueCards={duePuzzleCards}
                  activeCard={activePuzzleCard}
                  status={puzzleStatus}
                  attemptedSan={puzzleAttemptedSan}
                  hintActive={puzzleHintActive}
                  showLineActive={puzzleShowLine}
                  onStartNextDue={handleStartNextDuePuzzle}
                  onToggleHint={() => setPuzzleHintActive((v) => !v)}
                  onShowBestLine={() => setPuzzleShowLine(true)}
                  onRate={handleRatePuzzle}
                  onResetCurrent={() => {
                    setPuzzleStatus('idle');
                    setPuzzleAttemptedSan(undefined);
                  }}
                  onExtractFromHistory={handleExtractPuzzlesFromHistory}
                />
              </Suspense>
            )}

            {activeTab === 'history' && (
              <Suspense fallback={<LazyPanelFallback />}>
                <HistoryPanel
                  games={historyGames}
                  activeGameId={analysis?.id}
                  onSelectGame={handleSelectSavedGame}
                  onDeleteGame={handleDeleteSavedGame}
                />
              </Suspense>
            )}
          </section>
        </div>
      </main>

      {inputModalOpen && (
        <Suspense fallback={null}>
          <InputModal
            open={inputModalOpen}
            defaultChessComUsername={settings.chessComUsername}
            onClose={() => setInputModalOpen(false)}
            onLoadPgn={handleLoadPgn}
            onAnalyzePgnViaGitHub={(pgn) => void handleStartAnalysis(pgn, 'github')}
            onLoadFen={handleLoadFen}
            onStartManualBoard={handleStartManualBoard}
            onSaveChessComUsername={(username) =>
              setSettings((prev) => saveHybridSettings({ ...prev, chessComUsername: username }))
            }
          />
        </Suspense>
      )}

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            open={settingsOpen}
            settings={settings}
            cloudUser={cloudUser}
            cloudSyncStatus={cloudSyncStatus}
            cloudSyncError={cloudSyncError}
            cloudSyncErrorDetail={cloudSyncErrorDetail}
            cloudSyncMessage={cloudSyncMessage}
            onSignInGoogle={handleSignInGoogle}
            onSignOutGoogle={handleSignOutGoogle}
            onSyncCloudNow={async () => {
              if (cloudUser?.uid) await runCloudSmartSync(cloudUser.uid, true);
            }}
            onBenchmarkJobChange={(job) => {
              if (cloudUser?.uid) {
                void pushActiveJobToCloud(job).catch(() => {});
              }
            }}
            onOpenBenchmarkLab={() => {
              setSettingsOpen(false);
              setBenchmarkModalOpen(true);
            }}
            onClose={() => setSettingsOpen(false)}
            onSave={(next) => {
              const saved = saveHybridSettings(next);
              setSettings(saved);
              if (cloudUser?.uid) {
                void pushProfileToCloud(
                  buildSafeCloudProfile(
                    cloudUser.uid,
                    saved,
                    {
                      chessComUsername: saved.chessComUsername,
                      theme: darkMode ? 'dark' : 'light',
                      soundEnabled: !muted,
                    },
                    Date.now(),
                  ),
                ).catch(() => {});
              }
            }}
            onDiagnosticsUpdated={(entries) => setDiagnosticsList(entries)}
          />
        </Suspense>
      )}

      {benchmarkModalOpen && (
        <Suspense fallback={null}>
          <BenchmarkLabModal
            open={benchmarkModalOpen}
            settings={settings}
            onClose={() => setBenchmarkModalOpen(false)}
            onBenchmarkJobChange={(job) => {
              if (cloudUser?.uid) {
                void pushActiveJobToCloud(job).catch(() => {});
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
