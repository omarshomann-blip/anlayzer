import type {
  CloudEvalStats,
  ComputeStatsSummary,
  ConfidenceBreakdown,
  EngineMetadata,
  EngineProviderId,
  NormalizedPositionEval,
  ReviewSchemaVersion,
  SourceDistributionItem,
  TablebaseStatsSummary,
} from './types';

export const UNDECLARED_ENGINE_LABEL = 'غير مُصرّح به من المصدر';

export const NON_ENGINE_AUX_SOURCES = new Set<string>([
  'local-terminal',
  'indexeddb-cache',
  'cache',
  'opening-book',
  'book',
  'pv-reuse',
  'unknown',
]);

export const PROVIDER_AR_LABELS: Record<string, string> = {
  'github-actions': 'GitHub Actions (Stockfish)',
  leapcell: 'خادم Leapcell (Stockfish)',
  'chess-api-wss': 'Chess-API (WebSocket)',
  'chess-api-rest': 'Chess-API (REST)',
  'chess-api': 'Chess-API',
  'lichess-cloud': 'Lichess Cloud Eval',
  'lichess-cloud-eval': 'Lichess Cloud Eval (≥24)',
  lichess: 'Lichess Cloud Eval',
  'lichess-tablebase': 'Lichess Tablebase',
  tablebase: 'Lichess Tablebase',
  'stockfish-online': 'Stockfish Online (طارئ)',
  'indexeddb-cache': 'الذاكرة المحلية (IndexedDB)',
  cache: 'الذاكرة المحلية (IndexedDB)',
  'opening-book': 'قاموس الافتتاحيات المحلي',
  book: 'قاموس الافتتاحيات المحلي',
  'pv-reuse': 'إعادة استخدام PV',
  'local-terminal': 'تحقق النهاية المحلي (chess.js)',
};

export interface RawEngineMetaInput {
  schemaVersion?: unknown;
  scriptRev?: unknown;
  provider?: unknown;
  engineName?: unknown;
  engineAuthor?: unknown;
  enginePathOrUrl?: unknown;
  architecture?: unknown;
  machine?: unknown;
  threads?: unknown;
  hashMB?: unknown;
  pass1Depth?: unknown;
  pass2Depth?: unknown;
  pass1AvgDepth?: unknown;
  pass2AvgDepth?: unknown;
  multiPVPass1?: unknown;
  multiPVPass2?: unknown;
  backwardPass?: unknown;
  timeLimitedCount?: unknown;
  confidenceBreakdown?: unknown;
  targetDepth?: unknown;
  multiPVRequested?: unknown;
  tablebaseLookups?: unknown;
  tablebaseStats?: unknown;
  rootMoveChecks?: unknown;
  threatChecks?: unknown;
  jobId?: unknown;
  runId?: unknown;
  commitSha?: unknown;
  analyzedAt?: unknown;
  durationMs?: unknown;
  pass2SkippedDecidedCount?: unknown;
  adaptiveThrottleUsed?: unknown;
  adaptiveThrottleReason?: unknown;
  adaptiveThrottleCount?: unknown;
  nodeMode?: unknown;
  pass1Nodes?: unknown;
  pass2Nodes?: unknown;
  nodesMin?: unknown;
  nodesMedian?: unknown;
  nodesMax?: unknown;
  nodesCoefficientOfVariation?: unknown;
  cloudEvalStats?: unknown;
  mode?: unknown;
  noCloudEval?: unknown;
  noTablebase?: unknown;
  hashClearedBetweenGames?: unknown;
}

function asPositiveNum(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asCleanStr(val: unknown): string | null {
  if (typeof val === 'string' && val.trim().length > 0) {
    return val.trim();
  }
  return null;
}

function countFenPieces(fen: string): number {
  const board = fen.trim().split(/\s+/)[0] ?? '';
  let count = 0;
  for (const ch of board) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) count++;
  }
  return count;
}

function parseTablebaseStats(
  rawStats: unknown,
  positions: NormalizedPositionEval[] | undefined,
  posTablebaseCount: number,
): TablebaseStatsSummary | null {
  if (rawStats && typeof rawStats === 'object') {
    const obj = rawStats as Record<string, unknown>;
    const eligiblePositions = asPositiveNum(obj.eligiblePositions) ?? 0;
    const hits = asPositiveNum(obj.hits) ?? posTablebaseCount;
    const misses = asPositiveNum(obj.misses) ?? 0;
    const errors = asPositiveNum(obj.errors) ?? 0;
    const minPieceCountInGame = asPositiveNum(obj.minPieceCountInGame);
    const reasonAr =
      asCleanStr(obj.reasonAr) ??
      (eligiblePositions === 0
        ? `المباراة لم تصل إلى 7 قطع أو أقل (الحد الأدنى خلال المباراة ${minPieceCountInGame ?? '—'} قطعة)`
        : `تمت تغطية ${hits} من ${eligiblePositions} وضعية مؤهلة (≤7 قطع).`);
    return {
      eligiblePositions,
      hits,
      misses,
      errors,
      minPieceCountInGame,
      reasonAr,
    };
  }

  if (!positions || positions.length === 0) return null;
  const pieceCounts = positions.map((p) => countFenPieces(p.fen));
  const minPieceCountInGame = Math.min(...pieceCounts);
  const eligiblePositions = positions.filter(
    (p, idx) => !p.isTerminal && pieceCounts[idx] <= 7,
  ).length;
  const reasonAr =
    eligiblePositions === 0
      ? `المباراة لم تصل إلى 7 قطع أو أقل (الحد الأدنى خلال المباراة ${minPieceCountInGame} قطعة)`
      : posTablebaseCount > 0
        ? `تمت تغطية ${posTablebaseCount} من أصل ${eligiblePositions} وضعية مؤهلة (≤7 قطع)`
        : `رُصدت ${eligiblePositions} وضعية بـ7 قطع أو أقل دون تغطية Tablebase`;

  return {
    eligiblePositions,
    hits: posTablebaseCount,
    misses: Math.max(0, eligiblePositions - posTablebaseCount),
    errors: 0,
    minPieceCountInGame,
    reasonAr,
  };
}

export function normalizeProviderName(rawProvider: unknown, fallback: string): EngineProviderId | string {
  const s = asCleanStr(rawProvider)?.toLowerCase() ?? fallback.toLowerCase();
  if (s === 'github' || s === 'github-actions') return 'github-actions';
  if (s === 'leapcell') return 'leapcell';
  if (s === 'chess-api-ws' || s === 'chess-api-wss') return 'chess-api-wss';
  if (s === 'chess-api-rest' || s === 'chess-api') return 'chess-api-rest';
  if (s === 'lichess-cloud-eval') return 'lichess-cloud-eval';
  if (s === 'lichess' || s === 'lichess-cloud') return 'lichess-cloud';
  if (s === 'tablebase' || s === 'lichess-tablebase') return 'lichess-tablebase';
  if (s === 'stockfish-online') return 'stockfish-online';
  if (s === 'cache' || s === 'indexeddb-cache') return 'indexeddb-cache';
  if (s === 'book' || s === 'opening-book') return 'opening-book';
  if (s === 'pv-reuse') return 'pv-reuse';
  if (s === 'local-terminal') return 'local-terminal';
  return s || 'unknown';
}

function findPrimaryRealEngineFromPositions(positions: NormalizedPositionEval[] | undefined): {
  provider: string | null;
  engineName: string | null;
} {
  if (!positions || positions.length === 0) {
    return { provider: null, engineName: null };
  }

  // Strictly ignore local-terminal, indexeddb-cache, opening-book, pv-reuse
  const primaryPositions = positions.filter(
    (p) => !p.isTerminal && !NON_ENGINE_AUX_SOURCES.has(normalizeProviderName(p.source, 'unknown')),
  );

  if (primaryPositions.length === 0) {
    return { provider: null, engineName: null };
  }

  const providerCounts = new Map<string, number>();
  for (const p of primaryPositions) {
    const src = normalizeProviderName(p.source, 'unknown');
    providerCounts.set(src, (providerCounts.get(src) ?? 0) + 1);
  }

  let dominantProvider: string | null = null;
  let dominantCount = -1;
  for (const [src, cnt] of providerCounts.entries()) {
    if (cnt > dominantCount) {
      dominantCount = cnt;
      dominantProvider = src;
    }
  }

  const nameCounts = new Map<string, number>();
  for (const p of primaryPositions) {
    if (dominantProvider && normalizeProviderName(p.source, 'unknown') !== dominantProvider) {
      continue;
    }
    if (
      p.engineName &&
      p.engineName !== UNDECLARED_ENGINE_LABEL &&
      !p.engineName.includes('chess.js')
    ) {
      nameCounts.set(p.engineName, (nameCounts.get(p.engineName) ?? 0) + 1);
    }
  }

  let bestName: string | null = null;
  let bestNameCount = -1;
  for (const [name, cnt] of nameCounts.entries()) {
    if (cnt > bestNameCount) {
      bestNameCount = cnt;
      bestName = name;
    }
  }

  return { provider: dominantProvider, engineName: bestName };
}

export function buildEngineMetadata(params: {
  rawPayload?: Record<string, unknown> | null;
  defaultProvider: EngineProviderId | string;
  defaultUrl?: string;
  targetDepth?: number | null;
  multiPVRequested?: number | null;
  jobId?: string | null;
  durationMs?: number | null;
  positions?: NormalizedPositionEval[];
}): EngineMetadata {
  const payload = params.rawPayload ?? {};
  const metaObj =
    payload && typeof payload.engineMeta === 'object' && payload.engineMeta !== null
      ? (payload.engineMeta as RawEngineMetaInput)
      : null;

  const rawSchema = metaObj?.schemaVersion ?? payload.schemaVersion;
  const schemaVersion: ReviewSchemaVersion =
    rawSchema === '4.4'
      ? '4.4'
      : rawSchema === '4.3'
        ? '4.3'
        : rawSchema === '4.2'
          ? '4.2'
          : rawSchema === '4.1'
            ? '4.1'
            : rawSchema === '4.0'
              ? '4.0'
              : rawSchema === '3.0'
                ? '3.0'
                : rawSchema === '2.2'
                  ? '2.2'
                  : rawSchema === '2.1'
                    ? '2.1'
                    : rawSchema === '2.0'
                      ? '2.0'
                      : rawSchema === '1.0' || (!metaObj && Array.isArray(payload.positions))
                        ? '1.0'
                        : params.positions?.some((p) => p.schemaVersion === '4.4')
                          ? '4.4'
                          : params.positions?.some((p) => p.schemaVersion === '4.3')
                            ? '4.3'
                            : params.positions?.some((p) => p.schemaVersion === '4.2')
                              ? '4.2'
                              : params.positions?.some((p) => p.schemaVersion === '4.1')
                                ? '4.1'
                                : params.positions?.some((p) => p.schemaVersion === '4.0')
                                  ? '4.0'
                                  : params.positions?.some((p) => p.schemaVersion === '3.0')
                                    ? '3.0'
                                    : params.positions?.some((p) => p.schemaVersion === '2.2')
                                      ? '2.2'
                                      : params.positions?.some((p) => p.schemaVersion === '2.1')
                                        ? '2.1'
                                        : '2.0';

  const fromPositions = findPrimaryRealEngineFromPositions(params.positions);

  const metaName = asCleanStr(metaObj?.engineName) ?? asCleanStr(payload.engineName);
  const declaredEngineName =
    metaName && !metaName.includes('chess.js')
      ? metaName
      : fromPositions.engineName ?? null;

  const rawProviderCandidate =
    asCleanStr(metaObj?.provider) ??
    asCleanStr(payload.provider) ??
    fromPositions.provider ??
    params.defaultProvider;

  let provider = normalizeProviderName(rawProviderCandidate, params.defaultProvider);
  if (NON_ENGINE_AUX_SOURCES.has(provider) && fromPositions.provider) {
    provider = fromPositions.provider;
  }

  const engineDeclared = declaredEngineName !== null;
  const isLegacyServerPayload =
    schemaVersion === '1.0' && (provider === 'github-actions' || provider === 'leapcell');

  const posTablebaseCount = params.positions
    ? params.positions.filter((p) => p.tablebase !== null || p.source === 'lichess-tablebase').length
    : 0;
  const posRootChecksCount = params.positions
    ? params.positions.filter(
        (p) => p.playedMoveEvalMethod === 'root_moves' || (p.playedMoveScoreCpWhite !== null && p.playedMoveUci !== p.bestMoveUci),
      ).length
    : 0;
  const posThreatChecksCount = params.positions
    ? params.positions.filter((p) => p.threatMoveUci !== null || p.threatRefutationPv.length > 0).length
    : 0;

  return {
    schemaVersion,
    provider,
    engineName: declaredEngineName ?? UNDECLARED_ENGINE_LABEL,
    engineDeclared,
    engineAuthor: asCleanStr(metaObj?.engineAuthor) ?? asCleanStr(payload.engineAuthor),
    enginePathOrUrl:
      asCleanStr(metaObj?.enginePathOrUrl) ??
      asCleanStr(params.defaultUrl) ??
      (provider === 'github-actions'
        ? 'https://api.github.com (Actions Stockfish Runner)'
        : provider === 'chess-api-wss'
          ? 'wss://chess-api.com/v1'
          : provider === 'chess-api-rest'
            ? 'https://chess-api.com/v1'
            : provider === 'lichess-cloud' || provider === 'lichess-cloud-eval'
              ? 'https://lichess.org/api/cloud-eval'
              : provider === 'lichess-tablebase'
                ? 'https://tablebase.lichess.ovh/standard'
                : provider === 'stockfish-online'
                  ? 'https://stockfish.online/api/s/v2.php'
                  : 'local-browser'),
    architecture:
      asCleanStr(metaObj?.architecture) ??
      asCleanStr(metaObj?.machine) ??
      asCleanStr(payload.architecture) ??
      asCleanStr((payload as RawEngineMetaInput).machine),
    scriptRev: asPositiveNum(metaObj?.scriptRev) ?? asPositiveNum(payload.scriptRev),
    threads: asPositiveNum(metaObj?.threads),
    hashMB: asPositiveNum(metaObj?.hashMB),
    pass1Depth: asPositiveNum(metaObj?.pass1Depth) ?? asPositiveNum(payload.pass1Depth ?? payload.baseDepth),
    pass2Depth: asPositiveNum(metaObj?.pass2Depth) ?? asPositiveNum(payload.pass2Depth ?? payload.deepDepth),
    pass1AvgDepth: asPositiveNum(metaObj?.pass1AvgDepth) ?? asPositiveNum(payload.pass1AvgDepth),
    pass2AvgDepth: asPositiveNum(metaObj?.pass2AvgDepth) ?? asPositiveNum(payload.pass2AvgDepth),
    multiPVPass1: asPositiveNum(metaObj?.multiPVPass1) ?? asPositiveNum(payload.multiPVPass1),
    multiPVPass2: asPositiveNum(metaObj?.multiPVPass2) ?? asPositiveNum(payload.multiPVPass2),
    backwardPass:
      typeof metaObj?.backwardPass === 'boolean'
        ? metaObj.backwardPass
        : typeof payload.backwardPass === 'boolean'
          ? payload.backwardPass
          : undefined,
    timeLimitedCount:
      asPositiveNum(metaObj?.timeLimitedCount) ?? asPositiveNum(payload.timeLimitedCount),
    confidenceBreakdown: (() => {
      const rawCb = metaObj?.confidenceBreakdown ?? payload.confidenceBreakdown;
      if (!rawCb || typeof rawCb !== 'object') return null;
      const obj = rawCb as Record<string, unknown>;
      return {
        high: asPositiveNum(obj.high) ?? 0,
        medium: asPositiveNum(obj.medium) ?? 0,
        volatile: asPositiveNum(obj.volatile) ?? 0,
      } satisfies ConfidenceBreakdown;
    })(),
    targetDepth:
      asPositiveNum(metaObj?.targetDepth) ??
      params.targetDepth ??
      asPositiveNum(payload.deepDepth ?? payload.depth),
    multiPVRequested: asPositiveNum(metaObj?.multiPVRequested) ?? params.multiPVRequested ?? null,
    tablebaseLookups:
      asPositiveNum(metaObj?.tablebaseLookups) ??
      asPositiveNum(payload.tablebaseLookups) ??
      (posTablebaseCount > 0
        ? posTablebaseCount
        : schemaVersion === '4.4' || schemaVersion === '4.3' || schemaVersion === '4.2' || schemaVersion === '4.1' || schemaVersion === '4.0' || schemaVersion === '3.0' || schemaVersion === '2.2'
          ? 0
          : null),
    tablebaseStats: parseTablebaseStats(
      metaObj?.tablebaseStats ?? (payload as RawEngineMetaInput).tablebaseStats,
      params.positions,
      posTablebaseCount,
    ),
    rootMoveChecks:
      asPositiveNum(metaObj?.rootMoveChecks) ??
      asPositiveNum(payload.rootMoveChecks ?? payload.rootMoveEvalsCount) ??
      (posRootChecksCount > 0
        ? posRootChecksCount
        : schemaVersion === '4.4' || schemaVersion === '4.3' || schemaVersion === '4.2' || schemaVersion === '4.1' || schemaVersion === '4.0' || schemaVersion === '3.0' || schemaVersion === '2.2'
          ? 0
          : null),
    threatChecks:
      asPositiveNum(metaObj?.threatChecks) ??
      asPositiveNum(payload.threatChecks) ??
      (posThreatChecksCount > 0
        ? posThreatChecksCount
        : schemaVersion === '4.4' || schemaVersion === '4.3' || schemaVersion === '4.2' || schemaVersion === '4.1' || schemaVersion === '4.0' || schemaVersion === '3.0' || schemaVersion === '2.2'
          ? 0
          : null),
    jobId: asCleanStr(metaObj?.jobId) ?? asCleanStr(payload.jobId) ?? params.jobId ?? null,
    runId: asCleanStr(metaObj?.runId) ?? asCleanStr(payload.runId),
    commitSha: asCleanStr(metaObj?.commitSha) ?? asCleanStr(payload.commitSha),
    analyzedAt: asPositiveNum(metaObj?.analyzedAt) ?? asPositiveNum(payload.createdAt) ?? Date.now(),
    durationMs: asPositiveNum(metaObj?.durationMs) ?? params.durationMs ?? null,
    pass2SkippedDecidedCount: asPositiveNum(metaObj?.pass2SkippedDecidedCount),
    adaptiveThrottleUsed:
      typeof metaObj?.adaptiveThrottleUsed === 'boolean'
        ? metaObj.adaptiveThrottleUsed
        : typeof (payload as RawEngineMetaInput).adaptiveThrottleUsed === 'boolean'
          ? Boolean((payload as RawEngineMetaInput).adaptiveThrottleUsed)
          : undefined,
    adaptiveThrottleReason:
      asCleanStr(metaObj?.adaptiveThrottleReason) ??
      asCleanStr((payload as RawEngineMetaInput).adaptiveThrottleReason),
    adaptiveThrottleCount: asPositiveNum(metaObj?.adaptiveThrottleCount),
    nodeMode:
      typeof metaObj?.nodeMode === 'boolean'
        ? metaObj.nodeMode
        : typeof (payload as RawEngineMetaInput).nodeMode === 'boolean'
          ? Boolean((payload as RawEngineMetaInput).nodeMode)
          : schemaVersion === '4.4' || schemaVersion === '4.3'
            ? true
            : undefined,
    pass1Nodes:
      asPositiveNum(metaObj?.pass1Nodes) ??
      asPositiveNum((payload as RawEngineMetaInput).pass1Nodes),
    pass2Nodes:
      asPositiveNum(metaObj?.pass2Nodes) ??
      asPositiveNum((payload as RawEngineMetaInput).pass2Nodes),
    nodesMin:
      asPositiveNum(metaObj?.nodesMin) ??
      asPositiveNum((payload as RawEngineMetaInput).nodesMin),
    nodesMedian:
      asPositiveNum(metaObj?.nodesMedian) ??
      asPositiveNum((payload as RawEngineMetaInput).nodesMedian),
    nodesMax:
      asPositiveNum(metaObj?.nodesMax) ??
      asPositiveNum((payload as RawEngineMetaInput).nodesMax),
    nodesCoefficientOfVariation:
      asPositiveNum(metaObj?.nodesCoefficientOfVariation) ??
      asPositiveNum((payload as RawEngineMetaInput).nodesCoefficientOfVariation),
    cloudEvalStats: (() => {
      const rawCe = metaObj?.cloudEvalStats ?? (payload as RawEngineMetaInput).cloudEvalStats;
      if (!rawCe || typeof rawCe !== 'object') return null;
      const obj = rawCe as Record<string, unknown>;
      return {
        queries: asPositiveNum(obj.queries) ?? 0,
        hits: asPositiveNum(obj.hits) ?? 0,
        misses: asPositiveNum(obj.misses) ?? 0,
        rejectedLowDepthOrIllegal: asPositiveNum(obj.rejectedLowDepthOrIllegal) ?? 0,
        rateLimited: asPositiveNum(obj.rateLimited) ?? 0,
        errors: asPositiveNum(obj.errors) ?? 0,
      } satisfies CloudEvalStats;
    })(),
    mode: asCleanStr(metaObj?.mode) ?? asCleanStr((payload as RawEngineMetaInput).mode),
    noCloudEval:
      typeof metaObj?.noCloudEval === 'boolean'
        ? metaObj.noCloudEval
        : typeof (payload as RawEngineMetaInput).noCloudEval === 'boolean'
          ? Boolean((payload as RawEngineMetaInput).noCloudEval)
          : undefined,
    noTablebase:
      typeof metaObj?.noTablebase === 'boolean'
        ? metaObj.noTablebase
        : typeof (payload as RawEngineMetaInput).noTablebase === 'boolean'
          ? Boolean((payload as RawEngineMetaInput).noTablebase)
          : undefined,
    hashClearedBetweenGames:
      typeof metaObj?.hashClearedBetweenGames === 'boolean'
        ? metaObj.hashClearedBetweenGames
        : typeof (payload as RawEngineMetaInput).hashClearedBetweenGames === 'boolean'
          ? Boolean((payload as RawEngineMetaInput).hashClearedBetweenGames)
          : undefined,
    legacyWarningAr: isLegacyServerPayload
      ? 'نتيجة بإصدار مخطط قديم 1.0 — هوية محرك Stockfish وتفاصيل العقد غير متوفرة حتى يتم تحديث scripts/analyze_pgn.py'
      : undefined,
  };
}

export function computeSourceDistribution(
  positions: NormalizedPositionEval[],
): SourceDistributionItem[] {
  const counts = new Map<string, number>();
  const total = positions.length;
  for (const p of positions) {
    const key = normalizeProviderName(p.source, 'unknown');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const list: SourceDistributionItem[] = [];
  for (const [source, count] of counts.entries()) {
    list.push({
      source,
      labelAr: PROVIDER_AR_LABELS[source] ?? source,
      count,
      percent: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
    });
  }
  list.sort((a, b) => b.count - a.count);
  return list;
}

export function computeComputeStats(positions: NormalizedPositionEval[]): ComputeStatsSummary {
  const nonTerminal = positions.filter(
    (p) => !p.isTerminal && p.source !== 'opening-book' && p.source !== 'book',
  );
  const depths = nonTerminal
    .map((p) => p.depth)
    .filter((d): d is number => d !== null && Number.isFinite(d) && d < 90);
  const nodesArr = nonTerminal
    .map((p) => p.nodes)
    .filter((n): n is number => n !== null && Number.isFinite(n) && n > 0);
  const npsArr = nonTerminal
    .map((p) => p.nps)
    .filter((n): n is number => n !== null && Number.isFinite(n) && n > 0);
  const timeArr = nonTerminal
    .map((p) => p.timeMs)
    .filter((t): t is number => t !== null && Number.isFinite(t) && t >= 0);

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 10) / 10 : null;

  return {
    minDepth: depths.length > 0 ? Math.min(...depths) : null,
    avgDepth: avg(depths),
    maxDepth: depths.length > 0 ? Math.max(...depths) : null,
    avgNodes: avg(nodesArr),
    avgNps: avg(npsArr),
    avgTimeMs: avg(timeArr),
  };
}
