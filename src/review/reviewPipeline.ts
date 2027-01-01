import { Chess } from 'chess.js';
import type {
  AnalysisRouteMode,
  AnalyzedMove,
  GameAnalysisResult,
  GamePhase,
  MoveClassification,
  PieceColor,
  PositionEval,
  SourceBreakdown,
} from '../types/chess';
import { ParsedGame } from '../engine/chessLogic';
import { CLASSIFICATION_META, extractTacticalTags } from '../engine/tacticalTags';
import { emptyCounts } from '../engine/evalMath';
import {
  buildEngineMetadata,
  computeComputeStats,
  computeSourceDistribution,
  UNDECLARED_ENGINE_LABEL,
} from './engineMeta';
import { CLASSIFICATION_PRESETS, classifyMoveDeterministically } from './classifier';
import {
  computeBalancedMoveAccuracy,
  computeCalibratedMoveAccuracy,
  computeDetailedPlayerAccuracy,
  computeEstimatedPerformanceRatingWithNote,
  computeLichessMoveAccuracy,
  computeMoveWinAndCpLoss,
  detectStrictGamePhase,
  formatTablebaseVerdictAr,
  selectMoveAccuracyByFormula,
} from './math';
import { normalizeExistingPositionEval, normalizeRawServerPosition } from './normalizer';
import { type BackendOpeningPayload, traceGameOpeningBook } from './openingBook';
import { runSixteenAuditChecks } from './auditor';
import {
  buildThreeLineCoachCard,
  detectDeterministicTactics,
  summarizeGameTactics,
} from './tactics';
import type {
  ClassificationPresetId,
  ComprehensiveReviewReport,
  GameImprovementPoints,
  ImprovementPlayerFilter,
  NormalizedPositionEval,
  PlayerReviewSummary,
  ReviewAccuracyPreferences,
  ReviewMoveRecord,
  TrainableMoveItem,
} from './types';

const PRESET_STORAGE_KEY = 'chess_classification_preset_v1';
const ACCURACY_PREFS_STORAGE_KEY = 'chess_accuracy_prefs_v1';

export const DEFAULT_ACCURACY_PREFERENCES: ReviewAccuracyPreferences = {
  excludeBookFromAccuracy: true,
  accuracyFormula: 'lichess',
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
        parsed.accuracyFormula === 'calibrated'
          ? 'calibrated'
          : parsed.accuracyFormula === 'balanced'
            ? 'balanced'
            : 'lichess',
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
  opponentElo?: number | null,
): PlayerReviewSummary {
  const playerMoves = allMoves.filter((m) => m.color === color);
  const counts = emptyCounts();
  let forcedCount = 0;
  let winLossSum = 0;
  let validLossCount = 0;
  let lostOrMissedMateCount = 0;

  for (const m of playerMoves) {
    counts[m.classification]++;
    if (m.forced) forcedCount++;
    if (
      m.mateEvent === 'lost_mate_to_position' ||
      m.mateEvent === 'missed_mate'
    ) {
      lostOrMissedMateCount++;
    }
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

  const activeAccuracy = selectMoveAccuracyByFormula(
    preferences.accuracyFormula,
    comparison.calibratedAccuracy,
    comparison.balancedAccuracy,
    comparison.lichessAccuracy,
  );

  const ratingRes = computeEstimatedPerformanceRatingWithNote({
    overallAccuracy: activeAccuracy,
    openingAccuracy: comparison.opening.accuracy,
    middlegameAccuracy: comparison.middlegame.accuracy,
    endgameAccuracy: comparison.endgame.accuracy,
    acpl: comparison.acpl,
    evaluatedMovesCount: comparison.evaluatedMovesCount,
    accuracyBlocked,
    opponentElo,
    blunderCount: counts.blunder,
    mistakeCount: counts.mistake,
    missCount: counts.miss,
    lostOrMissedMateCount,
  });

  return {
    name,
    color,
    accuracy: activeAccuracy,
    balancedAccuracy: comparison.balancedAccuracy,
    lichessAccuracy: comparison.lichessAccuracy,
    estimatedRating: ratingRes.rating,
    estimatedRatingNoteAr: ratingRes.noteAr,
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

const PHASE_LABELS_AR: Record<GamePhase, string> = {
  opening: 'الافتتاح',
  middlegame: 'وسط اللعب',
  endgame: 'النهاية',
};

export function buildPlayerImprovementPoints(
  moves: ReviewMoveRecord[],
  whiteSummary: PlayerReviewSummary,
  blackSummary: PlayerReviewSummary,
  playerFilter: ImprovementPlayerFilter = 'all',
): GameImprovementPoints {
  const scopedMoves =
    playerFilter === 'white'
      ? moves.filter((m) => m.color === 'w')
      : playerFilter === 'black'
        ? moves.filter((m) => m.color === 'b')
        : moves;

  const phases: GamePhase[] = ['opening', 'middlegame', 'endgame'];
  let weakestPhase: GamePhase | null = null;
  let weakestPhaseAccuracy: number | null = null;

  for (const ph of phases) {
    const wAcc =
      ph === 'opening'
        ? whiteSummary.openingAccuracy
        : ph === 'middlegame'
          ? whiteSummary.middlegameAccuracy
          : whiteSummary.endgameAccuracy;
    const bAcc =
      ph === 'opening'
        ? blackSummary.openingAccuracy
        : ph === 'middlegame'
          ? blackSummary.middlegameAccuracy
          : blackSummary.endgameAccuracy;
    const rawVals =
      playerFilter === 'white'
        ? [wAcc]
        : playerFilter === 'black'
          ? [bAcc]
          : [wAcc, bAcc];
    const vals = rawVals.filter((v): v is number => v !== null && Number.isFinite(v));
    if (vals.length === 0) continue;
    const avg = Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * 10) / 10;
    if (weakestPhaseAccuracy === null || avg < weakestPhaseAccuracy) {
      weakestPhaseAccuracy = avg;
      weakestPhase = ph;
    }
  }

  const errorClasses: MoveClassification[] = ['blunder', 'miss', 'mistake', 'inaccuracy'];
  let mostFrequentErrorClass: MoveClassification | null = null;
  let mostFrequentErrorCount = 0;
  for (const cls of errorClasses) {
    const count = scopedMoves.filter((m) => m.classification === cls).length;
    if (count > mostFrequentErrorCount) {
      mostFrequentErrorCount = count;
      mostFrequentErrorClass = cls;
    }
  }

  const topTrainableMoves: TrainableMoveItem[] = scopedMoves
    .filter(
      (m) =>
        !m.isBook &&
        !m.forced &&
        errorClasses.includes(m.classification) &&
        m.bestMoveSan !== null &&
        m.bestMoveSan !== m.san,
    )
    .sort((a, b) => {
      const winDiff = (b.winLoss ?? 0) - (a.winLoss ?? 0);
      if (Math.abs(winDiff) >= 0.1) return winDiff;
      return Math.min(1000, b.cpLoss ?? 0) - Math.min(1000, a.cpLoss ?? 0);
    })
    .slice(0, 3)
    .map((m) => ({
      ply: m.ply,
      moveNumber: m.moveNumber,
      color: m.color,
      san: m.san,
      bestMoveSan: m.bestMoveSan,
      classification: m.classification,
      phase: m.phase,
      winLoss: Math.round((m.winLoss ?? 0) * 10) / 10,
      cpLoss: Math.min(1000, Math.round(m.cpLoss ?? 0)),
      line1Ar: m.coachCard.line1Ar,
      tacticLabelAr: m.tacticTags[0]?.labelAr ?? null,
    }));

  return {
    weakestPhase,
    weakestPhaseLabelAr: weakestPhase ? PHASE_LABELS_AR[weakestPhase] : null,
    weakestPhaseAccuracy,
    mostFrequentErrorClass,
    mostFrequentErrorLabelAr: mostFrequentErrorClass
      ? CLASSIFICATION_META[mostFrequentErrorClass].labelAr
      : null,
    mostFrequentErrorCount,
    topTrainableMoves,
  };
}

export interface RunComprehensiveReviewInput {
  game: ParsedGame;
  /** Either raw v3.0/v2.2/v2.1/v2.0/v1.0 server JSON positions OR normalized/legacy PositionEval[] */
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

function isServerV4ReportPayload(
  rawPayload: Record<string, unknown> | null,
): rawPayload is Record<string, unknown> & { report: Record<string, unknown> } {
  if (
    !rawPayload ||
    (rawPayload.schemaVersion !== '4.4' &&
      rawPayload.schemaVersion !== '4.3' &&
      rawPayload.schemaVersion !== '4.2' &&
      rawPayload.schemaVersion !== '4.1' &&
      rawPayload.schemaVersion !== '4.0')
  ) {
    return false;
  }
  const rep = rawPayload.report;
  if (!rep || typeof rep !== 'object') return false;
  const repObj = rep as Record<string, unknown>;
  return (
    Array.isArray(repObj.moves) &&
    typeof repObj.audit === 'object' &&
    repObj.audit !== null &&
    typeof repObj.white === 'object' &&
    repObj.white !== null &&
    typeof repObj.black === 'object' &&
    repObj.black !== null
  );
}

/**
 * Schema 4.0 Direct Dynamic Viewer Hydrator:
 * Uses Python's precomputed report numbers, classifications, 3-line Arabic explanations,
 * coachingBySide, and 18 audit checks as the single source of truth without recalculating locally.
 */
export function hydrateServerV4Report(
  rawPayload: Record<string, unknown> & { report: Record<string, unknown> },
  input: RunComprehensiveReviewInput,
  presetId: ClassificationPresetId,
  accuracyPreferences: ReviewAccuracyPreferences,
): ComprehensiveReviewReport {
  const { game } = input;
  const rep = rawPayload.report;
  const expectedFens = [game.initialFen, ...game.steps.map((s) => s.fenAfter)];
  const rawPositionsArr = Array.isArray(rawPayload.positions)
    ? (rawPayload.positions as Array<Record<string, unknown>>)
    : null;

  const serverEngineName =
    rawPayload.engineMeta &&
    typeof rawPayload.engineMeta === 'object' &&
    typeof (rawPayload.engineMeta as Record<string, unknown>).engineName === 'string'
      ? ((rawPayload.engineMeta as Record<string, unknown>).engineName as string)
      : null;

  const normalizedPositions: NormalizedPositionEval[] = expectedFens.map((fen, idx) => {
    if (rawPositionsArr) {
      const candidate =
        rawPositionsArr.find((item) => typeof item?.index === 'number' && item.index === idx) ??
        rawPositionsArr[idx];
      if (candidate && typeof candidate === 'object') {
        return normalizeRawServerPosition(
          candidate,
          fen,
          idx,
          input.defaultProvider,
          serverEngineName,
        );
      }
    }
    return normalizeExistingPositionEval(undefined, fen, idx);
  });

  const engineMeta = buildEngineMetadata({
    rawPayload,
    defaultProvider: input.defaultProvider,
    defaultUrl: input.defaultUrl,
    targetDepth: input.targetDepth ?? 17,
    multiPVRequested: input.multiPVRequested ?? 3,
    jobId: input.jobId,
    durationMs: input.durationMs,
    positions: normalizedPositions,
  });

  const rawMoves = rep.moves as Array<Record<string, unknown>>;
  const moveRecords: ReviewMoveRecord[] = rawMoves.map((rm, idx) => {
    const step = game.steps[idx];
    const ply = typeof rm.ply === 'number' ? rm.ply : (step?.ply ?? idx + 1);
    const evalBefore = normalizedPositions[ply - 1] ?? normalizedPositions[0];
    const evalAfter = normalizedPositions[ply] ?? normalizedPositions[normalizedPositions.length - 1];
    const rawLines = Array.isArray(rm.explanationLines)
      ? rm.explanationLines.map((l) => String(l))
      : [];
    const coachCard = {
      line1Ar: rawLines[0] ?? String(rm.classificationReasonAr ?? ''),
      line2Ar: rawLines[1] ?? '',
      line3Ar: rawLines[2] ?? '',
    };
    const moveTactics = Array.isArray(rm.moveTactics) ? rm.moveTactics.map(String) : [];
    const refutationTactics = Array.isArray(rm.refutationTactics)
      ? rm.refutationTactics.map(String)
      : [];
    const tacticTags = [
      ...moveTactics.map((id) => ({
        id: id as ReviewMoveRecord['tacticTags'][number]['id'],
        labelAr: id,
        severity: (id === 'backRankMate' || id === 'mateThreat' || id === 'tablebaseBlunder'
          ? 'critical'
          : 'info') as ReviewMoveRecord['tacticTags'][number]['severity'],
        origin: 'move' as const,
      })),
      ...refutationTactics.map((id) => ({
        id: id as ReviewMoveRecord['tacticTags'][number]['id'],
        labelAr: id,
        severity: 'warning' as const,
        origin: 'refutation' as const,
      })),
    ];
    const rawConf = rm.confidence;
    const confidence =
      rawConf === 'high' || rawConf === 'medium' || rawConf === 'volatile' ? rawConf : undefined;

    return {
      ply,
      moveNumber: typeof rm.moveNumber === 'number' ? rm.moveNumber : (step?.moveNumber ?? Math.ceil(ply / 2)),
      color: (rm.color === 'b' ? 'b' : 'w') as 'w' | 'b',
      san: typeof rm.san === 'string' ? rm.san : (step?.san ?? ''),
      uci: typeof rm.uci === 'string' ? rm.uci : (step?.uci ?? ''),
      from: typeof rm.from === 'string' ? rm.from : (step?.from ?? ''),
      to: typeof rm.to === 'string' ? rm.to : (step?.to ?? ''),
      promotion: typeof rm.promotion === 'string' ? rm.promotion : step?.promotion,
      piece: typeof rm.piece === 'string' ? rm.piece : (step?.piece ?? 'p'),
      captured: typeof rm.captured === 'string' ? rm.captured : step?.captured,
      flags: typeof rm.flags === 'string' ? rm.flags : (step?.flags ?? ''),
      fenBefore: typeof rm.fenBefore === 'string' ? rm.fenBefore : (step?.fenBefore ?? game.initialFen),
      fenAfter: typeof rm.fenAfter === 'string' ? rm.fenAfter : (step?.fenAfter ?? game.initialFen),
      phase:
        rm.phase === 'opening' || rm.phase === 'endgame' ? rm.phase : 'middlegame',
      legalMovesCount:
        typeof rm.legalMovesCount === 'number' ? rm.legalMovesCount : (evalBefore?.legalMovesCount ?? 2),
      forced: Boolean(rm.forced),
      isBook: Boolean(rm.isBook),
      openingEco: typeof rm.openingEco === 'string' ? rm.openingEco : undefined,
      openingNameAr: typeof rm.openingNameAr === 'string' ? rm.openingNameAr : undefined,
      openingNameEn: typeof rm.openingNameEn === 'string' ? rm.openingNameEn : undefined,
      classification: (typeof rm.classification === 'string'
        ? rm.classification
        : 'good') as MoveClassification,
      classificationReasonAr:
        typeof rm.classificationReasonAr === 'string' ? rm.classificationReasonAr : '',
      evalBefore,
      evalAfter,
      winBefore: typeof rm.winBefore === 'number' ? rm.winBefore : null,
      winAfter: typeof rm.winAfter === 'number' ? rm.winAfter : null,
      rawWinDelta: typeof rm.rawWinDelta === 'number' ? rm.rawWinDelta : null,
      winLoss: typeof rm.winLoss === 'number' ? rm.winLoss : null,
      bestScoreCpWhite: typeof rm.bestScoreCpWhite === 'number' ? rm.bestScoreCpWhite : null,
      playedMoveScoreCpWhite:
        typeof rm.playedMoveScoreCpWhite === 'number' ? rm.playedMoveScoreCpWhite : null,
      playedMoveMateWhite:
        typeof rm.playedMoveMateWhite === 'number' ? rm.playedMoveMateWhite : null,
      playedMoveEvalMethod:
        typeof rm.playedMoveEvalMethod === 'string' ? rm.playedMoveEvalMethod : null,
      playedMovePv: Array.isArray(rm.playedMovePv) ? rm.playedMovePv.map(String) : (evalBefore?.playedMovePv ?? []),
      playedMovePvSan: Array.isArray(rm.playedMovePvSan) ? rm.playedMovePvSan.map(String) : (evalBefore?.playedMovePvSan ?? []),
      threatMoveUci: typeof rm.threatMoveUci === 'string' ? rm.threatMoveUci : null,
      threatMoveSan: typeof rm.threatMoveSan === 'string' ? rm.threatMoveSan : null,
      threatRefutationPv: Array.isArray(rm.threatRefutationPv) ? rm.threatRefutationPv.map(String) : [],
      threatRefutationPvSan: Array.isArray(rm.threatRefutationPvSan) ? rm.threatRefutationPvSan.map(String) : [],
      threatCpWhite: typeof rm.threatCpWhite === 'number' ? rm.threatCpWhite : null,
      materialTrace: (rm.materialTrace as ReviewMoveRecord['materialTrace']) ?? evalBefore?.materialTrace ?? null,
      tablebase: (rm.tablebase as ReviewMoveRecord['tablebase']) ?? evalBefore?.tablebase ?? null,
      tablebaseVerdictAr: typeof rm.tablebaseVerdictAr === 'string' ? rm.tablebaseVerdictAr : null,
      cpLoss: typeof rm.cpLoss === 'number' ? rm.cpLoss : null,
      mateEvent: (rm.mateEvent as ReviewMoveRecord['mateEvent']) ?? null,
      usedRootMoveTree: Boolean(rm.usedRootMoveTree),
      horizonProtected: Boolean(rm.horizonProtected),
      calibratedMoveAccuracy:
        typeof rm.calibratedMoveAccuracy === 'number' ? rm.calibratedMoveAccuracy : null,
      balancedMoveAccuracy:
        typeof rm.balancedMoveAccuracy === 'number' ? rm.balancedMoveAccuracy : null,
      lichessMoveAccuracy:
        typeof rm.lichessMoveAccuracy === 'number' ? rm.lichessMoveAccuracy : null,
      moveAccuracy: typeof rm.moveAccuracy === 'number' ? rm.moveAccuracy : null,
      materialDeltaAfter: typeof rm.materialDeltaAfter === 'number' ? rm.materialDeltaAfter : 0,
      bestMoveUci: typeof rm.bestMoveUci === 'string' ? rm.bestMoveUci : null,
      bestMoveSan: typeof rm.bestMoveSan === 'string' ? rm.bestMoveSan : null,
      pv1San: Array.isArray(rm.pv1San) ? rm.pv1San.map(String) : (evalBefore?.pvSan ?? []),
      pv2San: Array.isArray(rm.pv2San) ? rm.pv2San.map(String) : (evalBefore?.pv2San ?? []),
      pv3San: Array.isArray(rm.pv3San) ? rm.pv3San.map(String) : (evalBefore?.pv3San ?? []),
      moveTactics,
      refutationTactics,
      endgameType: typeof rm.endgameType === 'string' ? rm.endgameType : null,
      confidence,
      engineChoiceRank: typeof rm.engineChoiceRank === 'number' ? rm.engineChoiceRank : null,
      pvGapWin12: typeof rm.pvGapWin12 === 'number' ? rm.pvGapWin12 : null,
      pvGapCp12: typeof rm.pvGapCp12 === 'number' ? rm.pvGapCp12 : null,
      goodAlternativesCount:
        typeof rm.goodAlternativesCount === 'number' ? rm.goodAlternativesCount : null,
      sharpness: typeof rm.sharpness === 'number' ? rm.sharpness : null,
      timeLimitedHit: Boolean(rm.timeLimitedHit),
      evalDriftCp: typeof rm.evalDriftCp === 'number' ? rm.evalDriftCp : null,
      pass1Depth: typeof rm.pass1Depth === 'number' ? rm.pass1Depth : null,
      pass2Depth: typeof rm.pass2Depth === 'number' ? rm.pass2Depth : null,
      explanationLines: rawLines.length > 0 ? rawLines : undefined,
      practicalErrorCost:
        typeof rm.practicalErrorCost === 'number' ? rm.practicalErrorCost : undefined,
      mateDelayPlies:
        typeof rm.mateDelayPlies === 'number' ? rm.mateDelayPlies : null,
      classificationRuleCode:
        typeof rm.classificationRuleCode === 'string' ? rm.classificationRuleCode : null,
      rawEngineProof:
        rm.rawEngineProof && typeof rm.rawEngineProof === 'object'
          ? (rm.rawEngineProof as ReviewMoveRecord['rawEngineProof'])
          : null,
      tacticTags,
      coachCard,
      explanationAr: rawLines.join(' ') || coachCard.line1Ar,
    };
  });

  const openingObj =
    (rep.openingAudit && typeof rep.openingAudit === 'object'
      ? (rep.openingAudit as Record<string, unknown>)
      : rawPayload.opening && typeof rawPayload.opening === 'object'
        ? (rawPayload.opening as Record<string, unknown>)
        : {}) as Record<string, unknown>;

  const coachingObj = (rep.coachingBySide ?? {}) as Record<string, unknown>;
  const emptyCoach: ComprehensiveReviewReport['improvementPoints'] = {
    weakestPhase: null,
    weakestPhaseLabelAr: null,
    weakestPhaseAccuracy: null,
    mostFrequentErrorClass: null,
    mostFrequentErrorLabelAr: null,
    mostFrequentErrorCount: 0,
    topTrainableMoves: [],
  };

  const improvementWhite =
    (coachingObj.white as ComprehensiveReviewReport['improvementPoints']) ?? emptyCoach;
  const improvementBlack =
    (coachingObj.black as ComprehensiveReviewReport['improvementPoints']) ?? emptyCoach;
  const improvementAll =
    (coachingObj.all as ComprehensiveReviewReport['improvementPoints']) ?? emptyCoach;

  const repAccuracyPrefs =
    rep.accuracyPreferences && typeof rep.accuracyPreferences === 'object'
      ? (rep.accuracyPreferences as ReviewAccuracyPreferences)
      : accuracyPreferences;

  const scriptRev =
    typeof rep.scriptRev === 'number'
      ? rep.scriptRev
      : typeof rawPayload.scriptRev === 'number'
        ? rawPayload.scriptRev
        : engineMeta.scriptRev ?? null;

  const exactSchemaVersion =
    rawPayload.schemaVersion === '4.4'
      ? '4.4'
      : rawPayload.schemaVersion === '4.3'
        ? '4.3'
        : rawPayload.schemaVersion === '4.2'
          ? '4.2'
          : rawPayload.schemaVersion === '4.1'
            ? '4.1'
            : '4.0';
  return {
    schemaVersion: exactSchemaVersion,
    scriptRev,
    isServerReportV4: true,
    matchSummaryVerdictAr:
      typeof rep.matchSummaryVerdictAr === 'string' ? rep.matchSummaryVerdictAr : undefined,
    id: `review_v4_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: typeof rawPayload.createdAt === 'number' ? rawPayload.createdAt : Date.now(),
    pgn: game.pgn,
    initialFen: game.initialFen,
    headers: {
      ...game.headers,
      ECO: game.headers.ECO || (typeof openingObj.eco === 'string' ? openingObj.eco : ''),
      Opening:
        game.headers.Opening ||
        (typeof openingObj.nameAr === 'string' ? openingObj.nameAr : ''),
    },
    opening: {
      eco: typeof openingObj.eco === 'string' ? openingObj.eco : '',
      nameAr: typeof openingObj.nameAr === 'string' ? openingObj.nameAr : 'افتتاح غير معروف',
      nameEn: typeof openingObj.nameEn === 'string' ? openingObj.nameEn : '',
      exitPly: typeof openingObj.exitPly === 'number' ? openingObj.exitPly : 0,
      exitMoveSan: typeof openingObj.exitMoveSan === 'string' ? openingObj.exitMoveSan : null,
      source:
        openingObj.source === 'lichess-chess-openings'
          ? 'lichess-chess-openings'
          : 'local-fallback',
      matchedPlies: typeof openingObj.matchedPlies === 'number' ? openingObj.matchedPlies : 0,
      loadedEntriesCount:
        typeof openingObj.loadedEntriesCount === 'number' ? openingObj.loadedEntriesCount : 0,
    },
    presetId,
    accuracyPreferences: repAccuracyPrefs,
    engineMeta,
    sourceDistribution: Array.isArray(rep.sourceDistribution)
      ? (rep.sourceDistribution as ComprehensiveReviewReport['sourceDistribution'])
      : computeSourceDistribution(normalizedPositions),
    computeStats:
      rep.computeStats && typeof rep.computeStats === 'object'
        ? (rep.computeStats as ComprehensiveReviewReport['computeStats'])
        : computeComputeStats(normalizedPositions),
    positions: normalizedPositions,
    moves: moveRecords,
    white: rep.white as ComprehensiveReviewReport['white'],
    black: rep.black as ComprehensiveReviewReport['black'],
    criticalPlies: Array.isArray(rep.criticalPlies) ? (rep.criticalPlies as number[]) : [],
    improvementPoints: improvementAll,
    improvementPointsByPlayer: {
      white: improvementWhite,
      black: improvementBlack,
      all: improvementAll,
    },
    tacticsSummary: rep.tacticsSummary as ComprehensiveReviewReport['tacticsSummary'],
    proMetrics: rep.proMetrics as ComprehensiveReviewReport['proMetrics'],
    strictComparisonCounts:
      rep.strictComparisonCounts as ComprehensiveReviewReport['strictComparisonCounts'],
    allInaccuraciesAndWorseWhite: Array.isArray(rep.allInaccuraciesAndWorseWhite)
      ? (rep.allInaccuraciesAndWorseWhite as ComprehensiveReviewReport['allInaccuraciesAndWorseWhite'])
      : undefined,
    allInaccuraciesAndWorseBlack: Array.isArray(rep.allInaccuraciesAndWorseBlack)
      ? (rep.allInaccuraciesAndWorseBlack as ComprehensiveReviewReport['allInaccuraciesAndWorseBlack'])
      : undefined,
    audit: rep.audit as ComprehensiveReviewReport['audit'],
  };
}

/**
 * Unified Schema 4.0/3.0 processing pipeline:
 * - For Schema 4.0 payloads containing a ready `report`, renders Python's report directly (Single Source of Truth).
 * - For legacy v1.0–v3.0 or browser evaluations, runs local Normalizer -> Book -> Math -> Tactics -> Classifier -> 16-Check Auditor.
 */
export function runComprehensiveReview(
  input: RunComprehensiveReviewInput,
): ComprehensiveReviewReport {
  const { game } = input;
  const presetId = input.presetId ?? loadClassificationPreset();
  const accuracyPreferences = input.accuracyPreferences ?? loadAccuracyPreferences();
  const rawPayload = input.rawServerPayload ?? null;

  if (isServerV4ReportPayload(rawPayload)) {
    return hydrateServerV4Report(rawPayload, input, presetId, accuracyPreferences);
  }

  const thresholds = CLASSIFICATION_PRESETS[presetId];
  const expectedFens = [game.initialFen, ...game.steps.map((s) => s.fenAfter)];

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
  const backendOpening =
    rawPayload && typeof rawPayload.opening === 'object' && rawPayload.opening !== null
      ? (rawPayload.opening as BackendOpeningPayload)
      : null;
  const backendPosBookFlags = normalizedPositions.slice(1).map((p) => p.isBook);
  const bookTrace = traceGameOpeningBook(
    fensAfter,
    sanHistory,
    backendOpening,
    backendPosBookFlags,
  );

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
        playedMoveMateWhite: evalBefore.playedMoveMateWhite,
        playedMoveEvalMethod: evalBefore.playedMoveEvalMethod,
        playedMovePv: evalBefore.playedMovePv,
        playedMovePvSan: evalBefore.playedMovePvSan,
        threatMoveUci: evalBefore.threatMoveUci,
        threatMoveSan: evalBefore.threatMoveSan,
        threatRefutationPv: evalBefore.threatRefutationPv,
        threatRefutationPvSan: evalBefore.threatRefutationPvSan,
        threatCpWhite: evalBefore.threatCpWhite,
        materialTrace: evalBefore.materialTrace,
        tablebase: evalAfter.tablebase ?? evalBefore.tablebase,
        tablebaseVerdictAr: null,
        cpLoss: null,
        mateEvent: null,
        usedRootMoveTree: false,
        horizonProtected: false,
        calibratedMoveAccuracy: null,
        balancedMoveAccuracy: null,
        lichessMoveAccuracy: null,
        moveAccuracy: null,
        materialDeltaAfter: 0,
        bestMoveUci: evalBefore.bestMoveUci,
        bestMoveSan: evalBefore.bestMoveSan,
        pv1San: evalBefore.pvSan,
        pv2San: evalBefore.pv2San,
        pv3San: evalBefore.pv3San,
        moveTactics: evalBefore.moveTactics,
        refutationTactics: evalBefore.refutationTactics,
        endgameType: evalBefore.endgameType ?? evalAfter.endgameType ?? null,
        tacticTags: [],
        coachCard: {
          line1Ar: 'بيانات التقييم غير مكتملة لهذه النقلة (تم إيقاف الحساب دون تصفير).',
          line2Ar: 'لا يتوفر خط بديل موثوق لهذه الوضعية.',
          line3Ar: 'أعد تحليل المباراة بمزود يدعم المخطط 3.0 للحصول على التقييم الكامل.',
        },
        explanationAr: 'بيانات التقييم ناقصة لهذه النقلة؛ لا يمكن احتساب دقتها بأمان.',
      });
      continue;
    }

    const lossResult = computeMoveWinAndCpLoss({
      evalBefore,
      evalAfter,
      mover: step.color,
      playedUci: step.uci,
      playedSan: step.san,
    });

    const prevMove = moveRecords[i - 1];
    const opponentPrevWinLoss = prevMove?.winLoss ?? 0;

    const finalWinLoss = isBook || lossResult.deliveredCheckmate ? 0 : lossResult.winLoss;
    const finalCpLoss = isBook || lossResult.deliveredCheckmate ? 0 : lossResult.cpLoss;
    const effectiveMateEvent = isBook ? null : lossResult.mateEvent;

    const effectiveTablebase = evalAfter.tablebase ?? evalBefore.tablebase;
    const tablebaseVerdictAr = formatTablebaseVerdictAr(effectiveTablebase, step.color);
    const effectiveEndgameType = evalBefore.endgameType ?? evalAfter.endgameType ?? null;

    const tacticTags = isBook
      ? []
      : detectDeterministicTactics({
          fenBefore: step.fenBefore,
          fenAfter: step.fenAfter,
          mover: step.color,
          from: step.from,
          to: step.to,
          piece: step.piece,
          promotion: step.promotion,
          flags: step.flags,
          san: step.san,
          evalBefore,
          evalAfter,
          mateEvent: effectiveMateEvent,
        });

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
      mateEvent: effectiveMateEvent,
      playedCpMover: lossResult.playedCpMover,
      opponentPrevWinLoss,
      thresholds,
    });

    const lichessMoveAcc = isBook ? 100 : computeLichessMoveAccuracy(finalWinLoss);
    const balancedMoveAcc = isBook ? 100 : computeBalancedMoveAccuracy(finalWinLoss, finalCpLoss);
    const calibratedMoveAcc = isBook
      ? 100
      : computeCalibratedMoveAccuracy(
          finalWinLoss,
          finalCpLoss,
          lossResult.bestCpMover,
          effectiveMateEvent,
        );
    const selectedMoveAcc =
      selectMoveAccuracyByFormula(
        accuracyPreferences.accuracyFormula,
        calibratedMoveAcc,
        balancedMoveAcc,
        lichessMoveAcc,
      ) ?? lichessMoveAcc;

    const coachCard = buildThreeLineCoachCard({
      classification: clsResult.classification,
      playedSan: step.san,
      mover: step.color,
      winBefore: lossResult.winBefore,
      winAfter: lossResult.winAfter,
      winLoss: finalWinLoss,
      cpLoss: finalCpLoss,
      mateEvent: effectiveMateEvent,
      evalBefore,
      evalAfter,
      tacticTags,
      tablebaseVerdictAr,
      openingNameAr: bookEntry?.nameAr,
      endgameType: effectiveEndgameType,
    });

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
      playedMoveMateWhite: evalBefore.playedMoveMateWhite,
      playedMoveEvalMethod: evalBefore.playedMoveEvalMethod,
      playedMovePv: evalBefore.playedMovePv,
      playedMovePvSan: evalBefore.playedMovePvSan,
      threatMoveUci: evalBefore.threatMoveUci,
      threatMoveSan: evalBefore.threatMoveSan,
      threatRefutationPv: evalBefore.threatRefutationPv,
      threatRefutationPvSan: evalBefore.threatRefutationPvSan,
      threatCpWhite: evalBefore.threatCpWhite,
      materialTrace: evalBefore.materialTrace,
      tablebase: effectiveTablebase,
      tablebaseVerdictAr,
      cpLoss: finalCpLoss,
      mateEvent: effectiveMateEvent,
      usedRootMoveTree: lossResult.usedRootMoveTree,
      horizonProtected: isBook ? false : lossResult.horizonProtected,
      calibratedMoveAccuracy: calibratedMoveAcc,
      balancedMoveAccuracy: balancedMoveAcc,
      lichessMoveAccuracy: lichessMoveAcc,
      moveAccuracy: selectedMoveAcc,
      materialDeltaAfter: clsResult.materialDeltaAfter,
      bestMoveUci: evalBefore.bestMoveUci,
      bestMoveSan: evalBefore.bestMoveSan,
      pv1San: evalBefore.pvSan,
      pv2San: evalBefore.pv2San,
      pv3San: evalBefore.pv3San,
      moveTactics: evalBefore.moveTactics,
      refutationTactics: evalBefore.refutationTactics,
      endgameType: effectiveEndgameType,
      tacticTags,
      coachCard,
      explanationAr: `${coachCard.line1Ar} ${coachCard.line2Ar} ${coachCard.line3Ar}`,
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
    game.headers.BlackElo ?? null,
  );
  const blackSummary = buildStrictPlayerSummary(
    game.headers.Black || 'الأسود',
    'b',
    moveRecords,
    winWhiteSeries,
    anyInvalidPosition,
    accuracyPreferences,
    game.headers.WhiteElo ?? null,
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

  const audit = runSixteenAuditChecks({
    expectedFens,
    positions: normalizedPositions,
    moves: moveRecords,
    whiteSummary,
    blackSummary,
    engineMeta,
    criticalPlies,
    pgnValid: game.steps.length > 0,
  });

  const improvementWhite = buildPlayerImprovementPoints(moveRecords, whiteSummary, blackSummary, 'white');
  const improvementBlack = buildPlayerImprovementPoints(moveRecords, whiteSummary, blackSummary, 'black');
  const improvementAll = buildPlayerImprovementPoints(moveRecords, whiteSummary, blackSummary, 'all');
  const tacticsSummary = summarizeGameTactics(moveRecords);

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
      source: bookTrace.source,
      matchedPlies: bookTrace.matchedPlies,
      loadedEntriesCount: bookTrace.loadedEntriesCount,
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
    improvementPoints: improvementAll,
    improvementPointsByPlayer: {
      white: improvementWhite,
      black: improvementBlack,
      all: improvementAll,
    },
    tacticsSummary,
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
    else if (p.source === 'lichess' || p.source === 'lichess-cloud' || p.source === 'lichess-cloud-eval') s.lichess++;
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
      cpLoss: m.cpLoss ?? undefined,
      moveAccuracy: m.moveAccuracy ?? 0,
      bestMoveUci: m.bestMoveUci,
      bestMoveSan: m.bestMoveSan,
      bestPvUci: m.evalBefore.pv,
      bestPvSan: m.pv1San,
      threatUci: m.threatMoveUci ?? m.evalAfter.bestMoveUci,
      threatSan: m.threatMoveSan ?? m.evalAfter.bestMoveSan,
      afterPvUci: m.evalAfter.pv,
      afterPvSan: m.evalAfter.pvSan,
      tacticalTags,
      tacticTags22: m.tacticTags,
      coachCard: m.coachCard,
      tablebaseVerdictAr: m.tablebaseVerdictAr,
      confidence: m.confidence,
      engineChoiceRank: m.engineChoiceRank,
      sharpness: m.sharpness,
      goodAlternativesCount: m.goodAlternativesCount,
      evalDriftCp: m.evalDriftCp,
      timeLimitedHit: m.timeLimitedHit,
      pvGapCp12: m.pvGapCp12,
      explanationLines: m.explanationLines,
      classificationRuleCode: m.classificationRuleCode ?? m.rawEngineProof?.classificationRuleCode ?? null,
      rawEngineProof: m.rawEngineProof ?? null,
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
      estimatedRating: report.white.estimatedRating,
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
      estimatedRating: report.black.estimatedRating,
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
