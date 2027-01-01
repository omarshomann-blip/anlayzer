/**
 * ChessLab V9 — Phase 2 Stage B: Pure UCI Parser & White-Perspective Normalizer
 *
 * Strictly obeys Phase 1 contract rules:
 * - expectedScorePctWhite ONLY from exact WDL permille, forced mate, or terminal outcome.
 * - Never invents WDL or applies undocumented sigmoid/cp-to-win conversions.
 * - Separates cp from mate; rejects mate 0.
 * - Separates engine binary SHA-256 from runtimeSettings SHA-256.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AdvertisedUciOption,
  EngineRecordV9,
  ParsedUciInfo,
  PositionEvaluationV9,
  SideToMove,
  WdlPermille,
} from './types';

const UCI_MOVE_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

export function parseIdName(line: string): string | null {
  const m = line.match(/^id name (.+)$/);
  return m ? m[1].trim() : null;
}

export function extractVersionFromIdName(idName: string | null): string | null {
  if (!idName) return null;
  const m = idName.match(/Stockfish\s+([0-9][0-9A-Za-z._-]*)/i);
  return m ? m[1] : null;
}

export function parseUciOptionLine(line: string): AdvertisedUciOption | null {
  if (!line.startsWith('option name ')) return null;
  const typeIdx = line.indexOf(' type ');
  if (typeIdx === -1) return null;
  const name = line.slice('option name '.length, typeIdx).trim();
  const rest = line.slice(typeIdx + ' type '.length).trim();
  const tokens = rest.split(/\s+/);
  const optType = tokens[0] as AdvertisedUciOption['type'];
  if (!['check', 'spin', 'combo', 'button', 'string'].includes(optType)) return null;

  let defaultValue: string | null = null;
  let min: number | null = null;
  let max: number | null = null;
  const vars: string[] = [];

  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === 'default' && i + 1 < tokens.length) {
      const defParts: string[] = [];
      i += 1;
      while (i < tokens.length && !['min', 'max', 'var'].includes(tokens[i])) {
        defParts.push(tokens[i]);
        i += 1;
      }
      i -= 1;
      defaultValue = defParts.join(' ');
    } else if (t === 'min' && i + 1 < tokens.length) {
      const n = Number(tokens[i + 1]);
      if (Number.isFinite(n)) min = n;
      i += 1;
    } else if (t === 'max' && i + 1 < tokens.length) {
      const n = Number(tokens[i + 1]);
      if (Number.isFinite(n)) max = n;
      i += 1;
    } else if (t === 'var' && i + 1 < tokens.length) {
      vars.push(tokens[i + 1]);
      i += 1;
    }
  }

  return { name, type: optType, defaultValue, min, max, vars };
}

export function parseInfoLine(line: string): ParsedUciInfo | null {
  if (!line.startsWith('info ')) return null;
  const tokens = line.trim().split(/\s+/);
  // Ignore pure string diagnostic info lines
  if (tokens[1] === 'string') return null;

  let depth: number | null = null;
  let selDepth: number | null = null;
  let multiPv = 1;
  let scoreKind: 'cp' | 'mate' | null = null;
  let scoreValue: number | null = null;
  let scoreBound: 'lowerbound' | 'upperbound' | null = null;
  let wdlSideToMove: WdlPermille | null = null;
  let nodes: number | null = null;
  let nps: number | null = null;
  let timeMs: number | null = null;
  const pv: string[] = [];

  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === 'depth' && i + 1 < tokens.length) {
      const v = Number(tokens[++i]);
      if (Number.isInteger(v) && v >= 0) depth = v;
    } else if (t === 'seldepth' && i + 1 < tokens.length) {
      const v = Number(tokens[++i]);
      if (Number.isInteger(v) && v >= 0) selDepth = v;
    } else if (t === 'multipv' && i + 1 < tokens.length) {
      const v = Number(tokens[++i]);
      if (Number.isInteger(v) && v >= 1) multiPv = v;
    } else if (t === 'nodes' && i + 1 < tokens.length) {
      const v = Number(tokens[++i]);
      if (Number.isInteger(v) && v >= 0) nodes = v;
    } else if (t === 'nps' && i + 1 < tokens.length) {
      const v = Number(tokens[++i]);
      if (Number.isInteger(v) && v >= 0) nps = v;
    } else if (t === 'time' && i + 1 < tokens.length) {
      const v = Number(tokens[++i]);
      if (Number.isInteger(v) && v >= 0) timeMs = v;
    } else if (t === 'score' && i + 2 < tokens.length) {
      const kind = tokens[++i];
      const rawVal = Number(tokens[++i]);
      if ((kind === 'cp' || kind === 'mate') && Number.isInteger(rawVal)) {
        scoreKind = kind;
        scoreValue = rawVal;
      }
      if (i + 1 < tokens.length && (tokens[i + 1] === 'lowerbound' || tokens[i + 1] === 'upperbound')) {
        scoreBound = tokens[++i] as 'lowerbound' | 'upperbound';
      }
    } else if (t === 'wdl' && i + 3 < tokens.length) {
      const w = Number(tokens[++i]);
      const d = Number(tokens[++i]);
      const l = Number(tokens[++i]);
      if (
        Number.isInteger(w) && Number.isInteger(d) && Number.isInteger(l) &&
        w >= 0 && d >= 0 && l >= 0 &&
        w <= 1000 && d <= 1000 && l <= 1000 &&
        w + d + l === 1000
      ) {
        wdlSideToMove = { win: w, draw: d, loss: l };
      }
    } else if (t === 'pv') {
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (UCI_MOVE_RE.test(tokens[j])) pv.push(tokens[j]);
        else break;
      }
      break;
    }
  }

  if (scoreKind === null && pv.length === 0 && depth === null) return null;
  return {
    depth,
    selDepth,
    multiPv,
    scoreKind,
    scoreValue,
    scoreBound,
    wdlSideToMove,
    nodes,
    nps,
    timeMs,
    pv,
  };
}

export function parseBestMoveLine(line: string): { bestMove: string | null; ponder: string | null } | null {
  if (!line.startsWith('bestmove ')) return null;
  const parts = line.trim().split(/\s+/);
  const rawBest = parts[1] ?? '';
  const bestMove = rawBest && rawBest !== '(none)' && UCI_MOVE_RE.test(rawBest) ? rawBest : null;
  let ponder: string | null = null;
  if (parts[2] === 'ponder' && parts[3] && UCI_MOVE_RE.test(parts[3])) {
    ponder = parts[3];
  }
  return { bestMove, ponder };
}

export function normalizeWdlToWhite(rawSideToMove: WdlPermille, sideToMove: SideToMove): WdlPermille {
  const { win, draw, loss } = rawSideToMove;
  if (
    !Number.isInteger(win) || !Number.isInteger(draw) || !Number.isInteger(loss) ||
    win < 0 || draw < 0 || loss < 0 ||
    win > 1000 || draw > 1000 || loss > 1000 ||
    win + draw + loss !== 1000
  ) {
    throw new Error(`INVALID_WDL_PERMILLE: ${JSON.stringify(rawSideToMove)}`);
  }
  return sideToMove === 'w'
    ? { win, draw, loss }
    : { win: loss, draw, loss: win };
}

export function expectedScorePctWhiteFromWdl(wdlWhite: WdlPermille): number {
  if (wdlWhite.win + wdlWhite.draw + wdlWhite.loss !== 1000) {
    throw new Error('INVALID_WDL_SUM');
  }
  return (wdlWhite.win + 0.5 * wdlWhite.draw) / 10;
}

/**
 * Converts a parsed UCI info line (side-to-move perspective) into a strict
 * Phase 1 PositionEvaluationV9 (White perspective).
 * Throws on `mate 0` (checkmate positions must be handled via `terminal`).
 */
export function buildPositionEvaluationFromInfo(
  info: ParsedUciInfo,
  sideToMove: SideToMove,
  wdlEnabled: boolean,
): PositionEvaluationV9 | null {
  if (info.scoreKind === null || info.scoreValue === null) return null;
  const sign = sideToMove === 'w' ? 1 : -1;

  if (info.scoreKind === 'mate') {
    if (info.scoreValue === 0) {
      throw new Error('UCI_MATE_ZERO_DISALLOWED: terminal checkmate must use score.kind="terminal"');
    }
    const mateInWhite = info.scoreValue * sign;
    const wdlWhite = wdlEnabled && info.wdlSideToMove
      ? normalizeWdlToWhite(info.wdlSideToMove, sideToMove)
      : null;
    return {
      score: { kind: 'mate', mateInWhite },
      wdlWhite,
      expectedScorePctWhite: mateInWhite > 0 ? 100 : 0,
      expectedScoreSource: 'mate_exact',
      depth: info.depth ?? 0,
      nodes: info.nodes,
      pv: [...info.pv],
      stockfishEvaluated: true,
    };
  }

  // scoreKind === 'cp'
  const cpWhite = info.scoreValue * sign;
  if (wdlEnabled && info.wdlSideToMove) {
    const wdlWhite = normalizeWdlToWhite(info.wdlSideToMove, sideToMove);
    return {
      score: { kind: 'cp', cpWhite },
      wdlWhite,
      expectedScorePctWhite: expectedScorePctWhiteFromWdl(wdlWhite),
      expectedScoreSource: 'wdl_exact',
      depth: info.depth ?? 0,
      nodes: info.nodes,
      pv: [...info.pv],
      stockfishEvaluated: true,
    };
  }

  // WDL unavailable or disabled: DO NOT synthesize WDL or substitute a sigmoid!
  return {
    score: { kind: 'cp', cpWhite },
    wdlWhite: null,
    expectedScorePctWhite: null,
    expectedScoreSource: 'unavailable',
    depth: info.depth ?? 0,
    nodes: info.nodes,
    pv: [...info.pv],
    stockfishEvaluated: true,
  };
}

/** Deterministic SHA-256 over runtime settings ONLY (never mixed with engine binary hash). */
export function computeSettingsFingerprintSha256(
  settings: Omit<EngineRecordV9['runtimeSettings'], 'settingsFingerprintSha256'>,
): string {
  const canonical = JSON.stringify({
    hashMbActual: settings.hashMbActual,
    multiPvActual: settings.multiPvActual,
    searchLimitType: settings.searchLimitType,
    searchLimitValue: settings.searchLimitValue,
    syzygyEnabled: settings.syzygyEnabled,
    threadsActual: settings.threadsActual,
    uciShowWdlEnabled: settings.uciShowWdlEnabled,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** Computes real SHA-256 and byte size for the engine artifact file ONLY. */
export function fingerprintEngineArtifact(filePath: string): EngineRecordV9['binaryFingerprint'] {
  try {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return {
        sha256: null,
        artifactName: path.basename(filePath),
        sizeBytes: null,
        verified: false,
      };
    }
    const bytes = fs.readFileSync(resolved);
    return {
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      artifactName: path.basename(resolved),
      sizeBytes: bytes.length,
      verified: true,
    };
  } catch {
    return {
      sha256: null,
      artifactName: path.basename(filePath),
      sizeBytes: null,
      verified: false,
    };
  }
}
