/**
 * ChessLab V9 — Phase 4: Move Classification Threshold Evaluation Framework
 *
 * Evaluates candidate thresholds against independent reference labels using
 * per-class Precision/Recall/F1/FPR/support and class-balance checks.
 * Contains ZERO V8 thresholds and never approves defaults without independent proof.
 */
import { evaluateClassification } from './calibrationMetrics';
import type {
  ClassificationEvaluation,
  ClassificationThresholdsCandidate,
  InsufficientDataResult,
} from './types';

export function predictClassFromLoss(
  expectedScoreLossPct: number,
  candidate: ClassificationThresholdsCandidate,
): string {
  const { orderedClasses, maxLossPctByClass } = candidate;
  if (orderedClasses.length !== maxLossPctByClass.length + 1) {
    throw new Error('INVALID_THRESHOLD_VECTOR: orderedClasses.length must equal maxLossPctByClass.length + 1.');
  }
  for (let i = 0; i < maxLossPctByClass.length; i += 1) {
    if (i > 0 && maxLossPctByClass[i] < maxLossPctByClass[i - 1]) {
      throw new Error('UNSORTED_THRESHOLDS: maxLossPctByClass must be monotonically non-decreasing.');
    }
    if (expectedScoreLossPct <= maxLossPctByClass[i]) {
      return orderedClasses[i];
    }
  }
  return orderedClasses[orderedClasses.length - 1];
}

export interface ClassificationCandidateAudit {
  candidateId: string;
  evaluation: ClassificationEvaluation | InsufficientDataResult;
  perClassMinSupportMet: boolean;
  balancedAccuracyPass: boolean;
  macroF1Pass: boolean;
  maxFprPass: boolean;
  approved: boolean;
  reasons: string[];
}

export function auditClassificationThresholds(params: {
  candidate: ClassificationThresholdsCandidate;
  losses: number[];
  trueLabels: string[];
  minSupportPerClass?: number;
  minBalancedAccuracy?: number;
  minMacroF1?: number;
  maxPerClassFpr?: number;
}): ClassificationCandidateAudit {
  const minSupportPerClass = params.minSupportPerClass ?? 10;
  const minBalancedAccuracy = params.minBalancedAccuracy ?? 0.7;
  const minMacroF1 = params.minMacroF1 ?? 0.7;
  const maxPerClassFpr = params.maxPerClassFpr ?? 0.2;

  const preds = params.losses.map((l) => predictClassFromLoss(l, params.candidate));
  const evaluation = evaluateClassification(
    params.trueLabels,
    preds,
    params.candidate.orderedClasses,
    { minSamples: minSupportPerClass * params.candidate.orderedClasses.length },
  );

  if (evaluation.insufficientData) {
    return {
      candidateId: params.candidate.candidateId,
      evaluation,
      perClassMinSupportMet: false,
      balancedAccuracyPass: false,
      macroF1Pass: false,
      maxFprPass: false,
      approved: false,
      reasons: [evaluation.reason],
    };
  }

  const reasons: string[] = [];
  let perClassMinSupportMet = true;
  let maxFprPass = true;

  for (const cls of params.candidate.orderedClasses) {
    const m = evaluation.perClass[cls];
    if (m.support < minSupportPerClass) {
      perClassMinSupportMet = false;
      reasons.push(`class_${cls}_support_${m.support}_below_${minSupportPerClass}`);
    }
    if (m.fpr !== null && m.fpr > maxPerClassFpr) {
      maxFprPass = false;
      reasons.push(`class_${cls}_fpr_${m.fpr.toFixed(3)}_above_${maxPerClassFpr}`);
    }
  }

  const balancedAccuracyPass = evaluation.balancedAccuracy >= minBalancedAccuracy;
  if (!balancedAccuracyPass) {
    reasons.push(`balanced_accuracy_${evaluation.balancedAccuracy.toFixed(3)}_below_${minBalancedAccuracy}`);
  }
  const macroF1Pass = evaluation.macroF1 >= minMacroF1;
  if (!macroF1Pass) {
    reasons.push(`macro_f1_${evaluation.macroF1.toFixed(3)}_below_${minMacroF1}`);
  }

  return {
    candidateId: params.candidate.candidateId,
    evaluation,
    perClassMinSupportMet,
    balancedAccuracyPass,
    macroF1Pass,
    maxFprPass,
    approved: perClassMinSupportMet && balancedAccuracyPass && macroF1Pass && maxFprPass,
    reasons,
  };
}
