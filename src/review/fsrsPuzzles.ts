import type { GameAnalysisResult, MoveClassification, PieceColor } from '../types/chess';

export type FsrsRating = 'again' | 'hard' | 'good' | 'easy';

export interface PuzzleCard {
  id: string;
  gameId: string;
  ply: number;
  moveNumber: number;
  fen: string;
  playerColor: PieceColor;
  playedSan: string;
  classification: MoveClassification;
  mateEvent?: string | null;
  bestMoveUci: string;
  bestMoveSan: string;
  /** Alternative legal UCI moves within <= 30cp of the engine best move */
  acceptableUcis: string[];
  pvLineSan: string[];
  explanationAr: string;
  createdAt: number;
  reviewCount: number;
  lapses: number;
  stabilityDays: number;
  difficulty: number;
  intervalDays: number;
  dueAt: number;
  lastReviewedAt: number | null;
}

const PUZZLES_STORAGE_KEY = 'chess_fsrs_puzzles_v1';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Pure FSRS-lite spaced repetition scheduler:
 * - again: resets interval to ~10 minutes, increases difficulty, drops stability
 * - hard:  modest growth (1.2x), slight difficulty bump
 * - good:  standard exponential stability growth
 * - easy:  strong growth (2.2x), lowers difficulty
 */
export function scheduleFsrsLite(
  card: PuzzleCard,
  rating: FsrsRating,
  nowMs: number = Date.now(),
): PuzzleCard {
  const prevStability = Math.max(0.5, Number.isFinite(card.stabilityDays) ? card.stabilityDays : 1);
  const prevDiff = Math.min(10, Math.max(1, Number.isFinite(card.difficulty) ? card.difficulty : 5));

  let nextStability = prevStability;
  let nextDifficulty = prevDiff;
  let nextIntervalDays = 1;
  let nextLapses = card.lapses;

  if (rating === 'again') {
    nextStability = Math.max(0.25, prevStability * 0.45);
    nextDifficulty = Math.min(10, prevDiff + 0.8);
    nextIntervalDays = 10 / (24 * 60); // 10 minutes
    nextLapses += 1;
  } else if (rating === 'hard') {
    nextStability = Math.max(1, prevStability * 1.2);
    nextDifficulty = Math.min(10, prevDiff + 0.25);
    nextIntervalDays = Math.max(1, Math.round(nextStability));
  } else if (rating === 'good') {
    const mult = 1.65 + (10 - prevDiff) * 0.1;
    nextStability = card.reviewCount === 0 ? 1 : prevStability * mult;
    nextDifficulty = Math.max(1, prevDiff - 0.1);
    nextIntervalDays = Math.max(1, Math.round(nextStability));
  } else {
    // easy
    const mult = 2.25 + (10 - prevDiff) * 0.14;
    nextStability = card.reviewCount === 0 ? 4 : prevStability * mult;
    nextDifficulty = Math.max(1, prevDiff - 0.45);
    nextIntervalDays = Math.max(3, Math.round(nextStability));
  }

  return {
    ...card,
    reviewCount: card.reviewCount + 1,
    lapses: nextLapses,
    stabilityDays: Math.round(nextStability * 100) / 100,
    difficulty: Math.round(nextDifficulty * 100) / 100,
    intervalDays: Math.round(nextIntervalDays * 100) / 100,
    dueAt: Math.round(nowMs + nextIntervalDays * DAY_MS),
    lastReviewedAt: nowMs,
  };
}

export function extractPuzzlesFromGame(
  game: GameAnalysisResult,
  options?: { playerColorFilter?: PieceColor | null; nowMs?: number },
): PuzzleCard[] {
  const report = game?.reviewReport;
  if (!report || !Array.isArray(report.moves)) return [];
  const nowMs = options?.nowMs ?? Date.now();
  const cards: PuzzleCard[] = [];

  for (const mv of report.moves) {
    if (!mv || mv.isBook || mv.forced) continue;
    if (options?.playerColorFilter && mv.color !== options.playerColorFilter) continue;

    const qualifies =
      mv.classification === 'blunder' ||
      mv.classification === 'miss' ||
      mv.classification === 'mistake' ||
      mv.mateEvent === 'allowed_mate' ||
      mv.mateEvent === 'lost_mate_to_position';
    if (!qualifies) continue;
    if (!mv.bestMoveUci || !mv.bestMoveSan) continue;
    if (mv.bestMoveUci === mv.uci) continue;

    const acceptableUcis = new Set<string>([mv.bestMoveUci.toLowerCase()]);
    // Add alternative PV lines within <= 30cp of PV1 best score when available
    const bestCp = mv.evalBefore?.lines?.[0]?.cpWhite ?? mv.bestScoreCpWhite;
    if (bestCp !== null && bestCp !== undefined && Array.isArray(mv.evalBefore?.lines)) {
      for (const line of mv.evalBefore.lines) {
        const uci = line.movesUci?.[0];
        if (!uci || line.cpWhite === null) continue;
        const cpDiff = Math.abs(bestCp - line.cpWhite);
        if (cpDiff <= 30) {
          acceptableUcis.add(uci.toLowerCase());
        }
      }
    }

    const explanationAr =
      mv.explanationLines?.[0] ||
      mv.coachCard?.line1Ar ||
      mv.classificationReasonAr ||
      `الأفضل كان ${mv.bestMoveSan} بدلاً من ${mv.san}.`;

    const id = `${game.id}::ply_${mv.ply}`;
    cards.push({
      id,
      gameId: game.id,
      ply: mv.ply,
      moveNumber: mv.moveNumber,
      fen: mv.fenBefore,
      playerColor: mv.color,
      playedSan: mv.san,
      classification: mv.classification,
      mateEvent: mv.mateEvent ?? null,
      bestMoveUci: mv.bestMoveUci.toLowerCase(),
      bestMoveSan: mv.bestMoveSan,
      acceptableUcis: [...acceptableUcis],
      pvLineSan: mv.pv1San && mv.pv1San.length > 0 ? mv.pv1San.slice(0, 5) : [mv.bestMoveSan],
      explanationAr,
      createdAt: nowMs,
      reviewCount: 0,
      lapses: 0,
      stabilityDays: 1,
      difficulty:
        mv.classification === 'blunder' || mv.mateEvent === 'allowed_mate'
          ? 6
          : mv.classification === 'miss'
            ? 5.5
            : 5,
      intervalDays: 0,
      dueAt: nowMs,
      lastReviewedAt: null,
    });
  }

  return cards;
}

export function loadPuzzleCards(): PuzzleCard[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(PUZZLES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PuzzleCard[]) : [];
  } catch {
    return [];
  }
}

export function savePuzzleCards(cards: PuzzleCard[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PUZZLES_STORAGE_KEY, JSON.stringify(cards.slice(0, 500)));
  } catch {
    // ignore storage quota
  }
}

export function mergeNewPuzzleCards(existing: PuzzleCard[], incoming: PuzzleCard[]): PuzzleCard[] {
  const map = new Map<string, PuzzleCard>();
  for (const c of existing) map.set(c.id, c);
  for (const c of incoming) {
    if (!map.has(c.id)) {
      map.set(c.id, c);
    }
  }
  return [...map.values()].sort((a, b) => a.dueAt - b.dueAt);
}

export function getDuePuzzleCards(cards: PuzzleCard[], nowMs: number = Date.now()): PuzzleCard[] {
  return cards.filter((c) => c.dueAt <= nowMs).sort((a, b) => a.dueAt - b.dueAt);
}

export function formatNextReviewLabelAr(intervalDays: number): string {
  if (intervalDays < 1 / 24) {
    return `${Math.max(1, Math.round(intervalDays * 24 * 60))} د`;
  }
  if (intervalDays < 1) {
    return `${Math.max(1, Math.round(intervalDays * 24))} س`;
  }
  if (intervalDays < 30) {
    return `${Math.round(intervalDays)} ي`;
  }
  return `${Math.round(intervalDays / 30)} ش`;
}
