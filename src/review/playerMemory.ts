import type { GameAnalysisResult, GamePhase } from '../types/chess';

export interface PlayerTrendPoint {
  gameId: string;
  label: string;
  analyzedAt: number;
  caps: number | null;
  acpl: number | null;
  opponent: string;
}

export interface ProMetricAverageSummary {
  criticalAccuracy: number | null;
  conversionEfficiency: number | null;
  punishRate: number | null;
  defensiveResilience: number | null;
  practicalErrorCost: number | null;
}

export interface TacticalPatternStat {
  tagId: string;
  labelAr: string;
  count: number;
}

export interface OpeningPerformanceRow {
  eco: string;
  nameAr: string;
  gamesCount: number;
  avgCaps: number | null;
}

export interface PlayerMemorySummary {
  username: string;
  availableUsernames: string[];
  gamesMatched: number;
  avgCaps: number | null;
  avgAcpl: number | null;
  trend: PlayerTrendPoint[];
  proMetricsAvg: ProMetricAverageSummary;
  weakestPhase: GamePhase | null;
  weakestPhaseLabelAr: string;
  weakestPhaseAvgAccuracy: number | null;
  topTacticalPatterns: TacticalPatternStat[];
  openings: OpeningPerformanceRow[];
}

const PHASE_LABELS_AR: Record<GamePhase, string> = {
  opening: 'الافتتاح',
  middlegame: 'وسط اللعب',
  endgame: 'النهاية',
};

const TACTIC_LABELS_AR: Record<string, string> = {
  fork: 'شوكة',
  pin: 'تثبيت',
  skewer: 'سيخ',
  discoveredAttack: 'هجوم مكشوف',
  discoveredCheck: 'كش مكشوف',
  hangingPiece: 'قطعة معلّقة',
  trappedPiece: 'قطعة محاصرة',
  backRankMate: 'مات الصف الأخير',
  deflection: 'إلهاء المدافع',
  attraction: 'جذب الملك/القطعة',
  overloaded: 'مدافع مثقل',
  sacrifice: 'تضحية',
  promotion: 'ترقية بيدق',
  advancedPawn: 'بيدق متقدم',
  mateThreat: 'تهديد مات',
  checkmatePattern: 'نمط مات',
  tablebaseBlunder: 'خطأ نهايات جدولية',
};

function mean(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

export function inferPlayerUsernames(games: GameAnalysisResult[]): string[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const g of games) {
    for (const rawName of [g?.white?.name, g?.black?.name]) {
      const clean = (rawName || '').trim();
      if (!clean || clean === 'الأبيض' || clean === 'الأسود' || clean === '?') continue;
      const key = clean.toLowerCase();
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { label: clean, count: 1 });
      }
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .map((item) => item.label);
}

export function buildPlayerMemorySummary(
  games: GameAnalysisResult[],
  selectedUsername?: string | null,
): PlayerMemorySummary {
  const availableUsernames = inferPlayerUsernames(games);
  const chosen =
    (selectedUsername && selectedUsername.trim()) ||
    availableUsernames[0] ||
    '';
  const targetKey = chosen.toLowerCase();

  const sortedGames = [...games].sort(
    (a, b) => (a?.createdAt ?? 0) - (b?.createdAt ?? 0),
  );
  const trend: PlayerTrendPoint[] = [];
  const capsAll: number[] = [];
  const acplAll: number[] = [];

  const pmCritical: number[] = [];
  const pmConversion: number[] = [];
  const pmPunish: number[] = [];
  const pmDefense: number[] = [];
  const pmCost: number[] = [];

  const phaseAccs: Record<GamePhase, number[]> = {
    opening: [],
    middlegame: [],
    endgame: [],
  };

  const tacticCounts = new Map<string, number>();
  const openingBuckets = new Map<
    string,
    { eco: string; nameAr: string; gamesCount: number; capsValues: number[] }
  >();

  let matchedCount = 0;

  for (const game of sortedGames) {
    if (!game) continue;
    const wName = (game.white?.name ?? '').trim();
    const bName = (game.black?.name ?? '').trim();
    const wMatch = wName.toLowerCase() === targetKey;
    const bMatch = bName.toLowerCase() === targetKey;
    const matchAll = !targetKey;
    const side: 'w' | 'b' | null = matchAll
      ? 'w'
      : wMatch
        ? 'w'
        : bMatch
          ? 'b'
          : null;
    if (!side) continue;
    matchedCount += 1;

    const sideKey = side === 'w' ? 'white' : 'black';
    const report = game.reviewReport;
    const reportSide = report?.[sideKey];
    const legacySide = game[sideKey];
    const capsVal =
      reportSide?.calibratedAccuracy ??
      reportSide?.accuracyComparison?.calibratedAccuracy ??
      reportSide?.accuracy ??
      legacySide?.accuracy ??
      null;
    const acplVal = reportSide?.acpl ?? null;

    if (typeof capsVal === 'number' && Number.isFinite(capsVal)) capsAll.push(capsVal);
    if (typeof acplVal === 'number' && Number.isFinite(acplVal)) acplAll.push(acplVal);

    trend.push({
      gameId: game.id,
      label: `#${matchedCount}`,
      analyzedAt: game.createdAt ?? 0,
      caps: typeof capsVal === 'number' && Number.isFinite(capsVal) ? Math.round(capsVal * 10) / 10 : null,
      acpl: typeof acplVal === 'number' && Number.isFinite(acplVal) ? Math.round(acplVal * 10) / 10 : null,
      opponent: side === 'w' ? (bName || '—') : (wName || '—'),
    });

    // Phase accuracies
    const opAcc = reportSide?.openingAccuracy ?? legacySide?.phaseAccuracy?.opening ?? null;
    const mdAcc = reportSide?.middlegameAccuracy ?? legacySide?.phaseAccuracy?.middlegame ?? null;
    const egAcc = reportSide?.endgameAccuracy ?? legacySide?.phaseAccuracy?.endgame ?? null;
    if (typeof opAcc === 'number' && Number.isFinite(opAcc)) phaseAccs.opening.push(opAcc);
    if (typeof mdAcc === 'number' && Number.isFinite(mdAcc)) phaseAccs.middlegame.push(mdAcc);
    if (typeof egAcc === 'number' && Number.isFinite(egAcc)) phaseAccs.endgame.push(egAcc);

    // Pro metrics (5 metrics)
    const pm = report?.proMetrics?.[sideKey];
    if (pm) {
      if (
        !pm.criticalAccuracy?.insufficientSample &&
        typeof pm.criticalAccuracy?.accuracy === 'number'
      ) {
        pmCritical.push(pm.criticalAccuracy.accuracy);
      }
      if (
        !pm.conversionEfficiency?.insufficientSample &&
        typeof pm.conversionEfficiency?.conversionRate === 'number'
      ) {
        pmConversion.push(pm.conversionEfficiency.conversionRate);
      }
      if (!pm.punishRate?.insufficientSample && typeof pm.punishRate?.rate === 'number') {
        pmPunish.push(pm.punishRate.rate);
      }
      if (
        !pm.defensiveResilience?.insufficientSample &&
        typeof pm.defensiveResilience?.top2Rate === 'number'
      ) {
        pmDefense.push(pm.defensiveResilience.top2Rate);
      }
      if (typeof pm.practicalErrorCost?.total === 'number') {
        pmCost.push(pm.practicalErrorCost.total);
      }
    }

    // Tactical error patterns causing losses for this player
    if (Array.isArray(report?.moves)) {
      for (const mv of report.moves) {
        if (!mv || mv.color !== side) continue;
        if (
          mv.classification === 'blunder' ||
          mv.classification === 'miss' ||
          mv.classification === 'mistake'
        ) {
          const tags = new Set<string>([
            ...(Array.isArray(mv.refutationTactics) ? mv.refutationTactics : []),
            ...(Array.isArray(mv.tacticTags)
              ? mv.tacticTags.filter((t) => t?.origin === 'refutation').map((t) => t.id)
              : []),
          ]);
          if (tags.size === 0 && mv.mateEvent === 'allowed_mate') {
            tags.add('mateThreat');
          }
          for (const tag of tags) {
            tacticCounts.set(tag, (tacticCounts.get(tag) ?? 0) + 1);
          }
        }
      }
    }

    // Openings table
    const eco = (report?.opening?.eco || game.headers?.ECO || '—').trim() || '—';
    const nameAr =
      (report?.opening?.nameAr || game.headers?.Opening || game.openingName || 'افتتاح غير مصنّف').trim() ||
      'افتتاح غير مصنّف';
    const bucketKey = `${eco}::${nameAr}`;
    const existing = openingBuckets.get(bucketKey);
    if (existing) {
      existing.gamesCount += 1;
      if (typeof capsVal === 'number' && Number.isFinite(capsVal)) existing.capsValues.push(capsVal);
    } else {
      openingBuckets.set(bucketKey, {
        eco,
        nameAr,
        gamesCount: 1,
        capsValues: typeof capsVal === 'number' && Number.isFinite(capsVal) ? [capsVal] : [],
      });
    }
  }

  let weakestPhase: GamePhase | null = null;
  let weakestPhaseAvgAccuracy: number | null = null;
  for (const ph of ['opening', 'middlegame', 'endgame'] as GamePhase[]) {
    const avg = mean(phaseAccs[ph]);
    if (avg === null) continue;
    if (weakestPhaseAvgAccuracy === null || avg < weakestPhaseAvgAccuracy) {
      weakestPhaseAvgAccuracy = avg;
      weakestPhase = ph;
    }
  }

  const topTacticalPatterns: TacticalPatternStat[] = [...tacticCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([tagId, count]) => ({
      tagId,
      labelAr: TACTIC_LABELS_AR[tagId] ?? tagId,
      count,
    }));

  const openings: OpeningPerformanceRow[] = [...openingBuckets.values()]
    .map((b) => ({
      eco: b.eco,
      nameAr: b.nameAr,
      gamesCount: b.gamesCount,
      avgCaps: mean(b.capsValues),
    }))
    .sort((a, b) => b.gamesCount - a.gamesCount || (b.avgCaps ?? 0) - (a.avgCaps ?? 0));

  return {
    username: chosen,
    availableUsernames,
    gamesMatched: matchedCount,
    avgCaps: mean(capsAll),
    avgAcpl: mean(acplAll),
    trend,
    proMetricsAvg: {
      criticalAccuracy: mean(pmCritical),
      conversionEfficiency: mean(pmConversion),
      punishRate: mean(pmPunish),
      defensiveResilience: mean(pmDefense),
      practicalErrorCost: mean(pmCost),
    },
    weakestPhase,
    weakestPhaseLabelAr: weakestPhase ? PHASE_LABELS_AR[weakestPhase] : '—',
    weakestPhaseAvgAccuracy,
    topTacticalPatterns,
    openings,
  };
}
