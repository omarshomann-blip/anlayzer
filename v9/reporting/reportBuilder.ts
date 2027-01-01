/**
 * ChessLab V9 — Phase 3: Schema-Strict Report Builder
 *
 * Converts Validation + Engine + Scoring outputs into a strict AnalysisReportV9.
 * - Never injects extra properties (respects additionalProperties: false).
 * - Computes real SHA-256 of v9/config/params_v9.json from actual disk bytes.
 * - Never fakes accuracyPct or classifications while PENDING_SPEC_AND_VALIDATION.
 * - Never marks a partial analysis as complete.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AnalysisReportV9,
  AnalysisStatusV9,
  EngineRecordV9,
  ErrorRecordV9,
  MoveRecordV9,
} from './types';

export const DEFAULT_PARAMS_V9_PATH = path.resolve('v9/config/params_v9.json');

export function computeStringSha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export function computeParamsSha256(paramsPath: string = DEFAULT_PARAMS_V9_PATH): string {
  const resolved = path.resolve(paramsPath);
  const bytes = fs.readFileSync(resolved);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function formatUtcTimestamp(date: Date = new Date()): string {
  return date.toISOString();
}

export function createUnknownEngineRecord(): EngineRecordV9 {
  return {
    identity: {
      idName: null,
      version: null,
      runtimeKind: 'unknown',
      uciShowWdlSupported: null,
    },
    binaryFingerprint: {
      sha256: null,
      artifactName: null,
      sizeBytes: null,
      verified: false,
    },
    runtimeSettings: {
      threadsActual: null,
      hashMbActual: null,
      multiPvActual: null,
      uciShowWdlEnabled: null,
      syzygyEnabled: null,
      searchLimitType: null,
      searchLimitValue: null,
      settingsFingerprintSha256: null,
    },
  };
}

export interface BuildAnalysisReportInput {
  engine: EngineRecordV9;
  validated: boolean;
  pgnText?: string | null;
  pgnSha256?: string | null;
  initialFen: string | null;
  expectedPlyCount: number | null;
  moves: MoveRecordV9[];
  failedPlies?: number[];
  errors?: ErrorRecordV9[];
  source: string;
  analyzedAtUtc?: string;
  paramsPath?: string;
  paramsSha256Override?: string | null;
}

function cloneEngineRecord(engine: EngineRecordV9): EngineRecordV9 {
  return {
    identity: {
      idName: engine.identity.idName,
      version: engine.identity.version,
      runtimeKind: engine.identity.runtimeKind,
      uciShowWdlSupported: engine.identity.uciShowWdlSupported,
    },
    binaryFingerprint: {
      sha256: engine.binaryFingerprint.sha256,
      artifactName: engine.binaryFingerprint.artifactName,
      sizeBytes: engine.binaryFingerprint.sizeBytes,
      verified: engine.binaryFingerprint.verified,
    },
    runtimeSettings: {
      threadsActual: engine.runtimeSettings.threadsActual,
      hashMbActual: engine.runtimeSettings.hashMbActual,
      multiPvActual: engine.runtimeSettings.multiPvActual,
      uciShowWdlEnabled: engine.runtimeSettings.uciShowWdlEnabled,
      syzygyEnabled: engine.runtimeSettings.syzygyEnabled,
      searchLimitType: engine.runtimeSettings.searchLimitType,
      searchLimitValue: engine.runtimeSettings.searchLimitValue,
      settingsFingerprintSha256: engine.runtimeSettings.settingsFingerprintSha256 ?? null,
    },
  };
}

export function buildAnalysisReportV9(input: BuildAnalysisReportInput): AnalysisReportV9 {
  const pgnSha256 =
    input.pgnSha256 !== undefined
      ? input.pgnSha256
      : typeof input.pgnText === 'string'
        ? computeStringSha256(input.pgnText)
        : null;

  const paramsSha256 =
    input.paramsSha256Override !== undefined
      ? input.paramsSha256Override
      : computeParamsSha256(input.paramsPath ?? DEFAULT_PARAMS_V9_PATH);

  const analyzedAtUtc = input.analyzedAtUtc ?? formatUtcTimestamp();
  const baseErrors: ErrorRecordV9[] = (input.errors ?? []).map((e) => ({
    code: e.code,
    message: e.message,
    ply: e.ply,
  }));

  if (!input.validated) {
    const errors =
      baseErrors.length > 0
        ? baseErrors
        : [{ code: 'INVALID_INPUT', message: 'Input failed validation prior to analysis.', ply: null }];

    return {
      contractVersion: '9.0.0',
      status: 'invalid_input',
      engine: cloneEngineRecord(input.engine),
      input: {
        validated: false,
        pgnSha256,
        initialFen: input.initialFen,
        expectedPlyCount: input.expectedPlyCount,
      },
      completeness: {
        analyzedPlyCount: 0,
        expectedPlyCount: input.expectedPlyCount,
        failedPlies: [],
      },
      moves: [],
      summary: {
        analysisComplete: false,
        accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
        whiteAccuracyPct: null,
        blackAccuracyPct: null,
        moveCountByStatus: {
          analyzed: 0,
          failed: input.expectedPlyCount !== null ? input.expectedPlyCount : 0,
        },
      },
      errors,
      provenance: {
        paramsVersion: '9.0.0',
        paramsSha256,
        analyzedAtUtc,
        source: input.source,
      },
    };
  }

  // Deduplicate & sort failedPlies cleanly
  const failedPlySet = new Set<number>();
  for (const p of input.failedPlies ?? []) {
    if (Number.isInteger(p) && p >= 1) failedPlySet.add(p);
  }
  for (const m of input.moves) {
    if (m.evalBefore === null || m.evalAfter === null) {
      failedPlySet.add(m.ply);
    }
  }
  const failedPlies = Array.from(failedPlySet).sort((a, b) => a - b);

  // Only moves with non-null evalBefore and evalAfter count as analyzed.
  const analyzedMovesCount = input.moves.filter(
    (m) => m.evalBefore !== null && m.evalAfter !== null && !failedPlySet.has(m.ply),
  ).length;

  const missingExpected =
    input.expectedPlyCount !== null && analyzedMovesCount !== input.expectedPlyCount;

  const errors = [...baseErrors];
  if (failedPlies.length > 0 && errors.length === 0) {
    errors.push({
      code: 'PARTIAL_ANALYSIS_FAILED',
      message: `Analysis failed or was incomplete on plies: ${failedPlies.join(', ')}.`,
      ply: failedPlies[0],
    });
  } else if (missingExpected && errors.length === 0) {
    errors.push({
      code: 'INCOMPLETE_PLY_COVERAGE',
      message: `Analyzed ${analyzedMovesCount} plies out of expected ${input.expectedPlyCount}.`,
      ply: null,
    });
  }

  const isComplete =
    failedPlies.length === 0 && errors.length === 0 && !missingExpected && input.expectedPlyCount !== null;

  const status: AnalysisStatusV9 = isComplete ? 'complete' : 'partial_failed';
  if (status === 'partial_failed' && errors.length === 0) {
    errors.push({
      code: 'INCOMPLETE_REPORT',
      message: 'Report cannot be marked complete without a verified expectedPlyCount.',
      ply: null,
    });
  }

  const failedCount = Math.max(
    failedPlies.length,
    input.expectedPlyCount !== null ? Math.max(0, input.expectedPlyCount - analyzedMovesCount) : failedPlies.length,
  );

  // Enforce Phase 3 invariant: classification remains null until Phase 4 approval.
  const cleanMoves: MoveRecordV9[] = input.moves.map((m) => ({
    ply: m.ply,
    sideToMove: m.sideToMove,
    uci: m.uci,
    san: m.san,
    fenBefore: m.fenBefore,
    fenAfter: m.fenAfter,
    evalBefore: m.evalBefore,
    evalAfter: m.evalAfter,
    lossTransitionKind: m.lossTransitionKind,
    rawMoverExpectedScoreDeltaPct: m.rawMoverExpectedScoreDeltaPct,
    expectedScoreLossPct: m.expectedScoreLossPct,
    cpLoss: m.cpLoss,
    classification: null,
    isPromotion: m.isPromotion,
  }));

  return {
    contractVersion: '9.0.0',
    status,
    engine: cloneEngineRecord(input.engine),
    input: {
      validated: true,
      pgnSha256,
      initialFen: input.initialFen,
      expectedPlyCount: input.expectedPlyCount,
    },
    completeness: {
      analyzedPlyCount: analyzedMovesCount,
      expectedPlyCount: input.expectedPlyCount,
      failedPlies,
    },
    moves: cleanMoves,
    summary: {
      analysisComplete: status === 'complete',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      whiteAccuracyPct: null,
      blackAccuracyPct: null,
      moveCountByStatus: {
        analyzed: analyzedMovesCount,
        failed: failedCount,
      },
    },
    errors,
    provenance: {
      paramsVersion: '9.0.0',
      paramsSha256,
      analyzedAtUtc,
      source: input.source,
    },
  };
}
