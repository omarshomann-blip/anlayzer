/**
 * ChessLab V9 — Phase 4: Canonical Position Fingerprinting, Symmetry & Lineage Grouping
 *
 * Detects exact duplicates, transpositions (move-clock stripped canonical FEN),
 * color/rank-flipped board symmetry, safe horizontal file-mirror symmetry (no castling rights),
 * normalized PGN duplicates, and transitive lineage clusters via Union-Find.
 */
import { computeSha256Hex } from './provenance';
import type { CalibrationRecordV9 } from './types';

function swapPieceCase(piecePlacement: string): string {
  let out = '';
  for (const ch of piecePlacement) {
    if (ch >= 'a' && ch <= 'z') out += ch.toUpperCase();
    else if (ch >= 'A' && ch <= 'Z') out += ch.toLowerCase();
    else out += ch;
  }
  return out;
}

function flipCastlingColors(castling: string): string {
  if (castling === '-') return '-';
  let out = '';
  for (const ch of castling) {
    if (ch === 'K') out += 'k';
    else if (ch === 'Q') out += 'q';
    else if (ch === 'k') out += 'K';
    else if (ch === 'q') out += 'Q';
  }
  // Canonical ordering: K Q k q
  return ['K', 'Q', 'k', 'q'].filter((c) => out.includes(c)).join('') || '-';
}

function flipEnPassantRank(ep: string): string {
  if (ep === '-' || ep.length !== 2) return '-';
  const file = ep[0];
  const rank = Number(ep[1]);
  if (!Number.isInteger(rank) || rank < 1 || rank > 8) return '-';
  return `${file}${9 - rank}`;
}

function mirrorFile(file: string): string {
  const idx = 'abcdefgh'.indexOf(file);
  if (idx === -1) return file;
  return 'hgfedcba'[idx];
}

function reverseRankPlacement(rank: string): string {
  return rank.split('').reverse().join('');
}

/** Strips halfmove & fullmove clocks so transpositions map to the exact same canonical FEN. */
export function normalizeFenCanonical(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 4) {
    throw new Error(`INVALID_FEN_FOR_CANONICALIZATION: ${fen}`);
  }
  const placement = parts[0];
  const side = parts[1];
  const castling =
    parts[2] === '-'
      ? '-'
      : ['K', 'Q', 'k', 'q'].filter((c) => parts[2].includes(c)).join('') || '-';
  const ep = parts[3] || '-';
  return `${placement} ${side} ${castling} ${ep}`;
}

/** Color-inverted & vertically mirrored position (chess-equivalent dual position). */
export function flipFenColorsAndRanks(canonicalFen: string): string {
  const [placement, side, castling, ep] = normalizeFenCanonical(canonicalFen).split(' ');
  const flippedPlacement = placement
    .split('/')
    .reverse()
    .map(swapPieceCase)
    .join('/');
  const flippedSide = side === 'w' ? 'b' : 'w';
  const flippedCastling = flipCastlingColors(castling);
  const flippedEp = flipEnPassantRank(ep);
  return `${flippedPlacement} ${flippedSide} ${flippedCastling} ${flippedEp}`;
}

/** Horizontally mirrored position (file a<->h). Valid ONLY when castling === '-'. */
export function mirrorFenFilesHorizontal(canonicalFen: string): string | null {
  const [placement, side, castling, ep] = normalizeFenCanonical(canonicalFen).split(' ');
  if (castling !== '-') return null;
  const mirroredPlacement = placement.split('/').map(reverseRankPlacement).join('/');
  const mirroredEp = ep === '-' || ep.length !== 2 ? '-' : `${mirrorFile(ep[0])}${ep[1]}`;
  return `${mirroredPlacement} ${side} - ${mirroredEp}`;
}

export function computePositionFingerprints(fen: string): {
  canonicalFen: string;
  normalizedPositionFingerprint: string;
  symmetryCanonicalForm: string;
  symmetryFingerprint: string;
} {
  const canonicalFen = normalizeFenCanonical(fen);
  const flipped = flipFenColorsAndRanks(canonicalFen);
  const forms = [canonicalFen, flipped];

  const hOrig = mirrorFenFilesHorizontal(canonicalFen);
  if (hOrig) forms.push(hOrig);
  const hFlip = mirrorFenFilesHorizontal(flipped);
  if (hFlip) forms.push(hFlip);

  forms.sort();
  const symmetryCanonicalForm = forms[0];
  return {
    canonicalFen,
    normalizedPositionFingerprint: computeSha256Hex(canonicalFen),
    symmetryCanonicalForm,
    symmetryFingerprint: computeSha256Hex(symmetryCanonicalForm),
  };
}

/** Normalizes PGN text into a canonical move-sequence string (strips comments, RAVs, NAGs, headers, move numbers). */
export function normalizePgnForFingerprint(pgn: string): string {
  let text = pgn.replace(/\r\n/g, '\n');
  // Strip tag pairs
  text = text.replace(/^\s*\[[^\]]*\]\s*$/gm, ' ');
  // Strip brace comments
  text = text.replace(/\{[^}]*\}/g, ' ');
  // Strip semicolon comments
  text = text.replace(/;[^\n]*/g, ' ');
  // Strip balanced variations iteratively (innermost first)
  let prev = '';
  while (prev !== text) {
    prev = text;
    text = text.replace(/\([^()]*\)/g, ' ');
  }
  // Strip NAGs and move numbers and results
  text = text.replace(/\$\d+/g, ' ');
  text = text.replace(/\b\d+\.+/g, ' ');
  text = text.replace(/(?:^|\s)(?:1-0|0-1|1\/2-1\/2|\*)(?=\s|$)/g, ' ');
  return text.trim().split(/\s+/).filter(Boolean).join(' ');
}

export function computeNormalizedPgnFingerprint(pgn: string): string {
  return computeSha256Hex(normalizePgnForFingerprint(pgn));
}

class UnionFind {
  private parent = new Map<string, string>();

  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    let cur = x;
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // Deterministic lexicographical root selection
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

/**
 * Clusters records sharing ANY leakage key into atomic split groups via Union-Find.
 * Re-assigns deterministic group IDs prefixed with `grp_`.
 */
export function buildAtomicSplitGroups(records: CalibrationRecordV9[]): {
  records: CalibrationRecordV9[];
  groupCount: number;
  groupIdMap: Record<string, string>;
} {
  const uf = new UnionFind();
  const keyToFirstRecord = new Map<string, string>();

  const bindKey = (recId: string, key: string) => {
    const existing = keyToFirstRecord.get(key);
    if (existing !== undefined) uf.union(existing, recId);
    else keyToFirstRecord.set(key, recId);
  };

  for (const r of records) {
    uf.find(r.recordId);
    bindKey(r.recordId, `game:${r.gameId}`);
    bindKey(r.recordId, `lineage:${r.gameLineage}`);
    bindKey(r.recordId, `srcRef:${r.sourceGameRef}`);
    bindKey(r.recordId, `fen:${r.normalizedPositionFingerprint}`);
    bindKey(r.recordId, `sym:${r.symmetryFingerprint}`);
    if (r.normalizedPgnFingerprint) {
      bindKey(r.recordId, `pgn:${r.normalizedPgnFingerprint}`);
    }
  }

  const rootToGroupId = new Map<string, string>();
  const groupIdMap: Record<string, string> = {};
  const updated: CalibrationRecordV9[] = records.map((r) => {
    const root = uf.find(r.recordId);
    let grpId = rootToGroupId.get(root);
    if (!grpId) {
      grpId = `grp_${computeSha256Hex(root).slice(0, 12)}`;
      rootToGroupId.set(root, grpId);
    }
    groupIdMap[r.recordId] = grpId;
    return { ...r, splitGroup: grpId };
  });

  return {
    records: updated,
    groupCount: rootToGroupId.size,
    groupIdMap,
  };
}
