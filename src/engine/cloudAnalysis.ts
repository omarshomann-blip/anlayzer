import type {
  AnalysisRouteMode,
  AnalyzedMove,
  ChessApiTransport,
  CloudAnalysisProgress,
  GameAnalysisResult,
  HybridSettings,
  PendingBackgroundJob,
  PositionEval,
  SourceBreakdown,
} from '../types/chess';
import { ParsedGame, parsePgnGame } from './chessLogic';
import { getCachedPositionEval, saveCachedPositionEval } from '../storage/gameStorage';
import {
  buildPlayerSummary,
  classifyMove,
  isRealSacrifice,
  scoreToWinPercent,
} from './evalMath';
import { detectGameOpening, matchOpeningPosition } from './openingsDb';
import { extractTacticalTags } from './tacticalTags';
import {
  evaluateTerminalPosition,
  ExternalServerAnalysisPayload,
  parseExternalServerPositions,
  tryReusePvForNextPosition,
} from './cloudParsers';
import { CloudAnalysisRouter, runWithDynamicPriority } from './cloudRouter';
import { dispatchGitHubActionsJob } from './githubJobs';
import {
  adaptReportToLegacyGameResult,
  loadAccuracyPreferences,
  loadClassificationPreset,
  runComprehensiveReview,
} from '../review/reviewPipeline';

export interface HybridAnalysisOptions {
  routeMode: AnalysisRouteMode;
  transport: ChessApiTransport;
  settings: HybridSettings;
  getFocusPly?: () => number;
  onSyncStatusChange?: (state: import('../review/githubSync').GitHubSyncState) => void;
}

export type HybridAnalysisOutcome =
  | { kind: 'complete'; result: GameAnalysisResult }
  | { kind: 'background'; job: PendingBackgroundJob };

export function emptySourceBreakdown(): SourceBreakdown {
  return {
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
}

export function tallySources(evals: Array<PositionEval | undefined>): SourceBreakdown {
  const counts = emptySourceBreakdown();
  for (const ev of evals) {
    if (!ev) continue;
    switch (ev.source) {
      case 'book':
        counts.book++;
        break;
      case 'cache':
        counts.cache++;
        break;
      case 'pv-reuse':
        counts.pvReuse++;
        break;
      case 'leapcell':
        counts.leapcell++;
        break;
      case 'github-actions':
        counts.githubActions++;
        break;
      case 'tablebase':
        counts.tablebase++;
        break;
      case 'lichess':
        counts.lichess++;
        break;
      case 'chess-api':
        counts.chessApi++;
        break;
      case 'stockfish-online':
        counts.stockfishOnline++;
        break;
    }
  }
  return counts;
}

function buildPartialMoves(
  game: ParsedGame,
  evals: Array<PositionEval | undefined>,
  bookFlags: boolean[],
): AnalyzedMove[] {
  const sanHistory = game.steps.map((s) => s.san);
  const analyzedMoves: AnalyzedMove[] = [];

  for (let i = 0; i < game.steps.length; i++) {
    const evalBefore = evals[i];
    const evalAfter = evals[i + 1];
    // For streaming partial updates, only classify pairs that are both resolved
    if (!evalBefore || !evalAfter) break;

    const step = game.steps[i];
    const isBook = bookFlags[i];
    const openingMatch = isBook
      ? matchOpeningPosition(step.fenAfter, sanHistory.slice(0, i + 1))
      : null;

    const prevMove = analyzedMoves[i - 1];
    const afterPvUci = evalAfter.lines[0]?.movesUci ?? [];
    const afterPvSan = evalAfter.lines[0]?.movesSan ?? [];
    const bestPvUci = evalBefore.lines[0]?.movesUci ?? [];
    const bestPvSan = evalBefore.lines[0]?.movesSan ?? [];
    const effectiveDepth = Math.max(evalBefore.depth, evalAfter.depth);

    const clsResult = classifyMove({
      isBook,
      depth: effectiveDepth,
      color: step.color,
      playedUci: step.uci,
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      from: step.from,
      to: step.to,
      piece: step.piece,
      captured: step.captured,
      scoreBefore: evalBefore.score,
      scoreAfter: evalAfter.score,
      linesBefore: evalBefore.lines,
      afterPvUci,
      prevMoveClassification: prevMove?.classification,
      prevMoveWinLoss: prevMove?.winLoss,
    });

    const tacticalTags = extractTacticalTags({
      fenBefore: step.fenBefore,
      fenAfter: step.fenAfter,
      color: step.color,
      piece: step.piece,
      flags: step.flags,
      san: step.san,
      scoreBefore: evalBefore.score,
      scoreAfter: evalAfter.score,
      afterPvUci,
    });

    analyzedMoves.push({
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
      phase: step.phase,
      classification: clsResult.classification,
      openingName: openingMatch?.nameAr,
      openingEco: openingMatch?.eco,
      scoreBefore: evalBefore.score,
      scoreAfter: evalAfter.score,
      winBefore: clsResult.winBefore,
      winAfter: clsResult.winAfter,
      winLoss: clsResult.winLoss,
      moveAccuracy: clsResult.moveAccuracy,
      bestMoveUci: evalBefore.bestMoveUci,
      bestMoveSan: evalBefore.bestMoveSan,
      bestPvUci,
      bestPvSan,
      threatUci: evalAfter.bestMoveUci,
      threatSan: evalAfter.bestMoveSan,
      afterPvUci,
      afterPvSan,
      tacticalTags,
    });
  }

  return analyzedMoves;
}

export function buildGameAnalysisResultFromEvals(
  game: ParsedGame,
  evals: PositionEval[],
  routeUsed: AnalysisRouteMode,
  elapsedMs: number,
  transport?: ChessApiTransport,
): GameAnalysisResult {
  const defaultProvider =
    routeUsed === 'leapcell'
      ? 'leapcell'
      : routeUsed === 'github'
        ? 'github-actions'
        : transport === 'rest'
          ? 'chess-api-rest'
          : 'chess-api-wss';

  const report = runComprehensiveReview({
    game,
    browserEvals: evals,
    defaultProvider,
    targetDepth: 18,
    multiPVRequested: 2,
    durationMs: elapsedMs,
    presetId: loadClassificationPreset(),
    accuracyPreferences: loadAccuracyPreferences(),
  });

  return adaptReportToLegacyGameResult(report, routeUsed);
}

export function buildGameResultFromRawPgnAndEvals(
  pgn: string,
  evals: PositionEval[] | null,
  _depth: number,
  routeUsed: AnalysisRouteMode,
  elapsedMs: number,
): GameAnalysisResult | null {
  if (!evals || evals.length === 0) return null;
  const game = parsePgnGame(pgn);
  return buildGameAnalysisResultFromEvals(game, evals, routeUsed, elapsedMs);
}

/**
 * Checks Leapcell `/health` with strict 3s timeout, then sends full PGN to `/analyze`.
 */
async function analyzeViaLeapcell(
  game: ParsedGame,
  leapcellUrl: string,
  signal?: AbortSignal,
): Promise<{
  evals: PositionEval[];
  rawPayload: Record<string, unknown>;
}> {
  const base = leapcellUrl.trim().replace(/\/+$/, '');
  if (!base) throw new Error('رابط خادم Leapcell غير مضبوط.');

  const healthCtrl = new AbortController();
  const healthTimer = setTimeout(() => healthCtrl.abort(), 3000);
  const onAbort = () => healthCtrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const healthRes = await fetch(`${base}/health`, { method: 'GET', signal: healthCtrl.signal });
    if (!healthRes.ok) {
      throw new Error(`فشل فحص /health في Leapcell (HTTP ${healthRes.status})`);
    }
  } catch (err) {
    if (signal?.aborted) throw new Error('CANCELLED');
    throw new Error(
      err instanceof Error ? `تعذر الاتصال بخادم Leapcell: ${err.message}` : 'تعذر الاتصال بخادم Leapcell',
    );
  } finally {
    clearTimeout(healthTimer);
    signal?.removeEventListener('abort', onAbort);
  }

  const analyzeRes = await fetch(`${base}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pgn: game.pgn,
      initial_fen: game.initialFen,
      base_depth: 14,
      deep_depth: 18,
    }),
    signal,
  });

  if (!analyzeRes.ok) {
    throw new Error(`فشل تحليل Leapcell (HTTP ${analyzeRes.status})`);
  }

  const payload = (await analyzeRes.json()) as ExternalServerAnalysisPayload & Record<string, unknown>;
  const fens = [game.initialFen, ...game.steps.map((s) => s.fenAfter)];
  const evals = parseExternalServerPositions(fens, payload, 'leapcell');
  if (!evals) {
    throw new Error('استجابة Leapcell غير مكتملة.');
  }

  for (const ev of evals) {
    if (ev.score.cp !== null || ev.score.mate !== null) {
      void saveCachedPositionEval(ev);
    }
  }
  return { evals, rawPayload: payload };
}

/**
 * Unified Hybrid Game Analyzer:
 * 1) Book + IndexedDB (4-field FEN)
 * 2) Leapcell Fast Path (/health 3s timeout -> POST /analyze full PGN)
 * 3) GitHub Actions Background Path (workflow_dispatch + persistent job polling)
 * 4) Direct Cloud Fallback (Tablebase -> Lichess serial w/ 3x404 stop & 24h 429 block -> Chess-API WS x4 w/ 3x circuit breaker -> Stockfish.online)
 *    with Adaptive 2-Stage depth (12 -> 18 on critical positions), PV Reuse, and Streaming User-Position-First Queue.
 */
export async function analyzeGameHybrid(
  game: ParsedGame,
  options: HybridAnalysisOptions,
  onProgress?: (progress: CloudAnalysisProgress) => void,
  onPartialResult?: (partial: GameAnalysisResult) => void,
  signal?: AbortSignal,
): Promise<HybridAnalysisOutcome> {
  if (signal?.aborted) throw new Error('CANCELLED');
  const startTime = Date.now();
  const fensToEval = [game.initialFen, ...game.steps.map((s) => s.fenAfter)];
  const totalPositions = fensToEval.length;

  const { routeMode, settings } = options;

  // --- PATH 1: Leapcell Fast Path ---
  const shouldTryLeapcell =
    Boolean(settings.leapcellUrl) && (routeMode === 'auto' || routeMode === 'leapcell');

  if (routeMode === 'leapcell' && !settings.leapcellUrl) {
    throw new Error('يرجى إدخال رابط خادم Leapcell في الإعدادات أولاً.');
  }

  if (shouldTryLeapcell) {
    onProgress?.({
      phase: 'leapcell',
      completedPositions: 0,
      totalPositions,
      percent: 15,
      sources: emptySourceBreakdown(),
      lichessPaused: false,
      elapsedMs: Date.now() - startTime,
      avgMsPerPos: 0,
      activeRouteLabel: 'Leapcell السريع',
    });

    try {
      const { evals: leapcellEvals, rawPayload } = await analyzeViaLeapcell(
        game,
        settings.leapcellUrl,
        signal,
      );
      const elapsedMs = Date.now() - startTime;
      const report = runComprehensiveReview({
        game,
        rawServerPayload: rawPayload,
        defaultProvider: 'leapcell',
        defaultUrl: settings.leapcellUrl,
        targetDepth: 18,
        multiPVRequested: 3,
        durationMs: elapsedMs,
        presetId: loadClassificationPreset(),
        accuracyPreferences: loadAccuracyPreferences(),
      });
      const result = adaptReportToLegacyGameResult(report, 'leapcell');
      onProgress?.({
        phase: 'done',
        completedPositions: totalPositions,
        totalPositions,
        percent: 100,
        sources: result.sources ?? tallySources(leapcellEvals),
        lichessPaused: false,
        elapsedMs,
        avgMsPerPos: Math.round(elapsedMs / Math.max(1, totalPositions)),
        activeRouteLabel: 'Leapcell السريع',
      });
      return { kind: 'complete', result };
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED') throw err;
      if (routeMode === 'leapcell') {
        throw err;
      }
      // In 'auto' mode, fall through silently without waiting
    }
  }

  // --- PATH 2: GitHub Actions Background Path ---
  const githubConfigured = Boolean(
    settings.githubOwner && settings.githubRepo && settings.githubToken,
  );
  if (routeMode === 'github' && !githubConfigured) {
    throw new Error('يرجى إكمال إعدادات GitHub Actions (المستودع ومفتاح PAT) في الإعدادات.');
  }
  if (
    routeMode === 'github' ||
    (routeMode === 'auto' && githubConfigured && !settings.leapcellUrl)
  ) {
    onProgress?.({
      phase: 'github-dispatch',
      completedPositions: 0,
      totalPositions,
      percent: 10,
      sources: emptySourceBreakdown(),
      lichessPaused: false,
      elapsedMs: Date.now() - startTime,
      avgMsPerPos: 0,
      activeRouteLabel: 'GitHub Actions (الخلفية)',
    });

    const job = await dispatchGitHubActionsJob(
      settings,
      game.pgn,
      game.initialFen,
      game.headers,
      20,
      { onSyncStatusChange: options.onSyncStatusChange },
    );
    return { kind: 'background', job };
  }

  // --- PATH 3: Direct Cloud Fallback with Book/Cache, PV Reuse, Dynamic Focus Queue & Streaming ---
  const evals: Array<PositionEval | undefined> = new Array(totalPositions);
  const sanHistory = game.steps.map((s) => s.san);
  const fensAfter = game.steps.map((s) => s.fenAfter);
  const detectedOpening = detectGameOpening(fensAfter, sanHistory);

  const bookFlags: boolean[] = new Array(game.steps.length).fill(false);
  let lastBookPly = 0;
  for (let i = 0; i < game.steps.length; i++) {
    const match = matchOpeningPosition(game.steps[i].fenAfter, sanHistory.slice(0, i + 1));
    if (!match) break;
    bookFlags[i] = true;
    lastBookPly = i + 1;
  }

  const skipBookCount = lastBookPly === game.steps.length ? totalPositions : lastBookPly;
  for (let k = 0; k < skipBookCount; k++) {
    const stepNext = game.steps[k];
    const score = { cp: 20, mate: null };
    evals[k] = {
      fen: fensToEval[k],
      depth: 12,
      source: 'book',
      lines: stepNext
        ? [{ multipv: 1, depth: 12, score, movesUci: [stepNext.uci], movesSan: [stepNext.san] }]
        : [],
      bestMoveUci: stepNext?.uci ?? null,
      bestMoveSan: stepNext?.san ?? null,
      score,
      whiteWinPercent: scoreToWinPercent(score, 'w'),
    };
  }

  const router = new CloudAnalysisRouter();

  const emitStreamingPartial = () => {
    if (!onPartialResult) return;
    // Build moves whenever any prefix / pair is ready; also allow out-of-order jumping by
    // checking sparse pairs so user's focused ply updates right away
    const partialMoves: AnalyzedMove[] = [];
    for (let i = 0; i < game.steps.length; i++) {
      const evB = evals[i];
      const evA = evals[i + 1];
      if (!evB || !evA) continue;
      const step = game.steps[i];
      const isBook = bookFlags[i];
      const openingMatch = isBook
        ? matchOpeningPosition(step.fenAfter, sanHistory.slice(0, i + 1))
        : null;
      const prevMove = partialMoves[partialMoves.length - 1];
      const clsResult = classifyMove({
        isBook,
        depth: Math.max(evB.depth, evA.depth),
        color: step.color,
        playedUci: step.uci,
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        from: step.from,
        to: step.to,
        piece: step.piece,
        captured: step.captured,
        scoreBefore: evB.score,
        scoreAfter: evA.score,
        linesBefore: evB.lines,
        afterPvUci: evA.lines[0]?.movesUci ?? [],
        prevMoveClassification: prevMove?.classification,
        prevMoveWinLoss: prevMove?.winLoss,
      });
      const tacticalTags = extractTacticalTags({
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        color: step.color,
        piece: step.piece,
        flags: step.flags,
        san: step.san,
        scoreBefore: evB.score,
        scoreAfter: evA.score,
        afterPvUci: evA.lines[0]?.movesUci ?? [],
      });
      partialMoves.push({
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
        phase: step.phase,
        classification: clsResult.classification,
        openingName: openingMatch?.nameAr,
        openingEco: openingMatch?.eco,
        scoreBefore: evB.score,
        scoreAfter: evA.score,
        winBefore: clsResult.winBefore,
        winAfter: clsResult.winAfter,
        winLoss: clsResult.winLoss,
        moveAccuracy: clsResult.moveAccuracy,
        bestMoveUci: evB.bestMoveUci,
        bestMoveSan: evB.bestMoveSan,
        bestPvUci: evB.lines[0]?.movesUci ?? [],
        bestPvSan: evB.lines[0]?.movesSan ?? [],
        threatUci: evA.bestMoveUci,
        threatSan: evA.bestMoveSan,
        afterPvUci: evA.lines[0]?.movesUci ?? [],
        afterPvSan: evA.lines[0]?.movesSan ?? [],
        tacticalTags,
      });
    }

    if (partialMoves.length === 0) return;

    const fallbackStart: PositionEval = evals[0] ?? {
      fen: game.initialFen,
      depth: 12,
      source: 'book',
      lines: [],
      bestMoveUci: null,
      bestMoveSan: null,
      score: { cp: 20, mate: null },
      whiteWinPercent: 52,
    };

    onPartialResult({
      id: 'partial_live',
      createdAt: startTime,
      depth: 12,
      initialFen: game.initialFen,
      pgn: game.pgn,
      headers: {
        ...game.headers,
        ECO: game.headers.ECO || detectedOpening.eco,
        Opening: game.headers.Opening || detectedOpening.nameAr,
      },
      openingName: detectedOpening.nameAr,
      openingEco: detectedOpening.eco,
      moves: partialMoves,
      startEval: fallbackStart,
      white: buildPlayerSummary(game.headers.White || 'الأبيض', partialMoves, 'w'),
      black: buildPlayerSummary(game.headers.Black || 'الأسود', partialMoves, 'b'),
      criticalPlies: partialMoves
        .filter((m) =>
          m.classification === 'brilliant' ||
          m.classification === 'great' ||
          m.classification === 'miss' ||
          m.classification === 'mistake' ||
          m.classification === 'blunder',
        )
        .map((m) => m.ply),
      sources: tallySources(evals),
      routeUsed: 'direct',
      elapsedMs: Date.now() - startTime,
    });
  };

  let fetchedViaNetworkCount = 0;

  const emitProgress = (phase: 'stage1' | 'stage2' | 'done', completed: number, total: number) => {
    const elapsedMs = Date.now() - startTime;
    const avgMsPerPos =
      fetchedViaNetworkCount > 0 ? Math.round(elapsedMs / fetchedViaNetworkCount) : 0;
    onProgress?.({
      phase,
      completedPositions: completed,
      totalPositions: total,
      percent: total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 100,
      sources: tallySources(evals),
      lichessPaused: router.isLichessPaused,
      lichessDisabledAfter404: router.isLichessDisabledBy404,
      chessApiCircuitOpen: router.isChessApiCircuitOpen,
      stockfishSlowWarning: router.usedStockfishEmergency,
      elapsedMs,
      avgMsPerPos,
      activeRouteLabel: 'سحابي مباشر',
      diagnostics: router.getDiagnosticsSnapshot(),
    });
  };

  const applyPvReuseCascade = (startIdx: number, countCompleted: () => void) => {
    let cur = startIdx;
    while (cur < game.steps.length) {
      const prev = evals[cur];
      if (!prev || evals[cur + 1]) break;
      const step = game.steps[cur];
      const reused = tryReusePvForNextPosition(prev, step.uci, step.fenAfter);
      if (!reused) break;
      evals[cur + 1] = reused;
      countCompleted();
      cur++;
    }
  };

  try {
    let stage1Completed = evals.filter(Boolean).length;
    emitProgress('stage1', stage1Completed, totalPositions);

    // Pre-pass: Terminal, IndexedDB Cache (4-field FEN), Tablebase (<=7 pieces), Lichess (serial w/ 3x 404 stop & 24h 429 block)
    const remainingIndices: number[] = [];
    for (let idx = 0; idx < totalPositions; idx++) {
      if (evals[idx]) continue;
      if (signal?.aborted) throw new Error('CANCELLED');

      const fen = fensToEval[idx];
      const terminal = evaluateTerminalPosition(fen);
      if (terminal) {
        evals[idx] = terminal;
        stage1Completed++;
        emitProgress('stage1', stage1Completed, totalPositions);
        continue;
      }

      const cached = await getCachedPositionEval(fen, 12, 1);
      if (cached) {
        evals[idx] = cached;
        stage1Completed++;
        applyPvReuseCascade(idx, () => {
          stage1Completed++;
        });
        emitProgress('stage1', stage1Completed, totalPositions);
        emitStreamingPartial();
        continue;
      }

      const tb = await router.fetchTablebase(fen, signal);
      if (tb) {
        evals[idx] = tb;
        fetchedViaNetworkCount++;
        stage1Completed++;
        emitProgress('stage1', stage1Completed, totalPositions);
        emitStreamingPartial();
        continue;
      }

      const lichess = await router.fetchLichessCloudEval(fen, signal);
      if (lichess) {
        evals[idx] = lichess;
        fetchedViaNetworkCount++;
        stage1Completed++;
        applyPvReuseCascade(idx, () => {
          stage1Completed++;
        });
        emitProgress('stage1', stage1Completed, totalPositions);
        emitStreamingPartial();
        continue;
      }

      remainingIndices.push(idx);
    }

    // Pass 1B: Dynamic user-position-first priority queue (up to 4 concurrent over single WebSocket)
    await runWithDynamicPriority(
      remainingIndices,
      4,
      () => options.getFocusPly?.() ?? 0,
      async (posIdx) => {
        if (evals[posIdx] || signal?.aborted) return;

        // Check if preceding position finished just before us and allows PV reuse!
        if (posIdx > 0 && evals[posIdx - 1]) {
          const stepPrev = game.steps[posIdx - 1];
          const reused = tryReusePvForNextPosition(evals[posIdx - 1]!, stepPrev.uci, stepPrev.fenAfter);
          if (reused) {
            evals[posIdx] = reused;
            stage1Completed++;
            emitProgress('stage1', stage1Completed, totalPositions);
            emitStreamingPartial();
            return;
          }
        }

        const posEval = await router.evaluateWithEngineTiers(
          fensToEval[posIdx],
          {
            depth: 12,
            variants: 1,
            maxThinkingTime: 50,
            transport: options.transport,
          },
          signal,
        );
        evals[posIdx] = posEval;
        fetchedViaNetworkCount++;
        stage1Completed++;
        applyPvReuseCascade(posIdx, () => {
          stage1Completed++;
        });
        emitProgress('stage1', stage1Completed, totalPositions);
        emitStreamingPartial();
      },
      (posIdx) => Boolean(evals[posIdx]),
      signal,
    );

    const resolvedStage1 = evals as PositionEval[];

    // Stage 2: Deep refinement (depth=18, variants=2, maxThinkingTime=100) ONLY on critical moves
    const criticalPosIndices = new Set<number>();

    for (let i = 0; i < game.steps.length; i++) {
      if (bookFlags[i]) continue;
      const step = game.steps[i];
      const before = resolvedStage1[i];
      const after = resolvedStage1[i + 1];

      const preCls = classifyMove({
        isBook: false,
        depth: Math.max(before.depth, after.depth),
        color: step.color,
        playedUci: step.uci,
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        from: step.from,
        to: step.to,
        piece: step.piece,
        captured: step.captured,
        scoreBefore: before.score,
        scoreAfter: after.score,
        linesBefore: before.lines,
        afterPvUci: after.lines[0]?.movesUci ?? [],
      });

      const sacCandidate = isRealSacrifice(
        step.fenBefore,
        step.fenAfter,
        step.from,
        step.to,
        step.piece,
        step.captured,
        after.lines[0]?.movesUci,
      );
      const mateThreat = before.score.mate !== null || after.score.mate !== null;

      // Sharp position where player matched #1 engine move -> verify MultiPV=2 gap for Great (!)
      const isTopMove = before.bestMoveUci !== null && before.bestMoveUci === step.uci;
      const prevCp = i > 0 ? resolvedStage1[i - 1]?.score.cp ?? 0 : 0;
      const curCp = before.score.cp ?? 0;
      const isSharpPosition =
        Math.abs(curCp) >= 80 &&
        Math.abs(curCp) <= 650 &&
        (Math.abs(curCp - prevCp) >= 60 || preCls.winBefore >= 35);

      if (preCls.winLoss > 4 || sacCandidate || mateThreat || (isTopMove && isSharpPosition)) {
        criticalPosIndices.add(i);
        criticalPosIndices.add(i + 1);
      }
    }

    const stage2Queue: number[] = [];
    for (const idx of criticalPosIndices) {
      const existing = resolvedStage1[idx];
      if (!existing || existing.source === 'book' || existing.source === 'tablebase') continue;
      if (existing.depth >= 18 && existing.lines.length >= 2) continue;

      const cachedDeep = await getCachedPositionEval(fensToEval[idx], 18, 2);
      if (cachedDeep) {
        resolvedStage1[idx] = cachedDeep;
        continue;
      }
      stage2Queue.push(idx);
    }

    if (stage2Queue.length > 0) {
      let stage2Done = 0;
      emitProgress('stage2', 0, stage2Queue.length);

      await runWithDynamicPriority(
        stage2Queue,
        4,
        () => options.getFocusPly?.() ?? 0,
        async (posIdx) => {
          if (signal?.aborted) throw new Error('CANCELLED');
          try {
            const upgraded = await router.evaluateWithEngineTiers(
              fensToEval[posIdx],
              {
                depth: 18,
                variants: 2,
                maxThinkingTime: 100,
                transport: options.transport,
                directEngineOnly: true,
              },
              signal,
            );
            fetchedViaNetworkCount++;
            const prev = resolvedStage1[posIdx];
            if (upgraded.depth >= prev.depth || upgraded.lines.length > prev.lines.length) {
              resolvedStage1[posIdx] = upgraded;
            }
          } catch (err) {
            if (err instanceof Error && err.message === 'CANCELLED') throw err;
          }
          stage2Done++;
          emitProgress('stage2', stage2Done, stage2Queue.length);
          emitStreamingPartial();
        },
        undefined,
        signal,
      );
    }

    const elapsedMs = Date.now() - startTime;
    const finalResult = buildGameAnalysisResultFromEvals(
      game,
      resolvedStage1,
      'direct',
      elapsedMs,
      options.transport,
    );

    onProgress?.({
      phase: 'done',
      completedPositions: totalPositions,
      totalPositions,
      percent: 100,
      sources: finalResult.sources ?? tallySources(resolvedStage1),
      lichessPaused: router.isLichessPaused,
      lichessDisabledAfter404: router.isLichessDisabledBy404,
      chessApiCircuitOpen: router.isChessApiCircuitOpen,
      stockfishSlowWarning: router.usedStockfishEmergency,
      elapsedMs,
      avgMsPerPos:
        fetchedViaNetworkCount > 0 ? Math.round(elapsedMs / fetchedViaNetworkCount) : 0,
      activeRouteLabel: 'سحابي مباشر',
      diagnostics: router.getDiagnosticsSnapshot(),
    });

    return { kind: 'complete', result: finalResult };
  } finally {
    router.dispose();
  }
}
