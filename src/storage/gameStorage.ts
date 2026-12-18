import type { GameAnalysisResult, PendingBackgroundJob, PositionEval } from '../types/chess';

const DB_NAME = 'chess-review-db';
const DB_VERSION = 3;
const GAMES_STORE = 'games';
const POSITIONS_STORE = 'positions';
const JOBS_STORE = 'jobs';

const LS_FALLBACK_KEY = 'chess_review_saved_games_v1';
const LS_POS_FALLBACK_KEY = 'chess_review_pos_cache_v1';
const LS_JOBS_KEY = 'chess_pending_jobs_v1';

export interface CachedPositionRecord {
  fenKey: string;
  eval: PositionEval;
  updatedAt: number;
}

export function normalizeFenCacheKey(fen: string): string {
  // Position + side to move + castling + en-passant (first 4 fields, ignoring halfmove/fullmove counters)
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(GAMES_STORE)) {
        const store = db.createObjectStore(GAMES_STORE, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(POSITIONS_STORE)) {
        const posStore = db.createObjectStore(POSITIONS_STORE, { keyPath: 'fenKey' });
        posStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(JOBS_STORE)) {
        const jobStore = db.createObjectStore(JOBS_STORE, { keyPath: 'jobId' });
        jobStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

function readLocalStorageFallback(): GameAnalysisResult[] {
  try {
    const raw = localStorage.getItem(LS_FALLBACK_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalStorageFallback(games: GameAnalysisResult[]): void {
  try {
    localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(games.slice(0, 30)));
  } catch {
    // Ignore storage quota errors
  }
}

function readPosCacheFallback(): Record<string, CachedPositionRecord> {
  try {
    const raw = localStorage.getItem(LS_POS_FALLBACK_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, CachedPositionRecord>;
  } catch {
    return {};
  }
}

function writePosCacheFallback(map: Record<string, CachedPositionRecord>): void {
  try {
    const entries = Object.entries(map)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 300);
    localStorage.setItem(LS_POS_FALLBACK_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Ignore quota errors
  }
}

function readJobsLocalStorage(): PendingBackgroundJob[] {
  try {
    const raw = localStorage.getItem(LS_JOBS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJobsLocalStorage(jobs: PendingBackgroundJob[]): void {
  try {
    localStorage.setItem(LS_JOBS_KEY, JSON.stringify(jobs.slice(0, 20)));
  } catch {
    // Ignore storage quota errors
  }
}

export async function savePendingJob(job: PendingBackgroundJob): Promise<void> {
  const existingLs = readJobsLocalStorage().filter((j) => j.jobId !== job.jobId);
  existingLs.unshift(job);
  writeJobsLocalStorage(existingLs);

  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(JOBS_STORE, 'readwrite');
      tx.objectStore(JOBS_STORE).put(job);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Save job failed'));
    });
    db.close();
  } catch {
    // localStorage copy already persisted
  }
}

export async function listPendingJobs(): Promise<PendingBackgroundJob[]> {
  let idbJobs: PendingBackgroundJob[] = [];
  try {
    const db = await openDatabase();
    idbJobs = await new Promise<PendingBackgroundJob[]>((resolve, reject) => {
      const tx = db.transaction(JOBS_STORE, 'readonly');
      const req = tx.objectStore(JOBS_STORE).getAll();
      req.onsuccess = () => resolve((req.result as PendingBackgroundJob[]) || []);
      req.onerror = () => reject(req.error ?? new Error('Read jobs failed'));
    });
    db.close();
  } catch {
    // fallback to localStorage
  }

  const lsJobs = readJobsLocalStorage();
  const merged = new Map<string, PendingBackgroundJob>();
  for (const j of [...lsJobs, ...idbJobs]) {
    const prev = merged.get(j.jobId);
    if (!prev || j.createdAt >= prev.createdAt) {
      merged.set(j.jobId, j);
    }
  }
  return Array.from(merged.values()).sort((a, b) => b.createdAt - a.createdAt);
}

export async function deletePendingJob(jobId: string): Promise<void> {
  writeJobsLocalStorage(readJobsLocalStorage().filter((j) => j.jobId !== jobId));
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(JOBS_STORE, 'readwrite');
      tx.objectStore(JOBS_STORE).delete(jobId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Delete job failed'));
    });
    db.close();
  } catch {
    // ignore
  }
}

export async function getCachedPositionEval(
  fen: string,
  minDepth: number,
  minVariants = 1,
): Promise<PositionEval | null> {
  const fenKey = normalizeFenCacheKey(fen);
  let record: CachedPositionRecord | undefined;

  try {
    const db = await openDatabase();
    record = await new Promise<CachedPositionRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(POSITIONS_STORE, 'readonly');
      const req = tx.objectStore(POSITIONS_STORE).get(fenKey);
      req.onsuccess = () => resolve(req.result as CachedPositionRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error('Read cache failed'));
    });
    db.close();
  } catch {
    const map = readPosCacheFallback();
    record = map[fenKey];
  }

  if (!record || !record.eval) return null;
  const cached = record.eval;
  const meetsDepth = cached.source === 'tablebase' || cached.depth >= minDepth;
  const meetsVariants =
    cached.source === 'tablebase' || minVariants <= 1 || cached.lines.length >= minVariants;

  if (meetsDepth && meetsVariants) {
    return {
      ...cached,
      fen,
      source: 'cache',
    };
  }
  return null;
}

export async function saveCachedPositionEval(posEval: PositionEval): Promise<void> {
  if (posEval.source === 'book' || posEval.source === 'pv-reuse') return;
  const fenKey = normalizeFenCacheKey(posEval.fen);
  const record: CachedPositionRecord = {
    fenKey,
    eval: posEval,
    updatedAt: Date.now(),
  };

  try {
    const db = await openDatabase();
    const existing = await new Promise<CachedPositionRecord | undefined>((resolve) => {
      const tx = db.transaction(POSITIONS_STORE, 'readonly');
      const req = tx.objectStore(POSITIONS_STORE).get(fenKey);
      req.onsuccess = () => resolve(req.result as CachedPositionRecord | undefined);
      req.onerror = () => resolve(undefined);
    });

    const shouldOverwrite =
      !existing ||
      posEval.source === 'tablebase' ||
      posEval.depth > existing.eval.depth ||
      (posEval.depth === existing.eval.depth && posEval.lines.length >= existing.eval.lines.length);

    if (shouldOverwrite) {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(POSITIONS_STORE, 'readwrite');
        tx.objectStore(POSITIONS_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Write cache failed'));
      });
    }
    db.close();
  } catch {
    const map = readPosCacheFallback();
    const existing = map[fenKey];
    if (!existing || posEval.depth >= existing.eval.depth) {
      map[fenKey] = record;
      writePosCacheFallback(map);
    }
  }
}

export async function saveAnalyzedGame(game: GameAnalysisResult): Promise<void> {
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(GAMES_STORE, 'readwrite');
      tx.objectStore(GAMES_STORE).put(game);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Save failed'));
    });
    db.close();
  } catch {
    const current = readLocalStorageFallback().filter((g) => g.id !== game.id);
    current.unshift(game);
    writeLocalStorageFallback(current);
  }
}

export async function listAnalyzedGames(): Promise<GameAnalysisResult[]> {
  try {
    const db = await openDatabase();
    const items = await new Promise<GameAnalysisResult[]>((resolve, reject) => {
      const tx = db.transaction(GAMES_STORE, 'readonly');
      const req = tx.objectStore(GAMES_STORE).getAll();
      req.onsuccess = () => resolve((req.result as GameAnalysisResult[]) || []);
      req.onerror = () => reject(req.error ?? new Error('Read failed'));
    });
    db.close();
    return items.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return readLocalStorageFallback().sort((a, b) => b.createdAt - a.createdAt);
  }
}

export async function deleteAnalyzedGame(id: string): Promise<void> {
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(GAMES_STORE, 'readwrite');
      tx.objectStore(GAMES_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Delete failed'));
    });
    db.close();
  } catch {
    const filtered = readLocalStorageFallback().filter((g) => g.id !== id);
    writeLocalStorageFallback(filtered);
  }
}
