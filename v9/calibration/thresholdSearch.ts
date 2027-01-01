/**
 * ChessLab V9 — Phase 4: Reproducible Threshold Search & One-Shot Holdout Lock
 *
 * Enforces strict separation:
 * 1. Candidate generation / fitting on TRAINING split only.
 * 2. Model selection on VALIDATION split only.
 * 3. Candidate profile FROZEN with SHA-256 hash.
 * 4. ONE-SHOT evaluation on External Locked Holdout (prevents post-holdout peeking!).
 */
import { evaluateClassification } from './calibrationMetrics';
import { predictClassFromLoss } from './classificationCalibration';
import { computeSha256Hex } from './provenance';
import type {
  CalibrationRecordV9,
  ClassificationEvaluation,
  ClassificationThresholdsCandidate,
  FrozenCandidateProfile,
  InsufficientDataResult,
} from './types';

export interface ThresholdSearchResult {
  candidateProfile: FrozenCandidateProfile;
  validationEval: ClassificationEvaluation | InsufficientDataResult;
  candidateCountEvaluated: number;
}

export function searchAndFreezeThresholds(params: {
  trainRecords: CalibrationRecordV9[];
  validationRecords: CalibrationRecordV9[];
  candidates: ClassificationThresholdsCandidate[];
  searchSeed: string;
  createdAtUtc?: string;
}): ThresholdSearchResult {
  if (params.candidates.length === 0) {
    throw new Error('NO_THRESHOLD_CANDIDATES');
  }

  // Training stats only used to verify candidates have non-empty training coverage.
  const trainLosses = params.trainRecords
    .filter((r) => r.expectedScoreLossPct !== null && Boolean(r.labels.moveQualityClass))
    .map((r) => ({ loss: r.expectedScoreLossPct!, label: r.labels.moveQualityClass! }));

  const valRows = params.validationRecords
    .filter((r) => r.expectedScoreLossPct !== null && Boolean(r.labels.moveQualityClass))
    .map((r) => ({ loss: r.expectedScoreLossPct!, label: r.labels.moveQualityClass! }));

  if (trainLosses.length === 0 || valRows.length === 0) {
    throw new Error('INSUFFICIENT_TRAIN_OR_VALIDATION_ROWS');
  }

  let bestCandidate: ClassificationThresholdsCandidate = params.candidates[0];
  let bestScore = -1;
  let bestEval: ClassificationEvaluation | InsufficientDataResult = {
    insufficientData: true,
    reason: 'No candidate produced a valid validation score.',
    sampleCount: valRows.length,
    requiredMin: 1,
  };

  for (const cand of params.candidates) {
    const valPreds = valRows.map((row) => predictClassFromLoss(row.loss, cand));
    const valTrue = valRows.map((row) => row.label);
    const ev = evaluateClassification(valTrue, valPreds, cand.orderedClasses, { minSamples: 1 });
    if (!ev.insufficientData) {
      // Score strictly balances macro-F1 and balanced accuracy (never overall accuracy alone).
      const score = 0.5 * ev.macroF1 + 0.5 * ev.balancedAccuracy;
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = cand;
        bestEval = ev;
      }
    }
  }

  const createdAtUtc = params.createdAtUtc ?? new Date().toISOString();
  const trainGroups = new Set(params.trainRecords.map((r) => r.splitGroup)).size;
  const valGroups = new Set(params.validationRecords.map((r) => r.splitGroup)).size;
  const canonicalPayload = JSON.stringify({
    searchSeed: params.searchSeed,
    taskType: 'move_quality',
    thresholds: bestCandidate,
    validationScore: bestScore,
    trainGroups,
    valGroups,
  });

  const candidateProfile: FrozenCandidateProfile = {
    profileVersion: '9.0.0-candidate',
    profileSha256: computeSha256Hex(canonicalPayload),
    createdAtUtc,
    taskType: 'move_quality',
    searchSeed: params.searchSeed,
    trainingGroupCount: trainGroups,
    validationGroupCount: valGroups,
    validationScore: bestScore,
    thresholds: bestCandidate,
    accuracyFormulaId: null,
    status: 'CANDIDATE_FROZEN',
  };

  return {
    candidateProfile,
    validationEval: bestEval,
    candidateCountEvaluated: params.candidates.length,
  };
}

/**
 * One-shot holdout evaluator enforcing that a frozen candidate profile may NEVER
 * be re-evaluated or tuned after peeking at the locked holdout split.
 */
export class OneShotHoldoutEvaluator {
  private consumedProfiles = new Set<string>();

  evaluateOnce(
    frozenProfile: FrozenCandidateProfile,
    holdoutRecords: CalibrationRecordV9[],
  ): {
    profileSha256: string;
    holdoutEvaluation: ClassificationEvaluation | InsufficientDataResult;
  } {
    if (frozenProfile.status !== 'CANDIDATE_FROZEN') {
      throw new Error('PROFILE_NOT_FROZEN: Only a frozen candidate profile may be evaluated on holdout.');
    }
    if (!frozenProfile.thresholds) {
      throw new Error('PROFILE_MISSING_THRESHOLDS');
    }
    if (this.consumedProfiles.has(frozenProfile.profileSha256)) {
      throw new Error('HOLDOUT_ALREADY_CONSUMED: Re-evaluating or tuning after holdout peek is strictly forbidden.');
    }
    this.consumedProfiles.add(frozenProfile.profileSha256);

    const rows = holdoutRecords
      .filter((r) => r.expectedScoreLossPct !== null && Boolean(r.labels.moveQualityClass))
      .map((r) => ({ loss: r.expectedScoreLossPct!, label: r.labels.moveQualityClass! }));

    const preds = rows.map((r) => predictClassFromLoss(r.loss, frozenProfile.thresholds!));
    const trues = rows.map((r) => r.label);
    const holdoutEvaluation = evaluateClassification(
      trues,
      preds,
      frozenProfile.thresholds.orderedClasses,
      { minSamples: 1 },
    );

    return {
      profileSha256: frozenProfile.profileSha256,
      holdoutEvaluation,
    };
  }
}
