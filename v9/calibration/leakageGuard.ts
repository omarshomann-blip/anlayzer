/**
 * ChessLab V9 — Phase 4: Multi-Dimensional Leakage Guard
 *
 * Verifies ZERO overlap between train / validation / external_locked_holdout across:
 * 1. game_id
 * 2. normalized_pgn
 * 3. canonical_fen_transposition
 * 4. symmetry_fingerprint
 * 5. source_game_ref
 * 6. game_lineage
 * 7. split_group
 * 8. cross_source_shared_position
 */
import type {
  CalibrationRecordV9,
  LeakageDimension,
  LeakageGuardResult,
  LeakageViolation,
  SplitAssignment,
  SplitName,
} from './types';
import { computeSha256Hex } from './provenance';

const ALL_DIMENSIONS: LeakageDimension[] = [
  'game_id',
  'normalized_pgn',
  'canonical_fen_transposition',
  'symmetry_fingerprint',
  'source_game_ref',
  'game_lineage',
  'split_group',
  'cross_source_shared_position',
];

export function checkSplitLeakage(
  records: CalibrationRecordV9[],
  split: SplitAssignment,
  maxSampleViolations = 20,
): LeakageGuardResult {
  const maps: Record<LeakageDimension, Map<string, Set<SplitName>>> = {
    game_id: new Map(),
    normalized_pgn: new Map(),
    canonical_fen_transposition: new Map(),
    symmetry_fingerprint: new Map(),
    source_game_ref: new Map(),
    game_lineage: new Map(),
    split_group: new Map(),
    cross_source_shared_position: new Map(),
  };

  const track = (dim: LeakageDimension, key: string, splitName: SplitName) => {
    let set = maps[dim].get(key);
    if (!set) {
      set = new Set<SplitName>();
      maps[dim].set(key, set);
    }
    set.add(splitName);
  };

  for (const r of records) {
    const splitName = split.groupToSplit[r.splitGroup];
    if (!splitName) continue;

    track('game_id', computeSha256Hex(r.gameId), splitName);
    if (r.normalizedPgnFingerprint) {
      track('normalized_pgn', r.normalizedPgnFingerprint, splitName);
    }
    track('canonical_fen_transposition', r.normalizedPositionFingerprint, splitName);
    track('symmetry_fingerprint', r.symmetryFingerprint, splitName);
    track('source_game_ref', computeSha256Hex(r.sourceGameRef), splitName);
    track('game_lineage', computeSha256Hex(r.gameLineage), splitName);
    track('split_group', computeSha256Hex(r.splitGroup), splitName);
    // Cross-source position keys omit source metadata so both exact and symmetry-equivalent
    // positions appearing across separate splits are caught.
    track('cross_source_shared_position', computeSha256Hex(`fen:${r.normalizedPositionFingerprint}`), splitName);
    track('cross_source_shared_position', computeSha256Hex(`sym:${r.symmetryFingerprint}`), splitName);
  }

  const violationsByDimension: Record<LeakageDimension, number> = {
    game_id: 0,
    normalized_pgn: 0,
    canonical_fen_transposition: 0,
    symmetry_fingerprint: 0,
    source_game_ref: 0,
    game_lineage: 0,
    split_group: 0,
    cross_source_shared_position: 0,
  };
  const sampleViolations: LeakageViolation[] = [];
  let leakCount = 0;

  for (const dim of ALL_DIMENSIONS) {
    for (const [hash, splitSet] of maps[dim].entries()) {
      if (splitSet.size > 1) {
        violationsByDimension[dim] += 1;
        leakCount += 1;
        if (sampleViolations.length < maxSampleViolations) {
          const ordered = Array.from(splitSet).sort();
          sampleViolations.push({
            dimension: dim,
            leftSplit: ordered[0],
            rightSplit: ordered[1],
            // Hash only — never exposes raw holdout IDs/paths.
            fingerprintHash: hash.slice(0, 16),
          });
        }
      }
    }
  }

  return {
    ok: leakCount === 0,
    leakCount,
    violationsByDimension,
    sampleViolations,
  };
}
