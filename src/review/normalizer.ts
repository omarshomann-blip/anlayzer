import { Chess } from 'chess.js';
import type { PieceColor, PositionEval } from '../types/chess';
import { uciLineToSan, uciToMoveObj } from '../engine/chessLogic';
import { normalizeProviderName, UNDECLARED_ENGINE_LABEL } from './engineMeta';
import { centipawnsToWinWhite, clamp, scoreToWinWhite } from './math';
import type {
  MaterialTraceData,
  NormalizedPositionEval,
  NormalizedPVLine,
  PlayedMoveEvalMethod,
  RawPerspective,
  RawScoreType,
  ReviewSchemaVersion,
  TablebaseEvalData,
} from './types';

export function getFenKey4(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

export function getTurnFromFen(fen: string): PieceColor {
  return fen.trim().split(/\s+/)[1] === 'b' ? 'b' : 'w';
}

export function inspectTerminalPosition(fen: string): {
  isTerminal: boolean;
  reason: NormalizedPositionEval['terminalReason'];
  cpWhite: number | null;
  mateWhite: number | null;
} {
  try {
    const chess = new Chess(fen);
    if (!chess.isGameOver()) {
      return { isTerminal: false, reason: null, cpWhite: null, mateWhite: null };
    }
    if (chess.isCheckmate()) {
      const whiteWon = chess.turn() === 'b';
      return {
        isTerminal: true,
        reason: 'checkmate',
        cpWhite: whiteWon ? 10000 : -10000,
        mateWhite: 0,
      };
    }
    if (chess.isStalemate()) {
      return { isTerminal: true, reason: 'stalemate', cpWhite: 0, mateWhite: null };
    }
    if (chess.isInsufficientMaterial()) {
      return { isTerminal: true, reason: 'insufficient_material', cpWhite: 0, mateWhite: null };
    }
    if (chess.isThreefoldRepetition()) {
      return { isTerminal: true, reason: 'threefold_repetition', cpWhite: 0, mateWhite: null };
    }
    return { isTerminal: true, reason: 'fifty_move_rule', cpWhite: 0, mateWhite: null };
  } catch {
    return { isTerminal: false, reason: null, cpWhite: null, mateWhite: null };
  }
}

export function isMoveLegalInFen(fen: string, uci: string | null): boolean {
  if (!uci) return false;
  const moveObj = uciToMoveObj(uci);
  if (!moveObj) return false;
  try {
    const chess = new Chess(fen);
    chess.move(moveObj);
    return true;
  } catch {
    return false;
  }
}

function asFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asIntOrNull(val: unknown): number | null {
  const n = asFiniteNumber(val);
  return n === null ? null : Math.round(n);
}

function asCleanString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim());
}

function asUciArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is string => typeof x === 'string' && x.trim().length >= 4).map((x) => x.trim());
}

function normalizeTerminalReason(val: unknown): NormalizedPositionEval['terminalReason'] {
  if (
    val === 'checkmate' ||
    val === 'stalemate' ||
    val === 'insufficient_material' ||
    val === 'threefold_repetition' ||
    val === 'fifty_move_rule'
  ) {
    return val;
  }
  return null;
}

function parseMaterialTrace(raw: unknown): MaterialTraceData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  return {
    immediateDelta: asFiniteNumber(obj.immediateDelta),
    netAfterReply: asFiniteNumber(obj.netAfterReply),
    netAfterTwoPlies: asFiniteNumber(obj.netAfterTwoPlies),
    riskedMaterialPoints: asFiniteNumber(obj.riskedMaterialPoints),
    isRealSacrificeCandidate:
      typeof obj.isRealSacrificeCandidate === 'boolean' ? obj.isRealSacrificeCandidate : undefined,
    capturedValue: asFiniteNumber(obj.capturedValue),
    movedPieceValue: asFiniteNumber(obj.movedPieceValue),
    replyMoveUci: asCleanString(obj.replyMoveUci),
    recaptureMoveUci: asCleanString(obj.recaptureMoveUci),
  };
}

function parseTablebase(raw: unknown): TablebaseEvalData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const category = asCleanString(obj.category);
  const categoryWhite = asCleanString(obj.categoryWhite);
  const dtm = asIntOrNull(obj.dtm);
  const dtmWhite = asIntOrNull(obj.dtmWhite);
  const dtz = asIntOrNull(obj.dtz);
  const bestMove = asCleanString(obj.bestMove);
  if (!category && !categoryWhite && dtm === null && dtmWhite === null && dtz === null && !bestMove) {
    return null;
  }
  return { category, categoryWhite, dtm, dtmWhite, dtz, bestMove };
}

function computeClampedCpWhite(
  cpWhite: number | null,
  mateWhite: number | null,
  explicitClamped?: unknown,
): number | null {
  const explicit = asIntOrNull(explicitClamped);
  if (explicit !== null) return clamp(explicit, -1000, 1000);
  if (mateWhite !== null) {
    if (mateWhite > 0) return 1000;
    if (mateWhite < 0) return -1000;
    return (cpWhite ?? 0) >= 0 ? 1000 : -1000;
  }
  if (cpWhite !== null) return clamp(cpWhite, -1000, 1000);
  return null;
}

function convertLineToSanResilient(
  fen: string,
  uciMoves: string[],
  fallbackMoveUci: string | null,
): string[] {
  if (uciMoves.length === 0) return [];
  const direct = uciLineToSan(fen, uciMoves, 6);
  if (direct.length > 0) return direct;
  if (fallbackMoveUci) {
    const moveObj = uciToMoveObj(fallbackMoveUci);
    if (moveObj) {
      try {
        const chess = new Chess(fen);
        chess.move(moveObj);
        return uciLineToSan(chess.fen(), uciMoves, 6);
      } catch {
        // ignore
      }
    }
  }
  return [];
}

export function normalizeScoreFields(params: {
  cpWhite?: unknown;
  mateWhite?: unknown;
  cp?: unknown;
  evalPawns?: unknown;
  mate?: unknown;
  perspective: RawPerspective;
  turn: PieceColor;
}): {
  ok: boolean;
  error: string | null;
  cpWhite: number | null;
  mateWhite: number | null;
  rawScore: number | null;
  rawScoreType: RawScoreType | null;
  rawPerspective: RawPerspective;
  evalPawnsConvertedToCp: boolean;
  auditNotes: string[];
} {
  const auditNotes: string[] = [];
  const sign = params.perspective === 'white' ? 1 : params.turn === 'w' ? 1 : -1;

  const explicitMateW = asIntOrNull(params.mateWhite);
  const explicitCpW = asIntOrNull(params.cpWhite);
  if (explicitMateW !== null) {
    return {
      ok: true,
      error: null,
      cpWhite: null,
      mateWhite: explicitMateW,
      rawScore: explicitMateW,
      rawScoreType: 'mate',
      rawPerspective: 'white',
      evalPawnsConvertedToCp: false,
      auditNotes,
    };
  }
  if (explicitCpW !== null) {
    return {
      ok: true,
      error: null,
      cpWhite: explicitCpW,
      mateWhite: null,
      rawScore: explicitCpW,
      rawScoreType: 'cp',
      rawPerspective: 'white',
      evalPawnsConvertedToCp: false,
      auditNotes,
    };
  }

  const rawMate = asIntOrNull(params.mate);
  if (rawMate !== null) {
    return {
      ok: true,
      error: null,
      cpWhite: null,
      mateWhite: rawMate * sign,
      rawScore: rawMate,
      rawScoreType: 'mate',
      rawPerspective: params.perspective,
      evalPawnsConvertedToCp: false,
      auditNotes,
    };
  }

  const rawCp = asFiniteNumber(params.cp);
  if (rawCp !== null) {
    const cpInt = Math.round(rawCp * sign);
    return {
      ok: true,
      error: null,
      cpWhite: cpInt,
      mateWhite: null,
      rawScore: rawCp,
      rawScoreType: 'cp',
      rawPerspective: params.perspective,
      evalPawnsConvertedToCp: false,
      auditNotes,
    };
  }

  const rawEval = asFiniteNumber(params.evalPawns);
  if (rawEval !== null) {
    const convertedCp = Math.round(rawEval * 100 * sign);
    auditNotes.push(`converted_eval_pawns_to_cp_x100(${rawEval}->${convertedCp})`);
    return {
      ok: true,
      error: null,
      cpWhite: convertedCp,
      mateWhite: null,
      rawScore: rawEval,
      rawScoreType: 'cp',
      rawPerspective: params.perspective,
      evalPawnsConvertedToCp: true,
      auditNotes,
    };
  }

  return {
    ok: false,
    error: 'MISSING_SCORE_CP_AND_MATE',
    cpWhite: null,
    mateWhite: null,
    rawScore: null,
    rawScoreType: null,
    rawPerspective: params.perspective,
    evalPawnsConvertedToCp: false,
    auditNotes: ['missing_cp_and_mate_no_zero_fallback'],
  };
}

export function normalizeRawServerPosition(
  raw: Record<string, unknown>,
  expectedFen: string,
  index: number,
  defaultSource: string,
  defaultEngineName?: string | null,
): NormalizedPositionEval {
  const presentJsonKeys = Object.keys(raw);
  const terminal = inspectTerminalPosition(expectedFen);
  const turn = getTurnFromFen(expectedFen);
  const reportedFen = typeof raw.fen === 'string' && raw.fen.trim() ? raw.fen.trim() : expectedFen;
  const fenKey4 = getFenKey4(reportedFen);

  const hasV44Fields = raw.schemaVersion === '4.4';
  const hasV43Fields = hasV44Fields || raw.schemaVersion === '4.3';
  const hasV42Fields = hasV43Fields || raw.schemaVersion === '4.2';
  const hasV41Fields = hasV42Fields || raw.schemaVersion === '4.1';
  const hasV40Fields =
    hasV41Fields ||
    raw.schemaVersion === '4.0' ||
    'confidence' in raw ||
    'evalDriftCp' in raw ||
    'timeLimitedHit' in raw ||
    'pass2Depth' in raw;
  const hasV30Fields =
    hasV40Fields ||
    raw.schemaVersion === '3.0' ||
    'moveTactics' in raw ||
    'refutationTactics' in raw ||
    'endgameType' in raw ||
    'isBook' in raw;
  const hasV22Fields =
    hasV30Fields ||
    raw.schemaVersion === '2.2' ||
    'cpWhiteClamped' in raw ||
    'terminalType' in raw ||
    'playedMoveEvalMethod' in raw ||
    'materialTrace' in raw ||
    'tablebase' in raw ||
    'threatMoveUci' in raw ||
    'threatRefutationPv' in raw ||
    'playedMoveMateWhite' in raw;
  const hasV21Fields =
    hasV22Fields ||
    raw.schemaVersion === '2.1' ||
    'playedMoveScoreCpWhite' in raw ||
    'thirdBestScoreCpWhite' in raw ||
    'pv3' in raw;
  const hasV2Fields =
    hasV21Fields ||
    'cpWhite' in raw ||
    'mateWhite' in raw ||
    'rawScore' in raw ||
    'schemaVersion' in raw ||
    'winPercentWhite' in raw;
  const schemaVersion: ReviewSchemaVersion = hasV44Fields
    ? '4.4'
    : hasV43Fields
      ? '4.3'
      : hasV42Fields
        ? '4.2'
      : hasV41Fields
      ? '4.1'
      : hasV40Fields
        ? '4.0'
        : hasV30Fields
          ? '3.0'
          : hasV22Fields
            ? '2.2'
            : hasV21Fields
              ? '2.1'
              : hasV2Fields
                ? '2.0'
                : '1.0';

  const source = normalizeProviderName(raw.source, defaultSource);
  const engineName =
    typeof raw.engineName === 'string' && raw.engineName.trim()
      ? raw.engineName.trim()
      : defaultEngineName && defaultEngineName.trim()
        ? defaultEngineName.trim()
        : UNDECLARED_ENGINE_LABEL;

  const missingJsonKeys: string[] = [];
  if (schemaVersion === '1.0') {
    for (const reqKey of ['cpWhite', 'rawScore', 'nodes', 'engineName']) {
      if (!(reqKey in raw)) missingJsonKeys.push(reqKey);
    }
  }

  const playedMoveUci =
    typeof raw.playedMoveUci === 'string' && raw.playedMoveUci.trim().length >= 4
      ? raw.playedMoveUci.trim()
      : null;

  const parsedTablebase = parseTablebase(raw.tablebase);
  const parsedMaterialTrace = parseMaterialTrace(raw.materialTrace);
  const rawLegalMovesCount = asIntOrNull(raw.legalMovesCount);
  const threatMoveUci = asCleanString(raw.threatMoveUci);
  const threatRefutationPv = asUciArray(raw.threatRefutationPv);
  const threatCpWhite = asIntOrNull(raw.threatCpWhite);

  const isTerminalFromChessOrRaw = terminal.isTerminal || raw.isTerminal === true;
  const resolvedTerminalReason = terminal.reason ?? normalizeTerminalReason(raw.terminalType);

  const isBookFlag = typeof raw.isBook === 'boolean' ? raw.isBook : undefined;
  const parsedMoveTactics = asStringArray(raw.moveTactics);
  const parsedRefutationTactics = asStringArray(raw.refutationTactics);
  const parsedEndgameType = asCleanString(raw.endgameType);

  if (isTerminalFromChessOrRaw) {
    const termCpWhite = terminal.cpWhite ?? asIntOrNull(raw.cpWhite) ?? 0;
    const termMateWhite = terminal.mateWhite ?? asIntOrNull(raw.mateWhite);
    return {
      index,
      fen: reportedFen,
      fenKey4,
      turn,
      valid: true,
      validationError: null,
      schemaVersion,
      source: 'local-terminal',
      engineName: 'chess.js (Terminal Rule)',
      rawScore: termMateWhite ?? termCpWhite,
      rawScoreType: termMateWhite !== null ? 'mate' : 'cp',
      rawPerspective: 'white',
      evalPawnsConvertedToCp: false,
      auditNotes: [`terminal_${resolvedTerminalReason ?? 'checkmate'}`],
      presentJsonKeys,
      missingJsonKeys,
      cpWhite: termCpWhite,
      cpWhiteClamped: computeClampedCpWhite(termCpWhite, termMateWhite, raw.cpWhiteClamped),
      mateWhite: termMateWhite,
      winWhite: scoreToWinWhite(termCpWhite, termMateWhite),
      bestScoreCpWhite: termCpWhite,
      secondBestScoreCpWhite: null,
      secondBestMateWhite: null,
      thirdBestScoreCpWhite: null,
      thirdBestMateWhite: null,
      playedMoveUci,
      playedMoveScoreCpWhite: null,
      playedMoveMateWhite: null,
      playedMovePv: [],
      playedMovePvSan: [],
      playedMoveEvalMethod: asCleanString(raw.playedMoveEvalMethod) as PlayedMoveEvalMethod,
      materialTrace: parsedMaterialTrace,
      tablebase: parsedTablebase,
      threatMoveUci: null,
      threatMoveSan: null,
      threatRefutationPv: [],
      threatRefutationPvSan: [],
      threatCpWhite: null,
      bestMoveUci: null,
      bestMoveSan: null,
      bestMoveLegal: true,
      pv: [],
      pvSan: [],
      pv2: [],
      pv2San: [],
      pv3: [],
      pv3San: [],
      lines: [],
      depth: 99,
      seldepth: null,
      nodes: null,
      nps: null,
      timeMs: null,
      multiPV: 1,
      legalMovesCount: rawLegalMovesCount ?? 0,
      isBook: isBookFlag,
      moveTactics: parsedMoveTactics,
      refutationTactics: parsedRefutationTactics,
      endgameType: parsedEndgameType,
      isTerminal: true,
      terminalType: resolvedTerminalReason,
      terminalReason: resolvedTerminalReason,
    };
  }

  const rawScoreObj =
    typeof raw.score === 'object' && raw.score !== null
      ? (raw.score as { cp?: unknown; mate?: unknown })
      : null;

  const rawPersp: RawPerspective =
    raw.rawPerspective === 'side_to_move' ? 'side_to_move' : 'white';

  const normalizedScore = normalizeScoreFields({
    cpWhite: raw.cpWhite,
    mateWhite: raw.mateWhite,
    cp: raw.cp ?? rawScoreObj?.cp,
    evalPawns: raw.eval,
    mate: raw.mate ?? rawScoreObj?.mate,
    perspective: rawPersp,
    turn,
  });

  const parsedLines: NormalizedPVLine[] = [];
  if (Array.isArray(raw.lines) && raw.lines.length > 0) {
    for (let i = 0; i < raw.lines.length; i++) {
      const l = raw.lines[i] as Record<string, unknown>;
      const lScoreObj =
        typeof l.score === 'object' && l.score !== null
          ? (l.score as { cp?: unknown; mate?: unknown })
          : null;
      const ls = normalizeScoreFields({
        cpWhite: l.cpWhite,
        mateWhite: l.mateWhite,
        cp: l.cp ?? lScoreObj?.cp,
        evalPawns: l.eval,
        mate: l.mate ?? lScoreObj?.mate,
        perspective: rawPersp,
        turn,
      });
      if (!ls.ok) continue;
      const movesUci = Array.isArray(l.movesUci)
        ? l.movesUci.filter((x): x is string => typeof x === 'string' && x.length >= 4)
        : [];
      parsedLines.push({
        multipv: asIntOrNull(l.multipv) ?? i + 1,
        depth: asIntOrNull(l.depth) ?? asIntOrNull(raw.depth) ?? 0,
        seldepth: asIntOrNull(l.seldepth) ?? asIntOrNull(raw.seldepth),
        cpWhite: ls.cpWhite,
        mateWhite: ls.mateWhite,
        winWhite: scoreToWinWhite(ls.cpWhite, ls.mateWhite),
        movesUci,
        movesSan: uciLineToSan(expectedFen, movesUci, 6),
      });
    }
    parsedLines.sort((a, b) => a.multipv - b.multipv);
  }

  const pv1Arr = Array.isArray(raw.pv)
    ? raw.pv.filter((x): x is string => typeof x === 'string' && x.length >= 4)
    : parsedLines[0]?.movesUci ?? [];
  const pv2Arr = Array.isArray(raw.pv2)
    ? raw.pv2.filter((x): x is string => typeof x === 'string' && x.length >= 4)
    : parsedLines[1]?.movesUci ?? [];
  const pv3Arr = Array.isArray(raw.pv3)
    ? raw.pv3.filter((x): x is string => typeof x === 'string' && x.length >= 4)
    : parsedLines[2]?.movesUci ?? [];

  const bestMoveUci =
    typeof raw.bestMove === 'string' && raw.bestMove.length >= 4
      ? raw.bestMove
      : typeof raw.bestMoveUci === 'string' && raw.bestMoveUci.length >= 4
        ? raw.bestMoveUci
        : pv1Arr[0] ?? parsedTablebase?.bestMove ?? null;

  const bestMoveSanArr = bestMoveUci ? uciLineToSan(expectedFen, [bestMoveUci], 1) : [];
  const bestMoveLegal = bestMoveUci ? isMoveLegalInFen(expectedFen, bestMoveUci) : false;

  const lineCp = (idx: number): number | null => {
    const ln = parsedLines[idx];
    if (!ln) return null;
    if (ln.cpWhite !== null) return ln.cpWhite;
    if (ln.mateWhite !== null) return ln.mateWhite > 0 ? 10000 : -10000;
    return null;
  };

  const secondBestMateWhite = asIntOrNull(raw.secondBestMateWhite) ?? parsedLines[1]?.mateWhite ?? null;
  const thirdBestMateWhite = asIntOrNull(raw.thirdBestMateWhite) ?? parsedLines[2]?.mateWhite ?? null;
  const secondBestCp = asIntOrNull(raw.secondBestScoreCpWhite) ?? lineCp(1);
  const thirdBestCp = asIntOrNull(raw.thirdBestScoreCpWhite) ?? lineCp(2);

  if (parsedLines.length === 0 && normalizedScore.ok) {
    parsedLines.push({
      multipv: 1,
      depth: asIntOrNull(raw.depth) ?? 0,
      seldepth: asIntOrNull(raw.seldepth),
      cpWhite: normalizedScore.cpWhite,
      mateWhite: normalizedScore.mateWhite,
      winWhite: scoreToWinWhite(normalizedScore.cpWhite, normalizedScore.mateWhite),
      movesUci: pv1Arr.length > 0 ? pv1Arr : bestMoveUci ? [bestMoveUci] : [],
      movesSan: uciLineToSan(expectedFen, pv1Arr.length > 0 ? pv1Arr : bestMoveUci ? [bestMoveUci] : [], 6),
    });
  }

  if (parsedLines.length < 2 && pv2Arr.length > 0 && (secondBestCp !== null || secondBestMateWhite !== null)) {
    parsedLines.push({
      multipv: 2,
      depth: asIntOrNull(raw.depth) ?? 0,
      seldepth: asIntOrNull(raw.seldepth),
      cpWhite: secondBestCp,
      mateWhite: secondBestMateWhite,
      winWhite: scoreToWinWhite(secondBestCp, secondBestMateWhite),
      movesUci: pv2Arr,
      movesSan: uciLineToSan(expectedFen, pv2Arr, 6),
    });
  }

  if (parsedLines.length < 3 && pv3Arr.length > 0 && (thirdBestCp !== null || thirdBestMateWhite !== null)) {
    parsedLines.push({
      multipv: 3,
      depth: asIntOrNull(raw.depth) ?? 0,
      seldepth: asIntOrNull(raw.seldepth),
      cpWhite: thirdBestCp,
      mateWhite: thirdBestMateWhite,
      winWhite: scoreToWinWhite(thirdBestCp, thirdBestMateWhite),
      movesUci: pv3Arr,
      movesSan: uciLineToSan(expectedFen, pv3Arr, 6),
    });
  }

  const depth = asIntOrNull(raw.depth) ?? (parsedLines[0]?.depth || null);
  const winWhite = normalizedScore.ok
    ? scoreToWinWhite(normalizedScore.cpWhite, normalizedScore.mateWhite)
    : null;

  const bestScoreCpWhite =
    asIntOrNull(raw.bestScoreCpWhite) ??
    (normalizedScore.mateWhite !== null
      ? normalizedScore.mateWhite === 0
        ? normalizedScore.cpWhite ?? 10000
        : normalizedScore.mateWhite > 0
          ? 10000
          : -10000
      : normalizedScore.cpWhite);

  const playedMoveMateWhite = asIntOrNull(raw.playedMoveMateWhite);
  const playedMoveScoreCpWhite =
    asIntOrNull(raw.playedMoveScoreCpWhite) ??
    (playedMoveMateWhite !== null ? (playedMoveMateWhite > 0 ? 10000 : playedMoveMateWhite < 0 ? -10000 : 0) : null);

  const playedMovePv = asUciArray(raw.playedMovePv);
  const playedMovePvSan = convertLineToSanResilient(expectedFen, playedMovePv, playedMoveUci);
  const playedMoveEvalMethod =
    (asCleanString(raw.playedMoveEvalMethod) as PlayedMoveEvalMethod) ??
    (playedMoveUci && bestMoveUci && playedMoveUci === bestMoveUci
      ? 'best_move'
      : playedMoveUci && pv2Arr[0] === playedMoveUci
        ? 'multipv2'
        : playedMoveUci && pv3Arr[0] === playedMoveUci
          ? 'multipv3'
          : playedMoveScoreCpWhite !== null
            ? 'root_moves'
            : null);

  const threatMoveSan = threatMoveUci
    ? convertLineToSanResilient(expectedFen, [threatMoveUci], playedMoveUci)[0] ?? null
    : null;
  const threatRefutationPvSan = convertLineToSanResilient(expectedFen, threatRefutationPv, playedMoveUci);

  return {
    index,
    fen: reportedFen,
    fenKey4,
    turn,
    valid: normalizedScore.ok,
    validationError: normalizedScore.error,
    schemaVersion,
    source,
    engineName,
    rawScore: asFiniteNumber(raw.rawScore) ?? normalizedScore.rawScore,
    rawScoreType:
      raw.rawScoreType === 'cp' || raw.rawScoreType === 'mate'
        ? raw.rawScoreType
        : normalizedScore.rawScoreType,
    rawPerspective: normalizedScore.rawPerspective,
    evalPawnsConvertedToCp: normalizedScore.evalPawnsConvertedToCp,
    auditNotes: normalizedScore.auditNotes,
    presentJsonKeys,
    missingJsonKeys,
    cpWhite: normalizedScore.cpWhite,
    cpWhiteClamped: computeClampedCpWhite(normalizedScore.cpWhite, normalizedScore.mateWhite, raw.cpWhiteClamped),
    mateWhite: normalizedScore.mateWhite,
    winWhite,
    bestScoreCpWhite,
    secondBestScoreCpWhite: secondBestCp,
    secondBestMateWhite,
    thirdBestScoreCpWhite: thirdBestCp,
    thirdBestMateWhite,
    playedMoveUci,
    playedMoveScoreCpWhite,
    playedMoveMateWhite,
    playedMovePv,
    playedMovePvSan,
    playedMoveEvalMethod,
    materialTrace: parsedMaterialTrace,
    tablebase: parsedTablebase,
    threatMoveUci,
    threatMoveSan,
    threatRefutationPv,
    threatRefutationPvSan,
    threatCpWhite,
    bestMoveUci,
    bestMoveSan: bestMoveSanArr[0] ?? null,
    bestMoveLegal,
    pv: pv1Arr,
    pvSan: uciLineToSan(expectedFen, pv1Arr, 6),
    pv2: pv2Arr,
    pv2San: uciLineToSan(expectedFen, pv2Arr, 6),
    pv3: pv3Arr,
    pv3San: uciLineToSan(expectedFen, pv3Arr, 6),
    lines: parsedLines,
    depth,
    seldepth: asIntOrNull(raw.seldepth),
    nodes: asIntOrNull(raw.nodes),
    nps: asIntOrNull(raw.nps),
    timeMs: asIntOrNull(raw.timeMs),
    multiPV: asIntOrNull(raw.multiPV) ?? Math.max(1, parsedLines.length),
    legalMovesCount: rawLegalMovesCount,
    isBook: isBookFlag,
    moveTactics: parsedMoveTactics,
    refutationTactics: parsedRefutationTactics,
    endgameType: parsedEndgameType,
    isTerminal: false,
    terminalType: null,
    terminalReason: null,
  };
}

export function normalizeExistingPositionEval(
  ev: PositionEval | undefined,
  expectedFen: string,
  index: number,
): NormalizedPositionEval {
  if (!ev) {
    const terminal = inspectTerminalPosition(expectedFen);
    if (terminal.isTerminal) {
      return normalizeRawServerPosition({}, expectedFen, index, 'local-terminal', 'chess.js');
    }
    return {
      index,
      fen: expectedFen,
      fenKey4: getFenKey4(expectedFen),
      turn: getTurnFromFen(expectedFen),
      valid: false,
      validationError: 'POSITION_MISSING_EVALUATION',
      schemaVersion: '3.0',
      source: 'unknown',
      engineName: UNDECLARED_ENGINE_LABEL,
      rawScore: null,
      rawScoreType: null,
      rawPerspective: 'white',
      evalPawnsConvertedToCp: false,
      auditNotes: ['position_missing_eval_no_zero_fallback'],
      presentJsonKeys: [],
      missingJsonKeys: ['score'],
      cpWhite: null,
      cpWhiteClamped: null,
      mateWhite: null,
      winWhite: null,
      bestScoreCpWhite: null,
      secondBestScoreCpWhite: null,
      secondBestMateWhite: null,
      thirdBestScoreCpWhite: null,
      thirdBestMateWhite: null,
      playedMoveUci: null,
      playedMoveScoreCpWhite: null,
      playedMoveMateWhite: null,
      playedMovePv: [],
      playedMovePvSan: [],
      playedMoveEvalMethod: null,
      materialTrace: null,
      tablebase: null,
      threatMoveUci: null,
      threatMoveSan: null,
      threatRefutationPv: [],
      threatRefutationPvSan: [],
      threatCpWhite: null,
      bestMoveUci: null,
      bestMoveSan: null,
      bestMoveLegal: false,
      pv: [],
      pvSan: [],
      pv2: [],
      pv2San: [],
      pv3: [],
      pv3San: [],
      lines: [],
      depth: null,
      seldepth: null,
      nodes: null,
      nps: null,
      timeMs: null,
      multiPV: 1,
      legalMovesCount: null,
      isBook: false,
      moveTactics: [],
      refutationTactics: [],
      endgameType: null,
      isTerminal: false,
      terminalType: null,
      terminalReason: null,
    };
  }

  return normalizeRawServerPosition(
    {
      schemaVersion: '3.0',
      fen: ev.fen,
      depth: ev.depth,
      source: ev.source,
      isBook: ev.source === 'book',
      engineName:
        ev.source === 'book'
          ? 'Local Opening Book'
          : ev.source === 'lichess' || ev.source === 'tablebase'
            ? 'Lichess Database'
            : UNDECLARED_ENGINE_LABEL,
      cpWhite: ev.score.cp,
      mateWhite: ev.score.mate,
      rawScore: ev.score.mate ?? ev.score.cp,
      rawScoreType: ev.score.mate !== null ? 'mate' : 'cp',
      rawPerspective: 'white',
      bestMove: ev.bestMoveUci,
      lines: ev.lines.map((l) => ({
        multipv: l.multipv,
        depth: l.depth,
        cpWhite: l.score.cp,
        mateWhite: l.score.mate,
        movesUci: l.movesUci,
      })),
    },
    expectedFen,
    index,
    ev.source,
  );
}

