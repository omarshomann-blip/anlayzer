import { Chess } from 'chess.js';
import baseOpenings from '../data/openings.json';

export interface OpeningBookLine {
  eco: string;
  nameAr: string;
  nameEn: string;
  moves: string;
}

const EXPANDED_BOOK_LINES: OpeningBookLine[] = [
  ...(baseOpenings as OpeningBookLine[]),
  // Full London System & Jobava London (D00 / D02) matched via 4-field FEN
  { eco: 'D00', nameAr: 'نظام لندن: 2.Bf4 Nc6', nameEn: 'London System: 2.Bf4 Nc6', moves: 'd4 d5 Bf4 Nc6' },
  { eco: 'D00', nameAr: 'نظام لندن: 2.Bf4 Nc6 3.e3', nameEn: 'London System: 2.Bf4 Nc6 3.e3', moves: 'd4 d5 Bf4 Nc6 e3 Nf6 Nf3' },
  { eco: 'D00', nameAr: 'نظام لندن: 2.Bf4 Nf6', nameEn: 'London System: 2.Bf4 Nf6', moves: 'd4 d5 Bf4 Nf6 e3 e6 Nf3' },
  { eco: 'D00', nameAr: 'نظام لندن: 2.Bf4 Nf6 (c3)', nameEn: 'London System: 2.Bf4 Nf6 3.Nf3 e6 4.e3 Bd6', moves: 'd4 d5 Bf4 Nf6 Nf3 e6 e3 Bd6' },
  { eco: 'D00', nameAr: 'نظام لندن ضد c5', nameEn: 'London System: 2.Bf4 c5', moves: 'd4 d5 Bf4 c5 e3 Nc6 c3' },
  { eco: 'D00', nameAr: 'نظام لندن ضد c5 (dxc5)', nameEn: 'London System: 2.Bf4 c5 3.e3 cxd4', moves: 'd4 d5 Bf4 c5 e3 cxd4 exd4 Nc6' },
  { eco: 'D00', nameAr: 'نظام لندن المتماثل: 2...Bf5', nameEn: 'London System: 2.Bf4 Bf5', moves: 'd4 d5 Bf4 Bf5 e3 e6 Nf3' },
  { eco: 'D00', nameAr: 'نظام لندن المتماثل: عكس c4', nameEn: 'London System: 2.Bf4 Bf5 3.c4', moves: 'd4 d5 Bf4 Bf5 c4 e6 Nc3' },
  { eco: 'D02', nameAr: 'نظام لندن: الخط الرئيسي', nameEn: 'London System: Main Line', moves: 'd4 d5 Nf3 Nf6 Bf4 e6 e3' },
  { eco: 'D02', nameAr: 'نظام لندن: 2.Nf3 Nf6 3.Bf4 c5', nameEn: 'London System: 3.Bf4 c5', moves: 'd4 d5 Nf3 Nf6 Bf4 c5 e3 Nc6 c3' },
  { eco: 'D02', nameAr: 'نظام لندن: 1...Nf6 2.Bf4 d5', nameEn: 'London System: 1...Nf6 2.Bf4 d5', moves: 'd4 Nf6 Bf4 d5 e3 e6 Nf3' },
  { eco: 'A45', nameAr: 'نظام لندن ضد الهندي: 1...Nf6 2.Bf4', nameEn: 'London System vs Indian: 2.Bf4 g6', moves: 'd4 Nf6 Bf4 g6 e3 Bg7 Nf3' },
  { eco: 'D02', nameAr: 'نظام لندن: جوبافا لندن', nameEn: 'Jobava London System', moves: 'd4 d5 Nc3 Nf6 Bf4' },
  { eco: 'D00', nameAr: 'نظام جوبافا لندن: الخط الهجومي', nameEn: 'Jobava London: e3 & g4', moves: 'd4 d5 Nc3 Nf6 Bf4 c5 e3 Nc6 Nb5' },
  // Caro-Kann Variations
  { eco: 'B12', nameAr: 'كارو-كان: التقدم (هجوم تال)', nameEn: 'Caro-Kann: Advance Tal Variation', moves: 'e4 c6 d4 d5 e5 Bf5 h4' },
  { eco: 'B14', nameAr: 'كارو-كان: هجوم بانوف-بوتفينيك', nameEn: 'Caro-Kann: Panov-Botvinnik', moves: 'e4 c6 d4 d5 exd5 cxd5 c4' },
  { eco: 'B15', nameAr: 'كارو-كان: التفريع الرئيسي', nameEn: 'Caro-Kann: Main Line', moves: 'e4 c6 d4 d5 Nc3 dxe4 Nxe4' },
  { eco: 'B19', nameAr: 'كارو-كان الكلاسيكي: سباسكي', nameEn: 'Caro-Kann: Classical Spassky', moves: 'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7' },
  // Slav & Semi-Slav
  { eco: 'D11', nameAr: 'السلاف: الحديث', nameEn: 'Slav Defense: Modern', moves: 'd4 d5 c4 c6 Nf3 Nf6' },
  { eco: 'D15', nameAr: 'السلاف: الخط الرئيسي', nameEn: 'Slav Defense: Three Knights', moves: 'd4 d5 c4 c6 Nf3 Nf6 Nc3' },
  { eco: 'D17', nameAr: 'السلاف: التبديل الكلاسيكي', nameEn: 'Slav: Czech Variation', moves: 'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5' },
  { eco: 'D45', nameAr: 'شبه السلاف: ميران', nameEn: 'Semi-Slav: Anti-Meran / e3', moves: 'd4 d5 c4 c6 Nf3 Nf6 Nc3 e6 e3' },
  { eco: 'D47', nameAr: 'شبه السلاف: تفريع ميران', nameEn: 'Semi-Slav: Meran Variation', moves: 'd4 d5 c4 c6 Nf3 Nf6 Nc3 e6 e3 Nbd7 Bd3 dxc4 Bxc4 b5' },
  // Vienna Game
  { eco: 'C25', nameAr: 'فيينا: الفيل', nameEn: 'Vienna Game: Falkbeer', moves: 'e4 e5 Nc3 Nf6' },
  { eco: 'C26', nameAr: 'فيينا: Bc4', nameEn: 'Vienna Game: Falkbeer Bc4', moves: 'e4 e5 Nc3 Nf6 Bc4' },
  { eco: 'C28', nameAr: 'فيينا: مناورة فيينا', nameEn: 'Vienna Gambit', moves: 'e4 e5 Nc3 Nf6 f4' },
  { eco: 'C29', nameAr: 'فيينا: مناورة فيينا الكلاسيكية', nameEn: 'Vienna Gambit: Main Line', moves: 'e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4' },
  // Italian Game extra
  { eco: 'C50', nameAr: 'الإيطالي: جيوكو بيانيسيمو', nameEn: 'Italian: Giuoco Pianissimo', moves: 'e4 e5 Nf3 Nc6 Bc4 Bc5 d3' },
  { eco: 'C54', nameAr: 'الإيطالي: جيوكو بيانيسيمو الكلاسيكي', nameEn: 'Giuoco Pianissimo: Classical', moves: 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6' },
  // Spanish / Ruy Lopez extra
  { eco: 'C63', nameAr: 'روي لوبيز: دفاع شليمان', nameEn: 'Ruy Lopez: Schliemann Defense', moves: 'e4 e5 Nf3 Nc6 Bb5 f5' },
  { eco: 'C77', nameAr: 'روي لوبيز: دفاع أندرسن', nameEn: 'Ruy Lopez: Anderssen', moves: 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O' },
  // Sicilian extra
  { eco: 'B27', nameAr: 'الصقلي: هايبر-أكسيليريتد دراغون', nameEn: 'Sicilian: Hyperaccelerated Dragon', moves: 'e4 c5 Nf3 g6' },
  { eco: 'B35', nameAr: 'الصقلي: التنين المعجل', nameEn: 'Sicilian: Accelerated Dragon', moves: 'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6' },
  { eco: 'B92', nameAr: 'الصقلي: نايدورف Be2', nameEn: 'Sicilian: Najdorf Opocensky', moves: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2' },
  { eco: 'B90', nameAr: 'الصقلي: نايدورف الهجوم الإنجليزي', nameEn: 'Sicilian: Najdorf English Attack', moves: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3' },
  // Queen's Gambit extra
  { eco: 'D31', nameAr: 'جامبيت الوزير المرفوض: شبه تاراش', nameEn: 'QGD: Semi-Tarrasch', moves: 'd4 d5 c4 e6 Nc3 Nf6 Nf3 c5' },
  { eco: 'D38', nameAr: 'جامبيت الوزير المرفوض: دفاع راغوزين', nameEn: 'QGD: Ragozin Defense', moves: 'd4 d5 c4 e6 Nf3 Nf6 Nc3 Bb4' },
  { eco: 'D53', nameAr: 'جامبيت الوزير المرفوض: الخط الرئيسي', nameEn: 'QGD: Classical Bg5', moves: 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7' },
  // French extra
  { eco: 'C01', nameAr: 'الدفاع الفرنسي: التبديل', nameEn: 'French: Exchange Variation', moves: 'e4 e6 d4 d5 exd5 exd5' },
  { eco: 'C02', nameAr: 'الدفاع الفرنسي: التقدم الخط الرئيسي', nameEn: 'French: Advance Main Line', moves: 'e4 e6 d4 d5 e5 c5 c3 Nc6 Nf3' },
  { eco: 'C18', nameAr: 'الدفاع الفرنسي: فينافير الهجوم السام', nameEn: 'French: Winawer Poisoned Pawn', moves: 'e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3+ bxc3 Ne7' },
  // King's Indian extra
  { eco: 'E70', nameAr: 'الهندي الملكي: 4.e4', nameEn: 'King\'s Indian Defense', moves: 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6' },
  { eco: 'E80', nameAr: 'الهندي الملكي: هجوم سايمش', nameEn: 'King\'s Indian: Saemisch', moves: 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 f3' },
  { eco: 'E97', nameAr: 'الهندي الملكي: هجوم مار ديل بلاتا', nameEn: 'King\'s Indian: Mar del Plata', moves: 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6' },
  // King's Gambit extra
  { eco: 'C31', nameAr: 'جامبيت الملك المرفوض: فالكيير المضاد', nameEn: 'King\'s Gambit: Falkbeer Countergambit', moves: 'e4 e5 f4 d5' },
  { eco: 'C34', nameAr: 'جامبيت الملك: دفاع الحصان', nameEn: 'King\'s Gambit: King\'s Knight', moves: 'e4 e5 f4 exf4 Nf3' },
  // Scandinavian Defense lines
  { eco: 'B01', nameAr: 'الدفاع الاسكندنافي: Qxd5', nameEn: 'Scandinavian Defense: Main Line', moves: 'e4 d5 exd5 Qxd5 Nc3' },
  { eco: 'B01', nameAr: 'الدفاع الاسكندنافي: Qa5', nameEn: 'Scandinavian: Mieses-Kotrc', moves: 'e4 d5 exd5 Qxd5 Nc3 Qa5' },
  { eco: 'B01', nameAr: 'الدفاع الاسكندنافي الحديث: Nf6', nameEn: 'Scandinavian: Modern Nf6', moves: 'e4 d5 exd5 Nf6' },
];

interface IndexedLine extends OpeningBookLine {
  fenKey4: string;
  plyCount: number;
  sanList: string[];
}

let cachedBookIndex: {
  byFen4: Map<string, IndexedLine>;
  lines: IndexedLine[];
} | null = null;

export function fenKey4(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

const OPENING_FAMILY_TRANSLATIONS: Array<[RegExp, string]> = [
  [/^Ruy Lopez/i, 'روي لوبيز (الافتتاح الإسباني)'],
  [/^Italian Game/i, 'الافتتاح الإيطالي'],
  [/^Sicilian Defense/i, 'الدفاع الصقلي'],
  [/^French Defense/i, 'الدفاع الفرنسي'],
  [/^Caro-Kann Defense/i, 'دفاع كارو-كان'],
  [/^Queen's Gambit Declined/i, 'جامبيت الوزير المرفوض'],
  [/^Queen's Gambit Accepted/i, 'جامبيت الوزير المقبول'],
  [/^Queen's Gambit/i, 'جامبيت الوزير'],
  [/^London System/i, 'نظام لندن'],
  [/^Jobava London/i, 'نظام جوبافا لندن'],
  [/^King's Indian Defense/i, 'الدفاع الهندي الملكي'],
  [/^Nimzo-Indian Defense/i, 'دفاع نيمزو-هندي'],
  [/^Queen's Indian Defense/i, 'دفاع الوزير الهندي'],
  [/^Gr[uü]nfeld Defense/i, 'دفاع غرونفيلد'],
  [/^Slav Defense/i, 'الدفاع السلاف'],
  [/^Semi-Slav Defense/i, 'دفاع شبه السلاف'],
  [/^Scandinavian Defense/i, 'الدفاع الاسكندنافي'],
  [/^Vienna Game/i, 'افتتاح فيينا'],
  [/^Vienna Gambit/i, 'جامبيت فيينا'],
  [/^Scotch Game/i, 'الافتتاح الاسكتلندي'],
  [/^English Opening/i, 'الافتتاح الإنجليزي'],
  [/^R[eé]ti Opening/i, 'افتتاح ريتي'],
  [/^Petrov(?:'s)? Defense|Russian Game/i, 'دفاع بتروف (الروسي)'],
  [/^Philidor Defense/i, 'دفاع فيليدور'],
  [/^Pirc Defense/i, 'دفاع بيرك'],
  [/^Modern Defense/i, 'الدفاع الحديث'],
  [/^Alekhine(?:'s)? Defense/i, 'دفاع أليخين'],
  [/^Benoni Defense/i, 'دفاع بينوني'],
  [/^Dutch Defense/i, 'الدفاع الهولندي'],
  [/^Catalan Opening/i, 'الافتتاح الكتالوني'],
  [/^King's Gambit/i, 'جامبيت الملك'],
  [/^Four Knights Game/i, 'افتتاح الفرسان الأربعة'],
  [/^Three Knights Opening/i, 'افتتاح الفرسان الثلاثة'],
  [/^Bishop's Opening/i, 'افتتاح الفيل'],
  [/^Center Game/i, 'افتتاح الوسط'],
  [/^Bird(?:'s)? Opening/i, 'افتتاح بيرد'],
  [/^Zukertort Opening/i, 'افتتاح زوكرتورت'],
  [/^Queen's Pawn Game/i, 'افتتاح بيدق الوزير'],
  [/^King's Pawn Game/i, 'افتتاح بيدق الملك'],
];

export function translateOpeningNameAr(nameEn: string): string {
  const clean = nameEn.trim();
  if (!clean) return 'افتتاح غير مصنف';
  const [familyPart, ...restParts] = clean.split(':');
  for (const [pattern, arFamily] of OPENING_FAMILY_TRANSLATIONS) {
    if (pattern.test(clean)) {
      const rest = restParts.join(':').trim();
      return rest ? `${arFamily}: ${rest}` : arFamily;
    }
    if (pattern.test(familyPart)) {
      const rest = restParts.join(':').trim();
      return rest ? `${arFamily}: ${rest}` : arFamily;
    }
  }
  return clean;
}

/**
 * Parses a single Lichess chess-openings TSV line (`eco\tname\tpgn`) into an OpeningBookLine.
 */
export function parseLichessOpeningsTsvLine(line: string): OpeningBookLine | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('eco\t')) return null;
  const parts = trimmed.split('\t');
  if (parts.length < 3) return null;
  const eco = parts[0].trim();
  const nameEn = parts[1].trim();
  const rawPgn = parts[2].trim();
  if (!eco || !nameEn || !rawPgn) return null;

  const moves = rawPgn
    .replace(/\d+\.+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!moves) return null;

  return {
    eco,
    nameAr: translateOpeningNameAr(nameEn),
    nameEn,
    moves,
  };
}

function getBookIndex() {
  if (cachedBookIndex) return cachedBookIndex;

  const byFen4 = new Map<string, IndexedLine>();
  const exactMatchKeys = new Set<string>();
  const lines: IndexedLine[] = [];

  for (const raw of EXPANDED_BOOK_LINES) {
    const sanList = raw.moves.trim().split(/\s+/).filter(Boolean);
    const chess = new Chess();
    const prefixKeys: string[] = [];
    let ok = true;
    for (const san of sanList) {
      try {
        chess.move(san);
        prefixKeys.push(fenKey4(chess.fen()));
      } catch {
        ok = false;
        break;
      }
    }
    if (!ok || prefixKeys.length === 0) continue;

    const finalKey = prefixKeys[prefixKeys.length - 1];
    const entry: IndexedLine = {
      ...raw,
      fenKey4: finalKey,
      plyCount: sanList.length,
      sanList,
    };
    lines.push(entry);

    const prevExact = byFen4.get(finalKey);
    if (!prevExact || !exactMatchKeys.has(finalKey) || entry.plyCount >= prevExact.plyCount) {
      byFen4.set(finalKey, entry);
      exactMatchKeys.add(finalKey);
    }

    for (let i = 0; i < prefixKeys.length - 1; i++) {
      const pKey = prefixKeys[i];
      if (!byFen4.has(pKey)) {
        byFen4.set(pKey, {
          ...raw,
          fenKey4: pKey,
          plyCount: i + 1,
          sanList: sanList.slice(0, i + 1),
        });
      }
    }
  }

  cachedBookIndex = { byFen4, lines };
  return cachedBookIndex;
}

export function lookupOpeningByFen4(fenAfter: string): OpeningBookLine | null {
  const { byFen4 } = getBookIndex();
  const match = byFen4.get(fenKey4(fenAfter));
  if (!match) return null;
  return {
    eco: match.eco,
    nameAr: match.nameAr,
    nameEn: match.nameEn,
    moves: match.moves,
  };
}

export interface BookTraceResult {
  eco: string;
  nameAr: string;
  nameEn: string;
  bookFlags: boolean[];
  exitPly: number;
  exitMoveSan: string | null;
  perPlyEntry: Array<OpeningBookLine | null>;
  source: 'lichess-chess-openings' | 'local-fallback';
  matchedPlies: number;
  loadedEntriesCount?: number;
}

export interface BackendOpeningPayload {
  eco?: unknown;
  nameEn?: unknown;
  nameAr?: unknown;
  exitPly?: unknown;
  exitMoveSan?: unknown;
  source?: unknown;
  matchedPlies?: unknown;
  loadedEntriesCount?: unknown;
}

export function traceGameOpeningBook(
  fensAfter: string[],
  sanHistory: string[],
  backendOpening?: BackendOpeningPayload | null,
  backendPosBookFlags?: Array<boolean | undefined>,
): BookTraceResult {
  const bookFlags: boolean[] = new Array(fensAfter.length).fill(false);
  const perPlyEntry: Array<OpeningBookLine | null> = new Array(fensAfter.length).fill(null);

  const hasBackendLichessOpening =
    backendOpening &&
    backendOpening.source === 'lichess-chess-openings' &&
    typeof backendOpening.eco === 'string' &&
    typeof backendOpening.nameEn === 'string' &&
    backendOpening.nameEn.trim().length > 0;

  if (hasBackendLichessOpening) {
    const eco = String(backendOpening.eco).trim();
    const nameEn = String(backendOpening.nameEn).trim();
    const nameAr =
      typeof backendOpening.nameAr === 'string' && backendOpening.nameAr.trim()
        ? backendOpening.nameAr.trim()
        : translateOpeningNameAr(nameEn);
    const matchedPliesNum =
      typeof backendOpening.matchedPlies === 'number' && Number.isFinite(backendOpening.matchedPlies)
        ? Math.max(0, Math.min(fensAfter.length, Math.round(backendOpening.matchedPlies)))
        : 0;

    let countFromFlags = 0;
    let inPrefix = true;
    for (let i = 0; i < fensAfter.length; i++) {
      const flag = backendPosBookFlags?.[i];
      const isB =
        typeof flag === 'boolean'
          ? flag && inPrefix
          : i < matchedPliesNum && inPrefix;
      if (!isB) inPrefix = false;
      bookFlags[i] = isB;
      if (isB) {
        countFromFlags++;
        const localFallback = lookupOpeningByFen4(fensAfter[i]);
        perPlyEntry[i] = localFallback
          ? { ...localFallback, eco, nameEn, nameAr }
          : { eco, nameEn, nameAr, moves: sanHistory.slice(0, i + 1).join(' ') };
      }
    }

    const effectiveMatched = countFromFlags > 0 ? countFromFlags : matchedPliesNum;
    const rawExitPly =
      typeof backendOpening.exitPly === 'number' && Number.isFinite(backendOpening.exitPly)
        ? backendOpening.exitPly
        : effectiveMatched < fensAfter.length
          ? effectiveMatched + 1
          : 0;
    const exitMoveSan =
      typeof backendOpening.exitMoveSan === 'string' && backendOpening.exitMoveSan.trim()
        ? backendOpening.exitMoveSan.trim()
        : rawExitPly > 0
          ? sanHistory[rawExitPly - 1] ?? null
          : null;

    return {
      eco,
      nameAr,
      nameEn,
      bookFlags,
      exitPly: rawExitPly,
      exitMoveSan,
      perPlyEntry,
      source: 'lichess-chess-openings',
      matchedPlies: effectiveMatched,
      loadedEntriesCount:
        typeof backendOpening.loadedEntriesCount === 'number'
          ? backendOpening.loadedEntriesCount
          : undefined,
    };
  }

  let best: OpeningBookLine | null = null;
  let lastBookPly = 0;

  for (let i = 0; i < fensAfter.length; i++) {
    const found = lookupOpeningByFen4(fensAfter[i]);
    if (!found) {
      break;
    }
    bookFlags[i] = true;
    perPlyEntry[i] = found;
    best = found;
    lastBookPly = i + 1;
  }

  const exitPly = lastBookPly < fensAfter.length ? lastBookPly + 1 : 0;
  const exitMoveSan = exitPly > 0 ? sanHistory[exitPly - 1] ?? null : null;

  return {
    eco: best?.eco ?? 'A00',
    nameAr: best?.nameAr ?? 'افتتاح غير مصنف',
    nameEn: best?.nameEn ?? 'Unclassified Opening',
    bookFlags,
    exitPly,
    exitMoveSan,
    perPlyEntry,
    source: 'local-fallback',
    matchedPlies: lastBookPly,
  };
}
