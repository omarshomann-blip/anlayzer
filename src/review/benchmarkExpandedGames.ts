import { Chess } from 'chess.js';
import type { BenchmarkReferenceGame } from './benchmarkGames';

export type BenchmarkSuiteMode =
  | 'core8'
  | 'mammoth63'
  | 'low_accuracy'
  | 'all_ready'
  | 'expanded30'
  | 'all38';
export type BenchmarkAccuracyBand = 'high' | 'medium' | 'low' | 'mixed';
export type BenchmarkGameStatus = 'ready' | 'pending_pgn_import';

export interface BenchmarkExpandedGameSpec extends BenchmarkReferenceGame {
  order: number;
  suiteGroup: 'core8' | 'expanded30' | 'mammoth63' | 'low_accuracy';
  category: string;
  expectedAccuracyBand: BenchmarkAccuracyBand;
  targetChecks: string[];
  event: string;
  year: number;
  white: string;
  black: string;
  result: '1-0' | '0-1' | '1/2-1/2';
  status: BenchmarkGameStatus;
}

export const BENCH_IMPORTED_PGNS_STORAGE_KEY = 'bench_imported_pgns_only';
export const BENCH_BATCH_PROGRESS_STORAGE_KEY = 'bench_batch_progress_only';
export const BENCH_HIDE_PENDING_STORAGE_KEY = 'bench_hide_pending_only';
export const BENCH_WEAK_REAL_STORAGE_KEY = 'bench_weak_real_only';

function pendingGame(
  order: number,
  id: string,
  white: string,
  black: string,
  event: string,
  year: number,
  result: '1-0' | '0-1' | '1/2-1/2',
  category: string,
  expectedAccuracyBand: BenchmarkAccuracyBand,
  targetChecks: string[],
  expectedPlies = 0,
): BenchmarkExpandedGameSpec {
  return {
    order,
    id,
    suiteGroup: 'expanded30',
    titleAr: `${white} ضد ${black} (${year})`,
    categoryAr: category,
    category,
    expectedAccuracyBand,
    targetChecks,
    event,
    year,
    white,
    black,
    result,
    expectedResult: result,
    expectedPlies,
    pgn: '',
    status: 'pending_pgn_import',
  };
}

export const EXPANDED_BENCHMARK_GAMES: BenchmarkExpandedGameSpec[] = [
  pendingGame(9, '09_fischer_spassky_1972_g6', 'Fischer', 'Spassky', '1972 WCC Game 6, Reykjavik', 1972, '1-0', 'positional_high', 'high', ['quiet_moves', 'high_caps', 'no_false_great'], 81),
  pendingGame(10, '10_karpov_unzicker_1974', 'Karpov', 'Unzicker', '1974 Nice Olympiad', 1974, '1-0', 'positional_high', 'high', ['quiet_moves', 'positional_squeeze', 'excellent_vs_good'], 87),
  pendingGame(11, '11_rubinstein_lasker_1909', 'Rubinstein', 'Emanuel Lasker', '1909 St. Petersburg', 1909, '1-0', 'endgame_high', 'high', ['rook_endgame', 'quiet_conversion', 'technical_precision'], 79),
  pendingGame(12, '12_capablanca_tartakower_1924', 'Capablanca', 'Tartakower', '1924 New York', 1924, '1-0', 'endgame_high', 'high', ['rook_endgame', 'pawn_sacrifice', 'king_activity'], 103),
  pendingGame(13, '13_saemisch_nimzowitsch_1923', 'Samisch', 'Nimzowitsch', '1923 Copenhagen', 1923, '0-1', 'positional_high', 'mixed', ['zugzwang', 'all_replies_bad', 'quiet_clamp'], 50),
  pendingGame(14, '14_fischer_petrosian_1971_g7', 'Fischer', 'Petrosian', '1971 Candidates Final G7', 1971, '1-0', 'positional_high', 'high', ['transition_to_endgame', 'caps_consistency'], 67),
  pendingGame(15, '15_karpov_kasparov_1985_g16', 'Karpov', 'Kasparov', '1985 WCC Game 16, Moscow', 1985, '0-1', 'positional_high', 'mixed', ['positional_pawn_sac', 'outpost_knight', 'long_term_comp'], 80),
  pendingGame(16, '16_carlsen_nepo_2021_g6', 'Carlsen', 'Nepomniachtchi', '2021 WCC Game 6, Dubai', 2021, '1-0', 'endgame_marathon', 'high', ['marathon_136_moves', 'runtime_stress', 'fortress', 'promotion_threat'], 271),
  pendingGame(17, '17_topalov_shirov_1998', 'Topalov', 'Shirov', '1998 Linares', 1998, '0-1', 'quiet_sacrifice', 'mixed', ['quiet_endgame_sac', 'non_check_brilliant'], 106),
  pendingGame(18, '18_short_timman_1991', 'Short', 'Timman', '1991 Tilburg', 1991, '1-0', 'king_walk', 'mixed', ['attacking_king_walk', 'great_king_move_vs_passive'], 67),
  pendingGame(19, '19_botvinnik_tal_1960_g6', 'Botvinnik', 'Tal', '1960 WCC Game 6, Moscow', 1960, '0-1', 'speculative_sac', 'mixed', ['speculative_knight_sac', 'depth_sensitivity'], 92),
  pendingGame(20, '20_polugaevsky_nezhmetdinov_1958', 'Polugaevsky', 'Nezhmetdinov', '1958 Sochi', 1958, '0-1', 'speculative_sac', 'mixed', ['long_term_rook_sac', 'king_hunt'], 66),
  pendingGame(21, '21_anderssen_dufresne_1852', 'Anderssen', 'Dufresne', '1852 Berlin', 1852, '1-0', 'quiet_sacrifice', 'mixed', ['quiet_winning_move', 'queen_sac', 'evergreen'], 47),
  pendingGame(22, '22_levitsky_marshall_1912', 'Levitsky', 'Marshall', '1912 Breslau', 1912, '0-1', 'deflection_sac', 'mixed', ['queen_offered_empty_square', 'deflection_math'], 46),
  pendingGame(23, '23_torre_adams_1920', 'Torre', 'Adams', '1920 New Orleans', 1920, '1-0', 'deflection_sac', 'mixed', ['repeated_queen_offers', 'no_double_count'], 45),
  pendingGame(24, '24_anderssen_kieseritzky_1851', 'Anderssen', 'Kieseritzky', '1851 London', 1851, '1-0', 'multi_sacrifice', 'low', ['double_rook_queen_sac', 'no_hanging_double_count'], 45),
  pendingGame(25, '25_glucksberg_najdorf_1930', 'Glucksberg', 'Najdorf', '1930 Warsaw', 1930, '0-1', 'multi_sacrifice', 'mixed', ['four_minor_pieces_sac', 'extreme_brilliant_count'], 44),
  pendingGame(26, '26_lasker_bauer_1889', 'Emanuel Lasker', 'Johann Bauer', '1889 Amsterdam', 1889, '1-0', 'multi_sacrifice', 'mixed', ['double_bishop_sac', 'sequential_sacs'], 75),
  pendingGame(27, '27_capablanca_marshall_1918', 'Capablanca', 'Marshall', '1918 New York', 1918, '1-0', 'defense_precision', 'high', ['marshall_attack_defense', 'defensive_only_move'], 71),
  pendingGame(28, '28_evans_reshevsky_1963', 'Evans', 'Reshevsky', '1963 US Championship', 1963, '1/2-1/2', 'special_rule', 'mixed', ['stalemate_swindle', 'queen_sac_draw', 'zero_eval_draw'], 99),
  pendingGame(29, '29_lasker_thomas_1912', 'Edward Lasker', 'George Thomas', '1912 London', 1912, '1-0', 'special_rule', 'mixed', ['long_king_hunt', 'castling_mate_tie', 'mate_distance'], 35),
  pendingGame(30, '30_deepblue_kasparov_1997_g2', 'Deep Blue', 'Kasparov', '1997 New York Game 2', 1997, '1-0', 'special_rule', 'mixed', ['missed_perpetual_check', 'draw_resource_miss'], 89),
  pendingGame(31, '31_carlsen_anand_2014_g6', 'Carlsen', 'Anand', '2014 WCC Game 6, Sochi', 2014, '1-0', 'blunder_miss', 'medium', ['blunder_then_miss', 'miss_vs_blunder'], 75),
  pendingGame(32, '32_spassky_fischer_1972_g1', 'Spassky', 'Fischer', '1972 WCC Game 1, Reykjavik', 1972, '1-0', 'blunder_conversion', 'medium', ['trapped_bishop_blunder', 'endgame_conversion'], 111),
  pendingGame(33, '33_spassky_fischer_1972_g11', 'Spassky', 'Fischer', '1972 WCC Game 11, Reykjavik', 1972, '1-0', 'blunder_trap', 'low', ['poisoned_pawn', 'trapped_queen', 'low_black_caps'], 61),
  pendingGame(34, '34_chigorin_steinitz_1892_g23', 'Chigorin', 'Steinitz', '1892 WCC Game 23, Havana', 1892, '0-1', 'mate_blunder', 'medium', ['allowed_mate_m2', 'single_blunder_flip'], 62),
  pendingGame(35, '35_ivanchuk_yusupov_1991_g9', 'Ivanchuk', 'Yusupov', '1991 Candidates QF G9', 1991, '0-1', 'chaotic_medium', 'medium', ['mutual_swings', 'eval_rollercoaster', 'missed_wins'], 78),
  pendingGame(36, '36_morphy_brunswick_1858', 'Morphy', 'Allies', '1858 Paris Opera', 1858, '1-0', 'asymmetric_low', 'low', ['master_vs_amateur', 'wide_caps_gap', 'short_mate'], 33),
  pendingGame(37, '37_deepblue_kasparov_1997_g6', 'Deep Blue', 'Kasparov', '1997 New York Game 6', 1997, '1-0', 'opening_collapse', 'low', ['book_sideline', 'early_collapse_no_mate'], 37),
  {
    order: 38,
    id: '38_gibaud_lazard_1924',
    suiteGroup: 'expanded30',
    titleAr: 'Gibaud ضد Lazard (1924)',
    categoryAr: 'short_trap',
    category: 'short_trap',
    expectedAccuracyBand: 'low',
    targetChecks: ['four_move_trap', 'no_checkmate_termination'],
    event: '1924 Paris',
    year: 1924,
    white: 'Gibaud',
    black: 'Lazard',
    result: '0-1',
    expectedResult: '0-1',
    expectedPlies: 8,
    pgn:
      '[Event "1924 Paris"]\n' +
      '[Site "Paris FRA"]\n' +
      '[Date "1924.??.??"]\n' +
      '[White "Gibaud"]\n' +
      '[Black "Lazard"]\n' +
      '[Result "0-1"]\n\n' +
      '1. d4 Nf6 2. Nd2 e5 3. dxe5 Ng4 4. h3 Ne3 0-1',
    status: 'ready',
  },
];

export interface PgnValidationOutcome {
  ok: boolean;
  plies: number;
  moves: number;
  result: string | null;
  isCheckmate: boolean;
  isDraw: boolean;
  error?: string;
}

/**
 * Strictly validates a candidate PGN via chess.js:
 * - Every move must parse legally from move 1 to final move.
 * - Declared Result header (if present) must match expectedResult and terminal state.
 */
export function validateBenchmarkPgnCandidate(
  pgnText: string,
  expectedResult?: '1-0' | '0-1' | '1/2-1/2',
  expectedPlies?: number,
): PgnValidationOutcome {
  const trimmed = (pgnText || '').trim();
  if (!trimmed) {
    return { ok: false, plies: 0, moves: 0, result: null, isCheckmate: false, isDraw: false, error: 'Empty PGN' };
  }
  const chess = new Chess();
  try {
    chess.loadPgn(trimmed);
  } catch (err) {
    return {
      ok: false,
      plies: 0,
      moves: 0,
      result: null,
      isCheckmate: false,
      isDraw: false,
      error: err instanceof Error ? err.message : 'Invalid PGN syntax or illegal move',
    };
  }
  const history = chess.history();
  if (history.length === 0) {
    return { ok: false, plies: 0, moves: 0, result: null, isCheckmate: false, isDraw: false, error: 'PGN contains zero moves' };
  }
  const headers = chess.header();
  const headerResult = typeof headers.Result === 'string' ? headers.Result.trim() : null;
  const isCheckmate = chess.isCheckmate();
  const isDraw = chess.isDraw() || chess.isStalemate() || chess.isInsufficientMaterial() || chess.isThreefoldRepetition();

  let terminalResult: '1-0' | '0-1' | '1/2-1/2' | null = null;
  if (isCheckmate) {
    terminalResult = chess.turn() === 'w' ? '0-1' : '1-0';
  } else if (isDraw) {
    terminalResult = '1/2-1/2';
  }

  const effectiveResult = headerResult || terminalResult || null;
  if (expectedResult && terminalResult && terminalResult !== expectedResult) {
    return {
      ok: false,
      plies: history.length,
      moves: Math.ceil(history.length / 2),
      result: effectiveResult,
      isCheckmate,
      isDraw,
      error: `Terminal result ${terminalResult} does not match expected ${expectedResult}`,
    };
  }
  if (expectedResult && headerResult && headerResult !== '*' && headerResult !== expectedResult) {
    return {
      ok: false,
      plies: history.length,
      moves: Math.ceil(history.length / 2),
      result: effectiveResult,
      isCheckmate,
      isDraw,
      error: `Header Result ${headerResult} does not match expected ${expectedResult}`,
    };
  }
  if (expectedPlies && expectedPlies > 0 && Math.abs(history.length - expectedPlies) > 2) {
    return {
      ok: false,
      plies: history.length,
      moves: Math.ceil(history.length / 2),
      result: effectiveResult,
      isCheckmate,
      isDraw,
      error: `Ply count ${history.length} differs from historical record (${expectedPlies})`,
    };
  }
  return {
    ok: true,
    plies: history.length,
    moves: Math.ceil(history.length / 2),
    result: effectiveResult,
    isCheckmate,
    isDraw,
  };
}

export function loadImportedBenchmarkPgns(): Record<string, string> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(BENCH_IMPORTED_PGNS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveImportedBenchmarkPgns(map: Record<string, string>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(BENCH_IMPORTED_PGNS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export interface BenchmarkBatchProgress {
  mode: BenchmarkSuiteMode;
  batchSize: 5 | 10;
  completedIds: string[];
  updatedAt: number;
}

export function loadBenchmarkBatchProgress(): BenchmarkBatchProgress | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(BENCH_BATCH_PROGRESS_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<BenchmarkBatchProgress>;
    const validModes: BenchmarkSuiteMode[] = [
      'core8',
      'mammoth63',
      'low_accuracy',
      'all_ready',
      'expanded30',
      'all38',
    ];
    if (!p || !p.mode || !validModes.includes(p.mode)) return null;
    return {
      mode: p.mode,
      batchSize: p.batchSize === 10 ? 10 : 5,
      completedIds: Array.isArray(p.completedIds) ? p.completedIds.filter((x): x is string => typeof x === 'string') : [],
      updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveBenchmarkBatchProgress(progress: BenchmarkBatchProgress | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (!progress) {
      window.localStorage.removeItem(BENCH_BATCH_PROGRESS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(BENCH_BATCH_PROGRESS_STORAGE_KEY, JSON.stringify(progress));
    }
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Splits a multi-game PGN blob into individual PGN chunks.
 */
export function splitMultiGamePgn(rawText: string): string[] {
  const normalized = (rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const chunks = normalized.split(/\n{2,}(?=\[Event\s)/g).map((s) => s.trim()).filter(Boolean);
  return chunks.length > 0 ? chunks : [normalized];
}

/**
 * Matches imported PGN chunks against pending expanded30 slots strictly by player surnames/year
 * and validates each match via chess.js legality + result.
 */
export function matchAndValidateImportedPgns(
  rawText: string,
  catalog: BenchmarkExpandedGameSpec[] = EXPANDED_BENCHMARK_GAMES,
): { matched: Record<string, string>; rejected: Array<{ label: string; error: string }> } {
  const chunks = splitMultiGamePgn(rawText);
  const matched: Record<string, string> = {};
  const rejected: Array<{ label: string; error: string }> = [];

  for (let i = 0; i < chunks.length; i++) {
    const pgn = chunks[i];
    const whiteMatch = pgn.match(/\[White\s+"([^"]+)"\]/i);
    const blackMatch = pgn.match(/\[Black\s+"([^"]+)"\]/i);
    const dateMatch = pgn.match(/\[Date\s+"(\d{4})/i);
    const wName = (whiteMatch?.[1] || '').toLowerCase();
    const bName = (blackMatch?.[1] || '').toLowerCase();
    const yr = dateMatch ? Number(dateMatch[1]) : null;
    const label = `${whiteMatch?.[1] || '?'} vs ${blackMatch?.[1] || '?'}${yr ? ` (${yr})` : ''}`;

    const target = catalog.find((spec) => {
      const wTokens = spec.white.toLowerCase().split(/\s+/).filter((t) => t.length >= 3);
      const bTokens = spec.black.toLowerCase().split(/\s+/).filter((t) => t.length >= 3);
      const wHit = wTokens.some((t) => wName.includes(t));
      const bHit = bTokens.some((t) => bName.includes(t));
      const yHit = yr === null || yr === spec.year;
      return wHit && bHit && yHit;
    });

    if (!target) {
      rejected.push({ label, error: 'No matching game slot in expanded30 (09-38)' });
      continue;
    }
    const validation = validateBenchmarkPgnCandidate(pgn, target.result, target.expectedPlies || undefined);
    if (!validation.ok) {
      rejected.push({ label: `${target.id} (${label})`, error: validation.error || 'Invalid PGN' });
      continue;
    }
    matched[target.id] = pgn;
  }

  return { matched, rejected };
}

export function resolveExpandedGamesWithImports(
  importedPgns: Record<string, string> = {},
): BenchmarkExpandedGameSpec[] {
  return EXPANDED_BENCHMARK_GAMES.map((spec) => {
    const imported = importedPgns[spec.id];
    if (imported && validateBenchmarkPgnCandidate(imported, spec.result).ok) {
      const v = validateBenchmarkPgnCandidate(imported, spec.result);
      return {
        ...spec,
        pgn: imported,
        expectedPlies: spec.expectedPlies || v.plies,
        status: 'ready' as const,
      };
    }
    return spec;
  });
}

export function computeScaledRuntimeBudgetSec(pliesOrMoves: number, isPlies = true): number {
  const moves = isPlies ? Math.ceil(Math.max(0, pliesOrMoves) / 2) : Math.max(0, pliesOrMoves);
  return Math.max(180, Math.ceil(moves * 1.8));
}

export function loadHidePendingPreference(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    return window.localStorage.getItem(BENCH_HIDE_PENDING_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveHidePendingPreference(hide: boolean): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (hide) window.localStorage.setItem(BENCH_HIDE_PENDING_STORAGE_KEY, '1');
    else window.localStorage.removeItem(BENCH_HIDE_PENDING_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export interface WeakRealImportedGame {
  id: string;
  titleAr: string;
  white: string;
  black: string;
  year: number;
  result: '1-0' | '0-1' | '1/2-1/2';
  plies: number;
  pgn: string;
  reason: string;
  estimatedAccuracy?: number | null;
  blundersAndMisses?: number | null;
  tier: 'low_accuracy';
  sourceType: 'weak_real';
}

export function loadWeakRealGames(): WeakRealImportedGame[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(BENCH_WEAK_REAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as WeakRealImportedGame[]) : [];
  } catch {
    return [];
  }
}

export function saveWeakRealGames(games: WeakRealImportedGame[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(BENCH_WEAK_REAL_STORAGE_KEY, JSON.stringify(games));
  } catch {
    // ignore quota errors
  }
}

export function parseSliceRange(sliceRaw: string, totalCount: number): [number, number] | null {
  const s = (sliceRaw || '').trim();
  if (!s || totalCount <= 0) return null;
  const m = s.match(/^(\d+)\s*-\s*(\d+)$/);
  if (!m) {
    const single = Number(s);
    if (Number.isInteger(single) && single >= 1) {
      const idx = Math.min(totalCount, single) - 1;
      return [idx, idx + 1];
    }
    return null;
  }
  const start = Math.max(1, Number(m[1]));
  const end = Math.min(totalCount, Math.max(start, Number(m[2])));
  return [start - 1, end];
}
