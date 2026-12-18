export interface ChessComArchivedGame {
  id: string;
  white: string;
  black: string;
  result: string;
  date: string;
  eco: string;
  pgn: string;
}

function extractHeader(pgnBlock: string, key: string): string {
  const re = new RegExp(`^\\[${key}\\s+"([^"]*)"\\]`, 'mi');
  const match = re.exec(pgnBlock);
  return match?.[1]?.trim() || '';
}

/**
 * Splits a multi-game Chess.com PGN archive string into individual games (newest first).
 */
export function splitChessComPgnArchive(rawText: string): ChessComArchivedGame[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // Chess.com separates games cleanly starting with `[Event "`
  const blocks = trimmed
    .split(/\n(?=\[Event\s+")/g)
    .map((b) => b.trim())
    .filter((b) => b.length > 0 && b.includes('1.'));

  const games: ChessComArchivedGame[] = blocks.map((pgn, idx) => ({
    id: `cc_${idx}_${extractHeader(pgn, 'UTCDate')}_${extractHeader(pgn, 'UTCTime')}`,
    white: extractHeader(pgn, 'White') || 'الأبيض',
    black: extractHeader(pgn, 'Black') || 'الأسود',
    result: extractHeader(pgn, 'Result') || '*',
    date: extractHeader(pgn, 'Date') || extractHeader(pgn, 'UTCDate') || '',
    eco: extractHeader(pgn, 'ECO') || '',
    pgn,
  }));

  return games.reverse();
}

export async function fetchChessComMonthArchive(
  username: string,
  year: number,
  month: number,
  signal?: AbortSignal,
): Promise<ChessComArchivedGame[]> {
  const cleanUser = username.trim().toLowerCase();
  if (!cleanUser) {
    throw new Error('يرجى إدخال اسم مستخدم Chess.com.');
  }
  const mm = String(Math.max(1, Math.min(12, month))).padStart(2, '0');
  const url = `https://api.chess.com/pub/player/${encodeURIComponent(cleanUser)}/games/${year}/${mm}/pgn`;

  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/x-chess-pgn, text/plain' },
    signal,
  });

  if (res.status === 404) {
    throw new Error(`لم يتم العثور على مباريات للاعب ${username} في ${year}/${mm}.`);
  }
  if (!res.ok) {
    throw new Error(`تعذر جلب أرشيف Chess.com (رمز ${res.status}).`);
  }

  const text = await res.text();
  const parsed = splitChessComPgnArchive(text);
  if (parsed.length === 0) {
    throw new Error(`لا توجد مباريات قياسية في أرشيف ${year}/${mm}.`);
  }
  return parsed;
}
