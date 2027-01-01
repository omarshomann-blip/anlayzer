/**
 * Compact Markdown (.md) exporter and zero-dependency STORE-mode ZIP builder
 * for Benchmark Suite reports. Pure, offline, UTF-8 clean, and mobile-Brave safe.
 */

import type { BenchmarkGameEntry, BenchmarkSuiteResult } from './benchmarkGames';
import {
  computeScaledRuntimeBudgetSec,
  type BenchmarkExpandedGameSpec,
  type BenchmarkSuiteMode,
} from './benchmarkExpandedGames';
import {
  formatIndexedGameId,
  stripLeadingNumericPrefix,
  type MammothIngestionStats,
} from './benchmarkPgnImporter';

export const MAX_ZIP_FILES = 10;
export const MAX_GAME_SHARDS = MAX_ZIP_FILES - 2; // 8 shards (02..09) + 00_index.md + 01_anomalies_and_microfens.md
export const MIN_GAMES_PER_SHARD = 12;

export interface ZipInputFile {
  name: string;
  content: string | Uint8Array;
}

export interface BenchmarkMarkdownFile {
  name: string;
  content: string;
  bytes: number;
}

export interface BenchmarkMarkdownBundle {
  indexFilename: string;
  indexContent: string;
  anomaliesFilename: string;
  anomaliesContent: string;
  missingPgnsFilename: string | null;
  missingPgnsContent: string | null;
  shardFiles: BenchmarkMarkdownFile[];
  files: BenchmarkMarkdownFile[];
  totalBytes: number;
}

export interface BenchmarkExportOptions {
  suiteMode?: BenchmarkSuiteMode;
  catalogGames?: BenchmarkExpandedGameSpec[];
  ingestionStats?: Partial<MammothIngestionStats> | null;
  core8Diffs?: string[];
  extraMicroFens?: Array<{ id: string; titleAr?: string; fen: string; plies?: number; result?: string; passed?: boolean; detailAr?: string }>;
}

function sanitizeSecrets(text: string): string {
  return text
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]');
}

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function cleanInline(val: unknown): string {
  if (val === null || val === undefined) return '-';
  const s = String(val).replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  return s || '-';
}

function fmtPct(val: unknown): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '-';
  return `${val.toFixed(1)}%`;
}

function fmtMs(val: unknown): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '-';
  return String(Math.round(val));
}

export function sanitizeGameFileSlug(gameId: string): string {
  return stripLeadingNumericPrefix(gameId);
}

export function buildGameReportFilename(indexZeroBased: number, gameId: string): string {
  return `${formatIndexedGameId(indexZeroBased + 1, gameId)}.md`;
}

function extractFlaggedAuditCheckIds(game: BenchmarkGameEntry): string[] {
  const fr = game.fullReport as Record<string, unknown> | null | undefined;
  const auditObj = (fr?.audit ?? null) as { checks?: RawAuditCheck[] } | null;
  const checks = Array.isArray(auditObj?.checks) ? auditObj.checks : [];
  const ids: string[] = [];
  for (const c of checks) {
    if (!c) continue;
    const st = String(c.status ?? '').toLowerCase();
    if (st === 'fail' || st === 'warn' || c.passed === false) {
      const cid = cleanInline(c.id ?? c.titleAr ?? 'check');
      if (cid && cid !== '-') ids.push(cid);
    }
  }
  return Array.from(new Set(ids));
}

function computeAuditCounts(game: BenchmarkGameEntry): {
  passed: number | null;
  total: number | null;
  warnCount: number;
  failCount: number;
  trustStatus: string;
  flaggedCheckIds: string[];
} {
  const aud = game.auditSummary;
  const flaggedCheckIds = extractFlaggedAuditCheckIds(game);
  if (!aud) {
    return { passed: null, total: null, warnCount: 0, failCount: 0, trustStatus: '-', flaggedCheckIds };
  }
  const passCount = typeof aud.passCount === 'number' && Number.isFinite(aud.passCount) ? aud.passCount : null;
  const warnCount = typeof aud.warnCount === 'number' && Number.isFinite(aud.warnCount) ? aud.warnCount : 0;
  const failCount = typeof aud.failCount === 'number' && Number.isFinite(aud.failCount) ? aud.failCount : 0;
  const total = passCount !== null ? passCount + warnCount + failCount : null;
  return {
    passed: passCount,
    total,
    warnCount,
    failCount,
    trustStatus: cleanInline(aud.verdict),
    flaggedCheckIds,
  };
}

function formatExpectationFlagsCompact(game: BenchmarkGameEntry): string {
  const ef = game.expectationFlags;
  if (!ef || !Array.isArray(ef.flags) || ef.flags.length === 0) return '-';
  const failed = ef.flags.filter((f) => !f.passed).map((f) => cleanInline(f.code));
  if (ef.allPassed && failed.length === 0) return 'PASS';
  return failed.length > 0 ? `FAIL:${failed.join(',')}` : 'FAIL';
}

function computeOverallStatus(result: BenchmarkSuiteResult): 'PASS' | 'FAIL' {
  if (result.crossGameAssertions && result.crossGameAssertions.allPassed === false) {
    return 'FAIL';
  }
  for (const g of result.games ?? []) {
    if (g.expectationFlags && g.expectationFlags.allPassed === false) return 'FAIL';
    if (g.auditSummary && (g.auditSummary.failCount ?? 0) > 0) return 'FAIL';
  }
  return 'PASS';
}

function extractFailedSuiteChecks(result: BenchmarkSuiteResult): string[] {
  const failed: string[] = [];
  const ca = result.crossGameAssertions as unknown as Record<string, unknown> | undefined;
  if (ca && ca.allPassed === false) {
    const checkKeys = Object.keys(ca).filter(
      (k) => k !== 'allPassed' && k !== 'details' && k !== 'determinismSmoke' && typeof ca[k] === 'boolean',
    );
    const detailsMap =
      ca.details && typeof ca.details === 'object' ? (ca.details as Record<string, unknown>) : {};
    for (const k of checkKeys) {
      if (ca[k] === false) {
        const dArr = detailsMap[k];
        const detailSuffix =
          Array.isArray(dArr) && dArr.length > 0 ? ` (${cleanInline(String(dArr[0]))})` : '';
        failed.push(`${cleanInline(k)} | expected=true | actual=false${detailSuffix}`);
      }
    }
    if (failed.length === 0) {
      failed.push('allPassed | expected=true | actual=false');
    }
  }
  for (const g of result.games ?? []) {
    if (g.expectationFlags && g.expectationFlags.allPassed === false) {
      const badFlags = (g.expectationFlags.flags ?? [])
        .filter((f) => !f.passed)
        .map((f) => cleanInline(f.code));
      failed.push(
        `expectation:${cleanInline(g.id)} | expected=PASS | actual=${badFlags.length > 0 ? badFlags.join(',') : 'FAIL'}`,
      );
    }
    if (g.auditSummary && (g.auditSummary.failCount ?? 0) > 0) {
      failed.push(
        `audit:${cleanInline(g.id)} | expected=failCount=0 | actual=failCount=${g.auditSummary.failCount}`,
      );
    }
  }
  return failed;
}

export function computeTimingReconciliation(result: BenchmarkSuiteResult): {
  gamesSumMs: number;
  microFensMs: number;
  overheadMs: number;
  totalMs: number;
  reconcileOk: boolean;
  driftMs: number;
} {
  const gamesSumMs =
    typeof result.gamesSumMs === 'number' && Number.isFinite(result.gamesSumMs)
      ? Math.round(result.gamesSumMs)
      : Math.round((result.games ?? []).reduce((acc, g) => acc + (typeof g.durationMs === 'number' && Number.isFinite(g.durationMs) ? g.durationMs : 0), 0));
  const microFensMs =
    typeof result.microFensMs === 'number' && Number.isFinite(result.microFensMs)
      ? Math.round(result.microFensMs)
      : 0;
  const totalMs =
    typeof result.totalDurationMs === 'number' && Number.isFinite(result.totalDurationMs)
      ? Math.round(result.totalDurationMs)
      : gamesSumMs + microFensMs;
  const overheadMs =
    typeof result.overheadMs === 'number' && Number.isFinite(result.overheadMs)
      ? Math.round(result.overheadMs)
      : Math.max(0, totalMs - gamesSumMs - microFensMs);
  const driftMs = Math.abs(gamesSumMs + microFensMs + overheadMs - totalMs);
  return {
    gamesSumMs,
    microFensMs,
    overheadMs,
    totalMs,
    reconcileOk: driftMs <= 50,
    driftMs,
  };
}

export function buildBenchmarkIndexMarkdown(
  result: BenchmarkSuiteResult,
  options: BenchmarkExportOptions = {},
): string {
  const games = result.games ?? [];
  const timing = computeTimingReconciliation(result);
  const overall = computeOverallStatus(result);
  const catalog = options.catalogGames ?? [];
  const pendingCount =
    typeof result.pendingCount === 'number' && Number.isFinite(result.pendingCount)
      ? result.pendingCount
      : catalog.filter((c) => c.status === 'pending_pgn_import').length;
  const readyCount = games.length;
  const suiteMode = options.suiteMode ?? result.suiteMode ?? 'core8';
  const engine = cleanInline(result.engineName ?? 'Stockfish');
  const execMode = cleanInline(result.executionMode ?? 'sequential');
  const threads = result.threads ?? '-';
  const hashMB = result.hashMB ?? '-';
  const nodeBudget = cleanInline(result.targetNodeBudget ?? '120k/320k');

  const lines: string[] = [
    `Benchmark Suite | ${games.length} | ${timing.totalMs} | ${overall}`,
    `SuiteVersion: ${cleanInline(result.schemaVersion)}/rev${result.scriptRev ?? '-'} | Mode: ${suiteMode} | Engine: ${engine} | ExecutionMode: ${execMode} | Threads: ${threads} | Hash: ${hashMB}MB | TargetNodeBudget: ${nodeBudget}`,
    `Timing: GamesSumMs:${timing.gamesSumMs} | MicroFensMs:${timing.microFensMs} | OverheadMs:${timing.overheadMs} | TotalMs:${timing.totalMs} | TimingReconcileOK:${timing.reconcileOk ? 'true' : `false(drift=${timing.driftMs}ms)`}`,
    `Counts: ReadyGames:${readyCount} | PendingPGNs:${pendingCount} | MicroFens:${(result.microFens ?? []).length + (options.extraMicroFens?.length ?? 0)}`,
  ];

  const ing = (options.ingestionStats ?? result.ingestionStats) as Partial<MammothIngestionStats> | null | undefined;
  if (ing) {
    lines.push(
      `IngestionStats: TotalBlocks:${ing.totalBlocks ?? 0} | StandardGames:${ing.standardGames ?? 0} | FenChapters:${ing.fenChapters ?? 0} | DuplicatesMerged:${ing.duplicatesMerged ?? 0} | Rejected:${ing.rejectedCount ?? 0}`,
    );
  }

  // Per-tier summary
  const tierCounts = new Map<string, number>();
  for (const g of games) {
    const t = cleanInline(g.tier ?? (g as { suiteGroup?: string }).suiteGroup ?? 'core8');
    tierCounts.set(t, (tierCounts.get(t) ?? 0) + 1);
  }
  if (tierCounts.size > 0) {
    const tierParts = Array.from(tierCounts.entries()).map(([k, v]) => `${k}:${v}`);
    lines.push(`Tiers: ${tierParts.join(' | ')}`);
  }

  if (overall === 'FAIL') {
    const failedChecks = extractFailedSuiteChecks(result);
    lines.push(`FailedSuiteChecks: ${failedChecks.join('; ')}`);
  }

  for (let i = 0; i < games.length; i++) {
    const g = games[i];
    const nn = String(i + 1).padStart(2, '0');
    const cleanId = stripLeadingNumericPrefix(g.id);
    const res = cleanInline(g.pgnResult ?? g.expectedResult);
    const moves = Number.isFinite(g.pliesCount) ? String(g.pliesCount) : '-';
    const dur = fmtMs(g.durationMs);
    const wCaps = fmtPct(g.whiteSummary?.calibratedAccuracy ?? g.whiteSummary?.accuracy);
    const bCaps = fmtPct(g.blackSummary?.calibratedAccuracy ?? g.blackSummary?.accuracy);
    const aud = computeAuditCounts(g);
    let audRatio = aud.passed !== null && aud.total !== null ? `${aud.passed}/${aud.total}` : '-/-';
    if (
      aud.passed !== null &&
      aud.total !== null &&
      aud.passed < aud.total &&
      aud.flaggedCheckIds.length > 0
    ) {
      audRatio = `${audRatio}(${aud.flaggedCheckIds.join(',')})`;
    }
    const flags = formatExpectationFlagsCompact(g);

    lines.push(
      `${nn} | ${cleanId} | ${res} | ${moves} | ${dur} | W:${wCaps} / B:${bCaps} | ${audRatio} | ${aud.trustStatus} | ${flags}`,
    );
  }

  return `${sanitizeSecrets(lines.join('\n'))}\n`;
}

interface NormalizedKeyMoveRow {
  ply: number;
  moveNumber?: number;
  color?: string;
  san?: string;
  uci?: string;
  classification?: string;
  classificationRuleCode?: string | null;
  bestMoveSan?: string | null;
  winLoss?: number | null;
  rawWinLoss?: number | null;
  cpLoss?: number | null;
  rawCpLoss?: number | null;
  isBook?: boolean;
  pvGapWin?: number | null;
  pvGapCp?: number | null;
  mateEvent?: string | null;
  mateBeforeWhite?: number | null;
  mateAfterWhite?: number | null;
  mateDetailTag?: string | null;
  piece?: string | null;
  runnerUpSan?: string | null;
  forced?: boolean;
  tacticTags?: string[];
  evalBeforeWhiteCp?: number | null;
  evalAfterWhiteCp?: number | null;
  evalDiffCp?: number | null;
  cpWinMismatch?: boolean;
  prevCap?: boolean;
  prevTo?: string | null;
  isRecapture?: boolean;
  wp1?: number | null;
  wp2?: number | null;
  nodesUsed?: number | null;
  probeTags?: string[];
}

const CRITICAL_KEY_MOVE_CLASSES = new Set([
  'brilliant',
  'great',
  'blunder',
  'miss',
  'mistake',
]);

function isCriticalKeyMove(mv: NormalizedKeyMoveRow): boolean {
  const cls = String(mv.classification ?? '');
  if (CRITICAL_KEY_MOVE_CLASSES.has(cls)) return true;
  if (mv.mateEvent) return true;
  if (typeof mv.san === 'string' && mv.san.includes('#')) return true;
  return false;
}

function resolveEffectiveCpDiff(mv: NormalizedKeyMoveRow): number | null {
  if (typeof mv.evalDiffCp === 'number' && Number.isFinite(mv.evalDiffCp)) {
    return mv.evalDiffCp;
  }
  if (mv.isBook || mv.classification === 'book') {
    if (typeof mv.rawCpLoss === 'number' && Number.isFinite(mv.rawCpLoss)) {
      return mv.rawCpLoss;
    }
    if (
      typeof mv.evalBeforeWhiteCp === 'number' &&
      Number.isFinite(mv.evalBeforeWhiteCp) &&
      typeof mv.evalAfterWhiteCp === 'number' &&
      Number.isFinite(mv.evalAfterWhiteCp)
    ) {
      const sign = mv.color === 'b' ? -1 : 1;
      const delta = (mv.evalBeforeWhiteCp - mv.evalAfterWhiteCp) * sign;
      return Math.max(0, delta);
    }
  }
  if (typeof mv.cpLoss === 'number' && Number.isFinite(mv.cpLoss)) {
    return mv.cpLoss;
  }
  if (typeof mv.rawCpLoss === 'number' && Number.isFinite(mv.rawCpLoss)) {
    return mv.rawCpLoss;
  }
  return null;
}

function resolveEffectiveWinLoss(mv: NormalizedKeyMoveRow): number | null {
  if ((mv.isBook || mv.classification === 'book') && typeof mv.rawWinLoss === 'number' && Number.isFinite(mv.rawWinLoss)) {
    return mv.rawWinLoss;
  }
  if (typeof mv.winLoss === 'number' && Number.isFinite(mv.winLoss)) {
    return mv.winLoss;
  }
  if (typeof mv.rawWinLoss === 'number' && Number.isFinite(mv.rawWinLoss)) {
    return mv.rawWinLoss;
  }
  return null;
}

function formatEvalDiffWithWinLoss(mv: NormalizedKeyMoveRow): string {
  const cp = resolveEffectiveCpDiff(mv);
  const wl = resolveEffectiveWinLoss(mv);
  const cpStr =
    cp !== null
      ? Math.round(cp) === 0
        ? '0cp'
        : `-${Math.abs(Math.round(cp))}cp`
      : '-';
  const wlStr =
    wl !== null
      ? Math.abs(wl) < 0.05
        ? '0.0%w'
        : `-${Math.abs(wl).toFixed(1)}%w`
      : '-';
  return `${cpStr} (${wlStr})`;
}

const PIECE_POINTS_BY_SYM: Record<string, number> = {
  P: 1,
  N: 3,
  B: 3,
  R: 5,
  Q: 9,
  K: 0,
};

function formatMateTagForMarkdown(mv: NormalizedKeyMoveRow): string | null {
  const delivered = typeof mv.san === 'string' && mv.san.includes('#');
  if (delivered) {
    return 'checkmate_terminal';
  }
  if (typeof mv.mateDetailTag === 'string' && mv.mateDetailTag.trim()) {
    const cleanedTag = cleanInline(mv.mateDetailTag);
    const slowerMatch = cleanedTag.match(/^slower_mate\(M(\d+)->M(\d+)\)$/);
    if (slowerMatch) {
      const beforeN = Number(slowerMatch[1]);
      const afterN = Number(slowerMatch[2]);
      if (afterN <= beforeN) {
        return `found_mate(M${afterN})`;
      }
    }
    return cleanedTag;
  }
  if (!mv.mateEvent) return null;
  const mb = typeof mv.mateBeforeWhite === 'number' && Number.isFinite(mv.mateBeforeWhite) ? Math.abs(Math.round(mv.mateBeforeWhite)) : null;
  const ma = typeof mv.mateAfterWhite === 'number' && Number.isFinite(mv.mateAfterWhite) ? Math.abs(Math.round(mv.mateAfterWhite)) : null;
  if (mv.mateEvent === 'allowed_mate') {
    if (
      mb &&
      ma &&
      typeof mv.mateBeforeWhite === 'number' &&
      typeof mv.mateAfterWhite === 'number' &&
      (mv.mateBeforeWhite > 0) === (mv.mateAfterWhite > 0)
    ) {
      return `allowed_mate(M${mb}->M${ma})`;
    }
    return ma ? `allowed_mate(M${ma})` : 'allowed_mate';
  }
  if (mv.mateEvent === 'found_mate') {
    return ma ? `found_mate(M${ma})` : mb ? `found_mate(M${mb})` : 'found_mate';
  }
  if (mv.mateEvent === 'slower_mate') {
    return mb && ma ? `slower_mate(M${mb}->M${ma})` : 'slower_mate';
  }
  if (mv.mateEvent === 'delayed_mate') {
    return mb && ma ? `delayed_mate(M${mb}->M${ma})` : 'delayed_mate';
  }
  if (mv.mateEvent === 'missed_mate') {
    return mb ? `missed_mate(M${mb})` : 'missed_mate';
  }
  if (mv.mateEvent === 'lost_mate_to_position') {
    return mb ? `lost_mate_to_position(M${mb})` : 'lost_mate_to_position';
  }
  return cleanInline(mv.mateEvent);
}

function formatSpecificSacrificeCode(mv: NormalizedKeyMoveRow): string {
  const sym = (mv.piece || 'P').toUpperCase();
  const pts = PIECE_POINTS_BY_SYM[sym] ?? 3;
  return `sacrifice(${sym},${pts}p)`;
}

function formatShortReason(mv: NormalizedKeyMoveRow): string {
  const parts: string[] = [];
  if (mv.forced) parts.push('forced');

  const mateTag = formatMateTagForMarkdown(mv);
  if (mateTag) parts.push(mateTag);

  const effCp = resolveEffectiveCpDiff(mv);
  if ((mv.isBook || mv.classification === 'book') && effCp !== null && Math.abs(effCp) > 50) {
    parts.push('book_sideline');
  }

  if (Array.isArray(mv.tacticTags) && mv.tacticTags.length > 0) {
    parts.push(mv.tacticTags.slice(0, 3).map(cleanInline).join(','));
  }

  const rawRule = typeof mv.classificationRuleCode === 'string' ? mv.classificationRuleCode.trim() : '';
  const altMove = mv.runnerUpSan ? cleanInline(mv.runnerUpSan) : 'alt';
  if (rawRule && rawRule !== 'best_match') {
    if (rawRule === 'sacrifice(mat)') {
      parts.push(formatSpecificSacrificeCode(mv));
    } else if (/^only_move\(\+\d+%?\)$/.test(rawRule)) {
      const m = rawRule.match(/\d+/);
      const pct = mv.pvGapWin != null && Number.isFinite(mv.pvGapWin) ? Math.round(mv.pvGapWin) : m ? Number(m[0]) : 0;
      parts.push(`only_move(+${pct}%w vs ${altMove})`);
    } else if (/^only_move\(\+\d+cp\)$/.test(rawRule)) {
      if (mv.pvGapWin != null && Number.isFinite(mv.pvGapWin)) {
        parts.push(`only_move(+${Math.round(mv.pvGapWin)}%w vs ${altMove})`);
      } else {
        parts.push(`only_move(${altMove})`);
      }
    } else if (
      mateTag &&
      /^(found_mate|slower_mate|delayed_mate|missed_mate|lost_mate_to_position|allowed_mate|checkmate_terminal)(\(|$)/.test(
        rawRule,
      )
    ) {
      // already emitted via canonical mateTag from Mate Helper
    } else {
      parts.push(cleanInline(rawRule));
    }
  } else if (rawRule === 'best_match') {
    if (mv.classification === 'great' && typeof mv.pvGapWin === 'number' && Number.isFinite(mv.pvGapWin)) {
      parts.push(`only_move(+${Math.round(mv.pvGapWin)}%w vs ${altMove})`);
    } else if (mv.classification === 'brilliant') {
      parts.push(formatSpecificSacrificeCode(mv));
    } else if (typeof mv.san === 'string' && mv.san.includes('#')) {
      if (!mateTag) parts.push('checkmate_terminal');
    } else if (mv.mateEvent === 'found_mate') {
      if (!mateTag) parts.push('found_mate');
    } else if (!mv.forced) {
      parts.push('best_engine');
    }
  }

  return parts.length > 0 ? Array.from(new Set(parts)).join(';') : '-';
}

function fromRawReportMove(m: Record<string, unknown>): NormalizedKeyMoveRow | null {
  const ply = typeof m.ply === 'number' && Number.isFinite(m.ply) ? m.ply : null;
  if (ply === null) return null;
  const proof = m.rawEngineProof as Record<string, unknown> | undefined;
  const rawTags = Array.isArray(m.tacticTags)
    ? m.tacticTags
    : Array.isArray(m.moveTactics)
      ? m.moveTactics
      : [];
  const tacticTags = rawTags
    .map((t) => (typeof t === 'string' ? t : t && typeof t === 'object' && 'id' in t ? String((t as { id?: unknown }).id ?? '') : ''))
    .filter(Boolean);

  return {
    ply,
    moveNumber: typeof m.moveNumber === 'number' ? m.moveNumber : Math.ceil(ply / 2),
    color: typeof m.color === 'string' ? m.color : ply % 2 === 1 ? 'w' : 'b',
    san: typeof m.san === 'string' ? m.san : undefined,
    uci: typeof m.uci === 'string' ? m.uci : undefined,
    classification: typeof m.classification === 'string' ? m.classification : undefined,
    classificationRuleCode: typeof m.classificationRuleCode === 'string' ? m.classificationRuleCode : null,
    bestMoveSan: typeof m.bestMoveSan === 'string' ? m.bestMoveSan : null,
    winLoss: typeof m.winLoss === 'number' ? m.winLoss : null,
    rawWinLoss: typeof m.rawWinLoss === 'number' ? m.rawWinLoss : null,
    cpLoss: typeof m.cpLoss === 'number' ? m.cpLoss : null,
    rawCpLoss: typeof m.rawCpLoss === 'number' ? m.rawCpLoss : null,
    isBook: Boolean(m.isBook),
    pvGapWin: typeof m.pvGapWin12 === 'number' ? m.pvGapWin12 : typeof m.pvGapWin === 'number' ? m.pvGapWin : null,
    pvGapCp: typeof m.pvGapCp12 === 'number' ? m.pvGapCp12 : typeof m.pvGapCp === 'number' ? m.pvGapCp : null,
    mateEvent: typeof m.mateEvent === 'string' ? m.mateEvent : null,
    mateBeforeWhite:
      typeof m.mateBeforeWhite === 'number'
        ? m.mateBeforeWhite
        : typeof proof?.evalBeforeMateWhite === 'number'
          ? proof.evalBeforeMateWhite
          : null,
    mateAfterWhite:
      typeof m.mateAfterWhite === 'number'
        ? m.mateAfterWhite
        : typeof proof?.evalAfterMateWhite === 'number'
          ? proof.evalAfterMateWhite
          : null,
    mateDetailTag:
      typeof m.mateDetailTag === 'string'
        ? m.mateDetailTag
        : typeof proof?.mateDetailTag === 'string'
          ? proof.mateDetailTag
          : null,
    piece: typeof m.piece === 'string' ? m.piece : null,
    runnerUpSan:
      Array.isArray(m.pv2San) && typeof m.pv2San[0] === 'string'
        ? m.pv2San[0]
        : typeof m.runnerUpSan === 'string'
          ? m.runnerUpSan
          : null,
    forced: Boolean(m.forced),
    tacticTags,
    evalBeforeWhiteCp:
      typeof proof?.evalBeforeWhiteCp === 'number'
        ? proof.evalBeforeWhiteCp
        : typeof m.cpBeforeWhite === 'number'
          ? m.cpBeforeWhite
          : null,
    evalAfterWhiteCp:
      typeof proof?.evalAfterWhiteCp === 'number'
        ? proof.evalAfterWhiteCp
        : typeof m.cpAfterWhite === 'number'
          ? m.cpAfterWhite
          : null,
    evalDiffCp: typeof m.evalDiffCp === 'number' ? m.evalDiffCp : null,
    cpWinMismatch: Boolean(m.cpWinMismatch),
    prevCap: typeof m.prevCap === 'boolean' ? m.prevCap : undefined,
    prevTo: typeof m.prevTo === 'string' ? m.prevTo : null,
    isRecapture: typeof m.isRecapture === 'boolean' ? m.isRecapture : undefined,
    wp1: typeof m.wp1 === 'number' ? m.wp1 : null,
    wp2: typeof m.wp2 === 'number' ? m.wp2 : null,
    nodesUsed: typeof m.nodesUsed === 'number' ? m.nodesUsed : typeof proof?.nodesUsed === 'number' ? proof.nodesUsed : null,
    probeTags: Array.isArray(m.probeTags) ? (m.probeTags as string[]).map(String) : undefined,
  };
}

function selectKeyMoveRowsForMarkdown(game: BenchmarkGameEntry): NormalizedKeyMoveRow[] {
  const byPly = new Map<number, NormalizedKeyMoveRow>();
  let fallbackIdx = 0;

  for (const mv of game.keyMovesDetailed ?? []) {
    const ply = typeof mv.ply === 'number' && Number.isFinite(mv.ply) ? mv.ply : 10000 + fallbackIdx++;
    byPly.set(ply, {
      ply,
      moveNumber: mv.moveNumber,
      color: mv.color,
      san: mv.san,
      uci: mv.uci,
      classification: mv.classification,
      classificationRuleCode: mv.classificationRuleCode,
      bestMoveSan: mv.bestMoveSan,
      winLoss: mv.winLoss,
      rawWinLoss: mv.rawWinLoss,
      cpLoss: mv.cpLoss,
      rawCpLoss: mv.rawCpLoss,
      isBook: mv.isBook,
      pvGapWin: mv.pvGapWin,
      pvGapCp: mv.pvGapCp,
      mateEvent: mv.mateEvent,
      mateBeforeWhite: mv.mateBeforeWhite,
      mateAfterWhite: mv.mateAfterWhite,
      mateDetailTag: mv.mateDetailTag,
      piece: mv.piece,
      runnerUpSan: mv.runnerUpSan,
      forced: mv.forced,
      tacticTags: mv.tacticTags,
      evalBeforeWhiteCp: mv.evalBeforeWhiteCp,
      evalAfterWhiteCp: mv.evalAfterWhiteCp,
      evalDiffCp: mv.evalDiffCp,
      cpWinMismatch: mv.cpWinMismatch,
      prevCap: mv.prevCap,
      prevTo: mv.prevTo,
      isRecapture: mv.isRecapture,
      wp1: mv.wp1,
      wp2: mv.wp2,
      nodesUsed: mv.nodesUsed,
      probeTags: mv.probeTags,
    });
  }

  // Backfill any missing critical moves and final 4 plies from fullReport.moves
  // so legacy 30-move-truncated benchmark reports still expose late turning points.
  const fr = game.fullReport as Record<string, unknown> | null | undefined;
  const frMoves = Array.isArray(fr?.moves) ? (fr.moves as Array<Record<string, unknown>>) : [];
  let maxPly = 0;
  for (const raw of frMoves) {
    const row = fromRawReportMove(raw);
    if (!row) continue;
    if (row.ply > maxPly) maxPly = row.ply;
    if (!byPly.has(row.ply) && (isCriticalKeyMove(row) || row.classification === 'inaccuracy')) {
      byPly.set(row.ply, row);
    } else if (byPly.has(row.ply)) {
      const existing = byPly.get(row.ply)!;
      if (existing.rawCpLoss == null && row.rawCpLoss != null) existing.rawCpLoss = row.rawCpLoss;
      if (existing.rawWinLoss == null && row.rawWinLoss != null) existing.rawWinLoss = row.rawWinLoss;
      if (existing.isBook == null && row.isBook != null) existing.isBook = row.isBook;
      if (existing.pvGapWin == null && row.pvGapWin != null) existing.pvGapWin = row.pvGapWin;
      if (existing.evalBeforeWhiteCp == null && row.evalBeforeWhiteCp != null) {
        existing.evalBeforeWhiteCp = row.evalBeforeWhiteCp;
      }
      if (existing.evalAfterWhiteCp == null && row.evalAfterWhiteCp != null) {
        existing.evalAfterWhiteCp = row.evalAfterWhiteCp;
      }
    }
  }
  if (frMoves.length > 0 && maxPly > 0) {
    const finalThreshold = maxPly - 3;
    for (const raw of frMoves) {
      const row = fromRawReportMove(raw);
      if (row && row.ply >= finalThreshold && !byPly.has(row.ply)) {
        byPly.set(row.ply, row);
      }
    }
  }

  const allRows = Array.from(byPly.values()).sort((a, b) => a.ply - b.ply);
  const SOFT_CAP = 60;
  if (allRows.length <= SOFT_CAP) return allRows;

  const finalCutoff = allRows[allRows.length - 4]?.ply ?? 0;
  const mustKeep = new Set<number>();
  for (const r of allRows) {
    if (isCriticalKeyMove(r) || r.ply >= finalCutoff) {
      mustKeep.add(r.ply);
    }
  }

  // Fill remaining slots up to SOFT_CAP prioritizing inaccuracies, forced moves, then highest winLoss/cpLoss
  const remainingSlots = Math.max(0, SOFT_CAP - mustKeep.size);
  if (remainingSlots > 0) {
    const optional = allRows
      .filter((r) => !mustKeep.has(r.ply))
      .sort((a, b) => {
        const rank = (r: NormalizedKeyMoveRow): number => {
          if (r.classification === 'inaccuracy') return 3;
          if (r.forced) return 2;
          if (r.classification === 'best') return 1;
          return 0;
        };
        const dRank = rank(b) - rank(a);
        if (dRank !== 0) return dRank;
        const dWl = Math.abs(resolveEffectiveWinLoss(b) ?? 0) - Math.abs(resolveEffectiveWinLoss(a) ?? 0);
        if (dWl !== 0) return dWl;
        return a.ply - b.ply;
      });
    for (const r of optional.slice(0, remainingSlots)) {
      mustKeep.add(r.ply);
    }
  }

  return allRows.filter((r) => mustKeep.has(r.ply));
}

interface RawAuditCheck {
  id?: string;
  titleAr?: string;
  status?: string;
  passed?: boolean;
  expected?: unknown;
  actual?: unknown;
  metricSummary?: string;
  reasonAr?: string;
  affectedPlies?: number[];
  topPV?: unknown;
  fenBefore?: string;
}

function extractFailedAuditLines(game: BenchmarkGameEntry): string[] {
  const fr = game.fullReport as Record<string, unknown> | null | undefined;
  const auditObj = (fr?.audit ?? null) as { checks?: RawAuditCheck[] } | null;
  const checks = Array.isArray(auditObj?.checks) ? auditObj.checks : [];
  const failedOrWarnedChecks = checks.filter((c) => {
    if (!c) return false;
    const st = String(c.status ?? '').toLowerCase();
    return st === 'fail' || st === 'warn' || c.passed === false;
  });

  const lines: string[] = [];
  for (const c of failedOrWarnedChecks) {
    const checkId = cleanInline(c.id ?? c.titleAr ?? 'check');
    const status = cleanInline(c.status ?? (c.passed === false ? 'fail' : 'warn'));
    const expected =
      c.expected !== undefined && String(c.expected).trim() !== '' && String(c.expected).trim() !== '-'
        ? cleanInline(c.expected)
        : 'pass';
    const actual =
      c.actual !== undefined && String(c.actual).trim() !== '' && String(c.actual).trim() !== '-'
        ? cleanInline(c.actual)
        : c.metricSummary
          ? cleanInline(c.metricSummary)
          : status;
    const affectedPly =
      Array.isArray(c.affectedPlies) && c.affectedPlies.length > 0
        ? cleanInline(c.affectedPlies.join(','))
        : 'game';
    const fallbackReason =
      typeof c.reasonAr === 'string' && c.reasonAr.trim()
        ? cleanInline(c.reasonAr)
        : typeof c.metricSummary === 'string' && c.metricSummary.trim()
          ? cleanInline(c.metricSummary)
          : status;

    lines.push(`${checkId} | ${status} | ${expected} | ${actual} | ${affectedPly} | ${fallbackReason}`);
  }

  return lines;
}

function extractFailedFlagLines(game: BenchmarkGameEntry): string[] {
  const ef = game.expectationFlags;
  if (!ef || !Array.isArray(ef.flags)) return [];
  const failed = ef.flags.filter((f) => f && !f.passed);
  if (failed.length === 0) return [];
  return failed.map((f) => {
    const code = cleanInline(f.code);
    const plies =
      Array.isArray(f.comparedPlies) && f.comparedPlies.length > 0
        ? cleanInline(f.comparedPlies.join(','))
        : '-';
    const fields =
      Array.isArray(f.comparedFields) && f.comparedFields.length > 0
        ? cleanInline(f.comparedFields.join(','))
        : '-';
    const expected = f.expected !== undefined ? cleanInline(f.expected) : '-';
    const actual = f.actual !== undefined ? cleanInline(f.actual) : '-';
    const note = f.noteAr ? cleanInline(f.noteAr) : '';
    const base = `${code} | plies:${plies} | fields:${fields} | expected:${expected} | actual:${actual}`;
    return note && note !== '-' ? `${base} | note:${note}` : base;
  });
}

function buildCompactStatsLine(game: BenchmarkGameEntry): string {
  const clsKeys = ['brilliant', 'great', 'blunder', 'miss', 'mistake', 'inaccuracy'] as const;
  const counts: Record<string, number> = {
    brilliant: 0,
    great: 0,
    blunder: 0,
    miss: 0,
    mistake: 0,
    inaccuracy: 0,
  };
  const wCounts = game.whiteSummary?.counts;
  const bCounts = game.blackSummary?.counts;
  if (wCounts || bCounts) {
    for (const k of clsKeys) {
      counts[k] = Number(wCounts?.[k] ?? 0) + Number(bCounts?.[k] ?? 0);
    }
  } else {
    const fr = game.fullReport as Record<string, unknown> | null | undefined;
    const srcMoves = Array.isArray(fr?.moves)
      ? (fr.moves as Array<Record<string, unknown>>)
      : Array.isArray(game.keyMovesDetailed)
        ? (game.keyMovesDetailed as unknown as Array<Record<string, unknown>>)
        : [];
    for (const m of srcMoves) {
      const c = typeof m?.classification === 'string' ? m.classification : '';
      if (c in counts) counts[c] += 1;
    }
  }

  const meta = (game.engineMeta ?? {}) as Record<string, unknown>;
  const fr = (game.fullReport ?? {}) as Record<string, unknown>;
  const computeStats = (fr.computeStats ?? {}) as Record<string, unknown>;
  const targetDepthVal = meta.targetDepth ?? meta.pass2Depth ?? meta.pass1Depth;
  const rawMaxDepthVal = meta.maxDepth ?? computeStats.maxDepth;
  const maxDepthVal =
    typeof rawMaxDepthVal === 'number' && Number.isFinite(rawMaxDepthVal) && rawMaxDepthVal > 0 && rawMaxDepthVal < 100
      ? rawMaxDepthVal
      : null;
  const targetDepthStr = typeof targetDepthVal === 'number' && Number.isFinite(targetDepthVal) ? String(targetDepthVal) : '-';
  const maxDepthStr = maxDepthVal !== null ? String(maxDepthVal) : '-';

  let avgMsStr = '-';
  if (typeof meta.avgMsPerPly === 'number' && Number.isFinite(meta.avgMsPerPly)) {
    avgMsStr = String(Math.round(meta.avgMsPerPly));
  } else if (typeof game.durationMs === 'number' && Number.isFinite(game.durationMs) && game.pliesCount > 0) {
    avgMsStr = String(Math.round(game.durationMs / game.pliesCount));
  }
  const callsVal = meta.engineCalls;
  const callsStr = typeof callsVal === 'number' && Number.isFinite(callsVal) ? String(Math.round(callsVal)) : '-';
  const baseCallsVal = meta.baseCalls;
  const probeCallsVal = meta.probeCalls;
  const pb = (meta.probeBreakdown ?? null) as Record<string, unknown> | null;
  const probeBreakdownStr = pb
    ? `(sac:${Number(pb.sac ?? 0)},mate:${Number(pb.mate ?? 0)},recap:${Number(pb.recap ?? 0)},mpv:${Number(pb.mpv ?? 0)},other:${Number(pb.other ?? 0)})`
    : '(sac:0,mate:0,recap:0,mpv:0,other:0)';
  const callSplit =
    typeof baseCallsVal === 'number' &&
    Number.isFinite(baseCallsVal) &&
    typeof probeCallsVal === 'number' &&
    Number.isFinite(probeCallsVal)
      ? ` | BaseCalls:${Math.round(baseCallsVal)} ProbeCalls:${Math.round(probeCallsVal)}${probeBreakdownStr}`
      : '';

  return `Stats: Brilliant:${counts.brilliant} Great:${counts.great} Blunder:${counts.blunder} Miss:${counts.miss} Mistake:${counts.mistake} Inaccuracy:${counts.inaccuracy} | Depth:${targetDepthStr}/${maxDepthStr} | AvgMs:${avgMsStr} | EngineCalls:${callsStr}${callSplit}`;
}

function extractSingleLinePgn(game: BenchmarkGameEntry): string | null {
  const gRec = game as unknown as Record<string, unknown>;
  const fr = game.fullReport as Record<string, unknown> | null | undefined;
  const raw = typeof gRec.pgn === 'string' ? gRec.pgn : typeof fr?.pgn === 'string' ? fr.pgn : '';
  const flattened = raw.replace(/\s+/g, ' ').trim();
  return flattened ? flattened : null;
}

export function formatEvalToken(cpVal: number | null | undefined, mateVal?: number | null): string {
  if (typeof mateVal === 'number' && Number.isFinite(mateVal)) {
    const m = Math.trunc(mateVal);
    if (m === 0) return '#';
    return m > 0 ? `M${Math.abs(m)}` : `-M${Math.abs(m)}`;
  }
  if (typeof cpVal === 'number' && Number.isFinite(cpVal)) {
    const iv = Math.round(cpVal);
    if (Math.abs(iv) >= 9001 && Math.abs(iv) < 10000) {
      const dist = 10000 - Math.abs(iv);
      return iv > 0 ? `M${dist}` : `-M${dist}`;
    }
    return `${iv}cp`;
  }
  return '-';
}

export function isZeroLossViolation(mv: {
  isBook?: boolean;
  classification?: string | null;
  classificationRuleCode?: string | null;
  mateEvent?: string | null;
  mateDetailTag?: string | null;
  evalDiffCp?: number | null;
  cpLoss?: number | null;
  winLoss?: number | null;
}): boolean {
  const isBook = Boolean(mv.isBook || String(mv.classification ?? '').toLowerCase() === 'book');
  if (isBook) return false;
  const cls = String(mv.classification ?? '').toLowerCase();
  const mateEvent = String(mv.mateEvent ?? '');
  const mateTag = String(mv.mateDetailTag ?? '');
  const rule = String(mv.classificationRuleCode ?? '');
  const isExemptMate =
    mateEvent === 'slower_mate' ||
    mateEvent === 'allowed_mate' ||
    mateTag.includes('slower_mate') ||
    rule.includes('slower_mate') ||
    mateTag.includes('allowed_mate') ||
    rule.includes('allowed_mate');
  if (isExemptMate) return false;
  const cp = typeof mv.evalDiffCp === 'number' && Number.isFinite(mv.evalDiffCp)
    ? mv.evalDiffCp
    : typeof mv.cpLoss === 'number' && Number.isFinite(mv.cpLoss)
      ? mv.cpLoss
      : null;
  const wl = typeof mv.winLoss === 'number' && Number.isFinite(mv.winLoss) ? mv.winLoss : null;
  return Boolean(cp === 0 && wl === 0 && cls && !['best', 'great', 'brilliant', 'book'].includes(cls));
}

function buildSuspiciousMoveDiagnostics(keyMoves: NormalizedKeyMoveRow[]): string[] {
  const diag: string[] = [];
  let prevTo: string | null = null;
  let prevCap = false;
  for (const mv of keyMoves) {
    const cls = String(mv.classification ?? '').toLowerCase();
    const rule = String(mv.classificationRuleCode ?? '');
    const cp = resolveEffectiveCpDiff(mv);
    const wl = resolveEffectiveWinLoss(mv);
    const san = typeof mv.san === 'string' ? mv.san : '';
    const isCap = san.includes('x');
    const toSq = typeof mv.uci === 'string' && mv.uci.length >= 4 ? mv.uci.slice(2, 4) : null;
    const effPrevCap = mv.prevCap !== undefined ? mv.prevCap : prevCap;
    const effPrevTo = mv.prevTo !== undefined ? mv.prevTo : prevTo;
    const effIsRecap = mv.isRecapture !== undefined ? mv.isRecapture : Boolean(effPrevCap && isCap && effPrevTo && toSq === effPrevTo);
    const isCpWinBad = Boolean(mv.cpWinMismatch) || (!isMateTransitionMove(mv) && cp !== null && Math.abs(cp) < 5 && wl !== null && Math.abs(wl) >= 1.5);
    const isBadRecapTag = rule.includes('best_recapture') && !effIsRecap;
    const isSlowerBest = cls === 'best' && (mv.mateEvent === 'slower_mate' || rule.includes('slower_mate'));
    const isGreatRecap = cls === 'great' && effIsRecap;
    const isSac = rule.includes('sacrifice(');

    if (isCpWinBad || isBadRecapTag || isSlowerBest || isGreatRecap || isSac) {
      const moveNo = mv.moveNumber ?? (mv.ply < 10000 ? Math.ceil(mv.ply / 2) : '-');
      const side = cleanInline(mv.color ?? '-');
      const wp1s = mv.wp1 != null ? `${mv.wp1.toFixed(1)}%` : '-';
      const wp2s = mv.wp2 != null ? `${mv.wp2.toFixed(1)}%` : '-';
      const pTags = mv.probeTags && mv.probeTags.length > 0 ? mv.probeTags.join(',') : '-';
      const eb = formatEvalToken(mv.evalBeforeWhiteCp, mv.mateBeforeWhite);
      const ea = formatEvalToken(mv.evalAfterWhiteCp, mv.mateAfterWhite);
      diag.push(
        `${moveNo}${side} | ${cleanInline(san || mv.uci)} | ${cls} | prevCap:${effPrevCap} | prevTo:${cleanInline(effPrevTo)} | isRecapture:${effIsRecap} | wp1:${wp1s} | wp2:${wp2s} | evalBefore:${eb} | evalAfter:${ea} | nodes:${mv.nodesUsed ?? '-'} | probes:${pTags}`,
      );
    }
    prevTo = toSq;
    prevCap = isCap;
  }
  return diag;
}

export function buildBenchmarkGameMarkdown(game: BenchmarkGameEntry): string {
  const resStr = cleanInline(game.pgnResult ?? game.expectedResult);
  const movesStr = Number.isFinite(game.pliesCount) ? String(game.pliesCount) : '-';
  const durStr = fmtMs(game.durationMs);
  const wCaps = fmtPct(game.whiteSummary?.calibratedAccuracy ?? game.whiteSummary?.accuracy);
  const bCaps = fmtPct(game.blackSummary?.calibratedAccuracy ?? game.blackSummary?.accuracy);
  const aud = computeAuditCounts(game);
  const audRatio = aud.passed !== null && aud.total !== null ? `${aud.passed}/${aud.total}` : '-/-';

  const ef = game.expectationFlags;
  const allPassed = ef ? Boolean(ef.allPassed) : true;
  const failedFlagCodes =
    ef && Array.isArray(ef.flags)
      ? ef.flags.filter((f) => !f.passed).map((f) => cleanInline(f.code))
      : [];
  const flagsLine =
    failedFlagCodes.length > 0
      ? `Flags: allPassed=${allPassed} | failed=${failedFlagCodes.join(',')}`
      : `Flags: allPassed=${allPassed}`;

  const statsLine = buildCompactStatsLine(game);

  const lines: string[] = [
    `# ${stripLeadingNumericPrefix(game.id)}`,
    `Result: ${resStr} | Moves: ${movesStr} | Duration: ${durStr}ms`,
    `Accuracy: W ${wCaps} / B ${bCaps}`,
    `Audit: ${audRatio} | ${aud.trustStatus}`,
    flagsLine,
    statsLine,
    '',
    '## Key Moves',
  ];

  const keyMoves = selectKeyMoveRowsForMarkdown(game);
  if (keyMoves.length === 0) {
    lines.push('(none)');
  } else {
    for (const mv of keyMoves) {
      const moveNo =
        typeof mv.moveNumber === 'number' && Number.isFinite(mv.moveNumber)
          ? String(mv.moveNumber)
          : typeof mv.ply === 'number' && Number.isFinite(mv.ply) && mv.ply < 10000
            ? String(Math.ceil(mv.ply / 2))
            : '-';
      const side = mv.color
        ? cleanInline(mv.color)
        : typeof mv.ply === 'number' && mv.ply < 10000
          ? mv.ply % 2 === 1
            ? 'w'
            : 'b'
          : '-';
      const played = cleanInline(mv.san ?? mv.uci);
      const cls = cleanInline(mv.classification);
      const evalDiff = formatEvalDiffWithWinLoss(mv);
      const best = typeof mv.san === 'string' && mv.san.includes('#') ? played : cleanInline(mv.bestMoveSan);
      const reason = formatShortReason(mv);
      lines.push(`${moveNo} | ${side} | ${played} | ${cls} | ${evalDiff} | ${best} | ${reason}`);
    }
  }

  const diagLines = buildSuspiciousMoveDiagnostics(keyMoves);
  if (diagLines.length > 0) {
    lines.push('');
    lines.push('## Diagnostics');
    lines.push(...diagLines);
  }

  const failedAuditLines = extractFailedAuditLines(game);
  const failedFlagLines = extractFailedFlagLines(game);
  const trustUpper = aud.trustStatus.toUpperCase();
  const isCleanTrust = trustUpper === 'VALID_TRUSTWORTHY' || trustUpper === 'TRUSTED' || trustUpper === '-';
  const hasPartialAudit = aud.passed !== null && aud.total !== null && aud.passed < aud.total;
  const shouldRenderFailedAudits =
    failedAuditLines.length > 0 || hasPartialAudit || !isCleanTrust || failedFlagLines.length > 0;

  if (shouldRenderFailedAudits) {
    lines.push('');
    lines.push('## Failed Audits');
    if (failedAuditLines.length > 0) {
      lines.push(...failedAuditLines);
    } else {
      lines.push(
        `audit_summary | ${aud.trustStatus} | ${aud.total ?? '-'}/${aud.total ?? '-'} | ${aud.passed ?? '-'}/${aud.total ?? '-'} | - | no per-check failure records attached`,
      );
    }
  }

  if (failedFlagLines.length > 0) {
    lines.push('');
    lines.push('## Failed Flags');
    lines.push(...failedFlagLines);
  }

  const pgn = extractSingleLinePgn(game);
  if (pgn) {
    lines.push('');
    lines.push(`PGN: ${pgn}`);
  }

  return `${sanitizeSecrets(lines.join('\n'))}\n`;
}

interface AnomalyBucket {
  count: number;
  games: Set<string>;
  sample: string | null;
}

const ANOMALY_TYPES = [
  'audit_fail_or_warn',
  'cp_win_mismatch',
  'eval_zero_winloss_nonzero',
  'best_with_slower_mate',
  'invalid_recapture_tag',
  'zero_loss_not_best',
  'sacrifice_math_mismatch',
  'great_on_recapture_or_quiet_king',
  'excess_brilliant_or_great_ratio',
  'probe_call_bloat',
  'book_sideline_large_loss',
  'timing_mismatch',
  'double_numeric_id',
  'runtime_budget_exceeded',
  'extreme_caps_outlier',
  'pending_or_invalid_pgn',
] as const;

function initAnomalyBuckets(): Record<(typeof ANOMALY_TYPES)[number], AnomalyBucket> {
  const out = {} as Record<(typeof ANOMALY_TYPES)[number], AnomalyBucket>;
  for (const key of ANOMALY_TYPES) {
    out[key] = { count: 0, games: new Set<string>(), sample: null };
  }
  return out;
}

function isMateTransitionMove(mv: {
  mateEvent?: string | null;
  mateBeforeWhite?: number | null;
  mateAfterWhite?: number | null;
  mateDetailTag?: string | null;
  classificationRuleCode?: string | null;
  evalBeforeWhiteCp?: number | null;
  evalAfterWhiteCp?: number | null;
}): boolean {
  if (mv.mateBeforeWhite != null || mv.mateAfterWhite != null) return true;
  if (mv.mateEvent && mv.mateEvent !== 'slower_mate') return true;
  const tagText = `${mv.mateDetailTag ?? ''} ${mv.classificationRuleCode ?? ''}`;
  if (
    !/slower_mate/i.test(tagText) &&
    /\b(?:found_mate|allowed_mate|missed_mate|lost_mate_to_position)\b|\bM\d+/i.test(tagText)
  ) {
    return true;
  }
  const eb = mv.evalBeforeWhiteCp;
  const ea = mv.evalAfterWhiteCp;
  if (eb === null || ea === null) return true;
  if (typeof eb === 'number' && Math.abs(eb) >= 9999) return true;
  if (typeof ea === 'number' && Math.abs(ea) >= 9999) return true;
  return false;
}

function recordAnomaly(
  buckets: Record<(typeof ANOMALY_TYPES)[number], AnomalyBucket>,
  type: (typeof ANOMALY_TYPES)[number],
  gameId: string,
  sample: string,
): void {
  const b = buckets[type];
  b.count += 1;
  b.games.add(gameId);
  if (!b.sample) b.sample = sample;
}

function formatMoveSample(gameId: string, mv: NormalizedKeyMoveRow, reason: string): string {
  const moveNo =
    typeof mv.moveNumber === 'number' && Number.isFinite(mv.moveNumber)
      ? String(mv.moveNumber)
      : typeof mv.ply === 'number' && Number.isFinite(mv.ply) && mv.ply < 10000
        ? String(Math.ceil(mv.ply / 2))
        : '-';
  const side = mv.color ? cleanInline(mv.color) : '-';
  const played = cleanInline(mv.san ?? mv.uci);
  const cls = cleanInline(mv.classification);
  const cp = resolveEffectiveCpDiff(mv);
  const wl = typeof mv.winLoss === 'number' && Number.isFinite(mv.winLoss) ? `${mv.winLoss.toFixed(1)}%w` : '-';
  const cpText = cp !== null ? `${cp > 0 ? '+' : ''}${Math.round(cp)}cp` : '-';
  return `${cleanInline(gameId)}:${moveNo}${side}:${played}:${cls}:${cpText}(${wl}):${cleanInline(reason)}`;
}

export function buildMissingPgnsMarkdown(
  catalogGames: BenchmarkExpandedGameSpec[] = [],
): string {
  const pending = catalogGames.filter((g) => g.status === 'pending_pgn_import');
  const lines: string[] = [
    `PendingPGNs | ${pending.length}`,
  ];
  for (const g of pending) {
    lines.push(
      `${cleanInline(g.id)} | ${cleanInline(g.white)} vs ${cleanInline(g.black)} | ${g.year} | ${cleanInline(g.event)} | ${g.result} | ${cleanInline(g.category)} | ${g.targetChecks.join(',')}`,
    );
  }
  return `${sanitizeSecrets(lines.join('\n'))}\n`;
}

export function buildAnomaliesSummaryMarkdown(
  result: BenchmarkSuiteResult,
  options: BenchmarkExportOptions = {},
): string {
  const games = result.games ?? [];
  const catalog = options.catalogGames ?? [];
  const pendingSpecs = catalog.filter((g) => g.status === 'pending_pgn_import');
  const suiteMode =
    options.suiteMode ??
    ((result as unknown as { suiteMode?: BenchmarkSuiteMode }).suiteMode ?? 'core8');
  const totalGames = catalog.length > 0 ? catalog.length : games.length;
  const pendingCount = pendingSpecs.length;
  const readyCount = catalog.length > 0 ? catalog.length - pendingCount : games.length;
  const totalMs = fmtMs(result.totalDurationMs);
  const overall = computeOverallStatus(result);

  const buckets = initAnomalyBuckets();
  const catalogMap = new Map(catalog.map((c) => [c.id, c]));

  let lowCapsGames = 0;
  let midCapsGames = 0;
  let highCapsGames = 0;

  const clsTotals: Record<string, number> = {
    brilliant: 0,
    great: 0,
    blunder: 0,
    miss: 0,
    mistake: 0,
    inaccuracy: 0,
    good: 0,
    excellent: 0,
    best: 0,
    book: 0,
  };

  let stalemateCount = 0;
  let enPassantCount = 0;
  let promotionCount = 0;
  let underpromotionCount = 0;
  let castlingCheckCount = 0;
  let threefoldCount = 0;

  for (const pSpec of pendingSpecs) {
    recordAnomaly(
      buckets,
      'pending_or_invalid_pgn',
      pSpec.id,
      `${pSpec.id}:-:-:pending:-(-):awaiting_verified_pgn`,
    );
  }

  for (const g of games) {
    const gid = stripLeadingNumericPrefix(cleanInline(g.id));
    const wCaps = g.whiteSummary?.calibratedAccuracy ?? g.whiteSummary?.accuracy;
    const bCaps = g.blackSummary?.calibratedAccuracy ?? g.blackSummary?.accuracy;
    const capsVals = [wCaps, bCaps].filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    const minCaps = capsVals.length > 0 ? Math.min(...capsVals) : null;
    if (minCaps !== null) {
      if (minCaps < 70) lowCapsGames += 1;
      else if (minCaps < 90) midCapsGames += 1;
      else highCapsGames += 1;
    }

    // Classification counts from summaries
    for (const sideSum of [g.whiteSummary, g.blackSummary]) {
      const cnt = sideSum?.counts;
      if (cnt && typeof cnt === 'object') {
        for (const k of Object.keys(clsTotals)) {
          const val = (cnt as Record<string, unknown>)[k];
          if (typeof val === 'number' && Number.isFinite(val)) clsTotals[k] += val;
        }
      }
    }

    // Special features from game result/audit/PGN
    const pgn = extractSingleLinePgn(g) || '';
    if (pgn.includes('=')) {
      const promoMatches = pgn.match(/=[QRBN]/g) ?? [];
      promotionCount += promoMatches.length;
      underpromotionCount += promoMatches.filter((m) => m !== '=Q').length;
    }
    if (/O-O(?:-O)?[+#]/.test(pgn)) castlingCheckCount += 1;
    const fullRep = g.fullReport as Record<string, unknown> | undefined;
    const termType = String(fullRep?.terminalType ?? fullRep?.endReason ?? '').toLowerCase();
    if (termType.includes('stalemate') || gid.includes('stalemate')) stalemateCount += 1;
    if (termType.includes('threefold') || gid.includes('threefold')) threefoldCount += 1;
    if (Array.isArray(fullRep?.moves)) {
      for (const rm of fullRep.moves) {
        if (rm && typeof rm === 'object') {
          const flags = String((rm as Record<string, unknown>).flags ?? '');
          if (flags.includes('e')) enPassantCount += 1;
        }
      }
    }

    // Audit fail or warn
    const failedAudits = extractFailedAuditLines(g);
    for (const line of failedAudits) {
      const parts = line.split('|').map((s) => s.trim());
      recordAnomaly(
        buckets,
        'audit_fail_or_warn',
        gid,
        `${gid}:-:-:${parts[1] || 'warn'}:${parts[2] || '-'}(${parts[3] || '-'}):${parts[0] || 'audit'}`,
      );
    }

    // Probe call bloat
    const engMeta = (g.engineMeta ?? {}) as Record<string, unknown>;
    const baseCalls = typeof engMeta.baseCalls === 'number' && Number.isFinite(engMeta.baseCalls) ? engMeta.baseCalls : null;
    const probeCalls = typeof engMeta.probeCalls === 'number' && Number.isFinite(engMeta.probeCalls) ? engMeta.probeCalls : null;
    if (baseCalls !== null && probeCalls !== null && baseCalls > 12 && probeCalls > baseCalls) {
      recordAnomaly(
        buckets,
        'probe_call_bloat',
        gid,
        `${gid}:-:-:meta:${probeCalls}(${baseCalls}):ProbeCalls>BaseCalls`,
      );
    }

    // Runtime budget exceeded (proportional scaling for marathon games like 16_carlsen_nepo_2021_g6)
    const pliesCount = typeof g.pliesCount === 'number' && Number.isFinite(g.pliesCount) ? g.pliesCount : 0;
    const budgetSec = computeScaledRuntimeBudgetSec(pliesCount, true);
    if (typeof g.durationMs === 'number' && Number.isFinite(g.durationMs) && g.durationMs > budgetSec * 1000) {
      recordAnomaly(
        buckets,
        'runtime_budget_exceeded',
        gid,
        `${gid}:-:-:budget:${Math.round(g.durationMs / 1000)}s(${budgetSec}s):runtime_budget_exceeded`,
      );
    }

    // Extreme CAPS outlier vs expectedAccuracyBand
    const spec = catalogMap.get(g.id);
    if (spec && capsVals.length > 0) {
      const avgCaps = capsVals.reduce((a, b) => a + b, 0) / capsVals.length;
      if (spec.expectedAccuracyBand === 'high' && avgCaps < 75) {
        recordAnomaly(buckets, 'extreme_caps_outlier', gid, `${gid}:-:-:caps:${avgCaps.toFixed(1)}%(-):expected_high_got_low`);
      } else if (spec.expectedAccuracyBand === 'low' && minCaps !== null && minCaps > 92) {
        recordAnomaly(buckets, 'extreme_caps_outlier', gid, `${gid}:-:-:caps:${minCaps.toFixed(1)}%(-):expected_low_got_high`);
      }
    }

    // Per-move anomalies
    const keyMoves = selectKeyMoveRowsForMarkdown(g);
    let nonBookCount = 0;
    let brilGreatCount = 0;
    const seenHanging = new Set<string>();
    let prevToSq: string | null = null;

    for (const mv of keyMoves) {
      const isBook = Boolean(mv.isBook || mv.classification === 'book');
      const cls = String(mv.classification ?? '').toLowerCase();
      const rule = String(mv.classificationRuleCode ?? '');
      const reason = formatShortReason(mv);
      const cp = resolveEffectiveCpDiff(mv);
      const wl = typeof mv.winLoss === 'number' && Number.isFinite(mv.winLoss) ? mv.winLoss : null;

      if (!isBook) {
        nonBookCount += 1;
        if (cls === 'brilliant' || cls === 'great') brilGreatCount += 1;
      }

      const isMateTrans = isMateTransitionMove(mv);
      const isSlowerMate =
        mv.mateEvent === 'slower_mate' || reason.includes('slower_mate') || rule.includes('slower_mate');

      if (!isMateTrans && cp !== null && Math.abs(cp) === 0 && wl !== null && Math.abs(wl) >= 1.5) {
        recordAnomaly(buckets, 'eval_zero_winloss_nonzero', gid, formatMoveSample(gid, mv, reason));
      }
      if (cls === 'best' && isSlowerMate) {
        recordAnomaly(buckets, 'best_with_slower_mate', gid, formatMoveSample(gid, mv, reason));
      }
      if (isZeroLossViolation({ ...mv, evalDiffCp: cp, winLoss: wl })) {
        recordAnomaly(buckets, 'zero_loss_not_best', gid, formatMoveSample(gid, mv, reason));
      }
      if (isBook && cp !== null && Math.abs(cp) >= 50) {
        recordAnomaly(buckets, 'book_sideline_large_loss', gid, formatMoveSample(gid, mv, reason));
      }

      const sacMatch = `${rule} ${reason}`.match(/sacrifice\(([PNBRQK])(?:@([a-h][1-8]))?,(\d+)p\)/);
      if (sacMatch) {
        const sym = sacMatch[1];
        const sq = sacMatch[2] || '';
        const pts = Number(sacMatch[3]);
        const maxVal = PIECE_POINTS_BY_SYM[sym] ?? 0;
        const hangKey = sq ? `${sym}@${sq}` : '';
        if (pts < 2 || pts > maxVal || (hangKey && seenHanging.has(hangKey))) {
          recordAnomaly(buckets, 'sacrifice_math_mismatch', gid, formatMoveSample(gid, mv, reason));
        }
        if (hangKey) seenHanging.add(hangKey);
      }

      const toSq = typeof mv.uci === 'string' && mv.uci.length >= 4 ? mv.uci.slice(2, 4) : null;
      const san = typeof mv.san === 'string' ? mv.san : '';
      const isCap = san.includes('x');
      const isQuietKing = (mv.piece?.toLowerCase() === 'k' || /^K[a-h][1-8]$/.test(san)) && !isCap && !san.includes('+') && !san.includes('#');
      if (cls === 'great' && ((isCap && prevToSq && toSq === prevToSq) || isQuietKing)) {
        recordAnomaly(buckets, 'great_on_recapture_or_quiet_king', gid, formatMoveSample(gid, mv, reason));
      }
      prevToSq = toSq;
    }

    if (nonBookCount >= 8 && brilGreatCount / nonBookCount > 0.25) {
      recordAnomaly(
        buckets,
        'excess_brilliant_or_great_ratio',
        gid,
        `${gid}:-:-:ratio:${brilGreatCount}/${nonBookCount}(${((brilGreatCount / nonBookCount) * 100).toFixed(0)}%):>25%`,
      );
    }
  }

  const timing = computeTimingReconciliation(result);
  if (!timing.reconcileOk) {
    recordAnomaly(
      buckets,
      'timing_mismatch',
      'suite',
      `suite:GamesSumMs(${timing.gamesSumMs})+MicroFensMs(${timing.microFensMs})+OverheadMs(${timing.overheadMs})!=TotalMs(${timing.totalMs}) drift=${timing.driftMs}ms`,
    );
  }
  for (const g of games) {
    if (/^\d{1,3}_\d{1,3}_/.test(g.id)) {
      recordAnomaly(buckets, 'double_numeric_id', g.id, `${g.id} -> ${stripLeadingNumericPrefix(g.id)}`);
    }
  }

  const lines: string[] = [
    `SuiteMode:${suiteMode} | TotalGames:${totalGames} | ReadyGames:${readyCount} | PendingPGNs:${pendingCount} | TotalDurationMs:${timing.totalMs} | OverallStatus:${overall}`,
    `Timing: GamesSumMs:${timing.gamesSumMs} | MicroFensMs:${timing.microFensMs} | OverheadMs:${timing.overheadMs} | TotalMs:${timing.totalMs} | TimingReconcileOK:${timing.reconcileOk}`,
    `AccuracySpread | LowCount(<70%):${lowCapsGames} | MidCount(70-89%):${midCapsGames} | HighCount(>=90%):${highCapsGames}`,
    `ClassificationTotals | Brilliant:${clsTotals.brilliant} Great:${clsTotals.great} Blunder:${clsTotals.blunder} Miss:${clsTotals.miss} Mistake:${clsTotals.mistake} Inaccuracy:${clsTotals.inaccuracy} Good:${clsTotals.good} Excellent:${clsTotals.excellent} Best:${clsTotals.best} Book:${clsTotals.book}`,
    `SpecialFeaturesDetected | Stalemate:${stalemateCount} EnPassant:${enPassantCount} Promotion:${promotionCount} Underpromotion:${underpromotionCount} CastlingCheck:${castlingCheckCount} Threefold:${threefoldCount}`,
    '',
    '## MicroFens',
  ];

  const allMicroFens = [
    ...(result.microFens ?? []),
    ...(options.extraMicroFens ?? []),
  ];
  if (allMicroFens.length === 0) {
    lines.push('(none)');
  } else {
    for (const mf of allMicroFens) {
      const passedStr = typeof mf.passed === 'boolean' ? (mf.passed ? 'PASS' : 'FAIL') : 'CHAPTER';
      lines.push(
        `${cleanInline(mf.id)} | ${passedStr} | ${cleanInline(mf.fen)} | ${cleanInline(mf.detailAr ?? ('plies' in mf && mf.plies ? `${mf.plies}p` : '-'))}`,
      );
    }
  }

  lines.push('');
  lines.push('## Grouped Anomalies');
  for (const type of ANOMALY_TYPES) {
    const b = buckets[type];
    const gamesList = b.games.size > 0 ? Array.from(b.games).join(',') : '-';
    const sample = b.sample ?? '-';
    lines.push(`${type} | count=${b.count} | games=${gamesList} | sample=${sample}`);
  }

  const allAuditFails: string[] = [];
  const allFlagFails: string[] = [];
  for (const g of games) {
    const gid = stripLeadingNumericPrefix(g.id);
    for (const aLine of extractFailedAuditLines(g)) allAuditFails.push(`${gid} | ${aLine}`);
    for (const fLine of extractFailedFlagLines(g)) allFlagFails.push(`${gid} | ${fLine}`);
  }
  lines.push('');
  lines.push(`## Failed Audits (${allAuditFails.length})`);
  lines.push(...(allAuditFails.length > 0 ? allAuditFails : ['(none)']));
  lines.push('');
  lines.push(`## Failed Flags (${allFlagFails.length})`);
  lines.push(...(allFlagFails.length > 0 ? allFlagFails : ['(none)']));

  const core8Diffs = options.core8Diffs ?? result.core8Diffs ?? [];
  lines.push('');
  lines.push(`## Core8 Diffs (${core8Diffs.length})`);
  lines.push(...(core8Diffs.length > 0 ? core8Diffs : ['(none)']));

  const ing = (options.ingestionStats ?? result.ingestionStats) as Partial<MammothIngestionStats> | null | undefined;
  if (ing) {
    lines.push('');
    lines.push('## Ingestion Log');
    lines.push(
      `TotalBlocks:${ing.totalBlocks ?? 0} | StandardGames:${ing.standardGames ?? 0} | FenChapters:${ing.fenChapters ?? 0} | DuplicatesMerged:${ing.duplicatesMerged ?? 0} | Rejected:${ing.rejectedCount ?? 0}`,
    );
    for (const d of ing.duplicates ?? []) {
      lines.push(`DUPLICATE | ${cleanInline(d.sourceLabel)} | matched=${cleanInline(d.matchedCoreId)} | hash=${cleanInline(d.canonicalHash)}`);
    }
    for (const r of ing.rejected ?? []) {
      lines.push(`REJECTED | #${r.index} ${cleanInline(r.label)} | move=${cleanInline(r.move)} | reason=${cleanInline(r.reason)}`);
    }
  }

  lines.push('');
  lines.push(`## Pending PGNs (${pendingSpecs.length})`);
  if (pendingSpecs.length === 0) {
    lines.push('(none)');
  } else {
    for (const p of pendingSpecs) {
      lines.push(
        `${cleanInline(p.id)} | ${cleanInline(p.white)} vs ${cleanInline(p.black)} | ${p.year} | ${p.result} | ${cleanInline(p.category)}`,
      );
    }
  }

  return `${sanitizeSecrets(lines.join('\n'))}\n`;
}

export function buildAnomaliesAndMicrofensMarkdown(
  result: BenchmarkSuiteResult,
  options: BenchmarkExportOptions = {},
): string {
  return buildAnomaliesSummaryMarkdown(result, options);
}

/**
 * Automated suite correctness audit verifying IDs, recaptures, mate monotonicity,
 * cp/win% consistency, timing reconciliation, zero duplicates, and ZIP cap <= 10.
 */
export function runSuiteCorrectnessAudits(
  result: BenchmarkSuiteResult,
  options: BenchmarkExportOptions = {},
): { passed: boolean; issues: string[] } {
  const issues: string[] = [];
  const games = result.games ?? [];
  const seenIds = new Set<string>();
  for (const g of games) {
    if (/^\d{1,3}_\d{1,3}_/.test(g.id)) {
      issues.push(`double_numeric_id:${g.id}`);
    }
    const baseId = stripLeadingNumericPrefix(g.id);
    if (seenIds.has(baseId)) {
      issues.push(`duplicate_game_id:${baseId}`);
    }
    seenIds.add(baseId);
    let prevCap = false;
    let prevTo: string | null = null;
    for (const mv of selectKeyMoveRowsForMarkdown(g)) {
      const rule = String(mv.classificationRuleCode ?? '');
      const cls = String(mv.classification ?? '').toLowerCase();
      const san = String(mv.san ?? '');
      const isCap = san.includes('x');
      const toSq = typeof mv.uci === 'string' && mv.uci.length >= 4 ? mv.uci.slice(2, 4) : null;
      const effPrevCap: boolean = mv.prevCap !== undefined ? Boolean(mv.prevCap) : prevCap;
      const effPrevTo: string | null = mv.prevTo !== undefined ? (mv.prevTo ?? null) : prevTo;
      if (rule.includes('best_recapture') && !(effPrevCap && isCap && effPrevTo && toSq === effPrevTo)) {
        issues.push(`invalid_recapture:${baseId}:ply${mv.ply}`);
      }
      if (cls === 'best' && (mv.mateEvent === 'slower_mate' || rule.includes('slower_mate'))) {
        issues.push(`best_with_slower_mate:${baseId}:ply${mv.ply}`);
      }
      const cp = resolveEffectiveCpDiff(mv);
      const wl = resolveEffectiveWinLoss(mv);
      if (!isMateTransitionMove(mv) && cp !== null && Math.abs(cp) < 5 && wl !== null && Math.abs(wl) >= 1.5) {
        issues.push(`cp_win_mismatch:${baseId}:ply${mv.ply}`);
      }
      prevCap = isCap;
      prevTo = toSq;
    }
  }
  const timing = computeTimingReconciliation(result);
  if (!timing.reconcileOk) {
    issues.push(`timing_mismatch:drift=${timing.driftMs}ms`);
  }
  const bundle = buildBenchmarkMarkdownBundle(result, options);
  if (bundle.files.length > MAX_ZIP_FILES) {
    issues.push(`zip_cap_exceeded:${bundle.files.length}>${MAX_ZIP_FILES}`);
  }
  return { passed: issues.length === 0, issues };
}

export function buildBenchmarkMarkdownBundle(
  result: BenchmarkSuiteResult,
  options: BenchmarkExportOptions = {},
): BenchmarkMarkdownBundle {
  const indexFilename = '00_index.md';
  const indexContent = buildBenchmarkIndexMarkdown(result, options);
  const indexBytes = utf8Bytes(indexContent).length;

  const anomaliesFilename = '01_anomalies_and_microfens.md';
  const anomaliesContent = buildAnomaliesAndMicrofensMarkdown(result, options);
  const anomaliesBytes = utf8Bytes(anomaliesContent).length;

  const games = result.games ?? [];
  const shardFiles: BenchmarkMarkdownFile[] = [];

  if (games.length > 0) {
    // Partition shards by UTF-8 byte size strictly at game boundaries (never truncating mid-game)
    const rendered = games.map((g) => sanitizeSecrets(buildBenchmarkGameMarkdown(g).trimEnd()));
    const sizes = rendered.map((txt) => utf8Bytes(txt).length);
    const totalRenderedBytes = sizes.reduce((acc, n) => acc + n, 0);
    const shards: string[][] = [];
    if (rendered.length <= MIN_GAMES_PER_SHARD && totalRenderedBytes <= 96 * 1024) {
      shards.push(rendered);
    } else {
      const targetShards = Math.min(MAX_GAME_SHARDS, rendered.length);
      let targetBytes = Math.max(1, Math.ceil(totalRenderedBytes / Math.max(1, targetShards)));
      let current: string[] = [];
      let currentBytes = 0;
      let remainingBytes = totalRenderedBytes;
      for (let i = 0; i < rendered.length; i++) {
        const txt = rendered[i];
        const sz = sizes[i];
        const sepCost = current.length > 0 ? 7 : 0; // '\n\n---\n\n'
        const remainingShardsAllowed = MAX_GAME_SHARDS - shards.length;
        if (current.length > 0 && remainingShardsAllowed > 1 && currentBytes + sepCost + sz > targetBytes) {
          shards.push(current);
          current = [];
          currentBytes = 0;
          const remNow = Math.max(1, MAX_GAME_SHARDS - shards.length);
          targetBytes = Math.max(1, Math.ceil(remainingBytes / remNow));
        }
        current.push(txt);
        currentBytes += (current.length > 1 ? 7 : 0) + sz;
        remainingBytes -= sz;
      }
      if (current.length > 0) shards.push(current);
      while (shards.length > MAX_GAME_SHARDS) {
        const tail = shards.pop()!;
        shards[shards.length - 1].push(...tail);
      }
    }

    for (let s = 0; s < shards.length; s++) {
      const sections = shards[s];
      if (sections.length === 0) continue;
      const shardNum = String(s + 2).padStart(2, '0');
      const name = `${shardNum}_games_bundle_part${s + 1}.md`;
      const content = `${sections.join('\n\n---\n\n')}\n`;
      shardFiles.push({ name, content, bytes: utf8Bytes(content).length });
    }
  }

  let files: BenchmarkMarkdownFile[] = [
    { name: indexFilename, content: indexContent, bytes: indexBytes },
    { name: anomaliesFilename, content: anomaliesContent, bytes: anomaliesBytes },
    ...shardFiles,
  ];

  // Hard pre-zip invariant: mathematically impossible to emit > MAX_ZIP_FILES (10) entries.
  if (files.length > MAX_ZIP_FILES) {
    const keep = files.slice(0, MAX_ZIP_FILES - 1);
    const overflow = files.slice(MAX_ZIP_FILES - 1);
    const mergedContent = `${overflow.map((f) => f.content.trimEnd()).join('\n\n---\n\n')}\n`;
    keep.push({
      name: overflow[0].name,
      content: mergedContent,
      bytes: utf8Bytes(mergedContent).length,
    });
    files = keep;
  }

  // Deduplicate filenames strictly so browser-style (1) duplicates cannot occur
  const seenNames = new Set<string>();
  files = files.map((f) => {
    let uniqueName = f.name;
    if (seenNames.has(uniqueName)) {
      const dot = uniqueName.lastIndexOf('.');
      const stem = dot >= 0 ? uniqueName.slice(0, dot) : uniqueName;
      const ext = dot >= 0 ? uniqueName.slice(dot) : '';
      let k = 2;
      while (seenNames.has(`${stem}_v${k}${ext}`)) k += 1;
      uniqueName = `${stem}_v${k}${ext}`;
    }
    seenNames.add(uniqueName);
    return uniqueName === f.name ? f : { ...f, name: uniqueName };
  });

  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);

  return {
    indexFilename,
    indexContent,
    anomaliesFilename,
    anomaliesContent,
    missingPgnsFilename: null,
    missingPgnsContent: null,
    shardFiles,
    files,
    totalBytes,
  };
}

// --- Zero-dependency IEEE 802.3 CRC-32 + STORE-mode ZIP builder ---

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function getDosDateTime(date: Date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a valid UTF-8 uncompressed (STORE, method 0) ZIP archive with zero dependencies.
 */
export function buildStoreZip(files: ZipInputFile[]): Uint8Array {
  const { dosTime, dosDate } = getDosDateTime();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  const seenArcNames = new Set<string>();
  for (const file of files) {
    let arcName = file.name;
    if (seenArcNames.has(arcName)) {
      const dot = arcName.lastIndexOf('.');
      const stem = dot >= 0 ? arcName.slice(0, dot) : arcName;
      const ext = dot >= 0 ? arcName.slice(dot) : '';
      let k = 2;
      while (seenArcNames.has(`${stem}_v${k}${ext}`)) k += 1;
      arcName = `${stem}_v${k}${ext}`;
    }
    seenArcNames.add(arcName);
    const nameBytes = utf8Bytes(arcName);
    const dataBytes = typeof file.content === 'string' ? utf8Bytes(file.content) : file.content;
    const checksum = crc32(dataBytes);
    const size = dataBytes.length;

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // General purpose bit flag (UTF-8)
    lv.setUint16(8, 0, true); // Compression method: 0 (STORE)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true); // Compressed size
    lv.setUint32(22, size, true); // Uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed to extract
    cv.setUint16(8, 0x0800, true); // General purpose bit flag (UTF-8)
    cv.setUint16(10, 0, true); // Compression method: 0 (STORE)
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra field length
    cv.setUint16(32, 0, true); // Comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD signature
  ev.setUint16(4, 0, true); // Disk number
  ev.setUint16(6, 0, true); // Disk where central directory starts
  ev.setUint16(8, files.length, true); // Entries on this disk
  ev.setUint16(10, files.length, true); // Total entries
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);
  ev.setUint16(20, 0, true); // Comment length

  const totalLength = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

export function buildBenchmarkReportsZipBlob(
  result: BenchmarkSuiteResult,
  options: BenchmarkExportOptions = {},
): {
  blob: Blob;
  filename: string;
  fileCount: number;
  bytes: number;
  kb: string;
} {
  const bundle = buildBenchmarkMarkdownBundle(result, options);
  const zipBytes = buildStoreZip(
    bundle.files.map((f) => ({ name: f.name, content: f.content })),
  );
  const copy = new Uint8Array(zipBytes.byteLength);
  copy.set(zipBytes);
  const blob = new Blob([copy.buffer], { type: 'application/zip' });
  return {
    blob,
    filename: 'benchmark_reports.zip',
    fileCount: bundle.files.length,
    bytes: zipBytes.byteLength,
    kb: `${(zipBytes.byteLength / 1024).toFixed(1)} KB`,
  };
}
