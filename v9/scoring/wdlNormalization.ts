/**
 * ChessLab V9 — Phase 3: WDL Normalization (White Perspective, Permille 1000)
 *
 * Rules:
 * - Scale is integer permille [0, 1000] with exact invariant win + draw + loss === 1000.
 * - White to move: { win: w, draw: d, loss: l }.
 * - Black to move: { win: l, draw: d, loss: w }.
 * - NEVER synthesizes WDL from centipawns.
 */
import { ScoringValidationError, assertValidSideToMove, type SideToMove, type WdlPermille } from './types';

export const WDL_PERMILLE_SUM = 1000;

export function validateWdlPermille(raw: unknown): WdlPermille {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ScoringValidationError('INVALID_WDL_NOT_OBJECT', 'WDL must be a plain object with win, draw, loss.');
  }
  const candidate = raw as Record<string, unknown>;
  const { win, draw, loss } = candidate;

  for (const [key, value] of [
    ['win', win],
    ['draw', draw],
    ['loss', loss],
  ] as const) {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      throw new ScoringValidationError(
        'INVALID_WDL_VALUE',
        `WDL field '${key}' must be a finite integer, received ${String(value)}.`,
      );
    }
    if (value < 0 || value > WDL_PERMILLE_SUM) {
      throw new ScoringValidationError(
        'INVALID_WDL_VALUE',
        `WDL field '${key}' must be in [0, 1000], received ${value}.`,
      );
    }
  }

  const w = win as number;
  const d = draw as number;
  const l = loss as number;
  const sum = w + d + l;
  if (sum !== WDL_PERMILLE_SUM) {
    throw new ScoringValidationError(
      'INVALID_WDL_SUM',
      `WDL permille sum must equal 1000, received ${sum} (${w}+${d}+${l}).`,
    );
  }

  return { win: w, draw: d, loss: l };
}

export function normalizeWdlToWhite(rawSideToMove: WdlPermille, sideToMove: SideToMove): WdlPermille {
  assertValidSideToMove(sideToMove);
  const wdl = validateWdlPermille(rawSideToMove);
  if (sideToMove === 'w') {
    return { win: wdl.win, draw: wdl.draw, loss: wdl.loss };
  }
  return { win: wdl.loss, draw: wdl.draw, loss: wdl.win };
}

export function mirrorWdlPerspective(wdl: WdlPermille): WdlPermille {
  const valid = validateWdlPermille(wdl);
  return { win: valid.loss, draw: valid.draw, loss: valid.win };
}

export function isValidWdlPermille(raw: unknown): raw is WdlPermille {
  try {
    validateWdlPermille(raw);
    return true;
  } catch {
    return false;
  }
}
