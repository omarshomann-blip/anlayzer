export type LabTabId = 'dashboard' | 'runner' | 'results' | 'evolution' | 'settings';

export type LabSuiteMode =
  | 'test_telegram'
  | 'smoke'
  | 'core8'
  | 'anchor83'
  | 'all_ready'
  | 'judge_only'
  | 'factory_run'
  | 'observer_run'
  | 'auto_loop_once'
  | 'continuous_batch'
  | 'holdout_verify'
  | 'full_pipeline';

export interface LabSuiteModeInfo {
  id: LabSuiteMode;
  labelAr: string;
  descAr: string;
  fast?: boolean;
}

export interface LabPhaseStatus {
  phase: number;
  title: string;
  status: 'ready' | 'active' | 'paused' | 'idle' | 'warn';
  summary: string;
}

export interface LabStatusManifest {
  schemaVersion: string;
  scriptRev: number;
  updatedUtc?: string;
  anchorSha256?: string;
  approvedSuiteModes?: string[];
  autoLoopEnabled?: boolean;
  continuousMode?: boolean;
  continuousEnabled?: boolean;
  hourlyAuditVerdict?: string;
  paused?: boolean;
  emergencyStop?: boolean;
  unifiedPoolCount?: number;
  queueCount?: number;
  learningLogCount?: number;
  latestDigestStatus?: string | null;
  latestCvcDecision?: string | null;
  latestCvcRound?: number;
  currentBatch?: {
    status?: string;
    completedInBatch?: number;
    batchSize?: number;
    totalSessionGames?: number;
  };
  note?: string;
  phases: LabPhaseStatus[];
}

export interface LabDigestGame {
  id: string;
  title?: string;
  caps?: number;
  acpl?: number;
  plies?: number;
  blunders?: number;
  mistakes?: number;
  keyMoves?: Array<{
    ply: number;
    san: string;
    cls: string;
    cpLoss: number;
    allowedMate?: boolean;
    label?: string;
  }>;
  error?: string;
}

export interface LabDigest {
  schemaVersion: string;
  scriptRev: number;
  jobId?: string;
  suiteMode?: string;
  timestampUtc?: string;
  engineName?: string;
  overallStatus?: string;
  anchorOk?: boolean;
  anchorSha256?: string;
  expectedGames?: number;
  completedGames?: number;
  crashCount?: number;
  allowedMateDowngrades?: number;
  summaryMetrics?: {
    meanCaps?: number;
    meanAcpl?: number;
    criticalAccuracy?: number;
    matchPerformanceRating?: number;
    horizonProtectedCount?: number;
    horizonProtectedRatio?: number;
    arabicLocalizationComplete?: boolean;
  };
  classificationCounts?: Record<string, number>;
  strictComparisonCounts?: Record<string, number>;
  timing?: {
    totalDurationMs?: number;
    gamesSumMs?: number;
    overheadMs?: number;
    timingReconcileOk?: boolean;
  };
  auditChecks?: {
    totalCount?: number;
    passedCount?: number;
    allPassed?: boolean;
    checks?: Array<{ id: string; label: string; passed: boolean; detail?: string }>;
  };
  gamesSummary?: LabDigestGame[];
}

export interface LabLearningRow {
  timestampUtc?: string;
  round?: number;
  kind?: string;
  hypothesisId?: string;
  challengerBranch?: string;
  decision?: 'MERGED' | 'PR_OPENED' | 'REJECTED' | 'CRASHED' | 'BASELINE' | string;
  accepted?: boolean;
  championFitness?: number;
  challengerFitness?: number;
  delta?: number;
  noiseMargin?: number;
  failedGate?: string | null;
  reasons?: string[];
  note?: string;
}

export interface LabWorkflowRun {
  id: number;
  name?: string;
  status: string;
  conclusion: string | null;
  head_branch?: string;
  created_at?: string;
  html_url?: string;
}

export interface LabDriftReport {
  ok: boolean;
  matched: boolean;
  remoteRev: number | null;
  missingModes: string[];
  errorAr?: string;
}

export interface LabTokenScopeReport {
  ok: boolean;
  hasRepo: boolean;
  hasWorkflow: boolean;
  scopes: string[];
  tokenKind?: 'classic' | 'fine_grained' | 'unknown';
  authSource?: 'server_env' | 'request_header' | 'none';
  httpStatus?: number;
  errorCode?: string;
  messageAr: string;
}
