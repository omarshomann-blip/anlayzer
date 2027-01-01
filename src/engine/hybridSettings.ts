import type { AnalysisRouteMode, HybridSettings } from '../types/chess';

const SETTINGS_STORAGE_KEY = 'chess_hybrid_settings_v1';
const ROUTE_MODE_STORAGE_KEY = 'chess_route_mode_v1';
const LICHESS_429_BLOCK_KEY = 'chess_lichess_429_until_v1';

export const DEFAULT_HYBRID_SETTINGS: HybridSettings = {
  leapcellUrl: '',
  githubOwner: 'omarshomann-blip',
  githubRepo: '',
  githubBranch: 'main',
  githubWorkflow: 'analyze-chess.yml',
  githubToken: '',
  chessComUsername: 'omarshoman1',
};

export function loadHybridSettings(): HybridSettings {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_HYBRID_SETTINGS };
  }
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_HYBRID_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<HybridSettings>;
    return {
      leapcellUrl: typeof parsed.leapcellUrl === 'string' ? parsed.leapcellUrl.trim() : '',
      githubOwner:
        typeof parsed.githubOwner === 'string' && parsed.githubOwner.trim()
          ? parsed.githubOwner.trim()
          : DEFAULT_HYBRID_SETTINGS.githubOwner,
      githubRepo: typeof parsed.githubRepo === 'string' ? parsed.githubRepo.trim() : '',
      githubBranch:
        typeof parsed.githubBranch === 'string' && parsed.githubBranch.trim()
          ? parsed.githubBranch.trim()
          : DEFAULT_HYBRID_SETTINGS.githubBranch,
      githubWorkflow:
        typeof parsed.githubWorkflow === 'string' && parsed.githubWorkflow.trim()
          ? parsed.githubWorkflow.trim()
          : DEFAULT_HYBRID_SETTINGS.githubWorkflow,
      githubToken: typeof parsed.githubToken === 'string' ? parsed.githubToken.trim() : '',
      chessComUsername:
        typeof parsed.chessComUsername === 'string' && parsed.chessComUsername.trim()
          ? parsed.chessComUsername.trim()
          : DEFAULT_HYBRID_SETTINGS.chessComUsername,
    };
  } catch {
    return { ...DEFAULT_HYBRID_SETTINGS };
  }
}

export function saveHybridSettings(settings: HybridSettings): HybridSettings {
  const normalized: HybridSettings = {
    leapcellUrl: settings.leapcellUrl.trim().replace(/\/+$/, ''),
    githubOwner: settings.githubOwner.trim() || DEFAULT_HYBRID_SETTINGS.githubOwner,
    githubRepo: settings.githubRepo.trim(),
    githubBranch: settings.githubBranch.trim() || DEFAULT_HYBRID_SETTINGS.githubBranch,
    githubWorkflow: settings.githubWorkflow.trim() || DEFAULT_HYBRID_SETTINGS.githubWorkflow,
    githubToken: settings.githubToken.trim(),
    chessComUsername: settings.chessComUsername.trim() || DEFAULT_HYBRID_SETTINGS.chessComUsername,
  };
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // ignore storage quota
  }
  return normalized;
}

export function loadRouteMode(): AnalysisRouteMode {
  if (typeof localStorage === 'undefined') return 'github';
  try {
    const val = localStorage.getItem(ROUTE_MODE_STORAGE_KEY);
    if (val === 'leapcell') return 'github';
    if (val === 'auto' || val === 'github' || val === 'direct') {
      return val;
    }
    return 'github';
  } catch {
    return 'github';
  }
}

export function saveRouteMode(mode: AnalysisRouteMode): void {
  try {
    localStorage.setItem(ROUTE_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
}

export function getLichessBlockedUntil(): number {
  if (typeof localStorage === 'undefined') return 0;
  try {
    const raw = localStorage.getItem(LICHESS_429_BLOCK_KEY);
    const ts = raw ? Number(raw) : 0;
    return Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  }
}

export function setLichessBlocked24Hours(now = Date.now()): number {
  const until = now + 24 * 60 * 60 * 1000;
  try {
    localStorage.setItem(LICHESS_429_BLOCK_KEY, String(until));
  } catch {
    // ignore
  }
  return until;
}

export function clearLichessBlock(): void {
  try {
    localStorage.removeItem(LICHESS_429_BLOCK_KEY);
  } catch {
    // ignore
  }
}
