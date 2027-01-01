/**
 * ChessLab V9 — Phase 3: Report Integrity Gate
 *
 * Strictly validates an AnalysisReportV9 against ALL 15 mandatory integrity rules
 * and every structural constraint in v9/schemas/analysis_v9.schema.json.
 * Refuses to approve any report with missing/extra keys, contradictions,
 * NaN/Infinity, synthetic WDL/expectedScore, invalid cpLoss, or premature accuracy.
 */
import { computeExpectedScorePctWhiteFromWdl, cleanPercentage, toMoverExpectedScorePct } from '../scoring/expectedScore';
import { classifyLossTransition } from '../scoring/scoreTransitions';
import { computeCpLoss } from '../scoring/moveLoss';
import type { AnalysisReportV9, IntegrityGateResult, IntegrityViolation, PositionEvaluationV9 } from './types';

const SHA256_RE = /^[0-9a-f]{64}$/;
const UCI_MOVE_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const UTC_ISO_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/;

const TERMINAL_OUTCOMES = new Set(['white_wins', 'black_wins', 'draw']);
const TERMINAL_REASONS = new Set([
  'checkmate',
  'stalemate',
  'insufficient_material',
  'threefold_repetition',
  'fifty_move_rule',
  'fivefold_repetition',
  'seventyfive_move_rule',
]);
const TRANSITION_KINDS = new Set([
  'cp_to_cp',
  'cp_to_mate_for',
  'cp_to_mate_against',
  'mate_for_to_cp',
  'mate_against_to_cp',
  'mate_for_to_mate_for',
  'mate_for_to_mate_against',
  'mate_against_to_mate_against',
  'mate_against_to_mate_for',
  'to_terminal',
  'from_terminal',
  'unavailable',
]);
const RUNTIME_KINDS = new Set(['native', 'wasm', 'remote_api', 'unknown']);
const EXPECTED_SOURCES = new Set(['wdl_exact', 'mate_exact', 'terminal_exact', 'unavailable']);
const SEARCH_LIMIT_TYPES = new Set(['depth', 'nodes', 'movetime_ms']);

const FLOAT_TOL = 1e-6;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function checkExactKeys(
  obj: Record<string, unknown>,
  required: string[],
  optional: string[],
  pathLabel: string,
  violations: IntegrityViolation[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const req of required) {
    if (!(req in obj)) {
      violations.push({
        ruleId: 'SCHEMA_MISSING_KEY',
        path: `${pathLabel}.${req}`,
        message: `Missing required property '${req}'.`,
      });
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      violations.push({
        ruleId: 'SCHEMA_EXTRA_KEY',
        path: `${pathLabel}.${key}`,
        message: `Unexpected property '${key}' violates additionalProperties: false.`,
      });
    }
  }
}

function scanNonFiniteNumbers(value: unknown, pathLabel: string, violations: IntegrityViolation[]): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      violations.push({
        ruleId: 'NON_FINITE_NUMBER',
        path: pathLabel,
        message: `Detected non-finite numeric value: ${String(value)}.`,
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanNonFiniteNumbers(item, `${pathLabel}[${idx}]`, violations));
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      scanNonFiniteNumbers(v, `${pathLabel}.${k}`, violations);
    }
  }
}

function validateWdlObject(
  raw: unknown,
  pathLabel: string,
  violations: IntegrityViolation[],
): { win: number; draw: number; loss: number } | null {
  if (!isPlainObject(raw)) {
    violations.push({ ruleId: 'INVALID_WDL', path: pathLabel, message: 'wdlWhite must be an object or null.' });
    return null;
  }
  checkExactKeys(raw, ['win', 'draw', 'loss'], [], pathLabel, violations);
  const { win, draw, loss } = raw;
  if (!isFiniteInt(win) || win < 0 || win > 1000) {
    violations.push({ ruleId: 'INVALID_WDL', path: `${pathLabel}.win`, message: `Invalid win permille: ${String(win)}.` });
    return null;
  }
  if (!isFiniteInt(draw) || draw < 0 || draw > 1000) {
    violations.push({ ruleId: 'INVALID_WDL', path: `${pathLabel}.draw`, message: `Invalid draw permille: ${String(draw)}.` });
    return null;
  }
  if (!isFiniteInt(loss) || loss < 0 || loss > 1000) {
    violations.push({ ruleId: 'INVALID_WDL', path: `${pathLabel}.loss`, message: `Invalid loss permille: ${String(loss)}.` });
    return null;
  }
  if (win + draw + loss !== 1000) {
    violations.push({
      ruleId: 'WDL_SUM_NOT_1000',
      path: pathLabel,
      message: `WDL permille sum must equal 1000, got ${win + draw + loss}.`,
    });
    return null;
  }
  return { win, draw, loss };
}

function validateEvaluation(
  raw: unknown,
  pathLabel: string,
  violations: IntegrityViolation[],
): PositionEvaluationV9 | null {
  if (!isPlainObject(raw)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: pathLabel, message: 'Evaluation must be an object or null.' });
    return null;
  }
  checkExactKeys(
    raw,
    ['score', 'wdlWhite', 'expectedScorePctWhite', 'expectedScoreSource', 'depth', 'nodes', 'pv', 'stockfishEvaluated'],
    [],
    pathLabel,
    violations,
  );

  // Score check
  const score = raw.score;
  let scoreKind: 'cp' | 'mate' | 'terminal' | null = null;
  let mateInWhite: number | null = null;
  let terminalOutcome: string | null = null;
  if (!isPlainObject(score)) {
    violations.push({ ruleId: 'INVALID_SCORE', path: `${pathLabel}.score`, message: 'score must be an object.' });
  } else if (score.kind === 'cp') {
    scoreKind = 'cp';
    checkExactKeys(score, ['kind', 'cpWhite'], [], `${pathLabel}.score`, violations);
    if (!isFiniteInt(score.cpWhite)) {
      violations.push({ ruleId: 'INVALID_SCORE', path: `${pathLabel}.score.cpWhite`, message: 'cpWhite must be an integer.' });
    }
  } else if (score.kind === 'mate') {
    scoreKind = 'mate';
    checkExactKeys(score, ['kind', 'mateInWhite'], [], `${pathLabel}.score`, violations);
    if (!isFiniteInt(score.mateInWhite)) {
      violations.push({ ruleId: 'INVALID_SCORE', path: `${pathLabel}.score.mateInWhite`, message: 'mateInWhite must be an integer.' });
    } else if (score.mateInWhite === 0) {
      violations.push({ ruleId: 'MATE_ZERO_DISALLOWED', path: `${pathLabel}.score.mateInWhite`, message: 'mateInWhite must never be 0.' });
    } else {
      mateInWhite = score.mateInWhite;
    }
  } else if (score.kind === 'terminal') {
    scoreKind = 'terminal';
    checkExactKeys(score, ['kind', 'outcome', 'reason'], [], `${pathLabel}.score`, violations);
    if (typeof score.outcome !== 'string' || !TERMINAL_OUTCOMES.has(score.outcome)) {
      violations.push({ ruleId: 'INVALID_SCORE', path: `${pathLabel}.score.outcome`, message: `Invalid outcome: ${String(score.outcome)}.` });
    } else {
      terminalOutcome = score.outcome;
    }
    if (typeof score.reason !== 'string' || !TERMINAL_REASONS.has(score.reason)) {
      violations.push({ ruleId: 'INVALID_SCORE', path: `${pathLabel}.score.reason`, message: `Invalid reason: ${String(score.reason)}.` });
    }
  } else {
    violations.push({ ruleId: 'INVALID_SCORE', path: `${pathLabel}.score.kind`, message: `Invalid score kind: ${String(score.kind)}.` });
  }

  // WDL check
  const wdlWhite = raw.wdlWhite === null ? null : validateWdlObject(raw.wdlWhite, `${pathLabel}.wdlWhite`, violations);

  // Expected score source & value consistency
  const source = raw.expectedScoreSource;
  const expected = raw.expectedScorePctWhite;
  if (typeof source !== 'string' || !EXPECTED_SOURCES.has(source)) {
    violations.push({ ruleId: 'INVALID_EXPECTED_SOURCE', path: `${pathLabel}.expectedScoreSource`, message: `Invalid source: ${String(source)}.` });
  } else if (source === 'unavailable') {
    if (expected !== null) {
      violations.push({ ruleId: 'EXPECTED_SCORE_MISMATCH', path: `${pathLabel}.expectedScorePctWhite`, message: 'Must be null when expectedScoreSource is unavailable.' });
    }
  } else if (source === 'wdl_exact') {
    if (!wdlWhite) {
      violations.push({ ruleId: 'EXPECTED_SCORE_MISMATCH', path: `${pathLabel}.wdlWhite`, message: 'wdl_exact requires non-null valid wdlWhite.' });
    }
    if (raw.stockfishEvaluated !== true) {
      violations.push({ ruleId: 'EXPECTED_SCORE_MISMATCH', path: `${pathLabel}.stockfishEvaluated`, message: 'wdl_exact requires stockfishEvaluated === true.' });
    }
    if (!isFiniteNum(expected) || expected < 0 || expected > 100) {
      violations.push({ ruleId: 'INVALID_EXPECTED_SCORE', path: `${pathLabel}.expectedScorePctWhite`, message: 'Must be finite number in [0, 100].' });
    } else if (wdlWhite) {
      const recomputed = computeExpectedScorePctWhiteFromWdl(wdlWhite);
      if (Math.abs(expected - recomputed) > FLOAT_TOL) {
        violations.push({
          ruleId: 'EXPECTED_SCORE_FORMULA_MISMATCH',
          path: `${pathLabel}.expectedScorePctWhite`,
          message: `Expected ${recomputed} from WDL, received ${expected}.`,
        });
      }
    }
  } else if (source === 'mate_exact') {
    if (scoreKind !== 'mate' || mateInWhite === null) {
      violations.push({ ruleId: 'EXPECTED_SCORE_MISMATCH', path: `${pathLabel}.score`, message: 'mate_exact requires valid non-zero mate score.' });
    } else {
      const expectedMatePct = mateInWhite > 0 ? 100 : 0;
      if (expected !== expectedMatePct) {
        violations.push({
          ruleId: 'EXPECTED_SCORE_MISMATCH',
          path: `${pathLabel}.expectedScorePctWhite`,
          message: `mate_exact for mateInWhite=${mateInWhite} must be ${expectedMatePct}, received ${String(expected)}.`,
        });
      }
    }
  } else if (source === 'terminal_exact') {
    if (scoreKind !== 'terminal' || terminalOutcome === null) {
      violations.push({ ruleId: 'EXPECTED_SCORE_MISMATCH', path: `${pathLabel}.score`, message: 'terminal_exact requires valid terminal score.' });
    } else {
      const expectedTermPct = terminalOutcome === 'white_wins' ? 100 : terminalOutcome === 'black_wins' ? 0 : 50;
      if (expected !== expectedTermPct) {
        violations.push({
          ruleId: 'EXPECTED_SCORE_MISMATCH',
          path: `${pathLabel}.expectedScorePctWhite`,
          message: `terminal_exact for outcome=${terminalOutcome} must be ${expectedTermPct}, received ${String(expected)}.`,
        });
      }
    }
  }

  if (!isFiniteInt(raw.depth) || raw.depth < 0) {
    violations.push({ ruleId: 'SCHEMA_VALUE', path: `${pathLabel}.depth`, message: 'depth must be integer >= 0.' });
  }
  if (raw.nodes !== null && (!isFiniteInt(raw.nodes) || raw.nodes < 0)) {
    violations.push({ ruleId: 'SCHEMA_VALUE', path: `${pathLabel}.nodes`, message: 'nodes must be null or integer >= 0.' });
  }
  if (!Array.isArray(raw.pv) || !raw.pv.every((m) => typeof m === 'string' && UCI_MOVE_RE.test(m))) {
    violations.push({ ruleId: 'SCHEMA_VALUE', path: `${pathLabel}.pv`, message: 'pv must be an array of valid UCI moves.' });
  }
  if (typeof raw.stockfishEvaluated !== 'boolean') {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: `${pathLabel}.stockfishEvaluated`, message: 'stockfishEvaluated must be boolean.' });
  }

  return raw as unknown as PositionEvaluationV9;
}

export function validateReportIntegrity(
  candidate: unknown,
  options?: { allowApprovedAccuracy?: boolean; allowNonNullClassification?: boolean; expectedParamsSha256?: string },
): IntegrityGateResult {
  const violations: IntegrityViolation[] = [];

  // Rule 10: Global scan for NaN / Infinity before structural checks.
  scanNonFiniteNumbers(candidate, '$', violations);

  if (!isPlainObject(candidate)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$', message: 'Report root must be a plain object.' });
    return { ok: false, violations, report: null };
  }

  // Rules 1 & 2: Exact root keys & contractVersion.
  checkExactKeys(
    candidate,
    ['contractVersion', 'status', 'engine', 'input', 'completeness', 'moves', 'summary', 'errors', 'provenance'],
    [],
    '$',
    violations,
  );
  if (candidate.contractVersion !== '9.0.0') {
    violations.push({ ruleId: 'CONTRACT_VERSION', path: '$.contractVersion', message: `Expected '9.0.0', got ${String(candidate.contractVersion)}.` });
  }

  const status = candidate.status;
  if (status !== 'complete' && status !== 'partial_failed' && status !== 'invalid_input') {
    violations.push({ ruleId: 'INVALID_STATUS', path: '$.status', message: `Invalid status: ${String(status)}.` });
  }

  // Validate engine record
  if (!isPlainObject(candidate.engine)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine', message: 'engine must be an object.' });
  } else {
    checkExactKeys(candidate.engine, ['identity', 'binaryFingerprint', 'runtimeSettings'], [], '$.engine', violations);
    if (isPlainObject(candidate.engine.identity)) {
      const id = candidate.engine.identity;
      checkExactKeys(id, ['idName', 'version', 'runtimeKind', 'uciShowWdlSupported'], [], '$.engine.identity', violations);
      if (id.idName !== null && typeof id.idName !== 'string') {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.identity.idName', message: 'Must be string or null.' });
      }
      if (id.version !== null && typeof id.version !== 'string') {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.identity.version', message: 'Must be string or null.' });
      }
      if (typeof id.runtimeKind !== 'string' || !RUNTIME_KINDS.has(id.runtimeKind)) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.engine.identity.runtimeKind', message: `Invalid runtimeKind: ${String(id.runtimeKind)}.` });
      }
      if (id.uciShowWdlSupported !== null && typeof id.uciShowWdlSupported !== 'boolean') {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.identity.uciShowWdlSupported', message: 'Must be boolean or null.' });
      }
    } else {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.identity', message: 'identity must be an object.' });
    }

    if (isPlainObject(candidate.engine.binaryFingerprint)) {
      const bf = candidate.engine.binaryFingerprint;
      checkExactKeys(bf, ['sha256', 'artifactName', 'sizeBytes', 'verified'], [], '$.engine.binaryFingerprint', violations);
      if (bf.sha256 !== null && (typeof bf.sha256 !== 'string' || !SHA256_RE.test(bf.sha256))) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.engine.binaryFingerprint.sha256', message: 'Must be 64-char lowercase hex SHA-256 or null.' });
      }
      if (bf.sizeBytes !== null && (!isFiniteInt(bf.sizeBytes) || bf.sizeBytes < 1)) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.engine.binaryFingerprint.sizeBytes', message: 'Must be integer >= 1 or null.' });
      }
      if (typeof bf.verified !== 'boolean') {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.binaryFingerprint.verified', message: 'Must be boolean.' });
      }
    } else {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.binaryFingerprint', message: 'binaryFingerprint must be an object.' });
    }

    if (isPlainObject(candidate.engine.runtimeSettings)) {
      const rs = candidate.engine.runtimeSettings;
      checkExactKeys(
        rs,
        ['threadsActual', 'hashMbActual', 'multiPvActual', 'uciShowWdlEnabled', 'syzygyEnabled', 'searchLimitType', 'searchLimitValue'],
        ['settingsFingerprintSha256'],
        '$.engine.runtimeSettings',
        violations,
      );
      for (const field of ['threadsActual', 'hashMbActual', 'multiPvActual', 'searchLimitValue'] as const) {
        if (rs[field] !== null && (!isFiniteInt(rs[field]) || (rs[field] as number) < 1)) {
          violations.push({ ruleId: 'SCHEMA_VALUE', path: `$.engine.runtimeSettings.${field}`, message: 'Must be integer >= 1 or null.' });
        }
      }
      if (rs.searchLimitType !== null && (typeof rs.searchLimitType !== 'string' || !SEARCH_LIMIT_TYPES.has(rs.searchLimitType))) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.engine.runtimeSettings.searchLimitType', message: 'Invalid searchLimitType.' });
      }
      if ('settingsFingerprintSha256' in rs && rs.settingsFingerprintSha256 !== null && (typeof rs.settingsFingerprintSha256 !== 'string' || !SHA256_RE.test(rs.settingsFingerprintSha256))) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.engine.runtimeSettings.settingsFingerprintSha256', message: 'Must be 64-char hex SHA-256 or null.' });
      }
    } else {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.engine.runtimeSettings', message: 'runtimeSettings must be an object.' });
    }
  }

  // Validate input
  let inputValidated: boolean | null = null;
  let inputExpectedPlyCount: number | null = null;
  if (!isPlainObject(candidate.input)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.input', message: 'input must be an object.' });
  } else {
    checkExactKeys(candidate.input, ['validated', 'pgnSha256', 'initialFen', 'expectedPlyCount'], [], '$.input', violations);
    if (typeof candidate.input.validated !== 'boolean') {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.input.validated', message: 'validated must be boolean.' });
    } else {
      inputValidated = candidate.input.validated;
    }
    if (candidate.input.pgnSha256 !== null && (typeof candidate.input.pgnSha256 !== 'string' || !SHA256_RE.test(candidate.input.pgnSha256))) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.input.pgnSha256', message: 'Invalid pgnSha256.' });
    }
    if (candidate.input.initialFen !== null && (typeof candidate.input.initialFen !== 'string' || candidate.input.initialFen.length < 1)) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.input.initialFen', message: 'Invalid initialFen.' });
    }
    if (candidate.input.expectedPlyCount !== null && (!isFiniteInt(candidate.input.expectedPlyCount) || candidate.input.expectedPlyCount < 0)) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.input.expectedPlyCount', message: 'expectedPlyCount must be integer >= 0 or null.' });
    } else {
      inputExpectedPlyCount = candidate.input.expectedPlyCount as number | null;
    }
  }

  // Validate completeness
  let analyzedPlyCount: number | null = null;
  let compExpectedPlyCount: number | null = null;
  let failedPlies: number[] = [];
  if (!isPlainObject(candidate.completeness)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.completeness', message: 'completeness must be an object.' });
  } else {
    checkExactKeys(candidate.completeness, ['analyzedPlyCount', 'expectedPlyCount', 'failedPlies'], [], '$.completeness', violations);
    if (!isFiniteInt(candidate.completeness.analyzedPlyCount) || candidate.completeness.analyzedPlyCount < 0) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.completeness.analyzedPlyCount', message: 'Must be integer >= 0.' });
    } else {
      analyzedPlyCount = candidate.completeness.analyzedPlyCount;
    }
    if (candidate.completeness.expectedPlyCount !== null && (!isFiniteInt(candidate.completeness.expectedPlyCount) || candidate.completeness.expectedPlyCount < 0)) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.completeness.expectedPlyCount', message: 'Must be integer >= 0 or null.' });
    } else {
      compExpectedPlyCount = candidate.completeness.expectedPlyCount as number | null;
    }
    if (!Array.isArray(candidate.completeness.failedPlies)) {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.completeness.failedPlies', message: 'failedPlies must be an array.' });
    } else {
      const seenFailed = new Set<number>();
      for (let i = 0; i < candidate.completeness.failedPlies.length; i += 1) {
        const p = candidate.completeness.failedPlies[i];
        if (!isFiniteInt(p) || p < 1) {
          violations.push({ ruleId: 'SCHEMA_VALUE', path: `$.completeness.failedPlies[${i}]`, message: 'Each failed ply must be integer >= 1.' });
        } else if (seenFailed.has(p)) {
          violations.push({ ruleId: 'DUPLICATE_FAILED_PLY', path: `$.completeness.failedPlies[${i}]`, message: `Duplicate failed ply ${p}.` });
        } else {
          seenFailed.add(p);
          failedPlies.push(p);
        }
      }
    }
  }

  // Validate errors
  let errorCount = 0;
  if (!Array.isArray(candidate.errors)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.errors', message: 'errors must be an array.' });
  } else {
    errorCount = candidate.errors.length;
    candidate.errors.forEach((err, i) => {
      const ep = `$.errors[${i}]`;
      if (!isPlainObject(err)) {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: ep, message: 'Each error must be an object.' });
        return;
      }
      checkExactKeys(err, ['code', 'message', 'ply'], [], ep, violations);
      if (typeof err.code !== 'string' || err.code.length < 1) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: `${ep}.code`, message: 'code must be non-empty string.' });
      }
      if (typeof err.message !== 'string' || err.message.length < 1) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: `${ep}.message`, message: 'message must be non-empty string.' });
      }
      if (err.ply !== null && (!isFiniteInt(err.ply) || err.ply < 1)) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: `${ep}.ply`, message: 'ply must be null or integer >= 1.' });
      }
    });
  }

  // Validate moves & Rules 3-11, 15
  const seenPlies = new Set<number>();
  const failedPlySet = new Set<number>(failedPlies);
  let moveAnalyzedCount = 0;
  let movesLength = 0;
  if (!Array.isArray(candidate.moves)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.moves', message: 'moves must be an array.' });
  } else {
    movesLength = candidate.moves.length;
    candidate.moves.forEach((mv, idx) => {
      const mp = `$.moves[${idx}]`;
      if (!isPlainObject(mv)) {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: mp, message: 'Each move must be an object.' });
        return;
      }
      checkExactKeys(
        mv,
        [
          'ply',
          'sideToMove',
          'uci',
          'san',
          'fenBefore',
          'fenAfter',
          'evalBefore',
          'evalAfter',
          'lossTransitionKind',
          'rawMoverExpectedScoreDeltaPct',
          'expectedScoreLossPct',
          'cpLoss',
          'classification',
          'isPromotion',
        ],
        [],
        mp,
        violations,
      );

      // Rule 11: Unique ply
      if (!isFiniteInt(mv.ply) || mv.ply < 1) {
        violations.push({ ruleId: 'INVALID_PLY', path: `${mp}.ply`, message: 'ply must be integer >= 1.' });
      } else if (seenPlies.has(mv.ply)) {
        violations.push({ ruleId: 'DUPLICATE_PLY', path: `${mp}.ply`, message: `Duplicate ply ${mv.ply}.` });
      } else {
        seenPlies.add(mv.ply);
      }

      if (mv.sideToMove !== 'w' && mv.sideToMove !== 'b') {
        violations.push({ ruleId: 'INVALID_SIDE', path: `${mp}.sideToMove`, message: `Expected 'w' or 'b'.` });
      }
      if (typeof mv.uci !== 'string' || !UCI_MOVE_RE.test(mv.uci)) {
        violations.push({ ruleId: 'INVALID_UCI', path: `${mp}.uci`, message: `Invalid UCI move: ${String(mv.uci)}.` });
      }
      if (typeof mv.san !== 'string' || mv.san.length < 1) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: `${mp}.san`, message: 'san must be non-empty string.' });
      }
      if (typeof mv.fenBefore !== 'string' || mv.fenBefore.length < 1) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: `${mp}.fenBefore`, message: 'fenBefore must be non-empty string.' });
      }
      if (typeof mv.fenAfter !== 'string' || mv.fenAfter.length < 1) {
        violations.push({ ruleId: 'SCHEMA_VALUE', path: `${mp}.fenAfter`, message: 'fenAfter must be non-empty string.' });
      }
      if (typeof mv.isPromotion !== 'boolean') {
        violations.push({ ruleId: 'SCHEMA_TYPE', path: `${mp}.isPromotion`, message: 'isPromotion must be boolean.' });
      }
      if (!options?.allowNonNullClassification && mv.classification !== null) {
        violations.push({
          ruleId: 'CLASSIFICATION_NOT_APPROVED',
          path: `${mp}.classification`,
          message: 'classification must remain null while V9 calibration is pending.',
        });
      }

      const evalBefore = mv.evalBefore === null ? null : validateEvaluation(mv.evalBefore, `${mp}.evalBefore`, violations);
      const evalAfter = mv.evalAfter === null ? null : validateEvaluation(mv.evalAfter, `${mp}.evalAfter`, violations);

      // Rule 15: Failed ply must not carry fabricated complete evaluations/losses.
      if (typeof mv.ply === 'number' && failedPlySet.has(mv.ply)) {
        if (evalBefore !== null && evalAfter !== null) {
          violations.push({
            ruleId: 'FABRICATED_FAILED_PLY',
            path: mp,
            message: `Ply ${mv.ply} is listed in failedPlies but carries both evalBefore and evalAfter.`,
          });
        }
      } else if (evalBefore !== null && evalAfter !== null) {
        moveAnalyzedCount += 1;
      }

      const tKind = mv.lossTransitionKind;
      if (typeof tKind !== 'string' || !TRANSITION_KINDS.has(tKind)) {
        violations.push({ ruleId: 'INVALID_TRANSITION', path: `${mp}.lossTransitionKind`, message: `Invalid transition kind: ${String(tKind)}.` });
      }

      // Cross-check transition kind, cpLoss (Rules 8 & 9), and mover-perspective loss (Rule 7)
      if ((mv.sideToMove === 'w' || mv.sideToMove === 'b') && typeof tKind === 'string' && TRANSITION_KINDS.has(tKind)) {
        if (evalBefore && evalAfter) {
          try {
            const expectedKind = classifyLossTransition(evalBefore.score, evalAfter.score, mv.sideToMove);
            if (tKind !== expectedKind) {
              violations.push({
                ruleId: 'TRANSITION_KIND_MISMATCH',
                path: `${mp}.lossTransitionKind`,
                message: `Expected '${expectedKind}', received '${tKind}'.`,
              });
            }
          } catch {
            // Underlying score violation already recorded.
          }
        } else if (tKind !== 'unavailable') {
          violations.push({
            ruleId: 'TRANSITION_KIND_MISMATCH',
            path: `${mp}.lossTransitionKind`,
            message: `Expected 'unavailable' when evalBefore or evalAfter is null, received '${tKind}'.`,
          });
        }

        // Rules 8 & 9: cpLoss strictly for cp_to_cp, non-negative integer
        if (tKind === 'cp_to_cp') {
          if (!isFiniteInt(mv.cpLoss) || mv.cpLoss < 0) {
            violations.push({
              ruleId: 'INVALID_CP_LOSS',
              path: `${mp}.cpLoss`,
              message: `cp_to_cp requires non-negative integer cpLoss, received ${String(mv.cpLoss)}.`,
            });
          } else if (evalBefore && evalAfter && evalBefore.score.kind === 'cp' && evalAfter.score.kind === 'cp') {
            try {
              const expectedCpLoss = computeCpLoss(evalBefore.score, evalAfter.score, mv.sideToMove);
              if (expectedCpLoss !== mv.cpLoss) {
                violations.push({
                  ruleId: 'CP_LOSS_PERSPECTIVE_MISMATCH',
                  path: `${mp}.cpLoss`,
                  message: `Expected cpLoss=${String(expectedCpLoss)} for mover='${mv.sideToMove}', received ${mv.cpLoss}.`,
                });
              }
            } catch {
              // Underlying score violation already captured.
            }
          }
        } else if (mv.cpLoss !== null) {
          violations.push({
            ruleId: 'FORBIDDEN_CP_LOSS',
            path: `${mp}.cpLoss`,
            message: `cpLoss must be null for transition '${tKind}', received ${String(mv.cpLoss)}.`,
          });
        }

        // Rule 7: Mover perspective on expected score loss & raw delta
        const beforeWhite = evalBefore?.expectedScorePctWhite ?? null;
        const afterWhite = evalAfter?.expectedScorePctWhite ?? null;
        if (beforeWhite === null || afterWhite === null) {
          if (mv.rawMoverExpectedScoreDeltaPct !== null) {
            violations.push({
              ruleId: 'EXPECTED_DELTA_SHOULD_BE_NULL',
              path: `${mp}.rawMoverExpectedScoreDeltaPct`,
              message: 'Must be null when either expectedScorePctWhite is null.',
            });
          }
          if (mv.expectedScoreLossPct !== null) {
            violations.push({
              ruleId: 'EXPECTED_LOSS_SHOULD_BE_NULL',
              path: `${mp}.expectedScoreLossPct`,
              message: 'Must be null when either expectedScorePctWhite is null.',
            });
          }
        } else if (isFiniteNum(beforeWhite) && isFiniteNum(afterWhite) && beforeWhite >= 0 && beforeWhite <= 100 && afterWhite >= 0 && afterWhite <= 100) {
          const bMover = toMoverExpectedScorePct(beforeWhite, mv.sideToMove)!;
          const aMover = toMoverExpectedScorePct(afterWhite, mv.sideToMove)!;
          const expRaw = cleanPercentage(aMover - bMover);
          const expLoss = Math.max(0, cleanPercentage(bMover - aMover));

          if (!isFiniteNum(mv.rawMoverExpectedScoreDeltaPct) || Math.abs(mv.rawMoverExpectedScoreDeltaPct - expRaw) > FLOAT_TOL) {
            violations.push({
              ruleId: 'RAW_DELTA_PERSPECTIVE_MISMATCH',
              path: `${mp}.rawMoverExpectedScoreDeltaPct`,
              message: `Expected rawMoverExpectedScoreDeltaPct=${expRaw} for mover='${mv.sideToMove}', received ${String(mv.rawMoverExpectedScoreDeltaPct)}.`,
            });
          }
          if (!isFiniteNum(mv.expectedScoreLossPct) || mv.expectedScoreLossPct < 0 || mv.expectedScoreLossPct > 100 || Math.abs(mv.expectedScoreLossPct - expLoss) > FLOAT_TOL) {
            violations.push({
              ruleId: 'EXPECTED_LOSS_PERSPECTIVE_MISMATCH',
              path: `${mp}.expectedScoreLossPct`,
              message: `Expected expectedScoreLossPct=${expLoss} for mover='${mv.sideToMove}', received ${String(mv.expectedScoreLossPct)}.`,
            });
          }
        }
      }
    });
  }

  // Validate summary
  let summaryComplete: boolean | null = null;
  if (!isPlainObject(candidate.summary)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.summary', message: 'summary must be an object.' });
  } else {
    const s = candidate.summary;
    checkExactKeys(s, ['analysisComplete', 'accuracyStatus', 'whiteAccuracyPct', 'blackAccuracyPct', 'moveCountByStatus'], [], '$.summary', violations);
    if (typeof s.analysisComplete !== 'boolean') {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.summary.analysisComplete', message: 'analysisComplete must be boolean.' });
    } else {
      summaryComplete = s.analysisComplete;
    }

    if (s.accuracyStatus === 'PENDING_SPEC_AND_VALIDATION') {
      if (s.whiteAccuracyPct !== null || s.blackAccuracyPct !== null) {
        violations.push({
          ruleId: 'ACCURACY_NOT_APPROVED',
          path: '$.summary',
          message: 'whiteAccuracyPct and blackAccuracyPct must be null while accuracyStatus is PENDING_SPEC_AND_VALIDATION.',
        });
      }
    } else if (s.accuracyStatus === 'APPROVED') {
      if (!options?.allowApprovedAccuracy) {
        violations.push({
          ruleId: 'ACCURACY_PREMATURE_APPROVAL',
          path: '$.summary.accuracyStatus',
          message: 'APPROVED accuracy is not permitted before Phase 4 calibration approval.',
        });
      }
    } else {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.summary.accuracyStatus', message: `Invalid accuracyStatus: ${String(s.accuracyStatus)}.` });
    }

    if (!isPlainObject(s.moveCountByStatus)) {
      violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.summary.moveCountByStatus', message: 'moveCountByStatus must be an object.' });
    } else {
      checkExactKeys(s.moveCountByStatus, ['analyzed', 'failed'], [], '$.summary.moveCountByStatus', violations);
      if (analyzedPlyCount !== null && s.moveCountByStatus.analyzed !== analyzedPlyCount) {
        violations.push({
          ruleId: 'MOVE_COUNT_MISMATCH',
          path: '$.summary.moveCountByStatus.analyzed',
          message: `summary.moveCountByStatus.analyzed (${String(s.moveCountByStatus.analyzed)}) != completeness.analyzedPlyCount (${analyzedPlyCount}).`,
        });
      }
      if (!isFiniteInt(s.moveCountByStatus.failed) || s.moveCountByStatus.failed < failedPlies.length) {
        violations.push({
          ruleId: 'MOVE_COUNT_MISMATCH',
          path: '$.summary.moveCountByStatus.failed',
          message: `summary.moveCountByStatus.failed (${String(s.moveCountByStatus.failed)}) must be integer >= failedPlies.length (${failedPlies.length}).`,
        });
      }
    }
  }

  // Validate provenance
  if (!isPlainObject(candidate.provenance)) {
    violations.push({ ruleId: 'SCHEMA_TYPE', path: '$.provenance', message: 'provenance must be an object.' });
  } else {
    const p = candidate.provenance;
    checkExactKeys(p, ['paramsVersion', 'paramsSha256', 'analyzedAtUtc', 'source'], [], '$.provenance', violations);
    if (p.paramsVersion !== '9.0.0') {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.provenance.paramsVersion', message: `Expected '9.0.0', got ${String(p.paramsVersion)}.` });
    }
    if (p.paramsSha256 !== null && (typeof p.paramsSha256 !== 'string' || !SHA256_RE.test(p.paramsSha256))) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.provenance.paramsSha256', message: 'Must be 64-char hex SHA-256 or null.' });
    } else if (options?.expectedParamsSha256 && p.paramsSha256 !== options.expectedParamsSha256) {
      violations.push({
        ruleId: 'PARAMS_SHA256_MISMATCH',
        path: '$.provenance.paramsSha256',
        message: `Expected paramsSha256=${options.expectedParamsSha256}, received ${String(p.paramsSha256)}.`,
      });
    }
    if (typeof p.analyzedAtUtc !== 'string' || !UTC_ISO_RE.test(p.analyzedAtUtc)) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.provenance.analyzedAtUtc', message: `Invalid UTC ISO timestamp: ${String(p.analyzedAtUtc)}.` });
    }
    if (typeof p.source !== 'string' || p.source.length < 1) {
      violations.push({ ruleId: 'SCHEMA_VALUE', path: '$.provenance.source', message: 'source must be non-empty string.' });
    }
  }

  // Rules 12, 13, 14: Cross-field status / completeness / error consistency
  if (inputExpectedPlyCount !== compExpectedPlyCount) {
    violations.push({
      ruleId: 'EXPECTED_PLY_COUNT_MISMATCH',
      path: '$.completeness.expectedPlyCount',
      message: `input.expectedPlyCount (${String(inputExpectedPlyCount)}) != completeness.expectedPlyCount (${String(compExpectedPlyCount)}).`,
    });
  }
  if (analyzedPlyCount !== null && analyzedPlyCount !== moveAnalyzedCount) {
    violations.push({
      ruleId: 'ANALYZED_PLY_COUNT_MISMATCH',
      path: '$.completeness.analyzedPlyCount',
      message: `completeness.analyzedPlyCount (${analyzedPlyCount}) != actual analyzed moves (${moveAnalyzedCount}).`,
    });
  }

  if (status === 'complete') {
    if (inputValidated !== true) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.input.validated', message: 'complete requires input.validated === true.' });
    }
    if (failedPlies.length > 0) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.completeness.failedPlies', message: 'complete forbids failedPlies.' });
    }
    if (errorCount > 0) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.errors', message: 'complete forbids errors.' });
    }
    if (summaryComplete !== true) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.summary.analysisComplete', message: 'complete requires analysisComplete === true.' });
    }
    if (inputExpectedPlyCount === null) {
      violations.push({ ruleId: 'INCOMPLETE_REPORT', path: '$.input.expectedPlyCount', message: 'complete requires non-null expectedPlyCount.' });
    } else if (analyzedPlyCount !== inputExpectedPlyCount || movesLength !== inputExpectedPlyCount) {
      violations.push({
        ruleId: 'INCOMPLETE_REPORT',
        path: '$.completeness.analyzedPlyCount',
        message: `complete requires moves (${movesLength}) === analyzedPlyCount (${String(analyzedPlyCount)}) === expectedPlyCount (${inputExpectedPlyCount}).`,
      });
    }
  } else if (status === 'partial_failed') {
    if (inputValidated !== true) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.input.validated', message: 'partial_failed requires input.validated === true.' });
    }
    if (errorCount < 1) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.errors', message: 'partial_failed requires at least 1 error.' });
    }
    if (summaryComplete !== false) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.summary.analysisComplete', message: 'partial_failed requires analysisComplete === false.' });
    }
    if (isPlainObject(candidate.summary) && (candidate.summary.whiteAccuracyPct !== null || candidate.summary.blackAccuracyPct !== null)) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.summary', message: 'partial_failed requires null accuracy percentages.' });
    }
  } else if (status === 'invalid_input') {
    if (inputValidated !== false) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.input.validated', message: 'invalid_input requires input.validated === false.' });
    }
    if (movesLength > 0) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.moves', message: 'invalid_input requires empty moves array.' });
    }
    if (analyzedPlyCount !== 0) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.completeness.analyzedPlyCount', message: 'invalid_input requires analyzedPlyCount === 0.' });
    }
    if (errorCount < 1) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.errors', message: 'invalid_input requires at least 1 error.' });
    }
    if (summaryComplete !== false) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.summary.analysisComplete', message: 'invalid_input requires analysisComplete === false.' });
    }
    if (isPlainObject(candidate.summary) && (candidate.summary.whiteAccuracyPct !== null || candidate.summary.blackAccuracyPct !== null)) {
      violations.push({ ruleId: 'STATUS_CONTRADICTION', path: '$.summary', message: 'invalid_input requires null accuracy percentages.' });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    report: violations.length === 0 ? (candidate as unknown as AnalysisReportV9) : null,
  };
}
