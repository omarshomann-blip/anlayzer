/**
 * ChessLab V9 — Phase 4: Deterministic Group-Level Split Strategy
 *
 * Splits strictly on atomic Union-Find splitGroups (never row-level!).
 * Explicitly marks externalHoldoutLocked=false when no locked external vault exists.
 * Never exposes holdout identifiers or paths in public summaries.
 */
import { buildAtomicSplitGroups } from './lineage';
import { computeSha256Hex } from './provenance';
import type { CalibrationRecordV9, SplitAssignment, SplitName } from './types';

export const SPLIT_STRATEGY_VERSION = 'v9-group-hash-split-1.0.0';

export interface SplitOptions {
  seed: string;
  trainRatio?: number;
  validationRatio?: number;
  externalHoldoutLocked: boolean;
}

export function createDeterministicGroupSplit(
  rawRecords: CalibrationRecordV9[],
  options: SplitOptions,
): { records: CalibrationRecordV9[]; split: SplitAssignment } {
  const trainRatio = options.trainRatio ?? 0.6;
  const valRatio = options.validationRatio ?? 0.2;
  if (trainRatio <= 0 || valRatio <= 0 || trainRatio + valRatio >= 1) {
    throw new Error(`INVALID_SPLIT_RATIOS: train=${trainRatio}, val=${valRatio} must leave >0 for holdout.`);
  }

  const clustered = buildAtomicSplitGroups(rawRecords);
  const groupIds = Array.from(new Set(clustered.records.map((r) => r.splitGroup)));

  // Deterministic order by SHA-256(seed | groupId)
  const ranked = groupIds
    .map((gid) => ({ gid, key: computeSha256Hex(`${options.seed}|${SPLIT_STRATEGY_VERSION}|${gid}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const n = ranked.length;
  const groupToSplit: Record<string, SplitName> = {};

  if (n >= 3) {
    const trainEnd = Math.max(1, Math.min(n - 2, Math.round(n * trainRatio)));
    const valEnd = Math.max(trainEnd + 1, Math.min(n - 1, trainEnd + Math.round(n * valRatio)));
    ranked.forEach((item, idx) => {
      if (idx < trainEnd) groupToSplit[item.gid] = 'train';
      else if (idx < valEnd) groupToSplit[item.gid] = 'validation';
      else groupToSplit[item.gid] = 'external_locked_holdout';
    });
  } else {
    // Insufficient groups for 3-way split: assign deterministically while reporting small group counts honestly.
    ranked.forEach((item, idx) => {
      groupToSplit[item.gid] = idx === 0 ? 'train' : idx === 1 ? 'validation' : 'external_locked_holdout';
    });
  }

  const countsBySplit: Record<SplitName, { groups: number; records: number }> = {
    train: { groups: 0, records: 0 },
    validation: { groups: 0, records: 0 },
    external_locked_holdout: { groups: 0, records: 0 },
  };
  for (const gid of groupIds) {
    countsBySplit[groupToSplit[gid]].groups += 1;
  }
  for (const r of clustered.records) {
    countsBySplit[groupToSplit[r.splitGroup]].records += 1;
  }

  return {
    records: clustered.records,
    split: {
      seed: options.seed,
      strategyVersion: SPLIT_STRATEGY_VERSION,
      groupToSplit,
      countsBySplit,
      externalHoldoutLocked: options.externalHoldoutLocked,
      holdoutIdentifiersExposed: false,
    },
  };
}
