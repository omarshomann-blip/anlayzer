/**
 * Isolated From-Scratch Benchmark Lab data, ephemeral storage, and report formatters.
 * STRICT ISOLATION: Uses ONLY `bench_ephemeral_only` in localStorage.
 * NEVER reads or writes History, Player Memory, FSRS Puzzles, or Player Stats keys.
 * ZERO Gemini/LLM calls and ZERO GitHub tokens/secrets inside reports.
 */

export const BENCH_EPHEMERAL_STORAGE_KEY = 'bench_ephemeral_only';

export interface BenchmarkReferenceGame {
  id: string;
  titleAr: string;
  categoryAr: string;
  expectedResult: '1-0' | '0-1' | '1/2-1/2';
  expectedPlies: number;
  pgn: string;
  isTemporaryCustom?: boolean;
}

export interface BenchmarkMicroFen {
  id: string;
  titleAr: string;
  fen: string;
  expectedNoteAr: string;
}

export const BENCHMARK_GAMES: BenchmarkReferenceGame[] = [
  {
    id: 'byrne_fischer_1956',
    titleAr: 'بيرن ضد فيشر 1956 (مباراة القرن)',
    categoryAr: 'تضحية أسطورية وكش مات',
    expectedResult: '0-1',
    expectedPlies: 82,
    pgn:
      '[Event "Third Rosenwald Trophy"]\n' +
      '[Site "New York, NY USA"]\n' +
      '[Date "1956.10.17"]\n' +
      '[Round "8"]\n' +
      '[White "Donald Byrne"]\n' +
      '[Black "Robert James Fischer"]\n' +
      '[Result "0-1"]\n\n' +
      '1. Nf3 Nf6 2. c4 g6 3. Nc3 Bg7 4. d4 O-O 5. Bf4 d5 6. Qb3 dxc4 ' +
      '7. Qxc4 c6 8. e4 Nbd7 9. Rd1 Nb6 10. Qc5 Bg4 11. Bg5 Na4 12. Qa3 Nxc3 ' +
      '13. bxc3 Nxe4 14. Bxe7 Qb6 15. Bc4 Nxc3 16. Bc5 Rfe8+ 17. Kf1 Be6 ' +
      '18. Bxb6 Bxc4+ 19. Kg1 Ne2+ 20. Kf1 Nxd4+ 21. Kg1 Ne2+ 22. Kf1 Nc3+ ' +
      '23. Kg1 axb6 24. Qb4 Ra4 25. Qxb6 Nxd1 26. h3 Rxa2 27. Kh2 Nxf2 ' +
      '28. Re1 Rxe1 29. Qd8+ Bf8 30. Nxe1 Bd5 31. Nf3 Ne4 32. Qb8 b5 ' +
      '33. h4 h5 34. Ne5 Kg7 35. Kg1 Bc5+ 36. Kf1 Ng3+ 37. Ke1 Bb4+ ' +
      '38. Kd1 Bb3+ 39. Kc1 Ne2+ 40. Kb1 Nc3+ 41. Kc1 Rc2# 0-1',
  },
  {
    id: 'kasparov_topalov_1999',
    titleAr: 'كاسباروف ضد توبالوف 1999 (الخالدة)',
    categoryAr: 'هجوم ملك وتضحية رخين',
    expectedResult: '1-0',
    expectedPlies: 87,
    pgn:
      '[Event "Hoogovens Group A"]\n' +
      '[Site "Wijk aan Zee NED"]\n' +
      '[Date "1999.01.20"]\n' +
      '[Round "4"]\n' +
      '[White "Garry Kasparov"]\n' +
      '[Black "Veselin Topalov"]\n' +
      '[Result "1-0"]\n\n' +
      '1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. Be3 Bg7 5. Qd2 c6 6. f3 b5 ' +
      '7. Nge2 Nbd7 8. Bh6 Bxh6 9. Qxh6 Bb7 10. a3 e5 11. O-O-O Qe7 ' +
      '12. Kb1 a6 13. Nc1 O-O-O 14. Nb3 exd4 15. Rxd4 c5 16. Rd1 Nb6 ' +
      '17. g3 Kb8 18. Na5 Ba8 19. Bh3 d5 20. Qf4+ Ka7 21. Rhe1 d4 ' +
      '22. Nd5 Nbxd5 23. exd5 Qd6 24. Rxd4 cxd4 25. Re7+ Kb6 26. Qxd4+ Kxa5 ' +
      '27. b4+ Ka4 28. Qc3 Qxd5 29. Ra7 Bb7 30. Rxb7 Qc4 31. Qxf6 Kxa3 ' +
      '32. Qxa6+ Kxb4 33. c3+ Kxc3 34. Qa1+ Kd2 35. Qb2+ Kd1 36. Bf1 Rd2 ' +
      '37. Rd7 Rxd7 38. Bxc4 bxc4 39. Qxh8 Rd3 40. Qa8 c3 41. Qa4+ Ke1 ' +
      '42. f4 f5 43. Kc1 Rd2 44. Qa7 1-0',
  },
  {
    id: 'fritz_kramnik_2006',
    titleAr: 'ديب فريتز ضد كرامنيك 2006 (مباراة 2)',
    categoryAr: 'غفلة كش مات في نقلة (34...Qe3??)',
    expectedResult: '1-0',
    expectedPlies: 69,
    pgn:
      '[Event "Kramnik - Deep Fritz Duel"]\n' +
      '[Site "Bonn, GER"]\n' +
      '[Date "2006.11.27"]\n' +
      '[Round "2"]\n' +
      '[White "Deep Fritz 10"]\n' +
      '[Black "Vladimir Kramnik"]\n' +
      '[Result "1-0"]\n\n' +
      '1. d4 d5 2. c4 dxc4 3. e4 b5 4. a4 c6 5. Nc3 b4 6. Na2 Nf6 ' +
      '7. e5 Nd5 8. Bxc4 e6 9. Nf3 a5 10. Bg5 Qb6 11. Nc1 Ba6 12. Qe2 h6 ' +
      '13. Be3 Bxc4 14. Qxc4 Nd7 15. Nb3 Be7 16. Rc1 O-O 17. O-O Rfc8 ' +
      '18. Qe2 c5 19. Nfd2 Qc6 20. Qh5 Qxa4 21. Nxc5 Nxc5 22. dxc5 Nxe3 ' +
      '23. fxe3 Bxc5 24. Qxf7+ Kh8 25. Qf3 Rf8 26. Qe4 Qd7 27. Nb3 Bb6 ' +
      '28. Rfd1 Qf7 29. Rf1 Qa7 30. Rxf8+ Rxf8 31. Nd4 a4 32. Nxe6 Bxe3+ ' +
      '33. Kh1 Bxc1 34. Nxf8 Qe3 35. Qh7# 1-0',
  },
  {
    id: 'ding_gukesh_2024_g14',
    titleAr: 'دينغ ليرن ضد غوكيش 2024 (المباراة 14)',
    categoryAr: 'نهاية عالمية وغفلة حاسمة (55. Rf2??)',
    expectedResult: '0-1',
    expectedPlies: 116,
    pgn:
      '[Event "FIDE World Championship Match 2024"]\n' +
      '[Site "Singapore SIN"]\n' +
      '[Date "2024.12.12"]\n' +
      '[Round "14"]\n' +
      '[White "Ding, Liren"]\n' +
      '[Black "Gukesh, D."]\n' +
      '[Result "0-1"]\n\n' +
      '1. Nf3 d5 2. g3 c5 3. Bg2 Nc6 4. d4 e6 5. O-O cxd4 6. Nxd4 Nge7 ' +
      '7. c4 Nxd4 8. Qxd4 Nc6 9. Qd1 d4 10. e3 Bc5 11. exd4 Bxd4 12. Nc3 O-O ' +
      '13. Nb5 Bb6 14. b3 a6 15. Nc3 Bd4 16. Bb2 e5 17. Qd2 Be6 18. Nd5 b5 ' +
      '19. cxb5 axb5 20. Nf4 exf4 21. Bxc6 Bxb2 22. Qxb2 Rb8 23. Rfd1 Qb6 ' +
      '24. Bf3 fxg3 25. hxg3 b4 26. a4 bxa3 27. Rxa3 g6 28. Qd4 Qb5 ' +
      '29. b4 Qxb4 30. Qxb4 Rxb4 31. Ra8 Rxa8 32. Bxa8 g5 33. Bd5 Bf5 ' +
      '34. Rc1 Kg7 35. Rc7 Bg6 36. Rc4 Rb1+ 37. Kg2 Re1 38. Rb4 h5 ' +
      '39. Ra4 Re5 40. Bf3 Kh6 41. Kg1 Re6 42. Rc4 g4 43. Bd5 Rd6 ' +
      '44. Bb7 Kg5 45. f3 f5 46. fxg4 hxg4 47. Rb4 Bf7 48. Kf2 Rd2+ ' +
      '49. Kg1 Kf6 50. Rb6+ Kg5 51. Rb4 Be6 52. Ra4 Rb2 53. Ba8 Kf6 ' +
      '54. Rf4 Ke5 55. Rf2 Rxf2 56. Kxf2 Bd5 57. Bxd5 Kxd5 58. Ke3 Ke5 0-1',
  },
  {
    id: 'carlsen_caruana_2018_g6',
    titleAr: 'كارلسن ضد كاروانا 2018 (المباراة 6)',
    categoryAr: 'تعادل ماراثوني (80 نقلة / 159 خطوة)',
    expectedResult: '1/2-1/2',
    expectedPlies: 159,
    pgn:
      '[Event "Carlsen - Caruana World Championship Match"]\n' +
      '[Site "London, England"]\n' +
      '[Date "2018.11.16"]\n' +
      '[Round "6"]\n' +
      '[White "Carlsen, Magnus"]\n' +
      '[Black "Caruana, Fabiano"]\n' +
      '[Result "1/2-1/2"]\n\n' +
      '1. e4 e5 2. Nf3 Nf6 3. Nxe5 d6 4. Nd3 Nxe4 5. Qe2 Qe7 6. Nf4 Nc6 ' +
      '7. Nd5 Nd4 8. Nxe7 Nxe2 9. Nd5 Nd4 10. Na3 Ne6 11. f3 N4c5 12. d4 Nd7 ' +
      '13. c3 c6 14. Nf4 Nb6 15. Bd3 d5 16. Nc2 Bd6 17. Nxe6 Bxe6 18. Kf2 h5 ' +
      '19. h4 Nc8 20. Ne3 Ne7 21. g3 c5 22. Bc2 O-O 23. Rd1 Rfd8 24. Ng2 cxd4 ' +
      '25. cxd4 Rac8 26. Bb3 Nc6 27. Bf4 Na5 28. Rdc1 Bb4 29. Bd1 Nc4 30. b3 Na3 ' +
      '31. Rxc8 Rxc8 32. Rc1 Nb5 33. Rxc8+ Bxc8 34. Ne3 Nc3 35. Bc2 Ba3 36. Bb8 a6 ' +
      '37. f4 Bd7 38. f5 Bc6 39. Bd1 Bb2 40. Bxh5 Ne4+ 41. Kg2 Bxd4 42. Bf4 Bc5 ' +
      '43. Bf3 Nd2 44. Bxd5 Bxe3 45. Bxc6 Bxf4 46. Bxb7 Bd6 47. Bxa6 Ne4 48. g4 Ba3 ' +
      '49. Bc4 Kf8 50. g5 Nc3 51. b4 Bxb4 52. Kf3 Na4 53. Bb5 Nc5 54. a4 f6 ' +
      '55. Kg4 Ne4 56. Kh5 Be1 57. Bd3 Nd6 58. a5 Bxa5 59. gxf6 gxf6 60. Kg6 Bd8 ' +
      '61. Kh7 Nf7 62. Bc4 Ne5 63. Bd5 Ba5 64. h5 Bd2 65. Ba2 Nf3 66. Bd5 Nd4 ' +
      '67. Kg6 Bg5 68. Bc4 Nf3 69. Kh7 Ne5 70. Bb3 Bd2 71. Ba2 Nf3 72. Bd5 Ng5+ ' +
      '73. Kg6 Bc3 74. Bc4 Ne4 75. Bb3 Bd2 76. Bd5 Ng5 77. Bc4 Bc3 78. Bb3 Ne4 ' +
      '79. Bd5 Ng5 80. Bb3 1/2-1/2',
  },
  {
    id: 'fools_mate_edge',
    titleAr: 'مات المغفل (حالة حدّية)',
    categoryAr: 'أسرع كش مات (4 خطوات)',
    expectedResult: '0-1',
    expectedPlies: 4,
    pgn:
      '[Event "Benchmark Edge Case - Fools Mate"]\n' +
      '[White "White"]\n' +
      '[Black "Black"]\n' +
      '[Result "0-1"]\n\n' +
      '1. f3 e5 2. g4 Qh4# 0-1',
  },
  {
    id: 'scholars_mate_trap',
    titleAr: 'فخ مات الراعي (حالة حدّية)',
    categoryAr: 'خطأ فادح مبكر وكش مات',
    expectedResult: '1-0',
    expectedPlies: 7,
    pgn:
      '[Event "Benchmark Edge Case - Scholars Mate"]\n' +
      '[White "White"]\n' +
      '[Black "Black"]\n' +
      '[Result "1-0"]\n\n' +
      '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0',
  },
  {
    id: 'threefold_repetition_draw',
    titleAr: 'تعادل بتكرار الوضعية ثلاث مرات',
    categoryAr: 'تعادل آلي دون أخطاء',
    expectedResult: '1/2-1/2',
    expectedPlies: 8,
    pgn:
      '[Event "Benchmark Edge Case - Threefold Repetition"]\n' +
      '[White "White"]\n' +
      '[Black "Black"]\n' +
      '[Result "1/2-1/2"]\n\n' +
      '1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 1/2-1/2',
  },
];

export const BENCHMARK_MICRO_FENS: BenchmarkMicroFen[] = [
  {
    id: 'stalemate',
    titleAr: 'وضعية حصر (Stalemate)',
    fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1',
    expectedNoteAr: 'نهاية حتمية stalemate',
  },
  {
    id: 'kqk_win',
    titleAr: 'نهاية ملك ووزير ضد ملك (KQK فوز)',
    fen: '8/8/8/8/4k3/8/3Q4/4K3 w - - 0 1',
    expectedNoteAr: 'فوز حاسم للأبيض (مات أو ≥ +5.0)',
  },
  {
    id: 'kbk_draw',
    titleAr: 'نهاية ملك وفيل ضد ملك (KBK تعادل)',
    fen: '8/8/8/8/4k3/8/4B3/4K3 w - - 0 1',
    expectedNoteAr: 'تعادل لنقص العتاد insufficient_material',
  },
  {
    id: 'back_rank_m1',
    titleAr: 'مات الصف الأخير في نقلة (Rd8#)',
    fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1',
    expectedNoteAr: 'أفضل نقلة d1d8 مع mateWhite=1',
  },
  {
    id: 'forced_only_move',
    titleAr: 'نقلة وحيدة إجبارية (Rxe1)',
    fen: '6k1/5ppp/8/8/8/8/5PPP/3Rr1K1 w - - 0 1',
    expectedNoteAr: 'نقلة قانونية وحيدة d1e1',
  },
];

export interface BenchmarkSideSummary {
  accuracy?: number | null;
  calibratedAccuracy?: number | null;
  balancedAccuracy?: number | null;
  lichessAccuracy?: number | null;
  acpl?: number | null;
  matchPerformanceRating?: number | null;
  counts?: Record<string, number> | null;
}

export interface BenchmarkKeyMoveDetail {
  ply?: number;
  moveNumber?: number;
  color?: string;
  san?: string;
  uci?: string;
  classification?: string;
  classificationRuleCode?: string | null;
  bestMoveSan?: string | null;
  winLoss?: number | null;
  rawWinLoss?: number | null;
  cpLoss?: number | null;
  rawCpLoss?: number | null;
  isBook?: boolean;
  pvGapWin?: number | null;
  pvGapCp?: number | null;
  captured?: string | null;
  piece?: string | null;
  mateEvent?: string | null;
  forced?: boolean;
  tacticTags?: string[];
  runnerUpSan?: string | null;
  mateBeforeWhite?: number | null;
  mateAfterWhite?: number | null;
  mateDetailTag?: string | null;
  evalBeforeWhiteCp?: number | null;
  evalAfterWhiteCp?: number | null;
  nodesUsed?: number | null;
  depthReached?: number | null;
  evalDiffCp?: number | null;
  cpWinMismatch?: boolean;
  prevCap?: boolean;
  prevTo?: string | null;
  isRecapture?: boolean;
  wp1?: number | null;
  wp2?: number | null;
  probeTags?: string[];
}

export interface BenchmarkExpectationFlag {
  code: string;
  passed: boolean;
  noteAr?: string;
  comparedPlies?: number[];
  comparedFields?: string[];
  expected?: unknown;
  actual?: unknown;
}

export interface BenchmarkExpectationResult {
  gameId: string;
  allPassed: boolean;
  flags: BenchmarkExpectationFlag[];
}

export interface BenchmarkGameEntry {
  id: string;
  titleAr: string;
  categoryAr: string;
  expectedResult: string;
  pgnResult?: string;
  pliesCount: number;
  durationMs?: number | null;
  tier?: string;
  pgn?: string;
  status?: string;
  error?: string | null;
  opening?: { eco?: string; nameAr?: string; nameEn?: string } | null;
  matchSummaryVerdictAr?: string | null;
  whiteSummary: BenchmarkSideSummary;
  blackSummary: BenchmarkSideSummary;
  auditSummary?: {
    verdict?: string;
    passCount?: number;
    warnCount?: number;
    failCount?: number;
  } | null;
  tablebaseStats?: {
    eligiblePositions?: number;
    hits?: number;
    reasonAr?: string;
    disabledOffline?: boolean;
  } | null;
  cloudEvalStats?: {
    queries?: number;
    hits?: number;
    misses?: number;
  } | null;
  engineMeta?: Record<string, unknown> | null;
  keyMovesDetailed?: BenchmarkKeyMoveDetail[];
  expectationFlags?: BenchmarkExpectationResult | null;
  fullReport?: Record<string, unknown> | null;
}

export interface BenchmarkMicroFenResult {
  id: string;
  titleAr: string;
  fen: string;
  passed: boolean;
  isTerminal?: boolean;
  terminalType?: string | null;
  bestMoveUci?: string | null;
  cpWhite?: number | null;
  mateWhite?: number | null;
  legalMovesCount?: number;
  nodesUsed?: number | null;
  depthReached?: number | null;
  detailAr?: string;
}

export interface BenchmarkCrossGameAssertions {
  resultHeaderMatchesExpected: boolean;
  zeroNetworkEvalRequests: boolean;
  singleTreeMatch100Percent: boolean;
  formulaOrderingValid: boolean;
  tagHygieneValid: boolean;
  allPassed: boolean;
  details?: Record<string, string[]>;
}

export interface BenchmarkSuiteResult {
  schemaVersion: string;
  scriptRev: number;
  kind?: string;
  mode?: string;
  jobId: string;
  singleGameId?: string | null;
  runId?: string | null;
  commitSha?: string | null;
  engineName?: string | null;
  hashClearedBetweenGames?: boolean;
  noCloudEval?: boolean;
  noTablebase?: boolean;
  createdAt: number;
  totalDurationMs?: number | null;
  gamesSumMs?: number | null;
  microFensMs?: number | null;
  overheadMs?: number | null;
  executionMode?: string | null;
  threads?: number | null;
  hashMB?: number | null;
  targetNodeBudget?: string | number | null;
  suiteMode?: string | null;
  pendingCount?: number | null;
  ingestionStats?: Record<string, unknown> | null;
  core8Diffs?: string[];
  gamesCount: number;
  games: BenchmarkGameEntry[];
  microFens: BenchmarkMicroFenResult[];
  crossGameAssertions: BenchmarkCrossGameAssertions;
  expectationFlags?: BenchmarkExpectationResult[];
}

export function generateBenchmarkJobId(): string {
  const ts = Date.now();
  const rnd = Math.random().toString(36).slice(2, 8);
  return `bench_${ts}_${rnd}`;
}

function sanitizeSecrets(text: string): string {
  return text
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]');
}

function fmtNum(val: unknown, digits = 1): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return Number.isInteger(val) ? String(val) : val.toFixed(digits);
}

export function saveEphemeralBenchmarkResult(result: BenchmarkSuiteResult): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const clean = sanitizeSecrets(JSON.stringify(result));
    localStorage.setItem(BENCH_EPHEMERAL_STORAGE_KEY, clean);
  } catch {
    // ignore quota errors for ephemeral benchmark slot
  }
}

export function loadEphemeralBenchmarkResult(): BenchmarkSuiteResult | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(BENCH_EPHEMERAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BenchmarkSuiteResult;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.games)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearEphemeralBenchmarkResult(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(BENCH_EPHEMERAL_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Builds a compact, human- and AI-readable copyable report text.
 * STRICT RULE: NO Markdown tables (zero pipe-table rows `| --- |`), NO NaN, NO secrets/tokens.
 */
export function buildCopyableBenchmarkSummaryText(result: BenchmarkSuiteResult): string {
  const lines: string[] = [];
  lines.push('=== تقرير مختبر الاختبار المرجعي من الصفر ===');
  lines.push(
    `المهمة: ${result.jobId} | المخطط: v${result.schemaVersion} (rev ${result.scriptRev}) | الوضع: ${result.mode ?? 'benchmark_from_scratch'}`,
  );
  lines.push(
    `المحرك: ${result.engineName ?? '—'} | تفريغ Hash بين المباريات: ${result.hashClearedBetweenGames ? 'نعم' : 'لا'} | صفر نت (Cloud/TB): ${result.noCloudEval && result.noTablebase ? 'مفعّل' : 'غير مكتمل'}`,
  );
  const totalSec =
    typeof result.totalDurationMs === 'number' && Number.isFinite(result.totalDurationMs)
      ? `${(result.totalDurationMs / 1000).toFixed(1)} ث`
      : '—';
  lines.push(`عدد المباريات: ${result.games.length} | عدد الوضعيات: ${result.microFens.length} | الزمن الكلي: ${totalSec}`);
  lines.push('');

  lines.push('--- فحوصات الاتساق العابرة للمباريات (Cross-Game Assertions) ---');
  const ca = result.crossGameAssertions;
  lines.push(`- مطابقة النتيجة (resultHeaderMatchesExpected): ${ca.resultHeaderMatchesExpected ? 'PASS' : 'FAIL'}`);
  lines.push(`- صفر استعلامات نت (zeroNetworkEvalRequests): ${ca.zeroNetworkEvalRequests ? 'PASS' : 'FAIL'}`);
  lines.push(`- شجرة واحدة 100% (singleTreeMatch100Percent): ${ca.singleTreeMatch100Percent ? 'PASS' : 'FAIL'}`);
  lines.push(`- ترتيب المعادلات CAPS<=BAL<=LIC (formulaOrderingValid): ${ca.formulaOrderingValid ? 'PASS' : 'FAIL'}`);
  lines.push(`- نظافة الوسوم والقطبية (tagHygieneValid): ${ca.tagHygieneValid ? 'PASS' : 'FAIL'}`);
  lines.push(`- النتيجة الكلية للفحوصات العابرة: ${ca.allPassed ? 'PASS' : 'FAIL'}`);
  lines.push('');

  lines.push('--- نتائج الوضعيات الدقيقة الخمس (microFens) ---');
  for (const mf of result.microFens) {
    lines.push(
      `- [${mf.passed ? 'PASS' : 'FAIL'}] ${mf.id} — ${mf.titleAr} (${mf.detailAr ?? mf.terminalType ?? '—'})`,
    );
  }
  lines.push('');

  lines.push('--- ملخص المباريات وأخطر النقلات ---');
  for (let i = 0; i < result.games.length; i++) {
    const g = result.games[i];
    const w = g.whiteSummary || {};
    const b = g.blackSummary || {};
    const aud = g.auditSummary || {};
    const tb = g.tablebaseStats || {};
    const ce = g.cloudEvalStats || {};
    const sec =
      typeof g.durationMs === 'number' && Number.isFinite(g.durationMs)
        ? `${(g.durationMs / 1000).toFixed(1)}ث`
        : '—';
    lines.push(
      `${i + 1}. ${g.id} — ${g.titleAr} (${g.expectedResult}, ${g.pliesCount} خطوة, ${sec})`,
    );
    lines.push(
      `   الأبيض: CAPS=${fmtNum(w.calibratedAccuracy)} / BAL=${fmtNum(w.balancedAccuracy)} / LIC=${fmtNum(w.lichessAccuracy)} / ACPL=${fmtNum(w.acpl)} / أداء=${fmtNum(w.matchPerformanceRating, 0)}`,
    );
    lines.push(
      `   الأسود: CAPS=${fmtNum(b.calibratedAccuracy)} / BAL=${fmtNum(b.balancedAccuracy)} / LIC=${fmtNum(b.lichessAccuracy)} / ACPL=${fmtNum(b.acpl)} / أداء=${fmtNum(b.matchPerformanceRating, 0)}`,
    );
    lines.push(
      `   التدقيق: ${aud.verdict ?? '—'} (pass=${aud.passCount ?? '—'}, warn=${aud.warnCount ?? '—'}, fail=${aud.failCount ?? '—'}) | Cloud=${ce.queries ?? 0}/${ce.hits ?? 0} | TB مؤهلة=${tb.eligiblePositions ?? 0}, hits=${tb.hits ?? 0}`,
    );
    if (g.expectationFlags?.flags?.length) {
      const fStr = g.expectationFlags.flags
        .map((f) => `${f.code}:${f.passed ? 'PASS' : 'FAIL'}`)
        .join('، ');
      lines.push(`   توقعات مرجعية: ${fStr}`);
    }
    const keyMoves = (g.keyMovesDetailed ?? []).slice(0, 30);
    if (keyMoves.length > 0) {
      lines.push(`   أبرز النقلات المرجعية (${keyMoves.length}):`);
      for (const m of keyMoves) {
        const tagPart = m.tacticTags && m.tacticTags.length > 0 ? ` [${m.tacticTags.join(',')}]` : '';
        const bestPart = m.bestMoveSan ? ` (الأفضل: ${m.bestMoveSan})` : '';
        lines.push(
          `     • ply ${m.ply ?? '—'} ${m.san ?? '—'} -> ${m.classification ?? '—'} | rule=${m.classificationRuleCode ?? '—'} | winLoss=${fmtNum(m.winLoss)} | cpLoss=${fmtNum(m.cpLoss, 0)}${bestPart}${tagPart}`,
        );
      }
    }
    lines.push('');
  }

  return sanitizeSecrets(lines.join('\n')).trim();
}

export function getUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function formatKbLabel(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  return `${(safe / 1024).toFixed(1)} KB`;
}

export function formatGamesCountAr(count: number): string {
  const safe = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  if (safe === 0) return '0 مباريات';
  if (safe === 1) return 'مباراة واحدة';
  if (safe === 2) return 'مباراتان';
  if (safe >= 3 && safe <= 10) return `${safe} مباريات`;
  return `${safe} مباراة`;
}

/**
 * Generates pretty JSON directly via JSON.stringify(data, null, 2), strips secrets,
 * and strictly validates integrity via JSON.parse before copying or downloading.
 */
export function formatValidatedPrettyJson(
  data: unknown,
):
  | { ok: true; json: string; bytes: number; kb: string; parsed: unknown }
  | { ok: false; errorAr: string } {
  try {
    const raw = JSON.stringify(data, null, 2);
    if (typeof raw !== 'string') {
      return { ok: false, errorAr: 'تعذر تحويل بيانات التقرير إلى نص JSON.' };
    }
    const clean = sanitizeSecrets(raw);
    const parsed: unknown = JSON.parse(clean);
    const bytes = getUtf8ByteLength(clean);
    return {
      ok: true,
      json: clean,
      bytes,
      kb: formatKbLabel(bytes),
      parsed,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorAr: `فشل التحقق من سلامة JSON عبر JSON.parse: ${detail}`,
    };
  }
}

/**
 * Returns a clean clone of the benchmark report with all heavy `moves` / `fullReport.moves`
 * arrays excluded so it stays compact and fast to copy on mobile and desktop.
 */
export function buildBenchmarkSummaryWithoutMoves(
  result: BenchmarkSuiteResult,
): Record<string, unknown> {
  const cloned = JSON.parse(sanitizeSecrets(JSON.stringify(result))) as Record<string, unknown>;
  const games = Array.isArray(cloned.games) ? cloned.games : [];
  cloned.games = games.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const g = { ...(entry as Record<string, unknown>) };
    delete g.moves;
    if (g.fullReport && typeof g.fullReport === 'object') {
      const fr = { ...(g.fullReport as Record<string, unknown>) };
      delete fr.moves;
      if (Object.keys(fr).length > 0) {
        g.fullReport = fr;
      } else {
        delete g.fullReport;
      }
    }
    return g;
  });
  return cloned;
}

export function buildSingleBenchmarkGameJson(
  result: BenchmarkSuiteResult,
  gameId: string,
): Record<string, unknown> | null {
  const found = result.games.find((g) => g.id === gameId);
  if (!found) return null;
  const payload = {
    schemaVersion: result.schemaVersion,
    scriptRev: result.scriptRev,
    mode: result.mode ?? 'benchmark_from_scratch',
    jobId: result.jobId,
    engineName: result.engineName ?? null,
    hashClearedBetweenGames: Boolean(result.hashClearedBetweenGames),
    noCloudEval: Boolean(result.noCloudEval),
    noTablebase: Boolean(result.noTablebase),
    game: found,
  };
  return JSON.parse(sanitizeSecrets(JSON.stringify(payload))) as Record<string, unknown>;
}

