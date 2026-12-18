import { Chess } from 'chess.js';
import type { PieceColor, PositionEval } from '../types/chess';
import { uciLineToSan, uciToMoveObj } from '../engine/chessLogic';
import { normalizeProviderName, UNDECLARED_ENGINE_LABEL } from './engineMeta';
import { centipawnsToWinWhite, scoreToWinWhite } from './math';
import type {
  NormalizedPositionEval,
  NormalizedPVLine,
  RawPerspective,
  RawScoreType,
  ReviewSchemaVersion,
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

  const hasV21Fields =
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
  const schemaVersion: ReviewSchemaVersion = hasV21Fields ? '2.1' : hasV2Fields ? '2.0' : '1.0';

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

  if (terminal.isTerminal) {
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
      rawScore: terminal.mateWhite ?? terminal.cpWhite,
      rawScoreType: terminal.mateWhite !== null ? 'mate' : 'cp',
      rawPerspective: 'white',
      evalPawnsConvertedToCp: false,
      auditNotes: [`terminal_${terminal.reason}`],
      presentJsonKeys,
      missingJsonKeys,
      cpWhite: terminal.cpWhite,
      mateWhite: terminal.mateWhite,
      winWhite: scoreToWinWhite(terminal.cpWhite, terminal.mateWhite),
      bestScoreCpWhite: terminal.cpWhite,
      secondBestScoreCpWhite: null,
      thirdBestScoreCpWhite: null,
      playedMoveUci,
      playedMoveScoreCpWhite: null,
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
      isTerminal: true,
      terminalReason: terminal.reason,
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
        : pv1Arr[0] ?? null;

  const bestMoveSanArr = bestMoveUci ? uciLineToSan(expectedFen, [bestMoveUci], 1) : [];
  const bestMoveLegal = bestMoveUci ? isMoveLegalInFen(expectedFen, bestMoveUci) : false;

  const lineCp = (idx: number): number | null => {
    const ln = parsedLines[idx];
    if (!ln) return null;
    if (ln.cpWhite !== null) return ln.cpWhite;
    if (ln.mateWhite !== null) return ln.mateWhite > 0 ? 10000 : -10000;
    return null;
  };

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

  if (parsedLines.length < 2 && pv2Arr.length > 0 && secondBestCp !== null) {
    parsedLines.push({
      multipv: 2,
      depth: asIntOrNull(raw.depth) ?? 0,
      seldepth: asIntOrNull(raw.seldepth),
      cpWhite: secondBestCp,
      mateWhite: null,
      winWhite: centipawnsToWinWhite(secondBestCp),
      movesUci: pv2Arr,
      movesSan: uciLineToSan(expectedFen, pv2Arr, 6),
    });
  }

  if (parsedLines.length < 3 && pv3Arr.length > 0 && thirdBestCp !== null) {
    parsedLines.push({
      multipv: 3,
      depth: asIntOrNull(raw.depth) ?? 0,
      seldepth: asIntOrNull(raw.seldepth),
      cpWhite: thirdBestCp,
      mateWhite: null,
      winWhite: centipawnsToWinWhite(thirdBestCp),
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

  const playedMoveScoreCpWhite = asIntOrNull(raw.playedMoveScoreCpWhite);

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
    mateWhite: normalizedScore.mateWhite,
    winWhite,
    bestScoreCpWhite,
    secondBestScoreCpWhite: secondBestCp,
    thirdBestScoreCpWhite: thirdBestCp,
    playedMoveUci,
    playedMoveScoreCpWhite,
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
    isTerminal: false,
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
      schemaVersion: '2.1',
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
      mateWhite: null,
      winWhite: null,
      bestScoreCpWhite: null,
      secondBestScoreCpWhite: null,
      thirdBestScoreCpWhite: null,
      playedMoveUci: null,
      playedMoveScoreCpWhite: null,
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
      isTerminal: false,
      terminalReason: null,
    };
  }

  return normalizeRawServerPosition(
    {
      schemaVersion: '2.1',
      fen: ev.fen,
      depth: ev.depth,
      source: ev.source,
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
