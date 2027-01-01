export type ImportPlatform = 'chesscom' | 'lichess';

export interface ImportedGameItem {
  id: string;
  platform: ImportPlatform;
  white: string;
  black: string;
  opponent: string;
  userColor: 'w' | 'b';
  result: string;
  outcome: 'win' | 'loss' | 'draw' | 'unknown';
  timeControl: string;
  opening: string;
  eco: string;
  date: string;
  pgn: string;
}

const RECENT_USERS_STORAGE_KEY = 'chess_importer_recent_users_v1';
const MAX_RECENT_USERS = 8;

export interface SavedImporterUsers {
  chesscom: string[];
  lichess: string[];
}

export function loadRecentImporterUsers(): SavedImporterUsers {
  if (typeof localStorage === 'undefined') {
    return { chesscom: [], lichess: [] };
  }
  try {
    const raw = localStorage.getItem(RECENT_USERS_STORAGE_KEY);
    if (!raw) return { chesscom: [], lichess: [] };
    const parsed = JSON.parse(raw) as Partial<SavedImporterUsers>;
    return {
      chesscom: Array.isArray(parsed.chesscom)
        ? parsed.chesscom.filter((u): u is string => typeof u === 'string' && u.trim().length > 0).slice(0, MAX_RECENT_USERS)
        : [],
      lichess: Array.isArray(parsed.lichess)
        ? parsed.lichess.filter((u): u is string => typeof u === 'string' && u.trim().length > 0).slice(0, MAX_RECENT_USERS)
        : [],
    };
  } catch {
    return { chesscom: [], lichess: [] };
  }
}

export function saveRecentImporterUser(platform: ImportPlatform, username: string): SavedImporterUsers {
  const clean = username.trim();
  const prev = loadRecentImporterUsers();
  if (!clean) return prev;
  const deduped = [clean, ...prev[platform].filter((u) => u.toLowerCase() !== clean.toLowerCase())].slice(
    0,
    MAX_RECENT_USERS,
  );
  const next: SavedImporterUsers = { ...prev, [platform]: deduped };
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(RECENT_USERS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota
    }
  }
  return next;
}

function formatDateFromSec(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  try {
    return new Date(sec * 1000).toLocaleDateString('ar-EG', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return new Date(sec * 1000).toISOString().slice(0, 10);
  }
}

function extractPgnHeader(pgn: string, header: string): string {
  const re = new RegExp(`\\[${header}\\s+"([^"]*)"\\]`);
  const match = pgn.match(re);
  return match ? match[1].trim() : '';
}

function formatTimeControlLabel(raw: string): string {
  const clean = raw.trim();
  if (!clean) return 'قياسي';
  const [baseStr, incStr] = clean.split('+');
  const baseSec = Number(baseStr);
  if (Number.isFinite(baseSec) && baseSec > 0) {
    const mins = baseSec >= 60 ? Math.round(baseSec / 60) : baseSec;
    const unit = baseSec >= 60 ? 'د' : 'ث';
    const inc = Number(incStr);
    return Number.isFinite(inc) && inc > 0 ? `${mins}+${inc} ${unit}` : `${mins} ${unit}`;
  }
  return clean;
}

function computeOutcome(
  userColor: 'w' | 'b',
  result: string,
): 'win' | 'loss' | 'draw' | 'unknown' {
  if (result === '1/2-1/2') return 'draw';
  if (result === '1-0') return userColor === 'w' ? 'win' : 'loss';
  if (result === '0-1') return userColor === 'b' ? 'win' : 'loss';
  return 'unknown';
}

function formatOpeningFromChessCom(pgn: string, ecoUrl?: string): { eco: string; opening: string } {
  const eco = extractPgnHeader(pgn, 'ECO');
  const pgnOpening = extractPgnHeader(pgn, 'Opening');
  if (pgnOpening) return { eco, opening: pgnOpening };
  if (ecoUrl) {
    const slug = ecoUrl.split('/').filter(Boolean).pop() ?? '';
    const cleaned = slug.replace(/-/g, ' ').replace(/\d.*$/, '').trim();
    if (cleaned) return { eco, opening: cleaned };
  }
  return { eco, opening: eco || 'غير مصنّف' };
}

export async function fetchRecentChessComGames(
  username: string,
  limit = 20,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ImportedGameItem[]> {
  const cleanUser = username.trim().toLowerCase();
  if (!cleanUser) throw new Error('يرجى إدخال اسم مستخدم Chess.com صالح.');

  const archivesRes = await fetchImpl(
    `https://api.chess.com/pub/player/${encodeURIComponent(cleanUser)}/games/archives`,
    { headers: { Accept: 'application/json' } },
  );
  if (archivesRes.status === 404) {
    throw new Error(`لم يُعثر على حساب Chess.com باسم "${username.trim()}".`);
  }
  if (!archivesRes.ok) {
    throw new Error(`تعذر الاتصال بـ Chess.com (رمز ${archivesRes.status}).`);
  }

  const archivesData = (await archivesRes.json()) as { archives?: string[] };
  const archiveUrls = Array.isArray(archivesData.archives) ? archivesData.archives : [];
  if (archiveUrls.length === 0) {
    throw new Error('لا توجد مباريات متاحة في أرشيف هذا الحساب.');
  }

  const collected: ImportedGameItem[] = [];
  // Fetch from newest month backwards until we collect `limit` games (max 2 months for speed)
  for (let i = archiveUrls.length - 1; i >= Math.max(0, archiveUrls.length - 2); i--) {
    if (collected.length >= limit) break;
    const monthRes = await fetchImpl(archiveUrls[i], {
      headers: { Accept: 'application/json' },
    });
    if (!monthRes.ok) continue;
    const monthData = (await monthRes.json()) as {
      games?: Array<{
        url?: string;
        pgn?: string;
        end_time?: number;
        time_control?: string;
        time_class?: string;
        eco?: string;
        white?: { username?: string; result?: string };
        black?: { username?: string; result?: string };
      }>;
    };
    const rawGames = Array.isArray(monthData.games) ? [...monthData.games].reverse() : [];
    for (const g of rawGames) {
      if (collected.length >= limit) break;
      if (!g.pgn || !g.pgn.trim()) continue;
      const white = g.white?.username ?? 'White';
      const black = g.black?.username ?? 'Black';
      const userColor: 'w' | 'b' =
        white.toLowerCase() === cleanUser ? 'w' : 'b';
      const opponent = userColor === 'w' ? black : white;
      const headerRes = extractPgnHeader(g.pgn, 'Result');
      const result =
        headerRes ||
        (g.white?.result === 'win'
          ? '1-0'
          : g.black?.result === 'win'
            ? '0-1'
            : '1/2-1/2');
      const { eco, opening } = formatOpeningFromChessCom(g.pgn, g.eco);
      collected.push({
        id: g.url ?? `cc_${collected.length}_${g.end_time ?? Date.now()}`,
        platform: 'chesscom',
        white,
        black,
        opponent,
        userColor,
        result,
        outcome: computeOutcome(userColor, result),
        timeControl: formatTimeControlLabel(g.time_control ?? g.time_class ?? ''),
        opening,
        eco,
        date: formatDateFromSec(g.end_time),
        pgn: g.pgn,
      });
    }
  }

  if (collected.length === 0) {
    throw new Error('لم تُعثر على مباريات PGN حديثة لهذا الحساب.');
  }
  return collected;
}

export async function fetchRecentLichessGames(
  username: string,
  limit = 20,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ImportedGameItem[]> {
  const cleanUser = username.trim();
  if (!cleanUser) throw new Error('يرجى إدخال اسم مستخدم Lichess صالح.');

  const maxCount = Math.max(5, Math.min(30, limit));
  const url = `https://lichess.org/api/games/user/${encodeURIComponent(cleanUser)}?max=${maxCount}&pgnInJson=true&opening=true`;
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/x-ndjson' },
  });
  if (res.status === 404) {
    throw new Error(`لم يُعثر على حساب Lichess باسم "${cleanUser}".`);
  }
  if (!res.ok) {
    throw new Error(`تعذر الاتصال بـ Lichess (رمز ${res.status}).`);
  }

  const text = await res.text();
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const items: ImportedGameItem[] = [];
  for (const line of lines) {
    if (items.length >= maxCount) break;
    try {
      const g = JSON.parse(line) as {
        id?: string;
        pgn?: string;
        createdAt?: number;
        speed?: string;
        clock?: { initial?: number; increment?: number };
        winner?: 'white' | 'black';
        opening?: { eco?: string; name?: string };
        players?: {
          white?: { user?: { name?: string; id?: string } };
          black?: { user?: { name?: string; id?: string } };
        };
      };
      if (!g.pgn || !g.pgn.trim()) continue;
      const white = g.players?.white?.user?.name ?? 'White';
      const black = g.players?.black?.user?.name ?? 'Black';
      const userColor: 'w' | 'b' =
        white.toLowerCase() === cleanUser.toLowerCase() ? 'w' : 'b';
      const opponent = userColor === 'w' ? black : white;
      const result =
        g.winner === 'white'
          ? '1-0'
          : g.winner === 'black'
            ? '0-1'
            : extractPgnHeader(g.pgn, 'Result') || '1/2-1/2';
      const tcRaw =
        g.clock && typeof g.clock.initial === 'number'
          ? `${g.clock.initial}+${g.clock.increment ?? 0}`
          : g.speed ?? '';
      items.push({
        id: g.id ?? `lc_${items.length}_${g.createdAt ?? Date.now()}`,
        platform: 'lichess',
        white,
        black,
        opponent,
        userColor,
        result,
        outcome: computeOutcome(userColor, result),
        timeControl: formatTimeControlLabel(tcRaw),
        opening: g.opening?.name || extractPgnHeader(g.pgn, 'Opening') || 'غير مصنّف',
        eco: g.opening?.eco || extractPgnHeader(g.pgn, 'ECO'),
        date: formatDateFromSec(g.createdAt ? Math.floor(g.createdAt / 1000) : undefined),
        pgn: g.pgn,
      });
    } catch {
      // skip malformed ndjson line
    }
  }

  if (items.length === 0) {
    throw new Error('لم تُعثر على مباريات PGN حديثة لهذا الحساب في Lichess.');
  }
  return items;
}

export async function fetchRecentGamesByPlatform(
  platform: ImportPlatform,
  username: string,
  limit = 20,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ImportedGameItem[]> {
  return platform === 'chesscom'
    ? fetchRecentChessComGames(username, limit, fetchImpl)
    : fetchRecentLichessGames(username, limit, fetchImpl);
}
