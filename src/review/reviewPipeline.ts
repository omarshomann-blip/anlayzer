import { Chess } from 'chess.js';
import type {
  AnalysisRouteMode,
  AnalyzedMove,
  GameAnalysisResult,
  MoveClassification,
  PieceColor,
  PositionEval,
  SourceBreakdown,
} from '../types/chess';
import { ParsedGame } from '../engine/chessLogic';
import { extractTacticalTags } from '../engine/tacticalTags';
import { emptyCounts } from '../engine/evalMath';
import {
  buildEngineMetadata,
  computeComputeStats,
  computeSourceDistribution,
  UNDECLARED_ENGINE_LABEL,
} from './engineMeta';
import { CLASSIFICATION_PRESETS, classifyMoveDeterministically } from './classifier';
import {
  computeCalibratedMoveAccuracy,
  computeDetailedPlayerAccuracy,
  computeLichessMoveAccuracy,
  computeMoveWinAndCpLoss,
  detectStrictGamePhase,
} from './math';
import { normalizeExistingPositionEval, normalizeRawServerPosition } from './normalizer';
import { traceGameOpeningBook } from './openingBook';
import { runFourteenAuditChecks } from './auditor';
import type {
  ClassificationPresetId,
  ComprehensiveReviewReport,
  NormalizedPositionEval,
  PlayerReviewSummary,
  ReviewAccuracyPreferences,
  ReviewMoveRecord,
} from './types';

const PRESET_STORAGE_KEY = 'chess_classification_preset_v1';
const ACCURACY_PREFS_STORAGE_KEY = 'chess_accuracy_prefs_v1';

export const DEFAULT_ACCURACY_PREFERENCES: ReviewAccuracyPreferences = {
  excludeBookFromAccuracy: true,
  accuracyFormula: 'calibrated',
};

export function loadClassificationPreset(): ClassificationPresetId {
  if (typeof localStorage === 'undefined') return 'standard';
  try {
    const val = localStorage.getItem(PRESET_STORAGE_KEY);
    if (val === 'standard' || val === 'strict' || val === 'lenient') return val;
    return 'standard';
  } catch {
    return 'standard';
  }
}

export function saveClassificationPreset(preset: ClassificationPresetId): void {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, preset);
  } catch {
    // ignore storage errors
  }
}

export function loadAccuracyPreferences(): ReviewAccuracyPreferences {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_ACCURACY_PREFERENCES };
  try {
    const raw = localStorage.getItem(ACCURACY_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_ACCURACY_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<ReviewAccuracyPreferences>;
    return {
      excludeBookFromAccuracy:
        typeof parsed.excludeBookFromAccuracy === 'boolean'
          ? parsed.excludeBookFromAccuracy
          : true,
      accuracyFormula:
        parsed.accuracyFormula === 'lichess' ? 'lichess' : 'calibrated',
    };
  } catch {
    return { ...DEFAULT_ACCURACY_PREFERENCES };
  }
}

export function saveAccuracyPreferences(prefs: ReviewAccuracyPreferences): void {
  try {
    localStorage.setItem(ACCURACY_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

function buildStrictPlayerSummary(
  name: string,
  color: PieceColor,
  allMoves: ReviewMoveRecord[],
  winWhiteSeries: number[],
  accuracyBlocked: boolean,
  preferences: ReviewAccuracyPreferences,
): PlayerReviewSummary {
  const playerMoves = allMoves.filter((m) => m.color === color);
  const counts = emptyCounts();
  let forcedCount = 0;
  let winLossSum = 0;
  let validLossCount = 0;

  for (const m of playerMoves) {
    counts[m.classification]++;
    if (m.forced) forcedCount++;
    if (m.winLoss !== null && (!preferences.excludeBookFromAccuracy || !m.isBook) && !m.forced) {
      winLossSum += m.winLoss;
      validLossCount++;
    }
  }

  const comparison = computeDetailedPlayerAccuracy({
    playerMoves,
    allWinWhiteSeries: winWhiteSeries,
    preferences,
    accuracyBlocked,
  });

  const activeAccuracy =
    preferences.accuracyFormula === 'lichess'
      ? comparison.lichessAccuracy
      : comparison.calibratedAccuracy;

  return {
    name,
    color,
    accuracy: activeAccuracy,
    lichessAccuracy: comparison.lichessAccuracy,
    acpl: comparison.acpl,
    openingAccuracy: comparison.opening.accuracy,
    middlegameAccuracy: comparison.middlegame.accuracy,
    endgameAccuracy: comparison.endgame.accuracy,
    openingMoves: comparison.opening.moveCount,
    middlegameMoves: comparison.middlegame.moveCount,
    endgameMoves: comparison.endgame.moveCount,
    counts,
    forcedCount,
    avgWinLoss:
      !accuracyBlocked && validLossCount > 0
        ? Math.round((winLossSum / validLossCount) * 10) / 10
        : null,
    accuracyComparison: comparison,
  };
}

export interface RunComprehensiveReviewInput {
  game: ParsedGame;
  /** Either raw v2.1/v2.0/v1.0 server JSON positions OR normalized/legacy PositionEval[] */
  rawServerPayload?: Record<string, unknown> | null;
  browserEvals?: Array<PositionEval | undefined>;
  defaultProvider: string;
  defaultUrl?: string;
  targetDepth?: number | null;
  multiPVRequested?: number | null;
  jobId?: string | null;
  durationMs?: number | null;
  presetId?: ClassificationPresetId;
  accuracyPreferences?: ReviewAccuracyPreferences;
}

/**
 * Unified Schema 2.1 processing pipeline: every analysis source (GitHub Actions, Leapcell, Direct Cloud, Cache)
 * runs through Normalizer -> OpeningBook -> Math (CAPS/Lichess/ACPL) -> Classifier -> 14-Check Auditor.
 */
export function runComprehensiveReview(
  input: RunComprehensiveReviewInput,
): ComprehensiveReviewReport {
  const { game } = input;
  const presetId = input.presetId ?? loadClassificationPreset();
  const accuracyPreferences = input.accuracyPreferences ?? loadAccuracyPreferences();
  const thresholds = CLASSIFICATION_PRESETS[presetId];
  const expectedFens = [game.initialFen, ...game.steps.map((s) => s.fenAfter)];

  const rawPayload = input.rawServerPayload ?? null;
  const rawPositionsArr =
    rawPayload && Array.isArray(rawPayload.positions)
      ? (rawPayload.positions as Array<Record<string, unknown>>)
      : null;

  const serverEngineName =
    rawPayload &&
    typeof rawPayload.engineMeta === 'object' &&
    rawPayload.engineMeta !== null &&
    typeof (rawPayload.engineMeta as Record<string, unknown>).engineName === 'string'
      ? ((rawPayload.engineMeta as Record<string, unknown>).engineName as string)
      : rawPayload && typeof rawPayload.engineName === 'string'
        ? rawPayload.engineName
        : null;

  const normalizedPositions: NormalizedPositionEval[] = expectedFens.map((fen, idx) => {
    if (rawPositionsArr) {
      const candidate =
        rawPositionsArr.find(
          (item) => typeof item?.index === 'number' && item.index === idx,
        ) ?? rawPositionsArr[idx];
      if (candidate && typeof candidate === 'object') {
        return normalizeRawServerPosition(
          candidate,
          fen,
          idx,
          input.defaultProvider,
          serverEngineName,
        );
      }
      return normalizeExistingPositionEval(undefined, fen, idx);
    }
    return normalizeExistingPositionEval(input.browserEvals?.[idx], fen, idx);
  });

  const sanHistory = game.steps.map((s) => s.san);
  const fensAfter = game.steps.map((s) => s.fenAfter);
  const bookTrace = traceGameOpeningBook(fensAfter, sanHistory);

  const moveRecords: ReviewMoveRecord[] = [];
  for (let i = 0; i < game.steps.length; i++) {
    const step = game.steps[i];
    const evalBefore = normalizedPositions[i];
    const evalAfter = normalizedPositions[i + 1];
    const isBook = bookTrace.bookFlags[i];
    const bookEntry = bookTrace.perPlyEntry[i];

    let legalMovesCount = 2;
    try {
      legalMovesCount = new Chess(step.fenBefore).moves().length;
    } catch {
      legalMovesCount = 2;
    }

    const strictPhase = detectStrictGamePhase(step.fenBefore, step.ply, isBook);

    if (!evalBefore.valid || !evalAfter.valid || evalBefore.winWhite === null || evalAfter.winWhite === null) {
      moveRecords.push({
        ply: step.ply,
        moveNumber: step.moveNumber,
        color: step.color,
        san: step.san,
        uci: step.uci,
        from: step.from,
        to: step.to,
        promotion: step.promotion,
        piece: step.piece,
        captured: step.captured,
        flags: step.flags,
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        phase: strictPhase,
        legalMovesCount,
        forced: legalMovesCount === 1,
        isBook,
        openingEco: bookEntry?.eco,
        openingNameAr: bookEntry?.nameAr,
        openingNameEn: bookEntry?.nameEn,
        classification: isBook ? 'book' : 'good',
        classificationReasonAr: 'تقييم مفقود أو غير صالح — تم إيقاف التصنيف والحساب لهذه النقلة بدون تصفير صامت.',
        evalBefore,
        evalAfter,
        winBefore: null,
        winAfter: null,
        rawWinDelta: null,
        winLoss: null,
        bestScoreCpWhite: evalBefore.bestScoreCpWhite ?? evalBefore.cpWhite,
        playedMoveScoreCpWhite: evalBefore.playedMoveScoreCpWhite,
        cpLoss: null,
        usedRootMoveTree: false,
        horizonProtected: false,
        calibratedMoveAccuracy: null,
        lichessMoveAccuracy: null,
        moveAccuracy: null,
        materialDeltaAfter: 0,
        bestMoveUci: evalBefore.bestMoveUci,
        bestMoveSan: evalBefore.bestMoveSan,
        pv1San: evalBefore.pvSan,
        pv2San: evalBefore.pv2San,
        pv3San: evalBefore.pv3San,
        explanationAr: 'بيانات التقييم ناقصة لهذه النقلة؛ لا يمكن احتساب دقتها بأمان.',
      });
      continue;
    }

    const lossResult = computeMoveWinAndCpLoss({
      evalBefore,
      evalAfter,
      mover: step.color,
      playedUci: step.uci,
    });

    const prevMove = moveRecords[i - 1];
    const opponentPrevWinLoss = prevMove?.winLoss ?? 0;

    const finalWinLoss = isBook ? 0 : lossResult.winLoss;
    const finalCpLoss = isBook ? 0 : lossResult.cpLoss;

    const clsResult = classifyMoveDeterministically({
      isBook,
      openingNameAr: bookEntry?.nameAr,
      legalMovesCount,
      mover: step.color,
      playedUci: step.uci,
      playedSan: step.san,
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      piece: step.piece,
      captured: step.captured,
      evalBefore,
      evalAfter,
      winBefore: lossResult.winBefore,
      winAfter: lossResult.winAfter,
      winLoss: finalWinLoss,
      cpLoss: finalCpLoss,
      opponentPrevWinLoss,
      thresholds,
    });

    const lichessMoveAcc = isBook ? 100 : computeLichessMoveAccuracy(finalWinLoss);
    const calibratedMoveAcc = isBook ? 100 : computeCalibratedMoveAccuracy(finalWinLoss, finalCpLoss);
    const selectedMoveAcc =
      accuracyPreferences.accuracyFormula === 'lichess' ? lichessMoveAcc : calibratedMoveAcc;

    moveRecords.push({
      ply: step.ply,
      moveNumber: step.moveNumber,
      color: step.color,
      san: step.san,
      uci: step.uci,
      from: step.from,
      to: step.to,
      promotion: step.promotion,
      piece: step.piece,
      captured: step.captured,
      flags: step.flags,
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      phase: strictPhase,
      legalMovesCount,
      forced: clsResult.forced,
      isBook,
      openingEco: bookEntry?.eco,
      openingNameAr: bookEntry?.nameAr,
      openingNameEn: bookEntry?.nameEn,
      classification: clsResult.classification,
      classificationReasonAr: clsResult.reasonAr,
      evalBefore,
      evalAfter,
      winBefore: lossResult.winBefore,
      winAfter: lossResult.winAfter,
      rawWinDelta: lossResult.rawWinDelta,
      winLoss: finalWinLoss,
      bestScoreCpWhite: lossResult.bestScoreCpWhite,
      playedMoveScoreCpWhite: lossResult.playedMoveScoreCpWhite,
      cpLoss: finalCpLoss,
      usedRootMoveTree: lossResult.usedRootMoveTree,
      horizonProtected: isBook ? false : lossResult.horizonProtected,
      calibratedMoveAccuracy: calibratedMoveAcc,
      lichessMoveAccuracy: lichessMoveAcc,
      moveAccuracy: selectedMoveAcc,
      materialDeltaAfter: clsResult.materialDeltaAfter,
      bestMoveUci: evalBefore.bestMoveUci,
      bestMoveSan: evalBefore.bestMoveSan,
      pv1San: evalBefore.pvSan,
      pv2San: evalBefore.pv2San,
      pv3San: evalBefore.pv3San,
      explanationAr: clsResult.explanationAr,
    });
  }

  const anyInvalidPosition = normalizedPositions.some((p) => !p.valid);
  const winWhiteSeries = normalizedPositions.map((p) => p.winWhite ?? 50);

  const whiteSummary = buildStrictPlayerSummary(
    game.headers.White || 'الأبيض',
    'w',
    moveRecords,
    winWhiteSeries,
    anyInvalidPosition,
    accuracyPreferences,
  );
  const blackSummary = buildStrictPlayerSummary(
    game.headers.Black || 'الأسود',
    'b',
    moveRecords,
    winWhiteSeries,
    anyInvalidPosition,
    accuracyPreferences,
  );

  const criticalPlies = moveRecords
    .filter(
      (m) =>
        m.classification === 'brilliant' ||
        m.classification === 'great' ||
        m.classification === 'miss' ||
        m.classification === 'mistake' ||
        m.classification === 'blunder',
    )
    .map((m) => m.ply);

  const engineMeta = buildEngineMetadata({
    rawPayload,
    defaultProvider: input.defaultProvider,
    defaultUrl: input.defaultUrl,
    targetDepth: input.targetDepth,
    multiPVRequested: input.multiPVRequested,
    jobId: input.jobId,
    durationMs: input.durationMs,
    positions: normalizedPositions,
  });

  const sourceDistribution = computeSourceDistribution(normalizedPositions);
  const computeStats = computeComputeStats(normalizedPositions);

  const audit = runFourteenAuditChecks({
    expectedFens,
    positions: normalizedPositions,
    moves: moveRecords,
    whiteSummary,
    blackSummary,
    engineMeta,
    criticalPlies,
    pgnValid: game.steps.length > 0,
  });

  return {
    schemaVersion: engineMeta.schemaVersion,
    id: `review_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    pgn: game.pgn,
    initialFen: game.initialFen,
    headers: {
      ...game.headers,
      ECO: game.headers.ECO || bookTrace.eco,
      Opening: game.headers.Opening || bookTrace.nameAr,
    },
    opening: {
      eco: bookTrace.eco,
      nameAr: bookTrace.nameAr,
      nameEn: bookTrace.nameEn,
      exitPly: bookTrace.exitPly,
      exitMoveSan: bookTrace.exitMoveSan,
    },
    presetId,
    accuracyPreferences,
    engineMeta,
    sourceDistribution,
    computeStats,
    positions: normalizedPositions,
    moves: moveRecords,
    white: whiteSummary,
    black: blackSummary,
    criticalPlies,
    audit,
  };
}

function mapProviderToSourceBreakdown(positions: NormalizedPositionEval[]): SourceBreakdown {
  const s: SourceBreakdown = {
    book: 0,
    cache: 0,
    pvReuse: 0,
    leapcell: 0,
    githubActions: 0,
    tablebase: 0,
    lichess: 0,
    chessApi: 0,
    stockfishOnline: 0,
  };
  for (const p of positions) {
    if (p.source === 'book' || p.source === 'opening-book') s.book++;
    else if (p.source === 'cache' || p.source === 'indexeddb-cache') s.cache++;
    else if (p.source === 'pv-reuse') s.pvReuse++;
    else if (p.source === 'leapcell') s.leapcell++;
    else if (p.source === 'github-actions') s.githubActions++;
    else if (p.source === 'tablebase' || p.source === 'lichess-tablebase' || p.source === 'local-terminal') s.tablebase++;
    else if (p.source === 'lichess' || p.source === 'lichess-cloud') s.lichess++;
    else if (p.source === 'chess-api' || p.source === 'chess-api-wss' || p.source === 'chess-api-rest') s.chessApi++;
    else if (p.source === 'stockfish-online') s.stockfishOnline++;
  }
  return s;
}

export function adaptReportToLegacyGameResult(
  report: ComprehensiveReviewReport,
  routeUsed: AnalysisRouteMode,
): GameAnalysisResult & { reviewReport: ComprehensiveReviewReport } {
  const legacyMoves: AnalyzedMove[] = report.moves.map((m) => {
    const scoreBefore = {
      cp: m.evalBefore.cpWhite,
      mate: m.evalBefore.mateWhite,
    };
    const scoreAfter = {
      cp: m.evalAfter.cpWhite,
      mate: m.evalAfter.mateWhite,
    };
    const tacticalTags = extractTacticalTags({
      fenBefore: m.fenBefore,
      fenAfter: m.fenAfter,
      color: m.color,
      piece: m.piece,
      flags: m.flags,
      san: m.san,
      scoreBefore,
      scoreAfter,
      afterPvUci: m.evalAfter.pv,
    });
    return {
      ply: m.ply,
      moveNumber: m.moveNumber,
      color: m.color,
      san: m.san,
      uci: m.uci,
      from: m.from,
      to: m.to,
      promotion: m.promotion,
      piece: m.piece,
      captured: m.captured,
      flags: m.flags,
      fenBefore: m.fenBefore,
      fenAfter: m.fenAfter,
      phase: m.phase,
      classification: m.classification,
      openingName: m.openingNameAr,
      openingEco: m.openingEco,
      scoreBefore,
      scoreAfter,
      winBefore: m.winBefore ?? 50,
      winAfter: m.winAfter ?? 50,
      winLoss: m.winLoss ?? 0,
      moveAccuracy: m.moveAccuracy ?? 0,
      bestMoveUci: m.bestMoveUci,
      bestMoveSan: m.bestMoveSan,
      bestPvUci: m.evalBefore.pv,
      bestPvSan: m.pv1San,
      threatUci: m.evalAfter.bestMoveUci,
      threatSan: m.evalAfter.bestMoveSan,
      afterPvUci: m.evalAfter.pv,
      afterPvSan: m.evalAfter.pvSan,
      tacticalTags,
    };
  });

  const p0 = report.positions[0];
  const startEval: PositionEval = {
    fen: report.initialFen,
    depth: p0?.depth ?? 14,
    source: 'book',
    lines: (p0?.lines ?? []).map((l) => ({
      multipv: l.multipv,
      depth: l.depth,
      score: { cp: l.cpWhite, mate: l.mateWhite },
      movesUci: l.movesUci,
      movesSan: l.movesSan,
    })),
    bestMoveUci: p0?.bestMoveUci ?? null,
    bestMoveSan: p0?.bestMoveSan ?? null,
    score: { cp: p0?.cpWhite ?? null, mate: p0?.mateWhite ?? null },
    whiteWinPercent: p0?.winWhite ?? 50,
  };

  const toPlayerCounts = (c: Record<MoveClassification, number>) => ({ ...c });

  return {
    id: report.id,
    createdAt: report.createdAt,
    depth: report.computeStats.maxDepth ?? report.engineMeta.targetDepth ?? 14,
    initialFen: report.initialFen,
    pgn: report.pgn,
    headers: report.headers,
    openingName: report.opening.nameAr,
    openingEco: report.opening.eco,
    moves: legacyMoves,
    startEval,
    white: {
      name: report.white.name,
      accuracy: report.white.accuracy ?? 0,
      phaseAccuracy: {
        opening: report.white.openingAccuracy,
        middlegame: report.white.middlegameAccuracy,
        endgame: report.white.endgameAccuracy,
      },
      counts: toPlayerCounts(report.white.counts),
      avgWinLoss: report.white.avgWinLoss ?? 0,
    },
    black: {
      name: report.black.name,
      accuracy: report.black.accuracy ?? 0,
      phaseAccuracy: {
        opening: report.black.openingAccuracy,
        middlegame: report.black.middlegameAccuracy,
        endgame: report.black.endgameAccuracy,
      },
      counts: toPlayerCounts(report.black.counts),
      avgWinLoss: report.black.avgWinLoss ?? 0,
    },
    criticalPlies: report.criticalPlies,
    sources: mapProviderToSourceBreakdown(report.positions),
    routeUsed,
    elapsedMs: report.engineMeta.durationMs ?? undefined,
    reviewReport: report,
  };
}

void UNDECLARED_ENGINE_LABEL;
