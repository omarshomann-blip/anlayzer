import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut as firebaseSignOut,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  initializeFirestore,
  limit,
  query,
  setDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import defaultAppletFirebaseConfig from '../../firebase-applet-config.json';
import type { GameAnalysisResult, HybridSettings } from '../types/chess';
import type { PuzzleCard } from '../review/fsrsPuzzles';
import { mergeActiveJobs, type ActiveGitHubJob } from '../review/activeJobsStore';

export const CUSTOM_FIREBASE_CONFIG_STORAGE_KEY = 'chess_custom_firebase_config_v1';
export const CLOUD_SYNC_MANIFEST_STORAGE_KEY = 'chess_cloud_sync_manifest_v1';
export const MAX_GAME_DOC_BYTES = 120_000;
export const FIRESTORE_TIMEOUT_MS = 25_000;
const FIRESTORE_SDK_READ_TIMEOUT_MS = 10_000;
const FIRESTORE_SDK_WRITE_TIMEOUT_MS = 10_000;
const FIRESTORE_REST_TIMEOUT_MS = 25_000;
const LARGE_WRITE_REST_THRESHOLD_BYTES = 64_000;
const REST_PREFERRED_TTL_MS = 5 * 60_000;
const TRANSIENT_RETRY_BACKOFF_MS = 800;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  code?: string;
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export interface CloudUserProfile {
  ownerUid: string;
  chessComUsername?: string;
  lichessUsername?: string;
  theme?: 'light' | 'dark';
  soundEnabled?: boolean;
  githubOwner?: string;
  githubRepo?: string;
  githubBranch?: string;
  updatedAt: number;
}

export type CloudSyncStateLabel =
  | 'signed_out'
  | 'offline_local'
  | 'syncing'
  | 'synced'
  | 'error';

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  firestoreDatabaseId?: string;
}

export interface SyncedUserSnapshot {
  profile: CloudUserProfile | null;
  games: GameAnalysisResult[];
  puzzles: PuzzleCard[];
  activeJobs: ActiveGitHubJob[];
  remoteGameMeta?: Record<string, number>;
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedDb: Firestore | null = null;
let connectionTested = false;
let restFallbackPreferredUntil = 0;

function readEnvConfig(): FirebaseClientConfig | null {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    if (!env) return null;
    const apiKey = env.VITE_FIREBASE_API_KEY?.trim();
    const authDomain = env.VITE_FIREBASE_AUTH_DOMAIN?.trim();
    const projectId = env.VITE_FIREBASE_PROJECT_ID?.trim();
    const appId = env.VITE_FIREBASE_APP_ID?.trim();
    if (!apiKey || !authDomain || !projectId || !appId) return null;
    return {
      apiKey,
      authDomain,
      projectId,
      appId,
      storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET?.trim() || undefined,
      messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim() || undefined,
      firestoreDatabaseId: env.VITE_FIREBASE_DATABASE_ID?.trim() || undefined,
    };
  } catch {
    return null;
  }
}

export function loadCustomFirebaseConfigJson(): string {
  if (typeof localStorage === 'undefined') return '';
  try {
    return localStorage.getItem(CUSTOM_FIREBASE_CONFIG_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function saveCustomFirebaseConfigJson(rawJson: string): { ok: boolean; errorAr?: string } {
  if (typeof localStorage === 'undefined') return { ok: false, errorAr: 'التخزين المحلي غير متاح.' };
  const trimmed = rawJson.trim();
  if (!trimmed) {
    localStorage.removeItem(CUSTOM_FIREBASE_CONFIG_STORAGE_KEY);
    cachedApp = null;
    cachedAuth = null;
    cachedDb = null;
    connectionTested = false;
    return { ok: true };
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<FirebaseClientConfig>;
    if (!parsed.apiKey || !parsed.authDomain || !parsed.projectId || !parsed.appId) {
      return {
        ok: false,
        errorAr: 'يجب أن يحتوي JSON على: apiKey و authDomain و projectId و appId.',
      };
    }
    localStorage.setItem(CUSTOM_FIREBASE_CONFIG_STORAGE_KEY, JSON.stringify(parsed, null, 2));
    cachedApp = null;
    cachedAuth = null;
    cachedDb = null;
    connectionTested = false;
    return { ok: true };
  } catch {
    return { ok: false, errorAr: 'صيغة JSON غير صالحة لإعدادات Firebase.' };
  }
}

function readCustomLocalConfig(): FirebaseClientConfig | null {
  const raw = loadCustomFirebaseConfigJson();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FirebaseClientConfig>;
    if (!parsed.apiKey || !parsed.authDomain || !parsed.projectId || !parsed.appId) return null;
    return parsed as FirebaseClientConfig;
  } catch {
    return null;
  }
}

export function resolveFirebaseConfig(): {
  config: FirebaseClientConfig | null;
  source: 'env' | 'custom_local' | 'applet_provisioned' | 'none';
} {
  const envCfg = readEnvConfig();
  if (envCfg) return { config: envCfg, source: 'env' };

  const customCfg = readCustomLocalConfig();
  if (customCfg) return { config: customCfg, source: 'custom_local' };

  const appletCfg = defaultAppletFirebaseConfig as Partial<FirebaseClientConfig>;
  if (
    appletCfg &&
    appletCfg.apiKey &&
    appletCfg.authDomain &&
    appletCfg.projectId &&
    appletCfg.appId
  ) {
    return { config: appletCfg as FirebaseClientConfig, source: 'applet_provisioned' };
  }
  return { config: null, source: 'none' };
}

export function isFirebaseConfigured(): boolean {
  return resolveFirebaseConfig().config !== null;
}

function getFirebaseInstances(): { app: FirebaseApp; auth: Auth; db: Firestore } | null {
  if (typeof window === 'undefined') return null;
  if (cachedApp && cachedAuth && cachedDb) {
    return { app: cachedApp, auth: cachedAuth, db: cachedDb };
  }
  const { config } = resolveFirebaseConfig();
  if (!config) return null;
  try {
    const existing = getApps()[0];
    const app = existing ?? initializeApp(config);
    const auth = getAuth(app);
    let db: Firestore;
    try {
      db = initializeFirestore(
        app,
        {
          experimentalForceLongPolling: true,
          experimentalLongPollingOptions: { timeoutSeconds: 15 },
          ignoreUndefinedProperties: true,
        },
        config.firestoreDatabaseId || undefined,
      );
    } catch {
      db = config.firestoreDatabaseId
        ? getFirestore(app, config.firestoreDatabaseId)
        : getFirestore(app);
    }
    cachedApp = app;
    cachedAuth = auth;
    cachedDb = db;

    if (!connectionTested) {
      connectionTested = true;
      // Defer connectivity check so it does not compete with initial authenticated sync
      window.setTimeout(() => {
        void getDocFromServer(doc(db, 'test', 'connection')).catch((error) => {
          if (error instanceof Error && error.message.includes('the client is offline')) {
            console.error('Please check your Firebase configuration.');
          }
        });
      }, 4000);
    }
    return { app, auth, db };
  } catch {
    return null;
  }
}

function getUtf8ByteLength(text: string): number {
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

export function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number = FIRESTORE_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `Firestore timeout after ${Math.round(timeoutMs / 1000)}s during ${label}.`,
      ) as Error & { code?: string };
      err.code = 'deadline-exceeded';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

function isTransientFirestoreError(error: unknown): boolean {
  const { code, message } = extractFirestoreErrorDetails(error);
  if (code === 'unavailable' || code === 'deadline-exceeded') return true;
  const low = message.toLowerCase();
  return low.includes('deadline-exceeded') || low.includes('firestore timeout');
}

export async function retryTransientFirestoreOp<T>(
  op: () => Promise<T>,
  label: string,
  timeoutMs: number = FIRESTORE_TIMEOUT_MS,
  backoffMs: number = TRANSIENT_RETRY_BACKOFF_MS,
): Promise<T> {
  try {
    return await withTimeout(op(), label, timeoutMs);
  } catch (err) {
    if (!isTransientFirestoreError(err)) {
      throw err;
    }
    if (backoffMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
    return await withTimeout(op(), `${label}[retry]`, timeoutMs);
  }
}

export function formatArabicCloudSyncError(details: { code: string; message: string }): string {
  const code = (details.code || 'unknown').toLowerCase();
  const msgLow = (details.message || '').toLowerCase();
  const secs = Math.round(FIRESTORE_TIMEOUT_MS / 1000);

  if (code === 'permission-denied' || msgLow.includes('missing or insufficient permissions')) {
    return 'صلاحيات Firestore مرفوضة (permission-denied) — تحقق من تسجيل الدخول أو قواعد الأمان. بياناتك محفوظة محلياً.';
  }
  if (code === 'not-found' || msgLow.includes('database') && msgLow.includes('not found')) {
    return 'قاعدة بيانات Firestore غير موجودة أو معرّفها غير صحيح (not-found). بياناتك محفوظة محلياً.';
  }
  if (
    code === 'invalid-argument' &&
    (msgLow.includes('exceeds the maximum allowed size') || msgLow.includes('1,048,576') || msgLow.includes('1048576') || msgLow.includes('too large'))
  ) {
    return 'حجم بيانات المباراة تجاوز حد Firestore (1 MiB) — تم حفظها محلياً فقط.';
  }
  if (msgLow.includes('exceeds the maximum allowed size') || msgLow.includes('1048576')) {
    return 'حجم بيانات المباراة تجاوز حد Firestore (1 MiB) — تم حفظها محلياً فقط.';
  }
  if (code === 'unauthenticated') {
    return 'انتهت جلسة تسجيل الدخول (unauthenticated) — أعد تسجيل الدخول بحساب جوجل.';
  }
  if (code === 'resource-exhausted' || msgLow.includes('quota exceeded')) {
    return 'تم تجاوز الحصة اليومية لـ Firestore (resource-exhausted) — ستتجدد تلقائياً غداً.';
  }
  if (
    code === 'unavailable' ||
    msgLow.includes('client is offline') ||
    msgLow.includes('failed to fetch') ||
    msgLow.includes('networkerror') ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    return 'الجهاز غير متصل أو تعذر الوصول لخادم Firestore (unavailable) — بياناتك محفوظة محلياً.';
  }
  if (code === 'deadline-exceeded') {
    return `انتهت مهلة الاتصال بـ Firestore (deadline-exceeded — ${secs} ثانية بعد إعادة المحاولة) — تحقق من الشبكة أو حظر الطلبات في المتصفح.`;
  }
  return `تعذرت المزامنة السحابية (${details.code || 'unknown'}) — بياناتك محفوظة محلياً.`;
}

export function extractFirestoreErrorDetails(error: unknown): { code: string; message: string } {
  if (error && typeof error === 'object') {
    const obj = error as { code?: unknown; message?: unknown };
    const rawCode = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : '';
    const rawMessage = typeof obj.message === 'string' ? obj.message.trim() : '';
    if (rawMessage.startsWith('{') && rawMessage.endsWith('}')) {
      try {
        const parsed = JSON.parse(rawMessage) as Partial<FirestoreErrorInfo>;
        if (parsed && typeof parsed === 'object' && ('error' in parsed || 'operationType' in parsed)) {
          return {
            code: (typeof parsed.code === 'string' && parsed.code.trim()) || rawCode || 'unknown',
            message: (typeof parsed.error === 'string' && parsed.error.trim()) || rawMessage,
          };
        }
      } catch {
        // Fall through to raw fields
      }
    }
    return {
      code: rawCode || 'unknown',
      message: rawMessage || String(error),
    };
  }
  return {
    code: 'unknown',
    message: String(error ?? 'Unknown error'),
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const auth = cachedAuth;
  const details = extractFirestoreErrorDetails(error);
  const errInfo: FirestoreErrorInfo = {
    code: details.code,
    error: details.message,
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  const wrapped = new Error(JSON.stringify(errInfo)) as Error & { code?: string };
  wrapped.code = details.code;
  throw wrapped;
}

export function subscribeFirebaseAuth(
  onUser: (user: User | null, ready: boolean) => void,
): () => void {
  const instances = getFirebaseInstances();
  if (!instances) {
    onUser(null, true);
    return () => {};
  }
  // Handle redirect completion on mobile browsers (Chrome / Brave Android)
  void getRedirectResult(instances.auth).catch(() => {});
  return onAuthStateChanged(instances.auth, (user) => {
    onUser(user, true);
  });
}

export async function signInWithGoogleSmart(): Promise<{
  ok: boolean;
  user?: User | null;
  redirected?: boolean;
  errorAr?: string;
}> {
  const instances = getFirebaseInstances();
  if (!instances) {
    return {
      ok: false,
      errorAr: 'إعدادات Firebase غير متوفرة بعد. أضف إعدادات Firebase من قسم الحساب.',
    };
  }
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const cred = await signInWithPopup(instances.auth, provider);
    return { ok: true, user: cred.user };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment'
    ) {
      try {
        await signInWithRedirect(instances.auth, provider);
        return { ok: true, redirected: true };
      } catch (rErr) {
        return {
          ok: false,
          errorAr: `تعذر تسجيل الدخول عبر التحويل: ${rErr instanceof Error ? rErr.message : String(rErr)}`,
        };
      }
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      return { ok: false, errorAr: 'تم إلغاء نافذة تسجيل الدخول.' };
    }
    return {
      ok: false,
      errorAr: `فشل تسجيل الدخول بحساب جوجل: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function signOutFromGoogle(): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances) return;
  await firebaseSignOut(instances.auth);
}

/**
 * Ensures NO GitHub PAT/secret ever enters Firestore profile documents.
 */
export function buildSafeCloudProfile(
  uid: string,
  settings: Partial<HybridSettings>,
  extras?: {
    chessComUsername?: string;
    lichessUsername?: string;
    theme?: 'light' | 'dark';
    soundEnabled?: boolean;
  },
  updatedAt: number = Date.now(),
): CloudUserProfile {
  const profile: CloudUserProfile = {
    ownerUid: uid,
    updatedAt,
  };
  if (extras?.chessComUsername) profile.chessComUsername = extras.chessComUsername.slice(0, 80);
  if (extras?.lichessUsername) profile.lichessUsername = extras.lichessUsername.slice(0, 80);
  if (extras?.theme === 'light' || extras?.theme === 'dark') profile.theme = extras.theme;
  if (typeof extras?.soundEnabled === 'boolean') profile.soundEnabled = extras.soundEnabled;
  if (settings.githubOwner) profile.githubOwner = settings.githubOwner.trim().slice(0, 100);
  if (settings.githubRepo) profile.githubRepo = settings.githubRepo.trim().slice(0, 100);
  if (settings.githubBranch) profile.githubBranch = settings.githubBranch.trim().slice(0, 100);
  return profile;
}

/**
 * Excludes Benchmark Lab games strictly, ALWAYS strips `fullReport.moves` and heavy
 * duplicated engine trees (`reviewReport.positions`, `evalBefore`, `evalAfter`,
 * `rawEngineProof`) before saving to a single Firestore document so protobuf wire size
 * stays compact (<250 KB UTF-8 JSON, far below Firestore's 1 MiB limit) and writes
 * complete fast without hitting `deadline-exceeded`.
 */
export function sanitizeGameForCloud(
  game: GameAnalysisResult,
): { excluded: boolean; compacted: boolean; game: GameAnalysisResult | null; bytes?: number } {
  const id = String(game?.id || '');
  const meta = game as unknown as { mode?: string; kind?: string };
  const mode = String(meta?.mode || '');
  const kind = String(meta?.kind || '');
  if (
    !id ||
    id.startsWith('bench_') ||
    mode === 'benchmark_from_scratch' ||
    kind === 'benchmark_suite'
  ) {
    return { excluded: true, compacted: false, game: null };
  }

  const cleanObj = JSON.parse(JSON.stringify(game)) as GameAnalysisResult & {
    fullReport?: Record<string, unknown> | null;
    moves?: Array<Record<string, unknown>>;
    startEval?: Record<string, unknown> | null;
  };
  let compacted = false;

  // 1) Unconditionally exclude fullReport.moves (top-level or nested inside reviewReport)
  if (cleanObj.fullReport && typeof cleanObj.fullReport === 'object') {
    if ('moves' in cleanObj.fullReport) {
      delete cleanObj.fullReport.moves;
      compacted = true;
    }
    if (Object.keys(cleanObj.fullReport).length === 0) {
      delete cleanObj.fullReport;
    }
  }

  const report = cleanObj.reviewReport as unknown as {
    moves?: Array<Record<string, unknown>>;
    positions?: unknown[];
    fullReport?: Record<string, unknown> | null;
    audit?: Record<string, unknown> | null;
  } | null;

  if (report?.fullReport && typeof report.fullReport === 'object') {
    if ('moves' in report.fullReport) {
      delete report.fullReport.moves;
      compacted = true;
    }
    if (Object.keys(report.fullReport).length === 0) {
      delete report.fullReport;
    }
  }

  // 2) Unconditionally strip bulky duplicated position arrays & engine proof blobs
  //    (rawEngineProof, topPVs, fenBefore, fenAfter, evalBefore, evalAfter, playedMovePv, threatRefutationPv)
  const HEAVY_MOVE_KEYS = [
    'rawEngineProof',
    'topPVs',
    'fenBefore',
    'fenAfter',
    'evalBefore',
    'evalAfter',
    'playedMovePv',
    'threatRefutationPv',
  ] as const;

  if (report && Array.isArray(report.positions) && report.positions.length > 0) {
    report.positions = [];
    compacted = true;
  }
  if (report && Array.isArray(report.moves) && report.moves.length > 0) {
    report.moves = report.moves.map((mv) => {
      if (!mv || typeof mv !== 'object') return mv;
      const next = { ...mv };
      for (const k of HEAVY_MOVE_KEYS) {
        if (k in next) {
          delete next[k];
          compacted = true;
        }
      }
      return next;
    });
  }

  if (Array.isArray(cleanObj.moves) && cleanObj.moves.length > 0) {
    cleanObj.moves = cleanObj.moves.map((mv) => {
      if (!mv || typeof mv !== 'object') return mv;
      const next: Record<string, unknown> = { ...(mv as unknown as Record<string, unknown>) };
      for (const k of HEAVY_MOVE_KEYS) {
        if (k in next) {
          delete next[k];
          compacted = true;
        }
      }
      return next;
    }) as unknown as typeof cleanObj.moves;
  }

  if (cleanObj.startEval && typeof cleanObj.startEval === 'object' && 'lines' in cleanObj.startEval) {
    const startEvalLines = cleanObj.startEval.lines;
    if (Array.isArray(startEvalLines) && startEvalLines.length > 1) {
      cleanObj.startEval = { ...cleanObj.startEval, lines: startEvalLines.slice(0, 1) };
      compacted = true;
    }
  }

  let byteSize = getUtf8ByteLength(JSON.stringify(cleanObj));
  if (byteSize <= MAX_GAME_DOC_BYTES) {
    return { excluded: false, compacted, game: cleanObj, bytes: byteSize };
  }

  // 3) Progressive compaction if still > 120 KB UTF-8 (keeps core move & summary data; full copy stays in IndexedDB)
  compacted = true;
  if (cleanObj.fullReport) {
    delete cleanObj.fullReport;
  }
  if (report && Array.isArray(report.moves)) {
    report.moves = report.moves.map((mv) => {
      const next = { ...mv };
      delete next.pv1San;
      delete next.pv2San;
      delete next.pv3San;
      delete next.playedMovePvSan;
      delete next.threatRefutationPvSan;
      delete next.explanationLines;
      delete next.explanationAr;
      delete next.coachCard;
      delete next.classificationReasonAr;
      delete next.materialTrace;
      delete next.tablebase;
      delete next.tablebaseVerdictAr;
      return next;
    });
  }
  if (Array.isArray(cleanObj.moves)) {
    cleanObj.moves = cleanObj.moves.map((mv) => {
      const next: Record<string, unknown> = { ...(mv as unknown as Record<string, unknown>) };
      delete next.bestPvUci;
      delete next.bestPvSan;
      delete next.afterPvUci;
      delete next.afterPvSan;
      delete next.coachCard;
      delete next.explanationLines;
      delete next.tacticTags22;
      return next;
    }) as typeof cleanObj.moves;
  }

  byteSize = getUtf8ByteLength(JSON.stringify(cleanObj));
  if (byteSize > MAX_GAME_DOC_BYTES && report) {
    report.moves = [];
    if (report.fullReport) delete report.fullReport;
    byteSize = getUtf8ByteLength(JSON.stringify(cleanObj));
  }

  if (byteSize > MAX_GAME_DOC_BYTES && Array.isArray(cleanObj.moves)) {
    cleanObj.moves = cleanObj.moves.map((mv) => {
      const mvRec = mv as unknown as Record<string, unknown>;
      return {
        ply: mv.ply,
        moveNumber: mv.moveNumber,
        color: mv.color,
        san: mv.san,
        uci: mv.uci,
        from: mv.from,
        to: mv.to,
        classification: mv.classification,
        classificationRuleCode: mv.classificationRuleCode,
        winBefore: mv.winBefore,
        winAfter: mv.winAfter,
        winLoss: mv.winLoss,
        cpLoss: mv.cpLoss,
        moveAccuracy: mv.moveAccuracy,
        bestMoveSan: mv.bestMoveSan,
        mateEvent: mvRec.mateEvent,
        forced: mvRec.forced,
      };
    }) as unknown as typeof cleanObj.moves;
    byteSize = getUtf8ByteLength(JSON.stringify(cleanObj));
  }

  return { excluded: false, compacted, game: cleanObj, bytes: byteSize };
}

interface CloudSyncManifestEntry {
  profileHash: string;
  gameHashes: Record<string, string>;
  puzzleHashes: Record<string, string>;
  jobHashes: Record<string, string>;
  lastSyncAt: number;
}

function fastStringHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function readSyncManifest(uid: string): CloudSyncManifestEntry {
  const empty: CloudSyncManifestEntry = {
    profileHash: '',
    gameHashes: {},
    puzzleHashes: {},
    jobHashes: {},
    lastSyncAt: 0,
  };
  if (typeof localStorage === 'undefined' || !uid) return empty;
  try {
    const raw = localStorage.getItem(CLOUD_SYNC_MANIFEST_STORAGE_KEY);
    if (!raw) return empty;
    const all = JSON.parse(raw) as Record<string, Partial<CloudSyncManifestEntry>>;
    const entry = all?.[uid];
    if (!entry || typeof entry !== 'object') return empty;
    return {
      profileHash: typeof entry.profileHash === 'string' ? entry.profileHash : '',
      gameHashes: entry.gameHashes && typeof entry.gameHashes === 'object' ? { ...entry.gameHashes } : {},
      puzzleHashes: entry.puzzleHashes && typeof entry.puzzleHashes === 'object' ? { ...entry.puzzleHashes } : {},
      jobHashes: entry.jobHashes && typeof entry.jobHashes === 'object' ? { ...entry.jobHashes } : {},
      lastSyncAt: typeof entry.lastSyncAt === 'number' ? entry.lastSyncAt : 0,
    };
  } catch {
    return empty;
  }
}

function writeSyncManifest(uid: string, entry: CloudSyncManifestEntry): void {
  if (typeof localStorage === 'undefined' || !uid) return;
  try {
    const raw = localStorage.getItem(CLOUD_SYNC_MANIFEST_STORAGE_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, CloudSyncManifestEntry>) : {};
    all[uid] = entry;
    localStorage.setItem(CLOUD_SYNC_MANIFEST_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

function computeProfileHash(p: CloudUserProfile): string {
  return fastStringHash(
    JSON.stringify({
      c: p.chessComUsername || '',
      l: p.lichessUsername || '',
      t: p.theme || '',
      s: p.soundEnabled ?? null,
      o: p.githubOwner || '',
      r: p.githubRepo || '',
      b: p.githubBranch || '',
    }),
  );
}

function computeGameSyncHash(g: GameAnalysisResult): string {
  const ts = (g as unknown as { updatedAt?: number }).updatedAt || g.createdAt || 0;
  const movesLen = g.moves?.length ?? g.reviewReport?.moves?.length ?? 0;
  const wAcc = g.reviewReport?.white?.calibratedAccuracy ?? g.reviewReport?.white?.accuracy ?? '';
  const bAcc = g.reviewReport?.black?.calibratedAccuracy ?? g.reviewReport?.black?.accuracy ?? '';
  return `${ts}:${fastStringHash(`${g.id}|${movesLen}|${wAcc}|${bAcc}|${g.pgn || ''}`)}`;
}

function computePuzzleSyncHash(p: PuzzleCard): string {
  const ts = p.lastReviewedAt || p.createdAt || 0;
  return `${ts}:${p.reviewCount ?? 0}:${p.lapses ?? 0}:${p.dueAt ?? 0}`;
}

function computeJobSyncHash(j: ActiveGitHubJob): string {
  return `${j.updatedAt || 0}:${j.status}:${j.completedJobsCount ?? 0}`;
}

export function sanitizePuzzleForCloud(card: PuzzleCard): PuzzleCard | null {
  if (!card?.id || card.id.startsWith('bench_') || card.gameId?.startsWith('bench_')) {
    return null;
  }
  return JSON.parse(JSON.stringify(card)) as PuzzleCard;
}

/**
 * Pure merge helper used by both Cloud Sync and Self-Test:
 * Deduplicates by unique key and chooses the record with the newest updatedAt (fallback createdAt/lastReviewedAt).
 */
export function mergeRecordsByIdAndTimestamp<
  T extends { id: string; updatedAt?: number; createdAt?: number; lastReviewedAt?: number | null },
>(localItems: T[], remoteItems: T[]): T[] {
  const map = new Map<string, T>();
  const getTs = (item: T): number =>
    Number(item.updatedAt ?? item.lastReviewedAt ?? item.createdAt ?? 0) || 0;

  for (const item of [...localItems, ...remoteItems]) {
    if (!item || !item.id) continue;
    const prev = map.get(item.id);
    if (!prev || getTs(item) >= getTs(prev)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values()).sort((a, b) => getTs(b) - getTs(a));
}

function toSafeFirestoreId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'item';
}

export function decodeFirestoreValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) {
    const n = Number(v.integerValue);
    return Number.isFinite(n) ? n : v.integerValue;
  }
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return String(v.timestampValue);
  if ('stringValue' in v) return String(v.stringValue);
  if ('bytesValue' in v) return String(v.bytesValue);
  if ('referenceValue' in v) return String(v.referenceValue);
  if ('arrayValue' in v) {
    const arr = (v.arrayValue as { values?: unknown[] } | undefined)?.values;
    return Array.isArray(arr) ? arr.map((item) => decodeFirestoreValue(item)) : [];
  }
  if ('mapValue' in v) {
    const fields = (v.mapValue as { fields?: Record<string, unknown> } | undefined)?.fields;
    return decodeFirestoreDocumentFields(fields);
  }
  return null;
}

function decodeFirestoreDocumentFields(fields?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [k, rawVal] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(rawVal);
  }
  return out;
}

export function encodeFirestoreValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { nullValue: null };
    if (Object.is(value, -0)) return { integerValue: '0' };
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item) => encodeFirestoreValue(item === undefined ? null : item)),
      },
    };
  }
  if (typeof value === 'object') {
    return {
      mapValue: {
        fields: encodeFirestoreDocumentFields(value as Record<string, unknown>),
      },
    };
  }
  return { stringValue: String(value) };
}

function encodeFirestoreDocumentFields(data: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(data)) {
    if (val === undefined) continue;
    fields[k] = encodeFirestoreValue(val);
  }
  return fields;
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

async function fetchFirestoreRestJson(
  documentPath: string,
  queryParams?: Record<string, string>,
  timeoutMs: number = FIRESTORE_REST_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  const resolved = resolveFirebaseConfig().config;
  const auth = cachedAuth;
  const currentUser = auth?.currentUser;
  if (!resolved || !currentUser) {
    throw makeCodedError('unauthenticated', 'No authenticated user for Firestore REST fallback.');
  }
  const dbId = resolved.firestoreDatabaseId || '(default)';
  const encodedPath = documentPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const qs = queryParams ? new URLSearchParams(queryParams).toString() : '';
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(resolved.projectId)}/databases/${encodeURIComponent(dbId)}/documents/${encodedPath}${qs ? `?${qs}` : ''}`;

  const idToken = await withTimeout(currentUser.getIdToken(), 'getIdToken(rest_fallback)', timeoutMs);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
        Accept: 'application/json',
      },
      signal: ctrl.signal,
    });
    if (resp.status === 404) return null;
    if (resp.status === 401) {
      throw makeCodedError('unauthenticated', 'Firestore REST returned 401 Unauthorized.');
    }
    if (resp.status === 403) {
      throw makeCodedError('permission-denied', 'Missing or insufficient permissions.');
    }
    if (resp.status === 429) {
      throw makeCodedError('resource-exhausted', 'Firestore REST quota exceeded (429).');
    }
    if (!resp.ok) {
      const code = resp.status >= 500 ? 'unavailable' : 'unknown';
      throw makeCodedError(code, `Firestore REST HTTP ${resp.status} for ${documentPath}`);
    }
    return (await resp.json()) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw makeCodedError('deadline-exceeded', `Firestore REST timeout after ${Math.round(timeoutMs / 1000)}s during GET ${documentPath}.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUserProfileViaRest(uid: string): Promise<CloudUserProfile | null> {
  const docJson = await fetchFirestoreRestJson(`users/${uid}/profile/main`);
  if (!docJson || typeof docJson.fields !== 'object') return null;
  return decodeFirestoreDocumentFields(docJson.fields as Record<string, unknown>) as unknown as CloudUserProfile;
}

async function runFirestoreRestQuery(
  parentDocumentPath: string,
  collectionId: string,
  ownerUid: string,
  pageSize: number,
  timeoutMs: number = FIRESTORE_REST_TIMEOUT_MS,
  selectFields?: string[],
): Promise<Array<Record<string, unknown>>> {
  const resolved = resolveFirebaseConfig().config;
  const auth = cachedAuth;
  const currentUser = auth?.currentUser;
  if (!resolved || !currentUser) {
    throw makeCodedError('unauthenticated', 'No authenticated user for Firestore REST fallback.');
  }
  const dbId = resolved.firestoreDatabaseId || '(default)';
  const encodedParent = parentDocumentPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(resolved.projectId)}/databases/${encodeURIComponent(dbId)}/documents/${encodedParent}:runQuery`;

  const idToken = await withTimeout(currentUser.getIdToken(), 'getIdToken(rest_query)', timeoutMs);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'ownerUid' },
          op: 'EQUAL',
          value: { stringValue: ownerUid },
        },
      },
      limit: pageSize,
    };
    if (selectFields && selectFields.length > 0) {
      structuredQuery.select = {
        fields: selectFields.map((fieldPath) => ({ fieldPath })),
      };
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ structuredQuery }),
      signal: ctrl.signal,
    });
    if (resp.status === 404) return [];
    if (resp.status === 401) {
      throw makeCodedError('unauthenticated', 'Firestore REST query returned 401 Unauthorized.');
    }
    if (resp.status === 403) {
      throw makeCodedError('permission-denied', 'Missing or insufficient permissions.');
    }
    if (resp.status === 429) {
      throw makeCodedError('resource-exhausted', 'Firestore REST quota exceeded (429).');
    }
    if (!resp.ok) {
      const code = resp.status >= 500 ? 'unavailable' : 'unknown';
      throw makeCodedError(code, `Firestore REST query HTTP ${resp.status} for ${parentDocumentPath}/${collectionId}`);
    }
    const json = (await resp.json()) as unknown;
    return Array.isArray(json) ? (json as Array<Record<string, unknown>>) : [];
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw makeCodedError('deadline-exceeded', `Firestore REST timeout after ${Math.round(timeoutMs / 1000)}s during RUN_QUERY ${parentDocumentPath}/${collectionId}.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUserGamesViaRestMetadataFirst(
  uid: string,
  maxDocs: number = 25,
  localGameTimestamps?: Map<string, number>,
): Promise<{ games: GameAnalysisResult[]; remoteGameMeta: Record<string, number> }> {
  // Phase 1: Tiny metadata-only query (excludes bulky `payload` so response is only a few KB)
  const metaRows = await runFirestoreRestQuery(
    `users/${uid}`,
    'games',
    uid,
    maxDocs,
    FIRESTORE_REST_TIMEOUT_MS,
    ['id', 'updatedAt', 'createdAt'],
  );

  const remoteGameMeta: Record<string, number> = {};
  const idsToFetch: string[] = [];

  for (const row of metaRows) {
    const docObj = row?.document as { name?: string; fields?: Record<string, unknown> } | undefined;
    if (!docObj) continue;
    const decoded = docObj.fields ? decodeFirestoreDocumentFields(docObj.fields) : {};
    const nameTail = typeof docObj.name === 'string' ? docObj.name.split('/').pop() || '' : '';
    const docId = String(decoded.id || nameTail).trim();
    if (!docId) continue;

    const remoteTs = Number(decoded.updatedAt ?? decoded.createdAt ?? 0) || 0;
    remoteGameMeta[docId] = remoteTs;

    const localTs = localGameTimestamps?.get(docId);
    if (localTs !== undefined && localTs >= remoteTs && remoteTs > 0) {
      // Already up to date locally in IndexedDB — skip downloading full game payload
      continue;
    }
    idsToFetch.push(docId);
  }

  // Phase 2: Fetch only missing or newer game documents individually in small batches of 2
  const games: GameAnalysisResult[] = [];
  for (let i = 0; i < idsToFetch.length; i += 2) {
    const batch = idsToFetch.slice(i, i + 2);
    const fetched = await Promise.all(
      batch.map(async (docId): Promise<GameAnalysisResult | null> => {
        const path = `users/${uid}/games/${docId}`;
        try {
          const docJson = await fetchFirestoreRestJson(path, undefined, FIRESTORE_REST_TIMEOUT_MS);
          if (!docJson || typeof docJson.fields !== 'object') return null;
          const decoded = decodeFirestoreDocumentFields(docJson.fields as Record<string, unknown>);
          const payload = decoded.payload as GameAnalysisResult | undefined;
          return payload && payload.id ? payload : null;
        } catch (err) {
          const { code } = extractFirestoreErrorDetails(err);
          if (code === 'permission-denied' || code === 'unauthenticated') {
            throw err;
          }
          // Retry a single stalled game doc once; if still timing out, skip only that doc instead of failing entire sync
          if (isTransientFirestoreError(err)) {
            try {
              await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_BACKOFF_MS));
              const retryJson = await fetchFirestoreRestJson(path, undefined, FIRESTORE_REST_TIMEOUT_MS);
              if (!retryJson || typeof retryJson.fields !== 'object') return null;
              const decoded = decodeFirestoreDocumentFields(retryJson.fields as Record<string, unknown>);
              const payload = decoded.payload as GameAnalysisResult | undefined;
              return payload && payload.id ? payload : null;
            } catch (retryErr) {
              console.warn(`Skipping slow cloud game doc ${docId}:`, retryErr instanceof Error ? retryErr.message : String(retryErr));
              return null;
            }
          }
          console.warn(`Skipping unreadable cloud game doc ${docId}:`, err instanceof Error ? err.message : String(err));
          return null;
        }
      }),
    );
    for (const g of fetched) {
      if (g) games.push(g);
    }
  }

  return { games, remoteGameMeta };
}

async function fetchUserCollectionViaRest<T>(
  uid: string,
  collectionName: string,
  pageSize: number,
  extract: (data: Record<string, unknown>) => T | null,
): Promise<T[]> {
  const rows = await runFirestoreRestQuery(`users/${uid}`, collectionName, uid, pageSize);
  const list: T[] = [];
  for (const row of rows) {
    const docObj = row?.document as { fields?: Record<string, unknown> } | undefined;
    if (!docObj?.fields) continue;
    const item = extract(decodeFirestoreDocumentFields(docObj.fields));
    if (item) list.push(item);
  }
  return list;
}

async function parseFirestoreRestError(resp: Response, fallbackMessage: string): Promise<{ code: string; message: string }> {
  let detail = '';
  try {
    const json = (await resp.json()) as { error?: { message?: string } };
    if (typeof json?.error?.message === 'string' && json.error.message.trim()) {
      detail = json.error.message.trim();
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  const message = detail || fallbackMessage;
  if (resp.status === 400) return { code: 'invalid-argument', message };
  if (resp.status === 401) return { code: 'unauthenticated', message: detail || 'Firestore REST returned 401 Unauthorized.' };
  if (resp.status === 403) return { code: 'permission-denied', message: detail || 'Missing or insufficient permissions.' };
  if (resp.status === 404) return { code: 'not-found', message };
  if (resp.status === 429) return { code: 'resource-exhausted', message: detail || 'Firestore REST quota exceeded (429).' };
  return { code: resp.status >= 500 ? 'unavailable' : 'unknown', message };
}

async function writeFirestoreRestDoc(
  documentPath: string,
  data: Record<string, unknown>,
  timeoutMs: number = FIRESTORE_REST_TIMEOUT_MS,
): Promise<void> {
  const resolved = resolveFirebaseConfig().config;
  const auth = cachedAuth;
  const currentUser = auth?.currentUser;
  if (!resolved || !currentUser) {
    throw makeCodedError('unauthenticated', 'No authenticated user for Firestore REST write.');
  }
  const dbId = resolved.firestoreDatabaseId || '(default)';
  const encodedPath = documentPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(resolved.projectId)}/databases/${encodeURIComponent(dbId)}/documents/${encodedPath}`;
  const idToken = await withTimeout(currentUser.getIdToken(), 'getIdToken(rest_write)', timeoutMs);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ fields: encodeFirestoreDocumentFields(data) }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const parsed = await parseFirestoreRestError(resp, `Firestore REST PATCH HTTP ${resp.status} for ${documentPath}`);
      throw makeCodedError(parsed.code, parsed.message);
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw makeCodedError(
        'deadline-exceeded',
        `Firestore REST timeout after ${Math.round(timeoutMs / 1000)}s during PATCH ${documentPath}.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function deleteFirestoreRestDoc(
  documentPath: string,
  timeoutMs: number = FIRESTORE_REST_TIMEOUT_MS,
): Promise<void> {
  const resolved = resolveFirebaseConfig().config;
  const auth = cachedAuth;
  const currentUser = auth?.currentUser;
  if (!resolved || !currentUser) {
    throw makeCodedError('unauthenticated', 'No authenticated user for Firestore REST delete.');
  }
  const dbId = resolved.firestoreDatabaseId || '(default)';
  const encodedPath = documentPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(resolved.projectId)}/databases/${encodeURIComponent(dbId)}/documents/${encodedPath}`;
  const idToken = await withTimeout(currentUser.getIdToken(), 'getIdToken(rest_delete)', timeoutMs);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
        Accept: 'application/json',
      },
      signal: ctrl.signal,
    });
    if (resp.status === 404) return;
    if (!resp.ok) {
      const parsed = await parseFirestoreRestError(resp, `Firestore REST DELETE HTTP ${resp.status} for ${documentPath}`);
      throw makeCodedError(parsed.code, parsed.message);
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw makeCodedError(
        'deadline-exceeded',
        `Firestore REST timeout after ${Math.round(timeoutMs / 1000)}s during DELETE ${documentPath}.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function writeWithRestFallback(params: {
  sdkOp: () => Promise<void>;
  restOp: () => Promise<void>;
  sdkLabel: string;
  operationType: OperationType;
  path: string;
  payloadBytes?: number;
}): Promise<void> {
  const preferRest =
    Date.now() < restFallbackPreferredUntil ||
    (params.payloadBytes ?? 0) >= LARGE_WRITE_REST_THRESHOLD_BYTES;
  if (preferRest) {
    try {
      await params.restOp();
      return;
    } catch (restErr) {
      handleFirestoreError(restErr, params.operationType, params.path);
    }
  }
  try {
    await withTimeout(params.sdkOp(), params.sdkLabel, FIRESTORE_SDK_WRITE_TIMEOUT_MS);
  } catch (sdkErr) {
    if (!isTransientFirestoreError(sdkErr)) {
      handleFirestoreError(sdkErr, params.operationType, params.path);
    }
    restFallbackPreferredUntil = Date.now() + REST_PREFERRED_TTL_MS;
    try {
      await params.restOp();
    } catch (restErr) {
      handleFirestoreError(restErr, params.operationType, params.path);
    }
  }
}

async function readWithRestFallback<T>(params: {
  sdkOp: () => Promise<T>;
  restOp: () => Promise<T>;
  sdkLabel: string;
  operationType: OperationType;
  path: string;
}): Promise<T> {
  const preferRest = Date.now() < restFallbackPreferredUntil;
  if (preferRest) {
    try {
      return await params.restOp();
    } catch (restErr) {
      handleFirestoreError(restErr, params.operationType, params.path);
    }
  }
  try {
    return await withTimeout(params.sdkOp(), params.sdkLabel, FIRESTORE_SDK_READ_TIMEOUT_MS);
  } catch (sdkErr) {
    if (!isTransientFirestoreError(sdkErr)) {
      handleFirestoreError(sdkErr, params.operationType, params.path);
    }
    restFallbackPreferredUntil = Date.now() + REST_PREFERRED_TTL_MS;
    try {
      return await params.restOp();
    } catch (restErr) {
      handleFirestoreError(restErr, params.operationType, params.path);
    }
  }
}

export async function pullUserCloudSnapshot(
  uid: string,
  localGameTimestamps?: Map<string, number>,
): Promise<SyncedUserSnapshot> {
  const instances = getFirebaseInstances();
  if (!instances || !uid) {
    return { profile: null, games: [], puzzles: [], activeJobs: [], remoteGameMeta: {} };
  }
  const { db } = instances;

  const profilePath = `users/${uid}/profile/main`;
  const gamesPath = `users/${uid}/games`;
  const puzzlesPath = `users/${uid}/puzzles`;
  const jobsPath = `users/${uid}/activeJobs`;

  const loadProfile = (): Promise<CloudUserProfile | null> =>
    readWithRestFallback({
      sdkLabel: `getDoc(${profilePath})`,
      operationType: OperationType.GET,
      path: profilePath,
      sdkOp: async () => {
        const snap = await getDoc(doc(db, 'users', uid, 'profile', 'main'));
        return snap.exists() ? (snap.data() as CloudUserProfile) : null;
      },
      restOp: () => fetchUserProfileViaRest(uid),
    });

  const loadGames = (): Promise<{ games: GameAnalysisResult[]; remoteGameMeta: Record<string, number> }> =>
    readWithRestFallback({
      sdkLabel: `getDocs(${gamesPath})`,
      operationType: OperationType.LIST,
      path: gamesPath,
      sdkOp: async () => {
        const q = query(collection(db, 'users', uid, 'games'), where('ownerUid', '==', uid), limit(25));
        const snap = await getDocs(q);
        const games: GameAnalysisResult[] = [];
        const remoteGameMeta: Record<string, number> = {};
        snap.forEach((d) => {
          const data = d.data() as {
            id?: string;
            updatedAt?: number;
            createdAt?: number;
            payload?: GameAnalysisResult;
          };
          const gid = String(data?.payload?.id || data?.id || d.id);
          const ts = Number(data?.updatedAt ?? data?.createdAt ?? data?.payload?.createdAt ?? 0) || 0;
          if (gid) remoteGameMeta[gid] = ts;
          if (data?.payload && data.payload.id) {
            games.push(data.payload);
          }
        });
        return { games, remoteGameMeta };
      },
      restOp: () => fetchUserGamesViaRestMetadataFirst(uid, 25, localGameTimestamps),
    });

  const loadPuzzles = (): Promise<PuzzleCard[]> =>
    readWithRestFallback({
      sdkLabel: `getDocs(${puzzlesPath})`,
      operationType: OperationType.LIST,
      path: puzzlesPath,
      sdkOp: async () => {
        const q = query(collection(db, 'users', uid, 'puzzles'), where('ownerUid', '==', uid), limit(100));
        const snap = await getDocs(q);
        const list: PuzzleCard[] = [];
        snap.forEach((d) => {
          const data = d.data() as { payload?: PuzzleCard };
          if (data?.payload && data.payload.id) {
            list.push(data.payload);
          }
        });
        return list;
      },
      restOp: () =>
        fetchUserCollectionViaRest(uid, 'puzzles', 100, (data) => {
          const payload = data.payload as PuzzleCard | undefined;
          return payload && payload.id ? payload : null;
        }),
    });

  const loadJobs = (): Promise<ActiveGitHubJob[]> =>
    readWithRestFallback({
      sdkLabel: `getDocs(${jobsPath})`,
      operationType: OperationType.LIST,
      path: jobsPath,
      sdkOp: async () => {
        const q = query(collection(db, 'users', uid, 'activeJobs'), where('ownerUid', '==', uid), limit(15));
        const snap = await getDocs(q);
        const list: ActiveGitHubJob[] = [];
        snap.forEach((d) => {
          const data = d.data() as { payload?: ActiveGitHubJob };
          if (data?.payload && data.payload.jobId) {
            list.push(data.payload);
          }
        });
        return list;
      },
      restOp: () =>
        fetchUserCollectionViaRest(uid, 'activeJobs', 15, (data) => {
          const payload = data.payload as ActiveGitHubJob | undefined;
          return payload && payload.jobId ? payload : null;
        }),
    });

  const [profile, gamesBundle, puzzles, activeJobs] = await Promise.all([
    loadProfile(),
    loadGames(),
    loadPuzzles(),
    loadJobs(),
  ]);

  return {
    profile,
    games: gamesBundle.games,
    puzzles,
    activeJobs,
    remoteGameMeta: gamesBundle.remoteGameMeta,
  };
}

export async function pushProfileToCloud(profile: CloudUserProfile): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances || !instances.auth.currentUser) return;
  const uid = instances.auth.currentUser.uid;
  const safeProfile = buildSafeCloudProfile(
    uid,
    {
      githubOwner: profile.githubOwner,
      githubRepo: profile.githubRepo,
      githubBranch: profile.githubBranch,
    },
    {
      chessComUsername: profile.chessComUsername,
      lichessUsername: profile.lichessUsername,
      theme: profile.theme,
      soundEnabled: profile.soundEnabled,
    },
    profile.updatedAt || Date.now(),
  );
  const path = `users/${uid}/profile/main`;
  await writeWithRestFallback({
    sdkOp: () => setDoc(doc(instances.db, 'users', uid, 'profile', 'main'), safeProfile),
    restOp: () => writeFirestoreRestDoc(path, safeProfile as unknown as Record<string, unknown>),
    sdkLabel: `setDoc(${path})`,
    operationType: OperationType.WRITE,
    path,
  });
}

export async function pushGameToCloud(game: GameAnalysisResult): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances || !instances.auth.currentUser) return;
  const uid = instances.auth.currentUser.uid;
  const sanitized = sanitizeGameForCloud(game);
  if (sanitized.excluded || !sanitized.game) return;
  const safeId = toSafeFirestoreId(sanitized.game.id);
  const path = `users/${uid}/games/${safeId}`;
  const docData: Record<string, unknown> = {
    id: safeId,
    ownerUid: uid,
    createdAt: sanitized.game.createdAt || Date.now(),
    updatedAt:
      (sanitized.game as unknown as { updatedAt?: number }).updatedAt ||
      sanitized.game.createdAt ||
      Date.now(),
    compacted: sanitized.compacted,
    payload: sanitized.game,
  };
  await writeWithRestFallback({
    sdkOp: () => setDoc(doc(instances.db, 'users', uid, 'games', safeId), docData),
    restOp: () => writeFirestoreRestDoc(path, docData),
    sdkLabel: `setDoc(${path}, ${Math.round((sanitized.bytes || 0) / 1024)}KB)`,
    operationType: OperationType.WRITE,
    path,
    payloadBytes: sanitized.bytes ?? 0,
  });
}

export async function deleteGameFromCloud(gameId: string): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances || !instances.auth.currentUser) return;
  if (!gameId || gameId.startsWith('bench_')) return;
  const uid = instances.auth.currentUser.uid;
  const safeId = toSafeFirestoreId(gameId);
  const path = `users/${uid}/games/${safeId}`;
  await writeWithRestFallback({
    sdkOp: () => deleteDoc(doc(instances.db, 'users', uid, 'games', safeId)),
    restOp: () => deleteFirestoreRestDoc(path),
    sdkLabel: `deleteDoc(${path})`,
    operationType: OperationType.DELETE,
    path,
  });
}

export async function pushPuzzleToCloud(card: PuzzleCard): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances || !instances.auth.currentUser) return;
  const uid = instances.auth.currentUser.uid;
  const clean = sanitizePuzzleForCloud(card);
  if (!clean) return;
  const safeId = toSafeFirestoreId(clean.id);
  const path = `users/${uid}/puzzles/${safeId}`;
  const docData: Record<string, unknown> = {
    id: safeId,
    ownerUid: uid,
    gameId: clean.gameId.slice(0, 128),
    updatedAt: clean.lastReviewedAt || clean.createdAt || Date.now(),
    payload: clean,
  };
  await writeWithRestFallback({
    sdkOp: () => setDoc(doc(instances.db, 'users', uid, 'puzzles', safeId), docData),
    restOp: () => writeFirestoreRestDoc(path, docData),
    sdkLabel: `setDoc(${path})`,
    operationType: OperationType.WRITE,
    path,
  });
}

export async function pushActiveJobToCloud(job: ActiveGitHubJob): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances || !instances.auth.currentUser) return;
  const uid = instances.auth.currentUser.uid;
  const safeId = toSafeFirestoreId(job.jobId);
  const path = `users/${uid}/activeJobs/${safeId}`;
  const docData: Record<string, unknown> = {
    jobId: safeId,
    ownerUid: uid,
    kind: job.kind,
    workflowFile: (job.workflowFile || '').slice(0, 128),
    status: job.status,
    startedAt: job.startedAt || Date.now(),
    updatedAt: job.updatedAt || Date.now(),
    payload: JSON.parse(JSON.stringify(job)),
  };
  await writeWithRestFallback({
    sdkOp: () => setDoc(doc(instances.db, 'users', uid, 'activeJobs', safeId), docData),
    restOp: () => writeFirestoreRestDoc(path, docData),
    sdkLabel: `setDoc(${path})`,
    operationType: OperationType.WRITE,
    path,
  });
}

export async function deleteActiveJobFromCloud(jobId: string): Promise<void> {
  const instances = getFirebaseInstances();
  if (!instances || !instances.auth.currentUser) return;
  const uid = instances.auth.currentUser.uid;
  const safeId = toSafeFirestoreId(jobId);
  const path = `users/${uid}/activeJobs/${safeId}`;
  await writeWithRestFallback({
    sdkOp: () => deleteDoc(doc(instances.db, 'users', uid, 'activeJobs', safeId)),
    restOp: () => deleteFirestoreRestDoc(path),
    sdkLabel: `deleteDoc(${path})`,
    operationType: OperationType.DELETE,
    path,
  });
}

export async function smartMergeAndSyncAll(params: {
  uid: string;
  localProfile: CloudUserProfile;
  localGames: GameAnalysisResult[];
  localPuzzles: PuzzleCard[];
  localJobs: ActiveGitHubJob[];
}): Promise<{
  mergedProfile: CloudUserProfile;
  mergedGames: GameAnalysisResult[];
  mergedPuzzles: PuzzleCard[];
  mergedJobs: ActiveGitHubJob[];
}> {
  const { uid, localProfile, localGames, localPuzzles, localJobs } = params;
  const manifest = readSyncManifest(uid);
  const validLocalGames = localGames.filter((g) => !sanitizeGameForCloud(g).excluded);
  const localGameTimestamps = new Map<string, number>();
  for (const g of validLocalGames) {
    const safeId = toSafeFirestoreId(g.id);
    const ts = (g as unknown as { updatedAt?: number }).updatedAt || g.createdAt || 0;
    localGameTimestamps.set(safeId, ts);
    localGameTimestamps.set(g.id, ts);
  }
  const remote = await pullUserCloudSnapshot(uid, localGameTimestamps);

  const mergedProfile =
    remote.profile && remote.profile.updatedAt > localProfile.updatedAt
      ? remote.profile
      : localProfile;
  const mergedProfileHash = computeProfileHash(mergedProfile);
  const remoteProfileHash = remote.profile ? computeProfileHash(remote.profile) : '';
  if (mergedProfileHash !== remoteProfileHash || !remote.profile) {
    await pushProfileToCloud(mergedProfile);
  }
  manifest.profileHash = mergedProfileHash;

  const localGameMap = new Map(validLocalGames.map((g) => [g.id, g]));
  const mergedGamesRaw = mergeRecordsByIdAndTimestamp(validLocalGames, remote.games);
  // Keep richer local IndexedDB game intact when timestamps tie (never overwrite full local data with compacted cloud copy)
  const mergedGames = mergedGamesRaw.map((mg) => {
    const local = localGameMap.get(mg.id);
    if (!local) return mg;
    const localTs = (local as unknown as { updatedAt?: number }).updatedAt || local.createdAt || 0;
    const mgTs = (mg as unknown as { updatedAt?: number }).updatedAt || mg.createdAt || 0;
    const localPositions = local.reviewReport?.positions?.length ?? 0;
    const mgPositions = mg.reviewReport?.positions?.length ?? 0;
    if (localTs >= mgTs || (localPositions > 0 && mgPositions === 0 && localTs === mgTs)) {
      return local;
    }
    return mg;
  });

  // Incremental delta sync: push only new or changed games (hash & timestamp comparison) in small batches of 2
  const remoteGameTsMap = new Map<string, number>();
  for (const [k, v] of Object.entries(remote.remoteGameMeta || {})) {
    remoteGameTsMap.set(k, v);
  }
  for (const rg of remote.games) {
    const ts = (rg as unknown as { updatedAt?: number }).updatedAt || rg.createdAt || 0;
    remoteGameTsMap.set(rg.id, Math.max(remoteGameTsMap.get(rg.id) ?? 0, ts));
    remoteGameTsMap.set(toSafeFirestoreId(rg.id), Math.max(remoteGameTsMap.get(toSafeFirestoreId(rg.id)) ?? 0, ts));
  }
  const gamesToPush = mergedGames
    .slice(0, 25)
    .filter((g) => {
      const h = computeGameSyncHash(g);
      const safeId = toSafeFirestoreId(g.id);
      const hasRemote = remoteGameTsMap.has(g.id) || remoteGameTsMap.has(safeId);
      if (!hasRemote) return true;
      const gTs = (g as unknown as { updatedAt?: number }).updatedAt || g.createdAt || 0;
      const rTs = Math.max(remoteGameTsMap.get(g.id) ?? 0, remoteGameTsMap.get(safeId) ?? 0);
      if (gTs > rTs) return true;
      return manifest.gameHashes[g.id] !== undefined && manifest.gameHashes[g.id] !== h && gTs >= rTs;
    });
  for (const g of gamesToPush) {
    await pushGameToCloud(g);
    manifest.gameHashes[g.id] = computeGameSyncHash(g);
    writeSyncManifest(uid, manifest);
  }
  for (const g of mergedGames.slice(0, 25)) {
    if (!manifest.gameHashes[g.id]) {
      manifest.gameHashes[g.id] = computeGameSyncHash(g);
    }
  }

  const validLocalPuzzles = localPuzzles
    .map((p) => sanitizePuzzleForCloud(p))
    .filter((p): p is PuzzleCard => p !== null);
  const mergedPuzzles = mergeRecordsByIdAndTimestamp(validLocalPuzzles, remote.puzzles);
  const remotePuzzleMap = new Map(remote.puzzles.map((p) => [p.id, p]));
  const puzzlesToPush = mergedPuzzles
    .slice(0, 80)
    .filter((p) => {
      const h = computePuzzleSyncHash(p);
      const r = remotePuzzleMap.get(p.id);
      if (!r) return true;
      const pTs = p.lastReviewedAt || p.createdAt || 0;
      const rTs = r.lastReviewedAt || r.createdAt || 0;
      if (pTs > rTs) return true;
      return manifest.puzzleHashes[p.id] !== undefined && manifest.puzzleHashes[p.id] !== h && pTs >= rTs;
    });
  for (let i = 0; i < puzzlesToPush.length; i += 5) {
    const batch = puzzlesToPush.slice(i, i + 5);
    await Promise.all(batch.map((p) => pushPuzzleToCloud(p)));
    for (const p of batch) {
      manifest.puzzleHashes[p.id] = computePuzzleSyncHash(p);
    }
  }
  for (const p of mergedPuzzles.slice(0, 80)) {
    if (!manifest.puzzleHashes[p.id]) {
      manifest.puzzleHashes[p.id] = computePuzzleSyncHash(p);
    }
  }

  const mergedJobs = mergeActiveJobs(localJobs, remote.activeJobs);
  const remoteJobMap = new Map(remote.activeJobs.map((j) => [j.jobId, j]));
  const jobsToPush = mergedJobs.slice(0, 15).filter((j) => {
    const h = computeJobSyncHash(j);
    const r = remoteJobMap.get(j.jobId);
    if (!r) return true;
    if ((j.updatedAt || 0) > (r.updatedAt || 0)) return true;
    return manifest.jobHashes[j.jobId] !== undefined && manifest.jobHashes[j.jobId] !== h && (j.updatedAt || 0) >= (r.updatedAt || 0);
  });
  for (let i = 0; i < jobsToPush.length; i += 2) {
    const batch = jobsToPush.slice(i, i + 2);
    await Promise.all(batch.map((j) => pushActiveJobToCloud(j)));
    for (const j of batch) {
      manifest.jobHashes[j.jobId] = computeJobSyncHash(j);
    }
  }

  manifest.lastSyncAt = Date.now();
  writeSyncManifest(uid, manifest);

  return {
    mergedProfile,
    mergedGames,
    mergedPuzzles,
    mergedJobs,
  };
}
