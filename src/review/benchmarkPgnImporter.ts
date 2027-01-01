import { Chess } from 'chess.js';
import type { BenchmarkReferenceGame } from './benchmarkGames';
import type { BenchmarkExpandedGameSpec } from './benchmarkExpandedGames';

export type BenchmarkTier = 'core8' | 'mammoth63' | 'low_accuracy' | 'expanded30';

export interface BenchmarkFenChapter {
  id: string;
  chapterName: string;
  event: string;
  white: string;
  black: string;
  dateRaw: string;
  dateNormalized: string;
  year: number;
  result: string;
  fen: string;
  sanMoves: string[];
  plies: number;
  pgnClean: string;
}

export interface RejectedPgnEntry {
  index: number;
  label: string;
  move: string | null;
  reason: string;
}

export interface DuplicateMergedEntry {
  sourceLabel: string;
  chapterName: string;
  matchedCoreId: string;
  canonicalHash: string;
}

export interface MammothIngestionStats {
  totalBlocks: number;
  standardGames: number;
  fenChapters: number;
  duplicatesMerged: number;
  rejectedCount: number;
  autoFilledPendingIds: string[];
  duplicates: DuplicateMergedEntry[];
  rejected: RejectedPgnEntry[];
}

export interface ParsedMammothGame {
  id: string;
  order: number;
  gameNumber: number | null;
  tier: 'mammoth63';
  suiteGroup: 'mammoth63';
  chapterName: string;
  event: string;
  dateRaw: string;
  dateNormalized: string;
  year: number;
  whiteRaw: string;
  blackRaw: string;
  white: string;
  black: string;
  eco: string;
  opening: string;
  result: '1-0' | '0-1' | '1/2-1/2' | '*';
  expectedResult: '1-0' | '0-1' | '1/2-1/2';
  expectedPlies: number;
  canonicalHash: string;
  pgn: string;
  titleAr: string;
  categoryAr: string;
  category: string;
  expectedAccuracyBand: 'high' | 'medium' | 'low' | 'mixed';
  matchedPendingId: string | null;
  status: 'ready';
}

export interface MammothParseResult {
  games: ParsedMammothGame[];
  fenChapters: BenchmarkFenChapter[];
  stats: MammothIngestionStats;
}

/**
 * Strips any leading numeric index prefix like "38_" or "09_38_" from a game ID
 * so prepending a suite index never creates double-numeric IDs (e.g. 09_38_gibaud_lazard_1924 -> gibaud_lazard_1924).
 */
export function stripLeadingNumericPrefix(gameId: string): string {
  const cleaned = String(gameId || '')
    .trim()
    .replace(/^(?:\d{1,3}_)+/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'game';
}

/**
 * Builds a single-prefix game slug like "09_gibaud_lazard_1924" (never "09_38_...").
 */
export function formatIndexedGameId(indexOneBased: number, rawId: string): string {
  const nn = String(Math.max(1, indexOneBased)).padStart(2, '0');
  return `${nn}_${stripLeadingNumericPrefix(rawId)}`;
}

/**
 * Deterministic 64-bit hex hash (FNV-1a pair) of canonical normalized SAN move list.
 * Runs identically in Node and mobile browsers with zero Node crypto dependency.
 */
export function hashCanonicalMoves(sanMoves: string[]): string {
  const normalized = sanMoves
    .map((m) => m.replace(/[+#!?]+/g, '').trim())
    .filter(Boolean)
    .join(' ');
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function extractCanonicalSanFromPgn(pgn: string): string[] {
  const chess = new Chess();
  try {
    chess.loadPgn(pgn);
    return chess.history();
  } catch {
    return [];
  }
}

export function dedupeGamesByCanonicalSanHash<
  T extends { id: string; pgn: string; canonicalHash?: string },
>(games: T[]): { unique: T[]; duplicatesRemoved: number } {
  const seenHashes = new Set<string>();
  const seenIds = new Set<string>();
  const unique: T[] = [];
  let duplicatesRemoved = 0;
  for (const g of games) {
    const preHash = typeof g.canonicalHash === 'string' && g.canonicalHash.trim()
      ? g.canonicalHash.trim()
      : '';
    const sans = preHash ? [] : extractCanonicalSanFromPgn(g.pgn);
    const hashKey = preHash || (sans.length > 0 ? hashCanonicalMoves(sans) : '');
    const baseId = stripLeadingNumericPrefix(g.id);
    if (hashKey) {
      if (seenHashes.has(hashKey)) {
        duplicatesRemoved += 1;
        continue;
      }
      seenHashes.add(hashKey);
    } else if (seenIds.has(baseId)) {
      duplicatesRemoved += 1;
      continue;
    }
    seenIds.add(baseId);
    unique.push(g);
  }
  return { unique, duplicatesRemoved };
}

/**
 * Splits a multi-game PGN blob safely on `[Event "` at the start of a line,
 * NEVER splitting inside `{ ... }` multi-line comments.
 */
export function splitPgnBlocksSafely(rawText: string): string[] {
  const text = (rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let braceDepth = 0;

  for (const line of lines) {
    const isEventHeader = braceDepth === 0 && /^\[Event\s+"/.test(line);
    if (isEventHeader && current.some((l) => l.trim().length > 0)) {
      blocks.push(current.join('\n').trim());
      current = [];
    }
    current.push(line);

    // Track brace depth across lines so [Event " inside comments never splits
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '{') braceDepth += 1;
      else if (line[i] === '}' && braceDepth > 0) braceDepth -= 1;
    }
  }
  if (current.some((l) => l.trim().length > 0)) {
    blocks.push(current.join('\n').trim());
  }
  return blocks;
}

/**
 * Parses PGN header tags respecting escaped quotes (`\"`) inside header values.
 */
export function parsePgnHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = block.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) break;
    if (!trimmed.startsWith('[')) continue;
    const match = trimmed.match(/^\[([A-Za-z0-9_]+)\s+"((?:\\.|[^"\\])*)"\]\s*$/);
    if (match) {
      headers[match[1]] = match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  return headers;
}

function extractBodyAfterHeaders(block: string): string {
  const lines = block.split('\n');
  let i = 0;
  while (i < lines.length && (lines[i].trim().startsWith('[') || lines[i].trim() === '')) {
    if (lines[i].trim() === '' && i > 0) {
      i += 1;
      break;
    }
    i += 1;
  }
  return lines.slice(i).join('\n');
}

/**
 * Strips multi-line `{ ... }` comments (including [%csl], [%cal], URLs),
 * nested `( ... )` variations (including empty ones like `(37. Qb6)`),
 * NAGs (`$1`, `!`, `?`), and trailing `;` line comments.
 */
export function sanitizePgnMoveText(body: string): string {
  // 1. Strip { ... } comments (handles multi-line)
  let out = '';
  let braceDepth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{') {
      braceDepth += 1;
      out += ' ';
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      out += ' ';
    } else if (braceDepth === 0) {
      out += ch;
    }
  }

  // 2. Strip semicolon end-of-line comments
  out = out
    .split('\n')
    .map((line) => {
      const semi = line.indexOf(';');
      return semi >= 0 ? line.slice(0, semi) : line;
    })
    .join(' ');

  // 3. Strip nested ( ... ) variations (including empty variations)
  let noVars = '';
  let parenDepth = 0;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (ch === '(') {
      parenDepth += 1;
      noVars += ' ';
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      noVars += ' ';
    } else if (parenDepth === 0) {
      noVars += ch;
    }
  }

  // 4. Strip NAGs ($1, $146) and inline annotation glyphs (!, ?, !!, ?!, etc.)
  return noVars
    .replace(/\$\d+/g, ' ')
    .replace(/[!?]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes irregular PGN Date tags ("1970", "1984/5", "1981-3", "1998/9") into ISO-like display + integer year.
 */
export function normalizeIrregularDate(dateRaw: string): { year: number; dateNormalized: string } {
  const raw = (dateRaw || '').trim();
  const yMatch = raw.match(/(\d{4})/);
  const year = yMatch ? Number(yMatch[1]) : 0;
  if (/^\d{4}\.\d{2}\.\d{2}$/.test(raw)) {
    return { year, dateNormalized: raw };
  }
  const rangeSlash = raw.match(/^(\d{4})[/-](\d{1,4})$/);
  if (rangeSlash) {
    return { year, dateNormalized: `${rangeSlash[1]}-${rangeSlash[2]}` };
  }
  if (year > 0) {
    return { year, dateNormalized: String(year) };
  }
  return { year: 0, dateNormalized: raw || 'unknown' };
}

function slugToken(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function extractPlayersFromChapterName(chapterName: string): {
  gameNumber: number | null;
  whiteChap: string | null;
  blackChap: string | null;
} {
  const gm = chapterName.match(/^Game\s+(\d+)\s*[:\-–]\s*(.+)$/i);
  const gameNumber = gm ? Number(gm[1]) : null;
  let rest = gm ? gm[2] : chapterName;
  // Strip quoted subtitle prefixes like `"Gufeld's Immortal Game", Vladimir Bagirov - Eduard Gufeld`
  rest = rest.replace(/^"[^"]*"\s*,\s*/, '').trim();
  const pairMatch = rest.match(/^(.+?)\s+[-–]\s+(.+)$/);
  if (pairMatch) {
    return {
      gameNumber,
      whiteChap: pairMatch[1].trim(),
      blackChap: pairMatch[2].trim(),
    };
  }
  return { gameNumber, whiteChap: null, blackChap: null };
}

function pickNormalizedPlayerName(raw: string, chapterCandidate: string | null): string {
  const r = (raw || '').trim();
  const c = (chapterCandidate || '').trim();
  if (!c) return r || 'Unknown';
  if (!r) return c;
  // Prefer chapter name if header is clearly truncated (e.g. "Dragoljub" vs "Dragoljub Minic")
  if (c.length > r.length && c.toLowerCase().includes(r.toLowerCase())) {
    return c;
  }
  // Known source typos: prefer clearer full spelling
  const corrections: Record<string, string> = {
    'Yosif Dorman': 'Yosif Dorfman',
    'Boris Kantler': 'Boris Kantsler',
    'Dragoljub': 'Dragoljub Minic',
  };
  if (corrections[r]) return corrections[r];
  if (r.toLowerCase().includes('ljubojevic') && c.toLowerCase().includes('ljuobomir')) return r;
  if (r.toLowerCase() === 'alexei shirov' && c.toLowerCase() === 'alexi shirov') return r;
  return r;
}

function tokenizeMovesForValidation(sanitizedBody: string): { tokens: string[]; resultToken: string | null } {
  const rawTokens = sanitizedBody.split(/\s+/).filter(Boolean);
  const tokens: string[] = [];
  let resultToken: string | null = null;
  for (const tok of rawTokens) {
    if (tok === '1-0' || tok === '0-1' || tok === '1/2-1/2' || tok === '*') {
      resultToken = tok;
      break;
    }
    // Strip leading move numbers like "1.", "1...", "23."
    const stripped = tok.replace(/^\d+\.+/, '').trim();
    if (!stripped || /^\d+\.+$/.test(tok) || stripped === '...') continue;
    tokens.push(stripped);
  }
  return { tokens, resultToken };
}

function buildCleanPgn(
  headers: Record<string, string>,
  sanMoves: string[],
  result: string,
  fen?: string,
): string {
  const lines = [
    `[Event "${(headers.Event || 'Unknown').replace(/"/g, '\\"')}"]`,
    `[Date "${(headers.Date || '????').replace(/"/g, '\\"')}"]`,
    `[White "${(headers.White || 'White').replace(/"/g, '\\"')}"]`,
    `[Black "${(headers.Black || 'Black').replace(/"/g, '\\"')}"]`,
    `[Result "${result}"]`,
  ];
  if (headers.ECO) lines.push(`[ECO "${headers.ECO}"]`);
  if (headers.ChapterName) lines.push(`[ChapterName "${headers.ChapterName.replace(/"/g, '\\"')}"]`);
  if (fen) {
    lines.push(`[SetUp "1"]`);
    lines.push(`[FEN "${fen}"]`);
  }
  const moveParts: string[] = [];
  let startMoveNum = 1;
  let blackToMove = false;
  if (fen) {
    const fParts = fen.split(/\s+/);
    blackToMove = fParts[1] === 'b';
    startMoveNum = Number(fParts[5] || 1) || 1;
  }
  let mNum = startMoveNum;
  let isBlack = blackToMove;
  for (let i = 0; i < sanMoves.length; i++) {
    if (i === 0 && isBlack) {
      moveParts.push(`${mNum}... ${sanMoves[i]}`);
      isBlack = false;
      mNum += 1;
    } else if (!isBlack) {
      moveParts.push(`${mNum}. ${sanMoves[i]}`);
      isBlack = true;
    } else {
      moveParts.push(sanMoves[i]);
      isBlack = false;
      mNum += 1;
    }
  }
  moveParts.push(result);
  return `${lines.join('\n')}\n\n${moveParts.join(' ')}`;
}

/**
 * Ingests an entire multi-game PGN text (e.g., Mammoth Book Part 2):
 * - Validates every single ply via chess.js
 * - Routes [SetUp "1"] / [FEN "..."] chapters into fenChapters
 * - Deduplicates against core8 via canonical normalized SAN hash
 * - Matches against pending expanded30 slots cleanly
 */
export function ingestMultiGamePgn(
  rawText: string,
  core8Games: BenchmarkReferenceGame[] = [],
  pendingCatalog: BenchmarkExpandedGameSpec[] = [],
): MammothParseResult {
  const blocks = splitPgnBlocksSafely(rawText);
  const games: ParsedMammothGame[] = [];
  const fenChapters: BenchmarkFenChapter[] = [];
  const duplicates: DuplicateMergedEntry[] = [];
  const rejected: RejectedPgnEntry[] = [];
  const autoFilledPendingIds: string[] = [];

  const coreHashMap = new Map<string, string>();
  for (const cg of core8Games) {
    const sans = extractCanonicalSanFromPgn(cg.pgn);
    if (sans.length > 0) {
      coreHashMap.set(hashCanonicalMoves(sans), cg.id);
    }
  }

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx];
    const headers = parsePgnHeaders(block);
    const chapterName = headers.ChapterName || headers.Event || `Block ${idx + 1}`;
    const { gameNumber, whiteChap, blackChap } = extractPlayersFromChapterName(chapterName);
    const whiteRaw = headers.White || 'White';
    const blackRaw = headers.Black || 'Black';
    const white = pickNormalizedPlayerName(whiteRaw, whiteChap);
    const black = pickNormalizedPlayerName(blackRaw, blackChap);
    const { year, dateNormalized } = normalizeIrregularDate(headers.Date || '');
    const declaredRes = (headers.Result || '*').trim();
    const isFenChapter = headers.SetUp === '1' || Boolean(headers.FEN);

    const sanitizedBody = sanitizePgnMoveText(extractBodyAfterHeaders(block));
    const { tokens, resultToken } = tokenizeMovesForValidation(sanitizedBody);
    const rawResult = (declaredRes && declaredRes !== '*' ? declaredRes : resultToken || '*') as
      | '1-0'
      | '0-1'
      | '1/2-1/2'
      | '*';

    const chess = isFenChapter && headers.FEN ? new Chess(headers.FEN) : new Chess();
    let failedMove: string | null = null;
    let failReason: string | null = null;
    const playedSans: string[] = [];

    for (let mIdx = 0; mIdx < tokens.length; mIdx++) {
      const tok = tokens[mIdx];
      try {
        const res = chess.move(tok, { strict: false });
        if (!res) {
          failedMove = `${Math.floor(mIdx / 2) + 1}${mIdx % 2 === 0 ? '.' : '...'} ${tok}`;
          failReason = 'Illegal move returned null';
          break;
        }
        playedSans.push(res.san);
      } catch (err) {
        failedMove = `${Math.floor(mIdx / 2) + 1}${mIdx % 2 === 0 ? '.' : '...'} ${tok}`;
        failReason = err instanceof Error ? err.message : String(err);
        break;
      }
    }

    if (failReason) {
      rejected.push({
        index: idx + 1,
        label: chapterName,
        move: failedMove,
        reason: failReason,
      });
      continue;
    }

    if (playedSans.length === 0) {
      rejected.push({
        index: idx + 1,
        label: chapterName,
        move: null,
        reason: 'No legal moves found after sanitizing comments/variations',
      });
      continue;
    }

    // Validate terminal result consistency if game ended in checkmate or stalemate
    let finalResult = rawResult;
    if (chess.isCheckmate()) {
      const termRes = chess.turn() === 'w' ? '0-1' : '1-0';
      if (declaredRes && declaredRes !== '*' && declaredRes !== termRes) {
        rejected.push({
          index: idx + 1,
          label: chapterName,
          move: playedSans[playedSans.length - 1],
          reason: `Terminal checkmate (${termRes}) disagrees with header Result (${declaredRes})`,
        });
        continue;
      }
      finalResult = termRes;
    } else if (chess.isStalemate()) {
      if (declaredRes && declaredRes !== '*' && declaredRes !== '1/2-1/2') {
        rejected.push({
          index: idx + 1,
          label: chapterName,
          move: playedSans[playedSans.length - 1],
          reason: `Terminal stalemate disagrees with header Result (${declaredRes})`,
        });
        continue;
      }
      finalResult = '1/2-1/2';
    }

    if (isFenChapter && headers.FEN) {
      const slug = `fen_${slugToken(white)}_${slugToken(black)}_${year || '0'}`;
      fenChapters.push({
        id: slug,
        chapterName,
        event: headers.Event || 'FEN Chapter',
        white,
        black,
        dateRaw: headers.Date || '',
        dateNormalized,
        year,
        result: finalResult,
        fen: headers.FEN,
        sanMoves: playedSans,
        plies: playedSans.length,
        pgnClean: buildCleanPgn({ ...headers, White: white, Black: black }, playedSans, finalResult, headers.FEN),
      });
      continue;
    }

    const canonicalHash = hashCanonicalMoves(playedSans);
    const matchedCoreId = coreHashMap.get(canonicalHash);
    if (matchedCoreId) {
      duplicates.push({
        sourceLabel: `${white} vs ${black} (${year})`,
        chapterName,
        matchedCoreId,
        canonicalHash,
      });
      continue;
    }

    // Match against pending expanded30 placeholders (by surnames + year)
    const wLower = white.toLowerCase();
    const bLower = black.toLowerCase();
    const matchedPending = pendingCatalog.find((spec) => {
      if (spec.status !== 'pending_pgn_import') return false;
      const wToks = spec.white.toLowerCase().split(/\s+/).filter((t) => t.length >= 4);
      const bToks = spec.black.toLowerCase().split(/\s+/).filter((t) => t.length >= 4);
      const wHit = wToks.some((t) => wLower.includes(t));
      const bHit = bToks.some((t) => bLower.includes(t));
      return wHit && bHit && spec.year === year;
    });
    if (matchedPending) {
      autoFilledPendingIds.push(matchedPending.id);
    }

    const wLast = slugToken(white.split(/\s+/).slice(-1)[0] || white);
    const bLast = slugToken(black.split(/\s+/).slice(-1)[0] || black);
    const numTag = gameNumber ? `g${gameNumber}` : `b${idx + 1}`;
    const gameId = `mammoth_${numTag}_${wLast}_${bLast}_${year || '0'}`;
    const expectedResult: '1-0' | '0-1' | '1/2-1/2' =
      finalResult === '1-0' || finalResult === '0-1' || finalResult === '1/2-1/2' ? finalResult : '1/2-1/2';

    games.push({
      id: gameId,
      order: games.length + 1,
      gameNumber,
      tier: 'mammoth63',
      suiteGroup: 'mammoth63',
      chapterName,
      event: headers.Event || 'Mammoth Book Part 2',
      dateRaw: headers.Date || '',
      dateNormalized,
      year,
      whiteRaw,
      blackRaw,
      white,
      black,
      eco: headers.ECO || '',
      opening: headers.Opening || '',
      result: finalResult,
      expectedResult,
      expectedPlies: playedSans.length,
      canonicalHash,
      pgn: buildCleanPgn({ ...headers, White: white, Black: black }, playedSans, finalResult),
      titleAr: `${gameNumber ? `مباراة ${gameNumber}: ` : ''}${white} ضد ${black} (${dateNormalized})`,
      categoryAr: headers.Opening || 'كلاسيكية (Mammoth Part 2)',
      category: headers.ECO || 'classic',
      expectedAccuracyBand: 'mixed',
      matchedPendingId: matchedPending?.id ?? null,
      status: 'ready',
    });
  }

  return {
    games,
    fenChapters,
    stats: {
      totalBlocks: blocks.length,
      standardGames: games.length,
      fenChapters: fenChapters.length,
      duplicatesMerged: duplicates.length,
      rejectedCount: rejected.length,
      autoFilledPendingIds,
      duplicates,
      rejected,
    },
  };
}
