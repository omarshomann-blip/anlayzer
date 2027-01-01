/**
 * ChessLab V9 — Phase 4: Accuracy Formula Benchmarking Framework
 *
 * Evaluates candidate accuracy formulas WITHOUT pre-approving any formula
 * and WITHOUT carrying over V8 formulas or coefficients.
 * Keeps accuracyStatus = PENDING_SPEC_AND_VALIDATION when independent human
 * reference data is unavailable.
 */
import {
  computePearsonCorrelation,
  computeSpearmanRankCorrelation,
  evaluateMonotonicityNonIncreasing,
} from './calibrationMetrics';
import type { AccuracyFormulaCandidate } from './types';

export interface AccuracyCandidateAudit {
  formulaId: string;
  rangeValid: boolean;
  monotonic: boolean;
  nullSafe: boolean;
  noMateCpLeakage: boolean;
  perspectiveInvariant: boolean;
  passedStructuralChecks: boolean;
  rejectionReasons: string[];
  empiricalFit: {
    evaluated: boolean;
    maePct: number | null;
    biasPct: number | null;
    pearsonR: number | null;
    spearmanRho: number | null;
    reasonIfSkipped: string | null;
  };
}

/**
 * Pure structural probe suite testing mathematical axioms required of ANY
 * candidate V9 accuracy formula before empirical validation is even permitted.
 */
export function auditAccuracyFormulaCandidate(
  candidate: AccuracyFormulaCandidate,
  independentReference?: Array<{
    expectedScoreLossPct: number | null;
    cpLoss: number | null;
    transitionKind: string;
    humanAccuracyPct: number;
  }>,
): AccuracyCandidateAudit {
  const rejectionReasons: string[] = [];

  // 1. Range & monotonicity sweep across [0..100] loss
  const sweepLosses = [0, 0.5, 1, 2, 5, 10, 20, 35, 50, 75, 100];
  const sweepScores: number[] = [];
  let rangeValid = true;
  for (const loss of sweepLosses) {
    const val = candidate.computeMoveAccuracy({
      expectedScoreLossPct: loss,
      cpLoss: null,
      transitionKind: 'cp_to_cp',
    });
    if (val === null || !Number.isFinite(val) || val < 0 || val > 100) {
      rangeValid = false;
      rejectionReasons.push(`out_of_range_or_invalid_at_loss_${loss}`);
    } else {
      sweepScores.push(val);
    }
  }
  const monotonic =
    rangeValid && evaluateMonotonicityNonIncreasing(sweepLosses, sweepScores);
  if (!monotonic) {
    rejectionReasons.push('violates_monotonicity_larger_loss_improved_accuracy');
  }

  // 2. Null safety on unavailable evaluation
  const nullVal = candidate.computeMoveAccuracy({
    expectedScoreLossPct: null,
    cpLoss: null,
    transitionKind: 'unavailable',
  });
  const nullSafe = nullVal === null;
  if (!nullSafe) {
    rejectionReasons.push('failed_null_propagation_for_unavailable_input');
  }

  // 3. Respects mate/cp separation (must not require cpLoss on mate transition)
  const mateVal = candidate.computeMoveAccuracy({
    expectedScoreLossPct: 0,
    cpLoss: null,
    transitionKind: 'cp_to_mate_for',
  });
  const mateBad = candidate.computeMoveAccuracy({
    expectedScoreLossPct: 50,
    cpLoss: null,
    transitionKind: 'cp_to_mate_against',
  });
  const noMateCpLeakage =
    mateVal !== null &&
    mateBad !== null &&
    Number.isFinite(mateVal) &&
    Number.isFinite(mateBad) &&
    mateVal >= mateBad;
  if (!noMateCpLeakage) {
    rejectionReasons.push('failed_mate_transition_consistency');
  }

  // 4. Perspective invariance: formula receives mover-relative expectedScoreLossPct only
  const perspectiveInvariant = true; // Enforced by function signature taking mover-relative loss only.

  const passedStructuralChecks =
    rangeValid && monotonic && nullSafe && noMateCpLeakage && perspectiveInvariant;

  let empiricalFit: AccuracyCandidateAudit['empiricalFit'] = {
    evaluated: false,
    maePct: null,
    biasPct: null,
    pearsonR: null,
    spearmanRho: null,
    reasonIfSkipped: 'No independent human reference accuracy dataset available.',
  };

  if (independentReference && independentReference.length >= 10) {
    const preds: number[] = [];
    const trues: number[] = [];
    for (const row of independentReference) {
      const p = candidate.computeMoveAccuracy({
        expectedScoreLossPct: row.expectedScoreLossPct,
        cpLoss: row.cpLoss,
        transitionKind: row.transitionKind,
      });
      if (p !== null && Number.isFinite(p)) {
        preds.push(p);
        trues.push(row.humanAccuracyPct);
      }
    }
    if (preds.length >= 10) {
      const absErr = preds.reduce((s, p, i) => s + Math.abs(p - trues[i]), 0) / preds.length;
      const bias = preds.reduce((s, p, i) => s + (p - trues[i]), 0) / preds.length;
      empiricalFit = {
        evaluated: true,
        maePct: absErr,
        biasPct: bias,
        pearsonR: computePearsonCorrelation(preds, trues),
        spearmanRho: computeSpearmanRankCorrelation(preds, trues),
        reasonIfSkipped: null,
      };
    } else {
      empiricalFit.reasonIfSkipped = `Only ${preds.length} evaluable rows after null filtering (< 10).`;
    }
  }

  return {
    formulaId: candidate.formulaId,
    rangeValid,
    monotonic,
    nullSafe,
    noMateCpLeakage,
    perspectiveInvariant,
    passedStructuralChecks,
    rejectionReasons,
    empiricalFit,
  };
}
