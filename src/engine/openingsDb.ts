import { Chess } from 'chess.js';
import openingsData from '../data/openings.json';

export interface OpeningEntry {
  eco: string;
  nameAr: string;
  nameEn: string;
  moves: string;
}

interface IndexedOpening extends OpeningEntry {
  sanList: string[];
  plyCount: number;
  finalFenKey: string;
}

function normalizeFenKey(fen: string): string {
  // Position + side to move + castling + ep (ignore halfmove/fullmove counters for transposition lookup)
  return fen.split(' ').slice(0, 4).join(' ');
}

let cachedIndex: {
  entries: IndexedOpening[];
  byFen: Map<string, IndexedOpening>;
  maxPly: number;
} | null = null;

function getIndex() {
  if (cachedIndex) return cachedIndex;

  const entries: IndexedOpening[] = [];
  const byFen = new Map<string, IndexedOpening>();
  let maxPly = 0;

  for (const raw of openingsData as OpeningEntry[]) {
    const sanList = raw.moves.trim().split(/\s+/).filter(Boolean);
    const chess = new Chess();
    let valid = true;
    for (const san of sanList) {
      try {
        chess.move(san);
      } catch {
        valid = false;
        break;
      }
    }
    if (!valid) continue;

    const finalFenKey = normalizeFenKey(chess.fen());
    const item: IndexedOpening = {
      ...raw,
      sanList,
      plyCount: sanList.length,
      finalFenKey,
    };
    entries.push(item);
    // Keep the most specific / first entry for a given FEN
    if (!byFen.has(finalFenKey) || item.plyCount >= (byFen.get(finalFenKey)?.plyCount ?? 0)) {
      byFen.set(finalFenKey, item);
    }
    if (item.plyCount > maxPly) {
      maxPly = item.plyCount;
    }
  }

  cachedIndex = { entries, byFen, maxPly };
  return cachedIndex;
}

/**
 * Checks whether a given position FEN (and/or move sequence up to current ply)
 * matches a known book position in the local ECO dictionary.
 */
export function matchOpeningPosition(
  fenAfter: string,
  sanHistoryUpToPly?: string[],
): OpeningEntry | null {
  const index = getIndex();
  const fenKey = normalizeFenKey(fenAfter);
  const direct = index.byFen.get(fenKey);
  if (direct) {
    return {
      eco: direct.eco,
      nameAr: direct.nameAr,
      nameEn: direct.nameEn,
      moves: direct.moves,
    };
  }

  // Fallback exact SAN prefix match
  if (sanHistoryUpToPly && sanHistoryUpToPly.length <= index.maxPly) {
    for (const entry of index.entries) {
      if (entry.plyCount === sanHistoryUpToPly.length) {
        let matches = true;
        for (let i = 0; i < entry.plyCount; i++) {
          if (entry.sanList[i] !== sanHistoryUpToPly[i]) {
            matches = false;
            break;
          }
        }
        if (matches) {
          return {
            eco: entry.eco,
            nameAr: entry.nameAr,
            nameEn: entry.nameEn,
            moves: entry.moves,
          };
        }
      }
    }
  }

  return null;
}

/**
 * Finds the deepest opening name across a game's history.
 */
export function detectGameOpening(
  fensAfter: string[],
  sanHistory: string[],
): { eco: string; nameAr: string; nameEn: string; lastBookPly: number } {
  let best: OpeningEntry | null = null;
  let lastBookPly = 0;

  for (let i = 0; i < fensAfter.length; i++) {
    const match = matchOpeningPosition(fensAfter[i], sanHistory.slice(0, i + 1));
    if (match) {
      best = match;
      lastBookPly = i + 1;
    }
  }

  if (!best) {
    return {
      eco: 'A00',
      nameAr: 'افتتاح غير مصنف',
      nameEn: 'Unclassified Opening',
      lastBookPly: 0,
    };
  }

  return {
    eco: best.eco,
    nameAr: best.nameAr,
    nameEn: best.nameEn,
    lastBookPly,
  };
}
